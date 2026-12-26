/** The daily reminder check, as the scheduler sees it: any failure reaches the admins. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPublicKey, nip04 } from 'nostr-tools';
import { failureText, runMembershipCheck } from './membershipCheck';

const secret = (n: number) => Uint8Array.from({ length: 32 }, () => n);
const ADMINS = [1, 2].map((n) => getPublicKey(secret(n)));
const KEY = 'ab'.repeat(32);

let published: { pubkey: string; content: string; tags: string[][] }[];
const publish = vi.fn(async (event: (typeof published)[number]) => {
  published.push(event);
  return 1;
});
const run = (over: object = {}) =>
  runMembershipCheck({
    secret: 's3cret\n',
    senderKey: '7'.repeat(64),
    recipientPubkeys: ADMINS,
    publish,
    timeoutMs: 40,
    ...over
  });
const answers = (body: string, status = 200) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status }))
  );
const texts = () =>
  published.map((e) => {
    const n = ADMINS.indexOf(e.tags[0][1]) + 1;
    return nip04.decrypt(secret(n), e.pubkey, e.content);
  });

beforeEach(() => {
  published = [];
  publish.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('says nothing when it worked, and sends the password without its line break', async () => {
  answers('{"success":true,"sent":1,"failed":0}');
  expect(await run()).toBe('ok');
  expect(publish).not.toHaveBeenCalled();
  const [url, init] = vi.mocked(fetch).mock.calls[0];
  expect(url).toBe('https://zap.cooking/api/cron/check-expiring-memberships');
  expect(init).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer s3cret' } });
});

for (const [name, body, status, reason] of [
  ['an error status', '{"success":false,"error":"internal"}', 500, 'the website answered 500'],
  ['an error page', '<html>Bad gateway</html>', 502, 'the website answered 502'],
  ['a missing setting', '{"success":false}', 503, 'the website answered 503'],
  ['success: false', '{"success":false}', 200, 'the website said it did not work'],
  ['no success', '{}', 200, 'the website said it did not work'],
  ['not JSON', 'ok', 200, "the website's answer made no sense"],
  ['null', 'null', 200, "the website's answer made no sense"],
  ['one not sent', '{"success":false,"failed":1}', 500, '1 reminder was not sent'],
  ['two not sent', '{"success":false,"failed":2}', 500, '2 reminders were not sent']
] as const) {
  it(`${name}: tells every admin`, async () => {
    answers(body, status);
    expect(await run()).toEqual({ reason, alert: 'sent' });
    expect(texts()).toEqual([failureText(reason), failureText(reason)]);
  });
}

it('no connection, no answer, or one that stalls partway: tells the admins', async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed');
  });
  expect(await run()).toMatchObject({ reason: 'the website could not be reached' });

  const until = (signal: AbortSignal) =>
    new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason))
    );
  vi.stubGlobal('fetch', (_: string, init: { signal: AbortSignal }) => until(init.signal));
  expect(await run()).toMatchObject({ reason: 'the website took too long' });

  vi.stubGlobal('fetch', async (_: string, init: { signal: AbortSignal }) => ({
    status: 200,
    text: () => until(init.signal)
  }));
  expect(await run()).toMatchObject({ reason: 'the website took too long' });
  expect(published).toHaveLength(6);
});

it('without a password it asks nobody and tells the admins', async () => {
  answers('{"success":true}');
  for (const given of [undefined, '', ' \n']) {
    expect(await run({ secret: given })).toMatchObject({
      reason: 'CRON_SECRET is not set on the scheduler'
    });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('never repeats what the website said, which could name a member', async () => {
  answers(JSON.stringify({ success: false, error: KEY, errors: [KEY], failed: 'x' }), 500);
  await run();
  expect(texts().join()).not.toContain(KEY.slice(0, 8));
});

it('says so in the log when no admin could be told', async () => {
  answers('{}', 500);
  expect(await run({ senderKey: undefined })).toMatchObject({ alert: 'no-sender-key' });
  publish.mockRejectedValue(new Error('no relay'));
  expect(await run()).toMatchObject({ alert: 'failed' });
  expect(console.error).toHaveBeenCalledWith('[Reminders] nobody was told:', 'failed');
});
