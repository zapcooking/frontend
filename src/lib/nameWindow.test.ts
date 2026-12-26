import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('./nostr', async () => ({ ndk: (await import('svelte/store')).writable({}) }));
vi.mock('./ownKind0', () => ({ updateOwnKind0: vi.fn() }));
vi.mock('./profileCache', () => ({ profileCacheManager: {} }));

const { checkUsername, validateUsername } = await import('./nip05Service');
const { NAME_NO_MEMBERSHIP, NAME_NOT_SAVED, NAME_TAKEN, nameProblem } =
  await import('./nameWindow');

const answer = vi.fn();
beforeEach(() => {
  vi.stubGlobal('fetch', answer);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('checking a name', () => {
  const cases: [string, () => Promise<Response>, string][] = [
    ['free', async () => Response.json({ available: true }), 'free'],
    ['taken', async () => Response.json({ available: false }), 'taken'],
    // Our server says `available: false` with its errors too.
    ['server error', async () => Response.json({ available: false }, { status: 500 }), 'unknown'],
    ['an answer without the answer', async () => Response.json({}), 'unknown'],
    ['not JSON', async () => new Response('<html>'), 'unknown'],
    ['offline', () => Promise.reject(new TypeError('offline')), 'unknown']
  ];
  it('tells a name that’s taken from one that couldn’t be checked', async () => {
    for (const [what, reply, expected] of cases) {
      answer.mockImplementation(reply);
      expect(await checkUsername('una_cooks'), what).toBe(expected);
    }
  });
});

describe('what the window says', () => {
  it('never says NIP-05 or username, and hides errors it doesn’t know', () => {
    const shown = ['', 'ab', 'a'.repeat(21), 'no spaces', 'admin'].map((name) => {
      const { valid, error } = validateUsername(name);
      expect(valid, name).toBe(false);
      return nameProblem(error);
    });
    // Each has its own message, not the one for a failed save.
    expect(new Set(shown).size).toBe(5);
    expect(shown).not.toContain(NAME_NOT_SAVED);
    for (const text of shown) expect(text).not.toMatch(/nip-?05|username/i);

    expect(nameProblem('Username is not available')).toBe(NAME_TAKEN);
    // The texts claimNip05 answers with, so a change there can't silently lose these.
    for (const known of [
      'Your signer is needed to claim a username. Check your signer and try again.',
      'Could not verify your signature. Please try again.'
    ]) {
      expect(nameProblem(known)).not.toBe(NAME_NOT_SAVED);
      expect(nameProblem(known)).not.toMatch(/signer|signature|username/i);
      expect(readFileSync('src/lib/nip05Service.ts', 'utf8')).toContain(known);
    }
    // The same answer covers a check that failed, so it never says they aren't a member.
    const noMembership = 'Active membership required to claim NIP-05';
    expect(nameProblem(noMembership)).toBe(NAME_NO_MEMBERSHIP);
    expect(readFileSync('src/routes/api/nip05/claim/+server.ts', 'utf8')).toContain(noMembership);
    for (const other of ['Failed to claim NIP-05', 'fetch failed', 'constructor', '', undefined])
      expect(nameProblem(other)).toBe(NAME_NOT_SAVED);
  });
});
