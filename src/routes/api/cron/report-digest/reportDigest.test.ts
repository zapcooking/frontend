/** The daily message: who may ask for it, when it goes out and what it says. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const messages = vi.hoisted(() => ({ sent: [] as { to: string; text: string }[], fail: false }));
vi.mock('$lib/rawPublish', () => ({
  publishEventRaw: vi.fn(async (event: { tags: string[][]; content: string }) => {
    if (messages.fail) throw new Error('no relay took it');
    messages.sent.push({ to: event.tags[0][1], text: event.content });
    return 1;
  })
}));
vi.mock('nostr-tools', async (original: () => Promise<object>) => ({
  ...(await original()),
  nip04: { encrypt: (_key: unknown, _to: string, text: string) => text }
}));

import { ADMIN_PUBKEYS } from '$lib/adminAuth';
import { openReportsMessage } from '$lib/reads/reportMessages.server';
import { POST } from './+server';

let keys: { name: string; metadata: unknown }[];
let env: Record<string, unknown>;
const call = (auth = 'Bearer cron-secret') =>
  POST({
    request: new Request('https://zap.cooking/api/cron/report-digest', {
      method: 'POST',
      headers: auth ? { Authorization: auth } : {}
    }),
    platform: { env }
  } as never) as Promise<Response>;

const add = (n: number, reason: string) =>
  keys.push({
    name: `reads_mod:${reason === 'spam' ? 'log' : 'illegal'}:2027-01-05T12:00:00.000Z:${n}`,
    metadata: {
      kind: 'report',
      eventId: String(n).repeat(64),
      pubkey: 'a'.repeat(64),
      naddr: '',
      reason,
      note: false
    }
  });

beforeEach(() => {
  keys = [];
  messages.sent = [];
  messages.fail = false;
  env = {
    CRON_SECRET: 'cron-secret',
    NOTIFICATION_PRIVATE_KEY: '7'.repeat(64),
    GATED_CONTENT: {
      get: async () => null,
      list: async ({ prefix }: { prefix: string }) => ({
        keys: keys.filter((k) => k.name.startsWith(prefix)),
        list_complete: true
      })
    }
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it('refuses without the right secret, and when none is set', async () => {
  add(1, 'spam');
  for (const auth of ['', 'Bearer ', 'Bearer wrong', 'Bearer cron-secre', 'cron-secret'])
    expect((await call(auth)).status).toBe(401);
  env.CRON_SECRET = ' ';
  expect((await call('Bearer  ')).status).toBe(503);
  expect(messages.sent).toEqual([]);
});

it('tells both admins how many are open, and nothing about them', async () => {
  add(1, 'spam');
  add(2, 'child_safety');
  add(3, 'illegal');
  const res = await call();
  expect(await res.json()).toEqual({ result: 'sent', open: 3, urgent: 2 });
  expect(messages.sent.map((m: { to: string }) => m.to).sort()).toEqual([...ADMIN_PUBKEYS].sort());
  const { text } = messages.sent[0];
  expect(text).toMatch(/Waiting for review: 3\./);
  expect(text).toMatch(/illegal content: 2\./);
  expect(text).toContain('https://zap.cooking/admin/reads-moderation');
  expect(text).not.toMatch(/[0-9a-f]{64}/);
});

it('sends nothing when nothing is open', async () => {
  expect(await (await call()).json()).toMatchObject({ result: 'nothing-open' });
  expect(messages.sent).toEqual([]);
});

it("is a failure when the message can't go out or the reports can't be read", async () => {
  add(1, 'spam');
  messages.fail = true;
  expect((await call()).status).toBe(500);
  messages.fail = false;
  delete env.NOTIFICATION_PRIVATE_KEY;
  expect((await call()).status).toBe(500);
  env.GATED_CONTENT = {
    list: async () => {
      throw new Error('KV is down');
    }
  };
  expect((await call()).status).toBe(500);
  delete env.GATED_CONTENT;
  expect((await call()).status).toBe(503);
});

it("says 'at least' when some couldn't be read, and nothing when none is open", () => {
  expect(openReportsMessage({ open: 2, urgent: 0, incomplete: true })).toContain('at least 2');
  expect(openReportsMessage({ open: 0, urgent: 0, incomplete: true })).toBeNull();
});
