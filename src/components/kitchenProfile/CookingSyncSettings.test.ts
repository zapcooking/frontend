// @vitest-environment jsdom

/**
 * The page and the "Forget everything" question, on two devices of one cook: the real
 * stores, service, encryption and signatures. Only the relays and the signer are stand-ins.
 * Numbers are the acceptance tests in the design.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44, type Event } from 'nostr-tools';

const alice = generateSecretKey();
const A = getPublicKey(alice);
const B = getPublicKey(generateSecretKey());
const key = nip44.v2.utils.getConversationKey(alice, A);

const signer = vi.hoisted(() => ({ sign: vi.fn() }));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ signer }),
    userPublickey: writable(''),
    ndkReady: Promise.resolve()
  };
});
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));
vi.mock('$lib/extensionRestore', () => ({
  whenSignInRestored: async () => {}
}));
const signIn = vi.hoisted(() => ({ tell: new Set<(state: unknown) => void>() }));
vi.mock('$lib/authManager', () => ({
  whenAuthManagerCreated: async () => ({
    subscribe: (listener: (state: unknown) => void) => {
      signIn.tell.add(listener);
      return () => signIn.tell.delete(listener);
    }
  })
}));
vi.mock('$lib/services/ownRecords', () => ({ readOwnRecords: vi.fn() }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  detectEncryptionMethod: () => 'nip44'
}));
vi.mock('$lib/keepers/find', () => ({
  fetchCurrentRecipes: vi.fn(),
  keeperFallbackTitle: (a: string) => a.split(':')[2],
  loadKeeperList: async () => []
}));

import { NDKEvent } from '@nostr-dev-kit/ndk';
import { cookingSyncFlag, cookingSyncOn, cookingSyncProblem } from '$lib/cookingSync/flag';
import { COOKING_SYNC_KIND } from '$lib/cookingSync/record';
import { decrypt, encrypt } from '$lib/encryptionService';
import { ndk, userPublickey } from '$lib/nostr';
import { readOwnRecords } from '$lib/services/ownRecords';
import { cookingSync, forgetEverywhere, startCookingSync } from '$lib/stores/cookingSync';
import { keepers, keepersFlag, refreshKeepers, saveKeeper } from '$lib/stores/keepers';
import {
  autoMemorySetting,
  cheffySharesDietaryGoal,
  cheffyUsesProfile,
  kitchenProfileFlag,
  kitchenSignals,
  recordDeliberateDinnerPick,
  refreshKitchenProfile,
  rememberFromCheffyMessage,
  canUndoAutoMemory,
  cheffyAutoMemoryFlag,
  savedKitchenProfile,
  saveKitchenProfileField,
  saveUsualSwap,
  setAutoMemory,
  setCheffySharesDietaryGoal,
  setCheffyUsesProfile,
  usualSwapsFlag
} from '$lib/stores/kitchenProfile';
import CookingSyncSettings from './CookingSyncSettings.svelte';
import WhatCheffyRemembers from './WhatCheffyRemembers.svelte';

const account = userPublickey as Writable<string>;
const SOUP = `30023:${'ab'.repeat(32)}:soup`;
const STEW = `30023:${'ab'.repeat(32)}:stew`;

let onRelays: Event[];
let sent: Event[];
let reachable: boolean;
let clock = 1_800_000_000;
const later = (seconds = 10) => vi.setSystemTime((clock += seconds) * 1000);
const newest = () =>
  onRelays
    .filter((e) => e.kind === COOKING_SYNC_KIND)
    .sort((x, y) => y.created_at - x.created_at || (x.id < y.id ? -1 : 1))[0];
const inRecord = () => JSON.parse(nip44.v2.decrypt(newest().content, key));

let stop = () => {};
let page: Array<{ $destroy(): void }> = [];
let holding: string;
const devices = new Map<string, Array<[string, string]>>();

function leave() {
  for (const part of page) part.$destroy();
  page = [];
  stop();
  stop = () => {};
  document.body.innerHTML = '';
}
/** Opens the page on one of the devices. Each has its own storage. */
async function openOn(name: string, { settle = true } = {}) {
  leave();
  account.set('');
  devices.set(holding, Object.entries({ ...localStorage }));
  localStorage.clear();
  for (const [k, v] of devices.get(name) ?? []) localStorage.setItem(k, v);
  holding = name;
  account.set(A);
  refreshKitchenProfile();
  refreshKeepers();
  stop = startCookingSync(window);
  page = [
    new WhatCheffyRemembers({ target: document.body }),
    new CookingSyncSettings({ target: document.body })
  ];
  if (settle) await idle();
}
const idle = async () => {
  await vi.waitFor(() => expect(get(cookingSync).busy).toBe(false));
  await new Promise((r) => setTimeout(r, 0));
};
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const part = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (b) => (b.querySelector('strong') ?? b).textContent!.trim() === name
  );
const heading = () => document.querySelector('#sync-title')!.textContent!.trim();
/** In the order they're read. */
const inOrder = (...what: string[]) => {
  const at = what.map((w) => part('cooking-sync')!.textContent!.replace(/\s+/g, ' ').indexOf(w));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((x, y) => x - y));
};
async function tap(name: string) {
  const found = button(name);
  if (!found) throw new Error(`No "${name}" in: ${text()}`);
  found.click();
  await new Promise((r) => setTimeout(r, 0));
}
async function turnOn() {
  await tap('Set up sync');
  await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
  await tap('Turn on sync');
  await vi.waitFor(() => expect(part('sync-preview')).toBeNull());
  await idle();
}
const has = () => ({
  servings: get(savedKitchenProfile).householdServings,
  favorites: get(keepers).map((k) => k.a)
});
const save = (a: string) => saveKeeper(A, { a, hash: '1'.repeat(64) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  later();
  [onRelays, sent, reachable, holding] = [[], [], true, 'none'];
  devices.clear();
  localStorage.clear();
  for (const flag of [kitchenProfileFlag, cookingSyncFlag, keepersFlag, usualSwapsFlag]) {
    flag.set(true);
  }
  cheffyAutoMemoryFlag.set(true);
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => ({ now: clock }) }));
  vi.mocked(readOwnRecords).mockImplementation(async () => {
    const event = reachable ? newest() : undefined;
    return {
      events: event ? [new NDKEvent(undefined, structuredClone(event))] : [],
      complete: reachable,
      enough: reachable,
      silent: [],
      deletedAt: new Map()
    };
  });
  vi.mocked(encrypt).mockImplementation(async (_pk: string, plain: string) => ({
    ciphertext: nip44.v2.encrypt(plain, key),
    method: 'nip44'
  }));
  vi.mocked(decrypt).mockImplementation(async (_pk: string, locked: string) =>
    nip44.v2.decrypt(locked, key)
  );
  signer.sign.mockImplementation(async (event: Event) => finalizeEvent({ ...event }, alice).sig);
  vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(async function (this: NDKEvent) {
    const event = this.rawEvent() as Event;
    sent.push(event);
    if (!reachable) throw new Error('Not enough relays received the event');
    onRelays.push(event);
    return new Set() as never;
  });
});
afterEach(() => {
  leave();
  account.set('');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('turning it on', () => {
  it('test 22: opening the page and looking sends nothing', async () => {
    await openOn('one');
    save(SOUP);
    expect(readOwnRecords).not.toHaveBeenCalled();
    expect(text()).toContain('Relays can see that this account has cooking preferences');
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-adds-there')!.textContent).toContain('soup'));
    await tap('Cancel');
    expect([part('sync-preview'), get(cookingSync).mode, sent]).toEqual([null, 'never', []]);
  });

  it('test 1: the second device sees both directions, picks a value and leaves one out', async () => {
    await openOn('one');
    saveKitchenProfileField('householdServings', 4);
    save(SOUP);
    await turnOn();
    expect(text()).toContain('On. Synced with your other devices.');
    expect(get(cookingSyncOn)).toBe(true);
    later();
    await openOn('two');
    saveKitchenProfileField('householdServings', 2);
    save(STEW);
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    expect(part('sync-adds-here')!.textContent).toContain('soup');
    expect(part('sync-adds-there')!.textContent).toContain('stew');
    expect(part('sync-differ-householdServings')!.textContent).toMatch(/4 servings.*2 servings/s);
    part('sync-adds-there')!.querySelector('input')!.click();
    part('sync-differ-householdServings')!
      .querySelector<HTMLInputElement>('input[value=device]')!
      .click();
    await tap('Turn on sync');
    await vi.waitFor(() => expect(part('sync-preview')).toBeNull());
    await idle();
    expect(has()).toEqual({ servings: 2, favorites: [SOUP] });
    later();
    await openOn('one');
    expect(has()).toEqual({ servings: 2, favorites: [SOUP] });
  });

  it('asks again when something changed while the cook was looking', async () => {
    await openOn('one');
    save(SOUP);
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    save(STEW);
    await tap('Turn on sync');
    await vi.waitFor(() => expect(text()).toContain('Something changed since'));
    expect([sent, get(cookingSync).mode]).toEqual([[], 'never']);
    expect(part('sync-adds-there')!.textContent).toContain('stew');
    await tap('Turn on sync');
    await vi.waitFor(() => expect(part('sync-preview')).toBeNull());
    await idle();
    expect(text()).toContain('On. Synced with your other devices.');
    expect(text()).not.toContain('Something changed since');
  });
});

describe('after a change', () => {
  it('saves it a moment later, and what a sync wrote here is not a change', async () => {
    await openOn('one');
    await turnOn();
    const [before, timeouts] = [sent.length, vi.spyOn(globalThis, 'setTimeout')];
    const due = () => timeouts.mock.calls.filter((call: unknown[]) => call[1] === 4000);
    later();
    save(SOUP);
    expect([sent.length, due().length]).toEqual([before, 1]);
    due()[0][0]();
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    await idle();
    expect(Object.keys(inRecord().favorites)).toEqual([SOUP]);
    // Taken in on the other device: nothing to save there.
    later();
    await openOn('two');
    await turnOn();
    later();
    await openOn('one');
    saveKitchenProfileField('householdServings', 6);
    due().at(-1)![0]();
    await vi.waitFor(() => expect(inRecord().fields.householdServings.value).toBe(6));
    later();
    timeouts.mockClear();
    const count = sent.length;
    await openOn('two');
    expect(has()).toEqual({ servings: 6, favorites: [SOUP] });
    expect([due().length, sent.length]).toEqual([0, count]);
  });

  it('test 10: says so when relays cannot be reached, keeps the change, and tries again', async () => {
    await openOn('one');
    await turnOn();
    reachable = false;
    save(SOUP);
    await openOn('one');
    expect(text()).toContain('Couldn’t reach enough relays');
    expect(has().favorites).toEqual([SOUP]);
    reachable = true;
    later();
    await tap('Try again');
    await idle();
    expect(text()).toContain('On. Synced with your other devices.');
    expect(Object.keys(inRecord().favorites)).toEqual([SOUP]);
  });

  it('an older Undo does not undo what another device saved since', async () => {
    await openOn('one');
    await turnOn();
    await openOn('two');
    await turnOn();
    later();
    saveKitchenProfileField('householdServings', 6, 'cheffy');
    await openOn('two');
    await openOn('one', { settle: false });
    const change = rememberFromCheffyMessage('I usually cook for four', A);
    expect(change).not.toBeNull();
    expect(canUndoAutoMemory(change)).toBe(true);
    // The same value again, but saved on the other device.
    later(100);
    await idle();
    await openOn('two');
    saveKitchenProfileField('householdServings', 5);
    await openOn('two');
    later();
    await openOn('one');
    expect(has().servings).toBe(5);
    expect(canUndoAutoMemory(change)).toBe(false);
  });
});

it('a login that was locked syncs by itself once it is unlocked', async () => {
  const setNdk = (ndk as unknown as Writable<unknown>).set;
  await openOn('one');
  save(SOUP);
  await turnOn();
  setNdk({});
  await openOn('one');
  expect(get(cookingSync).result?.problem).toBe('account');
  await vi.waitFor(() => expect(signIn.tell.size).toBe(1));
  setNdk({ signer });
  for (const tell of signIn.tell) tell({ isAuthenticated: true, publicKey: A });
  await idle();
  expect(get(cookingSync).result).toMatchObject({ synced: true });
  // Only for that: other news about the login doesn't sync again.
  const reads = vi.mocked(readOwnRecords).mock.calls.length;
  for (const tell of signIn.tell) tell({ isAuthenticated: true, publicKey: A });
  await idle();
  expect(vi.mocked(readOwnRecords).mock.calls.length).toBe(reads);
  leave();
  expect(signIn.tell.size).toBe(0);
});

describe('turning it off', () => {
  beforeEach(async () => {
    await openOn('one');
    save(SOUP);
    await turnOn();
    later();
    await openOn('two');
    await turnOn();
    later();
  });

  it('on this device: nothing is sent, and everything stays', async () => {
    const before = sent.length;
    await tap('Turn off sync');
    await tap('On this device');
    await idle();
    expect([get(cookingSync).mode, get(cookingSyncOn), sent.length]).toEqual([
      'off',
      false,
      before
    ]);
    expect([has().favorites, Object.keys(inRecord().favorites)]).toEqual([[SOUP], [SOUP]]);
  });

  it('on all devices: the copy is emptied, and each keeps what it has', async () => {
    await tap('Turn off sync');
    await tap('On all my devices');
    await vi.waitFor(() => expect(part('sync-emptied')).not.toBeNull());
    expect(inRecord()).toMatchObject({ favorites: {}, fields: {} });
    later();
    await openOn('one');
    expect(get(cookingSync).mode).toBe('stopped');
    expect(part('sync-stopped')).not.toBeNull();
    expect(has().favorites).toEqual([SOUP]);
  });

  it('does not say relays were asked to delete it before they were', async () => {
    reachable = false;
    await tap('Turn off sync');
    await tap('On all my devices');
    await idle();
    expect(part('sync-emptied')).toBeNull();
    expect(part('sync-ids-waiting')).not.toBeNull();
  });
});

describe('Forget everything', () => {
  /** What the button clears here that doesn't sync (design, section 9A). */
  const fill = () => {
    saveKitchenProfileField('dietaryGoal', { id: 'keto', maxCarbsPerServing: 12 });
    setCheffyUsesProfile(true);
    setCheffySharesDietaryGoal(true);
    expect(saveUsualSwap({ from: 'butter', to: 'olive oil' })).toBeNull();
    setAutoMemory(false);
    recordDeliberateDinnerPick({ weekId: '2027-W02', day: 'monday', slot: 'dinner', minutes: 30 });
  };
  beforeEach(async () => {
    await openOn('one');
    saveKitchenProfileField('householdServings', 4);
    await turnOn();
    later();
    await openOn('two');
    fill();
    await turnOn();
    expect(get(cheffySharesDietaryGoal)).toBe(true);
    expect(get(savedKitchenProfile).swaps).toHaveLength(1);
    later();
  });

  it('test 23: the other device loses its goal, sharing, swaps and picks too', async () => {
    await openOn('one');
    await tap('Forget everything');
    await tap('Yes, forget everything');
    await idle();
    expect(text()).toContain('We’ve asked relays to delete the old copy.');
    later();
    await openOn('two');
    expect(get(savedKitchenProfile)).toEqual({});
    expect(get(cheffySharesDietaryGoal)).toBe(false);
    expect(get(kitchenSignals).picks).toEqual([]);
    // These stay, as with the button.
    expect([get(autoMemorySetting), get(cheffyUsesProfile)]).toEqual([false, true]);
    expect(get(cookingSync).mode).toBe('on');
  });

  it('test 24: a device where the cook turned sync off keeps everything', async () => {
    await tap('Turn off sync');
    await tap('On this device');
    await openOn('one');
    await tap('Forget everything');
    await tap('Yes, forget everything');
    await idle();
    later();
    await openOn('two');
    expect(get(savedKitchenProfile)).toMatchObject({
      householdServings: 4,
      dietaryGoal: { id: 'keto' },
      swaps: [{ from: 'butter' }]
    });
    expect(get(cheffySharesDietaryGoal)).toBe(true);
  });

  it('test 25: always asks, without Keepers too, and Cancel changes nothing', async () => {
    await openOn('one');
    const before = sent.length;
    expect(get(keepers)).toEqual([]);
    await tap('Forget everything');
    expect(text()).toContain('every other device that has synced');
    expect(button('On this device')).toBeUndefined();
    await tap('Cancel');
    await idle();
    expect([has().servings, sent.length]).toEqual([4, before]);
  });

  it('test 26: with sync off, "On this device" sends nothing', async () => {
    await tap('Turn off sync');
    await tap('On this device');
    const [before, copy] = [sent.length, newest().id];
    await tap('Forget everything');
    await tap('On this device');
    await idle();
    later();
    await openOn('two');
    expect(get(savedKitchenProfile)).toEqual({});
    expect([sent.length, newest().id]).toEqual([before, copy]);
    // For a computer that's given away: nothing of it is left to read here.
    expect(localStorage.getItem(`zc.cookingSync.v1:${A}`)).not.toMatch(/household/);
    await openOn('one');
    expect([has().servings, inRecord().fields.householdServings.value]).toEqual([4, 4]);
  });

  it('test 27: with sync off, "On all my devices" clears the others', async () => {
    await tap('Turn off sync');
    await tap('On this device');
    await tap('Forget everything');
    await tap('On all my devices');
    await idle();
    expect(get(savedKitchenProfile)).toEqual({});
    later();
    await openOn('one');
    expect(get(savedKitchenProfile)).toEqual({});
  });

  it('"on this device" is refused when sync is on again by then', () => {
    expect(forgetEverywhere('device')).toBe(false);
    expect(has().servings).toBe(4);
  });

  it('clears a device that was stopped from another one, and the question says so', async () => {
    await tap('Turn off sync');
    await tap('On all my devices');
    await idle();
    later();
    await openOn('one');
    expect([get(cookingSync).mode, has().servings]).toEqual(['stopped', 4]);
    later();
    await openOn('two');
    await turnOn();
    await tap('Forget everything');
    expect(part('forget-confirm-synced')!.textContent!.replace(/\s+/g, ' ')).toMatch(
      /every other device that has synced.*Only a device where you turned sync off with “On this device”/
    );
    await tap('Yes, forget everything');
    await idle();
    expect(text()).toContain('unless you turned sync off there with “On this device”');
    later();
    await openOn('one');
    expect(get(savedKitchenProfile)).toEqual({});
  });

  it('what it says afterwards is gone when another account signs in', async () => {
    await tap('Forget everything');
    await tap('Yes, forget everything');
    await idle();
    expect(text()).toContain('Cheffy forgot everything on this device');
    account.set(B);
    await new Promise((r) => setTimeout(r, 0));
    expect(text()).not.toContain('Cheffy forgot everything on this device');
  });

  describe('afterwards, the result is where the question was and the heading has the focus', () => {
    const settled = () => new Promise((r) => setTimeout(r, 0));
    const expectResult = (look: 'done' | 'warns', says: string) => {
      const result = part('forget-result')!;
      expect(result.textContent).toContain(says);
      expect(['done', 'warns'].filter((c) => result.classList.contains(c))).toEqual([look]);
      expect(result.querySelector('svg')).not.toBeNull();
      expect(result.querySelector('[role="status"]')).not.toBeNull();
      expect(document.activeElement?.id).toBe('wcr-title');
      const forget = button('Forget everything');
      if (forget) {
        const order = result.compareDocumentPosition(forget);
        expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    };
    const press = async (name: string) => {
      button(name)!.focus();
      await tap(name);
    };
    const neverSynced = async () => {
      cookingSyncFlag.set(false);
      await openOn('three');
      saveKitchenProfileField('householdServings', 4);
      await settled();
    };

    it('sync on', async () => {
      await press('Forget everything');
      await press('Yes, forget everything');
      expectResult('done', 'Every other device that has synced will clear');
    });

    for (const [where, says] of [
      ['On this device', 'Your synced copy stays.'],
      ['On all my devices', 'Every other device that has synced will clear']
    ] as const) {
      it(`sync off: ${where}`, async () => {
        await tap('Turn off sync');
        await tap('On this device');
        await press('Forget everything');
        await press(where);
        expectResult('done', says);
      });
    }

    it('only Keepers are mentioned', async () => {
      await neverSynced();
      save(SOUP);
      await settled();
      await press('Forget everything');
      expect(part('forget-confirm')).not.toBeNull();
      await press('Yes, forget everything');
      expectResult('done', 'including your Keepers.');
    });

    it('nothing is asked', async () => {
      await neverSynced();
      await press('Forget everything');
      expectResult('done', 'Cheffy forgot everything it remembered on this device.');
    });

    it('it failed', async () => {
      await neverSynced();
      const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('full');
      });
      const gone = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
        throw new Error('blocked');
      });
      try {
        await press('Forget everything');
        expectResult('warns', "Couldn't update this device.");
      } finally {
        full.mockRestore();
        gone.mockRestore();
      }
    });
  });

  it('with the switch off, it works as it did before sync', async () => {
    cookingSyncFlag.set(false);
    await new Promise((r) => setTimeout(r, 0));
    const before = sent.length;
    await tap('Forget everything');
    expect(part('forget-confirm-synced')).toBeNull();
    expect(get(savedKitchenProfile)).toEqual({});
    expect(sent.length).toBe(before);
  });
});

it('test 21: a question for one account is closed when another signs in', async () => {
  await openOn('one');
  save(SOUP);
  await tap('Set up sync');
  await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
  account.set(B);
  await new Promise((r) => setTimeout(r, 0));
  expect(part('sync-preview')).toBeNull();
  expect([get(cookingSync).pubkey, get(cookingSync).mode, sent]).toEqual([B, 'never', []]);
});

describe('the synced copy makes no sense, on a device where sync is on', () => {
  for (const auto of [true, false]) {
    it(`says what is lost, and leaves automatic memory ${auto ? 'on' : 'off'}`, async () => {
      await openOn('one');
      setAutoMemory(auto);
      save(SOUP);
      await turnOn();
      later();
      const { kind, tags } = newest();
      const content = nip44.v2.encrypt('junk', key);
      onRelays.push(finalizeEvent({ kind, tags, content, created_at: clock }, alice));
      await openOn('one');
      await tap('Replace it');
      expect(text()).toContain('only in the old copy will be lost');
      await tap('Yes, replace it');
      await idle();
      expect(Object.keys(inRecord().favorites)).toEqual([SOUP]);
      expect(inRecord().autoMemory.value).toBe(auto ? 'on' : 'off');
      expect([get(cookingSync).mode, get(autoMemorySetting)]).toEqual(['on', auto]);
      expect(text()).not.toContain('Automatic memory is off');
    });
  }
});

describe('the synced copy makes no sense, on a device where sync is off', () => {
  const other = (content: string) => {
    const { kind, tags } = newest();
    onRelays.push(finalizeEvent({ kind, tags, content, created_at: clock }, alice));
  };
  const nothingChanged = () =>
    expect([sent.length, get(cookingSync).mode, get(autoMemorySetting), has().favorites]).toEqual([
      1,
      'never',
      true,
      [STEW]
    ]);
  let good: string;
  beforeEach(async () => {
    await openOn('one');
    save(SOUP);
    await turnOn();
    good = newest().content;
    later();
    other(nip44.v2.encrypt('junk', key));
    await openOn('two');
    save(STEW);
  });
  const look = async () => {
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-replace')).not.toBeNull());
  };

  it('test 28: says what is lost, replaces it, and turns automatic memory off', async () => {
    await look();
    expect(part('sync-replace')!.textContent).toMatch(
      /another device already syncs.*only in the old copy will be lost.*automatic memory/s
    );
    expect(part('sync-replace-items')!.textContent).toContain('stew');
    await tap('Replace it');
    await vi.waitFor(() => expect(part('sync-replace')).toBeNull());
    await idle();
    expect(Object.keys(inRecord().favorites)).toEqual([STEW]);
    expect([get(cookingSync).mode, get(autoMemorySetting)]).toEqual(['on', false]);
    expect(text()).toContain('Automatic memory is off');
    later();
    await openOn('one');
    expect(get(cookingSync).mode).toBe('stopped');
    expect(has().favorites).toEqual([SOUP]);
  });

  it('test 29: Cancel sends and changes nothing', async () => {
    await look();
    await tap('Cancel');
    await idle();
    expect(part('sync-replace')).toBeNull();
    nothingChanged();
  });

  it('test 30: offers "Try again" when it was not unlocked', async () => {
    vi.mocked(decrypt).mockRejectedValueOnce(new Error('invalid MAC'));
    await tap('Set up sync');
    await vi.waitFor(() => expect(button('Try again')).toBeDefined());
    expect(button('Replace it')).toBeUndefined();
    nothingChanged();
    await tap('Try again');
    await vi.waitFor(() => expect(part('sync-replace')).not.toBeNull());
  });

  it('test 31: a readable version that arrived since is shown instead', async () => {
    await look();
    later();
    other(good);
    await tap('Replace it');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    expect(text()).toContain('Something changed since');
    expect(part('sync-adds-here')!.textContent).toContain('soup');
    nothingChanged();
  });
});

describe('how it looks', () => {
  const many = (n: number, name = 'dish') =>
    Array.from({ length: n }, (_, i) => `30023:${'ab'.repeat(32)}:${name}-${i + 1}`);
  const put = (change: object) => {
    const content = nip44.v2.encrypt(JSON.stringify({ ...inRecord(), ...change }), key);
    const { kind, tags } = newest();
    onRelays.push(finalizeEvent({ kind, tags, content, created_at: clock }, alice));
  };
  const rows = (id: string) => [...part(id)!.querySelectorAll('label')].map((l) => l.textContent);

  it('says "Synced across your devices" only after a sync that fully worked', async () => {
    await openOn('one');
    expect(heading()).toBe('Use these on your other devices?');
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    expect(heading()).toBe('Use these on your other devices?');
    await tap('Turn on sync');
    await vi.waitFor(() => expect(part('sync-preview')).toBeNull());
    expect(heading()).toBe('Synced across your devices');
    expect(document.activeElement!.id).toBe('sync-title');

    await openOn('one', { settle: false });
    expect(heading()).toBe('Sync across your devices');
    await idle();
    expect(heading()).toBe('Synced across your devices');

    reachable = false;
    save(SOUP);
    window.dispatchEvent(new Event('online'));
    // It stays as it was while it checks.
    await new Promise((r) => setTimeout(r, 0));
    await idle();
    expect(heading()).toBe('Sync across your devices');
    let checking = () => {};
    vi.mocked(readOwnRecords).mockImplementationOnce(
      () => new Promise((_, no) => (checking = () => no(new Error('offline'))))
    );
    await tap('Try again');
    expect([get(cookingSync).busy, heading()]).toEqual([true, 'Sync across your devices']);
    await vi.waitFor(() => expect(readOwnRecords).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    checking();
    await idle();

    await tap('Turn off sync');
    expect(document.activeElement!.id).toBe('sync-off-question');
    await tap('On this device');
    expect(heading()).toBe('Use these on your other devices?');
  });

  it('keeps "Synced" while it checks again', async () => {
    await openOn('one');
    await turnOn();
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect([get(cookingSync).busy, heading()]).toEqual([true, 'Synced across your devices']);
    await idle();
  });

  it('puts a problem first, and the other parts of the site point to it', async () => {
    await openOn('one');
    vi.mocked(readOwnRecords).mockRejectedValueOnce(new Error('offline'));
    await tap('Set up sync');
    await vi.waitFor(() => expect(button('Try again')).toBeDefined());
    inOrder('Couldn’t reach enough relays', 'Try again', 'Off. If you turn it on');
    expect(document.activeElement).toBe(button('Try again'));
    expect(part('memory-sync-problem')).toBeNull();
    await tap('Try again');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    await tap('Cancel');
    expect(document.activeElement).toBe(button('Set up sync'));
    await turnOn();
    expect([part('memory-sync-problem'), get(cookingSyncProblem)]).toEqual([null, false]);
    reachable = false;
    await openOn('one');
    expect(get(cookingSyncProblem)).toBe(true);
    expect(text()).toMatch(/Sync needs your attention\. Kept for this account and synced/);
    expect(part('memory-sync-problem')!.querySelector('a')!.getAttribute('href')).toBe(
      '#cooking-sync'
    );
    expect(part('cooking-sync')!.id).toBe('cooking-sync');
    reachable = true;
    await tap('Try again');
    await idle();
    expect(get(cookingSyncProblem)).toBe(false);
  });

  it('shows five of a long list, then all of it', async () => {
    await openOn('one');
    for (const a of many(7)) save(a);
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    expect(part('sync-adds-there')!.textContent).toContain('Will be added to your synced copy (7)');
    expect(rows('sync-adds-there')).toHaveLength(5);
    await tap('Show all 7');
    expect(rows('sync-adds-there')).toHaveLength(7);
    expect(button('Show all 7')).toBeUndefined();
    const boxes = part('sync-adds-there')!.querySelectorAll('input');
    expect(document.activeElement).toBe(boxes[5]);
    boxes[6].click();
    await tap('Turn on sync');
    await vi.waitFor(() => expect(part('sync-preview')).toBeNull());
    await idle();
    expect(Object.keys(inRecord().favorites)).toHaveLength(6);
  });

  it('does not say "Synced across your devices" while Keepers are left out', async () => {
    await openOn('one');
    for (const a of many(230, 'a-dish-with-a-rather-long-name')) save(a);
    await turnOn();
    expect(part('sync-left-out')!.textContent).toContain('Your synced copy is full');
    expect(get(cookingSync).result).toMatchObject({ synced: true });
    expect(heading()).toBe('Sync across your devices');
  });

  it('shows five things to add without a button', async () => {
    await openOn('one');
    for (const a of many(5)) save(a);
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    expect(rows('sync-adds-there')).toHaveLength(5);
    expect(text()).not.toContain('Show all');
  });

  it('always shows every Keeper that "remove the rest" could delete', async () => {
    await openOn('one');
    for (const a of many(12)) save(a);
    await turnOn();
    later();
    put({ favorites: {}, markersSince: clock });
    await openOn('one');
    expect(rows('sync-ask')).toHaveLength(12);
    expect(text()).not.toContain('Show all');
    expect(part('sync-ask')!.querySelector('[class*=overflow], [class*=max-h]')).toBeNull();
    expect(part('sync-ask')!.classList).toContain('pref-danger');
    expect(button('Keep the ticked ones, remove the rest')!.classList).toContain('deletes');
    expect(heading()).toBe('Sync across your devices');
    const last = [...part('sync-ask')!.querySelectorAll('label')].at(-1)!;
    const kept = last.textContent!.trim();
    last.querySelector('input')!.click();
    later();
    await tap('Keep the ticked ones, remove the rest');
    await idle();
    expect(has().favorites).toEqual([many(12).find((a) => a.endsWith(`:${kept}`))]);
    expect(heading()).toBe('Synced across your devices');
  });

  it('after a forget elsewhere, turning it on is in the red panel', async () => {
    await openOn('one');
    save(STEW);
    await turnOn();
    later();
    await openOn('two');
    await turnOn();
    later();
    await tap('Turn off sync');
    await tap('On all my devices');
    await idle();
    later();
    await openOn('one');
    expect(get(cookingSync).mode).toBe('stopped');
    later();
    await openOn('two');
    await tap('Forget everything');
    await tap('On all my devices');
    await idle();
    later();
    // It opens offline, or it would be cleared by itself.
    reachable = false;
    await openOn('one');
    reachable = true;
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    const panel = part('sync-forgotten')!.closest('.pref-danger')!;
    expect(panel.contains(button('Turn on sync')!)).toBe(true);
    expect(button('Turn on sync')!.className).toMatch(/deletes/);
    expect(button('Turn on sync')!.className).not.toMatch(/main/);
  });

  it('a normal start is not red, and says right above the buttons what unticking does', async () => {
    await openOn('one');
    save(SOUP);
    await tap('Set up sync');
    await vi.waitFor(() => expect(part('sync-preview')).not.toBeNull());
    expect(document.querySelector('.pref-danger')).toBeNull();
    expect(button('Turn on sync')!.className).toMatch(/main/);
    expect(part('sync-untick')!.nextElementSibling!.contains(button('Turn on sync')!)).toBe(true);
  });

  it('asks in a red panel before it deletes Keepers, also with the switch off', async () => {
    cookingSyncFlag.set(false);
    await openOn('one');
    save(SOUP);
    await new Promise((r) => setTimeout(r, 0));
    await tap('Forget everything');
    expect(part('forget-confirm')!.classList).toContain('pref-danger');
    expect(button('Yes, forget everything')!.classList).toContain('deletes');
    expect(document.activeElement).toBe(button('Cancel'));
    await tap('Cancel');
    expect(document.activeElement).toBe(button('Forget everything'));
  });
});
