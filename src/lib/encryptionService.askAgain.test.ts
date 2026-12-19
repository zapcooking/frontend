/**
 * Asking a signer again after the cook declined. Two things stop the app from
 * asking: each declined record is remembered, and two declines in a row stop
 * all asking. Only a tap on Try again gets past them, for what it's about.
 */
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({ signer: {} }), ndkReady: Promise.resolve() };
});
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: 'nip07' }) })
}));
vi.mock('$lib/nip46Rpc', () => ({}));

import { askAgain } from './askAgain';
import { clearDecryptCache, decrypt, type DecryptOptions } from './encryptionService';

const ME = 'a'.repeat(64);
let asked: string[] = [];
let declines = new Set<string>();

beforeEach(() => {
  asked = [];
  declines = new Set();
  clearDecryptCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('window', {
    nostr: {
      nip44: {
        decrypt: async (_: string, text: string) => {
          asked.push(text);
          if (declines.has(text)) throw new Error('User rejected the request');
          return `plain ${text}`;
        }
      }
    }
  });
});

const load = (text: string, options?: DecryptOptions) =>
  decrypt(ME, text, 'nip44', options).catch(() => 'locked');
/** What the signer was asked for while doing this. */
async function asks(run: () => Promise<unknown>): Promise<string[]> {
  const before = asked.length;
  await run();
  return asked.slice(before);
}

it('one decline: only Try again asks again', async () => {
  declines.add('list');
  expect(await asks(() => load('list'))).toEqual(['list']);
  expect(await asks(() => load('list'))).toEqual([]);

  declines.clear();
  expect(await asks(() => load('list'))).toEqual([]);
  expect(await load('list', { again: askAgain() })).toBe('plain list');
  // Unlocked now, so a background load has it too.
  expect(await asks(async () => expect(await load('list')).toBe('plain list'))).toEqual([]);
});

it('two in a row: Try again still works, and everything else stays stopped', async () => {
  declines.add('list').add('plan');
  await load('list');
  await load('plan');
  expect(await asks(() => load('message'))).toEqual([]);

  declines.clear();
  expect(await load('list', { again: askAgain() })).toBe('plain list');
  expect(await asks(() => load('message'))).toEqual([]);
  expect(await asks(() => load('plan'))).toEqual([]);
  expect(await load('plan', { again: askAgain() })).toBe('plain plan');
});

it('a decline, then an approval: nothing is stopped', async () => {
  declines.add('list');
  await load('list');
  declines.clear();
  await load('list', { again: askAgain() });
  declines.add('wallet');
  await load('wallet');
  // One decline since the approval, so messages are still asked for.
  expect(await asks(() => load('message'))).toEqual(['message']);
});

it('declining again: one tap asks once, and the next tap asks again', async () => {
  declines.add('list');
  await load('list');
  const again = askAgain();
  expect(await asks(() => load('list', { again }))).toEqual(['list']);
  expect(await asks(() => load('list', { again }))).toEqual([]);
  expect(await asks(() => load('list', { again: askAgain() }))).toEqual(['list']);
});

it('one tap stops at the first new decline', async () => {
  for (const id of ['a', 'b', 'c']) declines.add(id);
  for (const id of ['a', 'b', 'c']) await load(id);
  declines.delete('a');
  const again = askAgain();
  const tap = () => Promise.all(['a', 'b', 'c'].map((id) => load(id, { again })));
  expect(await asks(tap)).toEqual(['a', 'b']);
});

it('one tap asks once even when the signer fails some other way', async () => {
  vi.stubGlobal('window', {
    nostr: {
      nip44: {
        decrypt: async (_: string, text: string) => {
          asked.push(text);
          throw new Error('timed out');
        }
      }
    }
  });
  const again = askAgain();
  expect(await asks(() => load('list', { again }))).toEqual(['list']);
  expect(await asks(() => load('list', { again }))).toEqual([]);
});

it('records loaded alongside keep the usual limits, and stop when the tap does', async () => {
  declines.add('list');
  await load('list');
  let again = askAgain();
  expect(await asks(() => load('list', { alongside: again }))).toEqual([]);
  expect(await asks(() => load('never asked', { alongside: again }))).toEqual(['never asked']);

  again = askAgain();
  await load('list', { again });
  expect(await asks(() => load('also never asked', { alongside: again }))).toEqual([]);
  expect(await load('never asked', { alongside: again })).toBe('plain never asked');
});

it('a decline since the tap, anywhere in the app, ends it', async () => {
  declines.add('message');
  const again = askAgain();
  await load('message');
  expect(await asks(() => load('list', { again }))).toEqual([]);
});
