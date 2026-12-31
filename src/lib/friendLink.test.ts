import { afterEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import { friendIn, friendLinkFor, pubkeyOfName } from './friendLink';

const PK = 'ab'.repeat(32);
const NPUB = nip19.npubEncode(PK);

describe('friend links', () => {
  it('uses the name when there is one, else the npub, always on the live site', () => {
    expect(friendLinkFor(PK, 'daniel')).toBe('https://zap.cooking/with/daniel');
    expect(friendLinkFor(PK, '')).toBe(`https://zap.cooking/with/${NPUB}`);
  });

  it('reads names, npubs and nprofiles, in any capitals and with a trailing slash', () => {
    for (const who of ['daniel', 'Daniel', 'daniel/', ' DANIEL ']) {
      expect(friendIn(who)).toEqual({ name: 'daniel' });
    }
    for (const who of [NPUB, NPUB.toUpperCase(), `${NPUB}/`]) expect(friendIn(who)).toEqual({ pubkey: PK });
    expect(friendIn(nip19.nprofileEncode({ pubkey: PK }))).toEqual({ pubkey: PK });
  });

  it('takes no relays from a link', () => {
    const relays = ['wss://10.0.0.1:8443', ...Array.from({ length: 145 }, (_, i) => `wss://r${i}.example`)];
    expect(friendIn(nip19.nprofileEncode({ pubkey: PK, relays }))).toEqual({ pubkey: PK });
  });

  it('refuses the rest', () => {
    const note = nip19.noteEncode(PK);
    for (const who of ['', ' ', 'two words', '<b>', 'a/b', 'é', 'x'.repeat(31), 'npub1abc', NPUB.slice(0, -1), note, PK]) {
      expect(friendIn(who)).toBeNull();
    }
  });
});

describe('looking a name up', () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (body: unknown, status = 200) =>
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status }));

  it('tells "nobody has it" from "it can\'t be checked"', async () => {
    answer({ names: { daniel: PK } });
    expect(await pubkeyOfName('daniel')).toBe(PK);
    answer({ names: {} });
    expect(await pubkeyOfName('daniel')).toBeNull();
    answer({ names: { daniel: 'not a key' } });
    expect(await pubkeyOfName('daniel')).toBeNull();
    answer({ error: 'down' }, 503);
    await expect(pubkeyOfName('daniel')).rejects.toThrow('status 503');
  });
});
