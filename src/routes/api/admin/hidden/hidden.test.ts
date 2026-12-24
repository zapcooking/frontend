/** Only the two admins can see or change the "hide everywhere" list, checked with real signatures. */
import { beforeEach, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

const keys = vi.hoisted(() => ({ admins: [] as string[] }));
vi.mock('$app/environment', () => ({ browser: false, dev: true, building: false }));
vi.mock('$lib/adminAuth', () => ({ ADMIN_PUBKEYS: keys.admins }));

import { GET, POST } from './+server';

const [main, backup, stranger] = [1, 2, 3].map(() => generateSecretKey());
keys.admins.push(getPublicKey(main), getPublicKey(backup));

const URL_ = 'http://localhost/api/admin/hidden';
function signed(sk: Uint8Array | null, method: 'GET' | 'POST', body?: string, signedBody = body) {
  const headers: Record<string, string> = {};
  if (sk) {
    const tags = [
      ['u', URL_],
      ['method', method]
    ];
    if (signedBody) tags.push(['payload', bytesToHex(sha256(utf8ToBytes(signedBody)))]);
    const created_at = Math.floor(Date.now() / 1000);
    const auth = finalizeEvent({ kind: 27235, created_at, tags, content: '' }, sk);
    headers.authorization = `Nostr ${btoa(JSON.stringify(auth))}`;
  }
  return { request: new Request(URL_, { method, headers, body }), platform: undefined } as never;
}
const target = { type: 'account', value: 'b'.repeat(64) };
const body = (action: string, over = {}) => JSON.stringify({ action, ...target, ...over });
const items = async () => (await (await GET(signed(main, 'GET'))).json()).items;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

it('refuses everyone else, on reading and on every change', async () => {
  for (const sk of [null, stranger]) {
    expect((await GET(signed(sk, 'GET'))).status).toBe(403);
    for (const action of ['hide', 'undo'])
      expect((await POST(signed(sk, 'POST', body(action)))).status).toBe(403);
  }
  // An admin's signature for one change can't carry another.
  const swapped = signed(main, 'POST', body('hide'), body('undo'));
  expect((await POST(swapped)).status).toBe(403);
  expect(await items()).toEqual([]);
});

it('either admin can hide and undo, under the name that signed', async () => {
  const forged = body('hide', { by: 'f'.repeat(64) });
  expect((await POST(signed(main, 'POST', forged))).status).toBe(200);
  expect(await items()).toMatchObject([{ ...target, by: getPublicKey(main) }]);
  expect((await POST(signed(backup, 'POST', body('undo')))).status).toBe(200);
  expect(await items()).toMatchObject([
    { by: getPublicKey(main), undone: { by: getPublicKey(backup) } }
  ]);
});

it('turns down what it cannot use', async () => {
  const cases: [string, number][] = [
    ['not json', 400],
    ['null', 400],
    [body('empty'), 400],
    [body('hide', { value: 'npub' }), 400],
    [body('hide', { value: getPublicKey(backup) }), 400],
    [body('undo', { value: 'c'.repeat(64) }), 404]
  ];
  for (const [text, status] of cases)
    expect([text, (await POST(signed(main, 'POST', text))).status]).toEqual([text, status]);
});
