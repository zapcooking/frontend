import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import type { Writable } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const { APP } = await import('./ownListEdit.testnet');
  return { userPublickey: writable(''), ndk: writable(null), getCurrentRelays: () => APP };
});
vi.mock('$lib/relayListCache', () => ({
  relayListCache: {
    get: async () => {
      const { net } = await import('./ownListEdit.testnet');
      return net.ownWrite && { read: [], write: net.ownWrite };
    }
  }
}));

import { userPublickey } from '$lib/nostr';
import { markFreshAccount } from '$lib/savedList';
import { CHANGE_TIMEOUT_MS, editOwnList, rememberOwnList, type OwnList } from './ownListEdit';
import {
  APP,
  OWN,
  net,
  ndkFor,
  newMember,
  ownListTests,
  resetNet,
  settle,
  signedList,
  type Member
} from './ownListEdit.testkit';

const account = userPublickey as Writable<string>;
const BOOKMARKS: OwnList = { kind: 10003, name: 'bookmarks' };
const PACKS: OwnList = { kind: 30003, dTag: 'packs', name: 'saved packs' };

const add = (value: string) => (base: { tags: string[][]; content?: string } | null) => ({
  tags: [...(base?.tags ?? []), ['e', value]],
  content: base?.content ?? ''
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await resetNet();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

for (const which of [BOOKMARKS, PACKS]) {
  describe(`editOwnList, kind ${which.kind}`, () => {
    ownListTests((member) => {
      let shown: string[] = [];
      let told = '';
      return {
        ...which,
        content: 'private part',
        entry: (n) => ['e', `entry-${n}`],
        add: async (n) => {
          try {
            const r = await editOwnList(ndkFor(member), member.pubkey, which, add(`entry-${n}`));
            shown = r.list!.tags.map((t) => t[1]);
          } catch (e) {
            told = (e as Error).message;
          }
        },
        load: async (event) =>
          rememberOwnList(member.pubkey, which, new NDKEvent(undefined, event)),
        shown: () => shown,
        told: () => told,
        unconfirmed: `Couldn't load your ${which.name} from your relays, so nothing was changed. Please try again in a moment.`,
        signIn: (m) => account.set(m.pubkey)
      };
    });
  });
}

describe('editOwnList', () => {
  const setup = () => {
    const member = newMember();
    account.set(member.pubkey);
    const edit = (value: string, list = BOOKMARKS) =>
      settle(editOwnList(ndkFor(member), member.pubkey, list, add(value)));
    return { member, edit };
  };

  it('asks for exactly this list', async () => {
    const { member, edit } = setup();
    await edit('a');
    await edit('a', PACKS);
    expect(net.asked.map((a) => a.url).slice(0, 3)).toEqual([OWN, ...APP]);
    expect(net.asked[0].filter).toEqual({ kinds: [10003], authors: [member.pubkey], limit: 1 });
    expect(net.asked[3].filter).toEqual({
      kinds: [30003],
      authors: [member.pubkey],
      '#d': ['packs'],
      limit: 1
    });
  });

  it("leaves out answers that aren't this member's copy of this list", async () => {
    const { member, edit } = setup();
    const tags = [
      ['d', 'packs'],
      ['e', 'wrong']
    ];
    net.relays[OWN] = { careless: true, events: [signedList(newMember(), 30003, tags)] };
    net.relays[APP[0]] = { careless: true, events: [signedList(member, 10003, tags)] };
    net.relays[APP[1]] = {
      careless: true,
      events: [
        signedList(member, 30003, [
          ['d', 'other'],
          ['e', 'wrong']
        ])
      ]
    };
    await edit('a', PACKS);
    expect(net.published[0].event.tags).toEqual([['e', 'a']]);
  });

  it("publishes nothing when the member's write relays aren't known", async () => {
    const { edit } = setup();
    net.ownWrite = null;
    for (const url of Object.keys(net.relays)) net.relays[url] = { silent: true };
    await expect(edit('a')).rejects.toMatchObject({ reason: 'unconfirmed' });
    expect(net.published).toHaveLength(0);
  });

  it('needs no answers for an account made in this browser session', async () => {
    const { member, edit } = setup();
    markFreshAccount(member.pubkey);
    for (const url of Object.keys(net.relays)) net.relays[url] = { silent: true };
    net.ownWrite = null;
    await edit('a');
    expect(net.published).toHaveLength(1);
    expect(net.published[0].relays).toEqual(APP);
  });

  it('keeps the list such an account made in another app since', async () => {
    const { member, edit } = setup();
    markFreshAccount(member.pubkey);
    net.relays[OWN] = { silent: true };
    net.relays[APP[0]] = { silent: true };
    net.relays[APP[1]] = { events: [signedList(member, 10003, [['e', 'phone']])] };
    await edit('a');
    expect(net.published[0].event.tags).toEqual([
      ['e', 'phone'],
      ['e', 'a']
    ]);
  });

  it("keeps such an account's first change when it couldn't be confirmed", async () => {
    const { member, edit } = setup();
    markFreshAccount(member.pubkey);
    net.publish = 'stored-no-ok';
    for (const url of Object.keys(net.relays)) net.relays[url] = { delay: 9000 };
    await expect(edit('a')).rejects.toMatchObject({ reason: 'uncertain' });
    net.publish = 'ok';
    await expect(edit('b')).rejects.toMatchObject({ reason: 'unconfirmed' });
    for (const relay of Object.values(net.relays)) relay.delay = 0;
    await edit('b');
    expect(net.published[1].event.tags).toEqual([
      ['e', 'a'],
      ['e', 'b']
    ]);
    // Confirmed by now: later ones need no answers again.
    for (const relay of Object.values(net.relays)) relay.silent = true;
    await edit('c');
    expect(net.published[2].event.tags).toHaveLength(3);
  });

  it('publishes nothing when the change is already there, and returns the list', async () => {
    const { member } = setup();
    const base = signedList(member, 10003, [['e', 'a']]);
    net.relays[OWN] = { events: [base] };
    const r = await settle(editOwnList(ndkFor(member), member.pubkey, BOOKMARKS, () => null));
    expect([r.list?.id, r.changed]).toEqual([base.id, false]);
    expect(net.published).toHaveLength(0);
  });

  it('does two changes one after the other, the second on top of the first', async () => {
    const { member } = setup();
    const ndk = ndkFor(member);
    const slowly = async (base: Parameters<ReturnType<typeof add>>[0]) => {
      await new Promise((r) => setTimeout(r, 20_000));
      return add('a')(base);
    };
    await settle(
      Promise.all([
        editOwnList(ndk, member.pubkey, BOOKMARKS, slowly),
        editOwnList(ndk, member.pubkey, BOOKMARKS, add('b'))
      ])
    );
    expect(net.published[1].event.tags).toEqual([
      ['e', 'a'],
      ['e', 'b']
    ]);
  });

  it('is saved when no relay confirms in time but one has it', async () => {
    const { edit } = setup();
    net.publish = 'stored-no-ok';
    expect((await edit('a')).changed).toBe(true);
  });

  it("doesn't say nothing changed when a sent edit can't be found", async () => {
    const { edit } = setup();
    net.publish = 'lost';
    await expect(edit('a')).rejects.toMatchObject({
      reason: 'uncertain',
      message: "Couldn't confirm the save. Refresh to check."
    });
    net.publish = 'ok';
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    await edit('b');
    expect(net.published[1].event.created_at).toBeGreaterThan(net.published[0].event.created_at);
  });

  it('never publishes with another account signing', async () => {
    const { member } = setup();
    await expect(
      settle(editOwnList(ndkFor(newMember()), member.pubkey, BOOKMARKS, add('a')))
    ).rejects.toMatchObject({ reason: 'signer' });
    expect(net.published).toHaveLength(0);
  });

  it("gives up on a signer that never answers, and the next change isn't held up", async () => {
    const { member, edit } = setup();
    const stuck = editOwnList(
      ndkFor(member),
      member.pubkey,
      BOOKMARKS,
      () => new Promise(() => {})
    );
    const next = editOwnList(ndkFor(member), member.pubkey, BOOKMARKS, add('b'));
    await expect(settle(stuck)).rejects.toMatchObject({ reason: 'signer' });
    await settle(next);
    expect(net.published).toHaveLength(1);
    expect(CHANGE_TIMEOUT_MS).toBeGreaterThan(30_000);
    await edit('c');
  });

  it('publishes nothing when no relay can be used', async () => {
    const { member } = setup();
    const ndk = { ...(ndkFor(member) as object), pool: { getRelay: () => null } } as never;
    await expect(
      settle(editOwnList(ndk, member.pubkey, BOOKMARKS, add('a')))
    ).rejects.toMatchObject({ reason: 'publish' });
    expect(net.published).toHaveLength(0);
  });

  it("dates a change later than the list it's made on, also when that is ahead of this clock", async () => {
    const { member, edit } = setup();
    const ahead = Math.floor(Date.now() / 1000) + 100;
    net.relays[OWN] = { events: [signedList(member, 10003, [], { created_at: ahead })] };
    await edit('a');
    expect(net.published[0].event.created_at).toBe(ahead + 1);
  });

  it('never takes one of the lists for another', async () => {
    const { member, edit } = setup();
    const mutes = { kind: 10000, name: 'mute list' };
    const list = signedList(member, 10000, [['p', 'muted']]);
    rememberOwnList(member.pubkey, mutes, new NDKEvent(undefined, list));
    await edit('a');
    expect(net.published[0].event.tags).toEqual([['e', 'a']]);
  });

  it("doesn't remember a copy the member didn't sign", async () => {
    const { member, edit } = setup();
    const real = signedList(member, 10003, [['e', 'real']]);
    const forged = { ...real, tags: [['e', 'forged']], created_at: 5000 };
    rememberOwnList(member.pubkey, BOOKMARKS, new NDKEvent(undefined, real));
    rememberOwnList(member.pubkey, BOOKMARKS, new NDKEvent(undefined, forged));
    await edit('a');
    expect(net.published[0].event.tags).toEqual([
      ['e', 'real'],
      ['e', 'a']
    ]);
  });
});

describe('an empty relay list in the cache', () => {
  const both = async (me: Member) => {
    account.set(me.pubkey);
    const own = signedList(me, 10003, [['e', 'on-own-relay']], { created_at: 2000 });
    const old = signedList(me, 10003, [['e', 'old']], { created_at: 1000 });
    net.ownWrite = [];
    net.relays[OWN].events = [own];
    for (const url of APP) net.relays[url].events = [old];
    return editOwnList(ndkFor(me), me.pubkey, BOOKMARKS, add('new'));
  };

  it("is checked with the relays: the member's own relay is read and written", async () => {
    const me = newMember();
    net.relays['wss://purplepag.es'] = {
      events: [signedList(me, 10002, [['r', OWN]])]
    };
    const { list } = await settle(both(me));
    expect(list!.tags).toEqual([
      ['e', 'on-own-relay'],
      ['e', 'new']
    ]);
    expect(net.published).toHaveLength(1);
    expect(net.published[0].relays).toContain(OWN);

    // Known from now on: the next edit doesn't ask for it again.
    net.asked = [];
    await settle(editOwnList(ndkFor(me), me.pubkey, BOOKMARKS, add('newer')));
    expect(net.published[1].relays).toContain(OWN);
    expect(net.asked.filter((a) => a.filter.kinds?.includes(10002))).toHaveLength(0);
  });

  it('counts as none once two relays answer that there is none', async () => {
    const me = newMember();
    net.relays['wss://purplepag.es'] = { silent: true };
    const { list } = await settle(both(me));
    expect(list!.tags).toEqual([
      ['e', 'old'],
      ['e', 'new']
    ]);
    expect(net.published[0].relays).not.toContain(OWN);
  });

  it('publishes nothing when too few relays answer', async () => {
    const me = newMember();
    const edit = both(me);
    net.relays[APP[0]] = { silent: true };
    await expect(settle(edit)).rejects.toThrow('nothing was changed');
    expect(net.published).toHaveLength(0);
  });
});
