import { describe, it, expect, vi } from 'vitest';

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({}),
    ndkConnected: writable(false),
    userPublickey: writable('')
  };
});

import {
  isValidRelayHint,
  sanitizeRelayHint,
  firstValidRelayHint,
  lookupRelayHint,
  keepOrLookupRelayHint,
  observedEventRelays,
  replyHintAuthors
} from './relayHints';
import { buildNip22CommentTags, buildNip22CommentReplyTags } from './tagUtils';

const ROOT_ID = '1'.repeat(64);
const NOTE_ID = '2'.repeat(64);
const COMMENT_ID = '3'.repeat(64);
const ROOT_AUTHOR = 'a'.repeat(64);
const AUTHOR = 'b'.repeat(64);
const OTHER = 'c'.repeat(64);
const RELAY_A = 'wss://relay-a.example';
const RELAY_B = 'wss://relay-b.example';

describe('relayHints pure helpers', () => {
  it('accepts plain public wss:// URLs and rejects hostile, insecure, oversized, or pantry URLs', () => {
    expect(isValidRelayHint(RELAY_A)).toBe(true);
    expect(isValidRelayHint('wss://relay.damus.io/')).toBe(true);

    for (const bad of [
      '',
      'http://relay.example.com',
      'https://relay.example.com',
      'ws://relay.example.com',
      'wss://a b',
      'wss://x"<y>',
      'wss://x\\y',
      'javascript:alert(1)',
      'wss://',
      'wss://pantry.zap.cooking',
      'wss://pantry.zap.cooking/',
      'wss://' + 'a'.repeat(250) + '.example',
      42,
      null,
      undefined
    ]) {
      expect(isValidRelayHint(bad), String(bad)).toBe(false);
      expect(sanitizeRelayHint(bad), String(bad)).toBe('');
    }
  });

  it('picks the first valid public wss:// URL from a list', () => {
    expect(
      firstValidRelayHint(['http://no.example', 'wss://pantry.zap.cooking', RELAY_A, RELAY_B])
    ).toBe(RELAY_A);
    expect(firstValidRelayHint(['ws://no.example', null])).toBe('');
  });

  it('ignores inherited Object.prototype properties on hint maps', () => {
    const hints = { [AUTHOR]: RELAY_A };
    expect(lookupRelayHint(hints, AUTHOR)).toBe(RELAY_A);
    expect(lookupRelayHint(hints, 'constructor')).toBe('');
    expect(lookupRelayHint(hints, 'toString')).toBe('');
    expect(lookupRelayHint({ [AUTHOR]: 'javascript:alert(1)' }, AUTHOR)).toBe('');
  });

  it('preserves an existing valid hint and falls back to author hint otherwise', () => {
    const hints = { [ROOT_AUTHOR]: RELAY_B };
    expect(keepOrLookupRelayHint(RELAY_A, ROOT_AUTHOR, hints)).toBe(RELAY_A);
    expect(keepOrLookupRelayHint('', ROOT_AUTHOR, hints)).toBe(RELAY_B);
    expect(keepOrLookupRelayHint('http://evil.example', ROOT_AUTHOR, hints)).toBe(RELAY_B);
  });

  it('extracts observed relays from NDKEvent-shaped objects', () => {
    expect(
      observedEventRelays({
        relay: { url: RELAY_A },
        onRelays: [{ url: RELAY_B }]
      })
    ).toEqual([RELAY_A, RELAY_B]);
  });

  it('collects hint authors from root/parent events and their existing root tags', () => {
    const authors = replyHintAuthors(
      {
        pubkey: AUTHOR,
        tags: [
          ['e', ROOT_ID, '', 'root', ROOT_AUTHOR],
          ['A', `30023:${OTHER}:soup`]
        ]
      },
      { pubkey: AUTHOR, tags: [] }
    );
    expect(authors.sort()).toEqual([ROOT_AUTHOR, AUTHOR, OTHER].sort());
  });
});

describe('buildNip22CommentTags — NIP-10 replies (kind 1)', () => {
  it('populates relay hint and 5th-slot author pubkey on direct root reply', () => {
    const tags = buildNip22CommentTags(
      { kind: 1, id: ROOT_ID, pubkey: ROOT_AUTHOR, tags: [] },
      undefined,
      { [ROOT_AUTHOR]: RELAY_A }
    );
    expect(tags).toEqual([
      ['e', ROOT_ID, RELAY_A, 'root', ROOT_AUTHOR],
      ['p', ROOT_AUTHOR]
    ]);
  });

  it('populates relay hints and 5th-slot author pubkeys on nested (root + parent) reply', () => {
    const tags = buildNip22CommentTags(
      { kind: 1, id: ROOT_ID, pubkey: ROOT_AUTHOR, tags: [] },
      { kind: 1, id: NOTE_ID, pubkey: AUTHOR, tags: [['e', ROOT_ID, '', 'root', ROOT_AUTHOR]] } as never,
      { [ROOT_AUTHOR]: RELAY_A, [AUTHOR]: RELAY_B }
    );
    expect(tags).toEqual([
      ['e', ROOT_ID, RELAY_A, 'root', ROOT_AUTHOR],
      ['e', NOTE_ID, RELAY_B, 'reply', AUTHOR],
      ['p', ROOT_AUTHOR],
      ['p', AUTHOR]
    ]);
  });

  it('preserves a valid wss:// relay hint carried by the parent’s root tag', () => {
    const tags = buildNip22CommentTags(
      { kind: 1, id: ROOT_ID, pubkey: ROOT_AUTHOR, tags: [] },
      { id: NOTE_ID, pubkey: AUTHOR, tags: [['e', ROOT_ID, RELAY_A, 'root', ROOT_AUTHOR]] },
      { [ROOT_AUTHOR]: RELAY_B, [AUTHOR]: RELAY_B }
    );
    expect(tags.filter((t) => t[0] === 'e')).toEqual([
      ['e', ROOT_ID, RELAY_A, 'root', ROOT_AUTHOR],
      ['e', NOTE_ID, RELAY_B, 'reply', AUTHOR]
    ]);
  });

  it('preserves the original thread root when replying directly to a reply note (single-arg feed reply)', () => {
    const tags = buildNip22CommentTags(
      {
        kind: 1,
        id: NOTE_ID,
        pubkey: AUTHOR,
        tags: [['e', ROOT_ID, RELAY_A, 'root', ROOT_AUTHOR]]
      },
      undefined,
      { [AUTHOR]: RELAY_B }
    );
    expect(tags).toEqual([
      ['e', ROOT_ID, RELAY_A, 'root', ROOT_AUTHOR],
      ['e', NOTE_ID, RELAY_B, 'reply', AUTHOR],
      ['p', ROOT_AUTHOR],
      ['p', AUTHOR]
    ]);
  });

  it('omits the 5th slot on root when the parent’s root tag has no valid author pubkey', () => {
    const tags = buildNip22CommentTags(
      {
        kind: 1,
        id: NOTE_ID,
        pubkey: AUTHOR,
        tags: [['e', ROOT_ID, RELAY_A, 'root']]
      },
      undefined,
      { [AUTHOR]: RELAY_B }
    );
    expect(tags).toEqual([
      ['e', ROOT_ID, RELAY_A, 'root'],
      ['e', NOTE_ID, RELAY_B, 'reply', AUTHOR],
      ['p', AUTHOR]
    ]);
  });

  it('strips hostile relay hints from parent tags and hint maps', () => {
    for (const bad of [
      'http://relay.example.com',
      'ws://relay.example.com',
      'wss://a b',
      'wss://x"<y>',
      'javascript:alert(1)',
      'wss://pantry.zap.cooking'
    ]) {
      const tags = buildNip22CommentTags(
        {
          kind: 1,
          id: NOTE_ID,
          pubkey: AUTHOR,
          tags: [['e', ROOT_ID, bad, 'root', ROOT_AUTHOR]]
        },
        undefined,
        { [ROOT_AUTHOR]: bad, [AUTHOR]: bad }
      );
      expect(tags.filter((t) => t[0] === 'e'), bad).toEqual([
        ['e', ROOT_ID, '', 'root', ROOT_AUTHOR],
        ['e', NOTE_ID, '', 'reply', AUTHOR]
      ]);
    }
  });

  it('preserves an unloaded thread root when event fallback itself carries an ancestor root tag', () => {
    const tags = buildNip22CommentTags(
      {
        kind: 1,
        id: NOTE_ID,
        pubkey: AUTHOR,
        tags: [['e', ROOT_ID, RELAY_A, 'root', ROOT_AUTHOR]]
      },
      { id: COMMENT_ID, pubkey: OTHER, tags: [['e', ROOT_ID, RELAY_A, 'root', ROOT_AUTHOR]] },
      { [OTHER]: RELAY_B }
    );
    expect(tags.filter((t) => t[0] === 'e')).toEqual([
      ['e', ROOT_ID, RELAY_A, 'root', ROOT_AUTHOR],
      ['e', COMMENT_ID, RELAY_B, 'reply', OTHER]
    ]);
    expect(tags.filter((t) => t[0] === 'p')).toEqual([
      ['p', ROOT_AUTHOR],
      ['p', AUTHOR],
      ['p', OTHER]
    ]);
  });
});

describe('buildNip22CommentTags — NIP-22 addressable comments (kind 1111)', () => {
  const recipe = {
    kind: 30023,
    id: ROOT_ID,
    pubkey: ROOT_AUTHOR,
    tags: [['d', 'ramen']]
  };

  it('populates author write relay hint on top-level recipe comments', () => {
    const tags = buildNip22CommentTags(recipe, undefined, { [ROOT_AUTHOR]: RELAY_A });
    expect(tags).toEqual([
      ['A', `30023:${ROOT_AUTHOR}:ramen`, RELAY_A],
      ['K', '30023'],
      ['P', ROOT_AUTHOR, RELAY_A],
      ['a', `30023:${ROOT_AUTHOR}:ramen`, RELAY_A],
      ['k', '30023'],
      ['p', ROOT_AUTHOR, RELAY_A],
      ['e', ROOT_ID, RELAY_A, ROOT_AUTHOR]
    ]);
  });

  it('preserves parent uppercase root hints and applies parent author hint to lowercase e/p', () => {
    const parentComment = {
      id: COMMENT_ID,
      pubkey: AUTHOR,
      tags: [
        ['A', `30023:${ROOT_AUTHOR}:ramen`, RELAY_A],
        ['K', '30023'],
        ['P', ROOT_AUTHOR, RELAY_A]
      ]
    };
    const tags = buildNip22CommentTags(recipe, parentComment, { [AUTHOR]: RELAY_B });
    expect(tags).toEqual([
      ['A', `30023:${ROOT_AUTHOR}:ramen`, RELAY_A],
      ['K', '30023'],
      ['P', ROOT_AUTHOR, RELAY_A],
      ['e', COMMENT_ID, RELAY_B, AUTHOR],
      ['k', '1111'],
      ['p', AUTHOR, RELAY_B]
    ]);
  });
});

describe('buildNip22CommentReplyTags — hint backfill and preservation', () => {
  it('backfills empty E/A root hints from hints map while keeping valid existing hints and I URLs', () => {
    const tags = buildNip22CommentReplyTags(
      {
        id: COMMENT_ID,
        pubkey: AUTHOR,
        kind: 1111,
        tags: [
          ['E', ROOT_ID, '', ROOT_AUTHOR],
          ['K', '1'],
          ['P', ROOT_AUTHOR]
        ]
      },
      '',
      { [ROOT_AUTHOR]: RELAY_A, [AUTHOR]: RELAY_B }
    );
    expect(tags).toEqual([
      ['E', ROOT_ID, RELAY_A, ROOT_AUTHOR],
      ['K', '1'],
      ['P', ROOT_AUTHOR],
      ['e', COMMENT_ID, RELAY_B, AUTHOR],
      ['k', '1111'],
      ['p', AUTHOR]
    ]);
  });

  it('keeps an existing valid root hint and never mangles web I tags', () => {
    const tags = buildNip22CommentReplyTags(
      {
        id: COMMENT_ID,
        pubkey: AUTHOR,
        kind: 1111,
        tags: [
          ['I', 'https://example.com/recipe', 'https://example.com'],
          ['K', 'web']
        ]
      },
      RELAY_B,
      { [AUTHOR]: RELAY_A }
    );
    expect(tags).toEqual([
      ['I', 'https://example.com/recipe', 'https://example.com'],
      ['K', 'web'],
      ['e', COMMENT_ID, RELAY_B, AUTHOR],
      ['k', '1111'],
      ['p', AUTHOR]
    ]);
  });
});
