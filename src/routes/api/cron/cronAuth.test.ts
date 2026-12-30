/** The membership reminder jobs run only for a caller with CRON_SECRET. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({
  all: vi.fn(async () => ({ due: 0, sent: 0, already: 0, failed: 0, unclear: 0 })),
  one: vi.fn(async () => {})
}));
vi.mock('$lib/membershipReminders.server', () => ({
  sendReminders: sent.all,
  sendReminder: sent.one
}));
vi.mock('$lib/founderRegistration.server', () => ({ listAllMembers: async () => [] }));

import { npubEncode } from 'nostr-tools/nip19';
import { GET as checkGet, POST as checkPost } from './check-expiring-memberships/+server';
import { GET as testOne } from './test-notification/+server';

const url = new URL(`https://zap.cooking/x?npub=${npubEncode('ab'.repeat(32))}`);

beforeEach(() => {
  sent.all.mockClear();
  sent.one.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

for (const [name, handler, method] of [
  ['the daily check (GET)', checkGet, 'GET'],
  ['the daily check (POST)', checkPost, 'POST'],
  ['the test message', testOne, 'GET']
] as const) {
  describe(name, () => {
    const run = async (secret: string | undefined, authorization?: string) => {
      const request = new Request(url, {
        method,
        headers: authorization === undefined ? {} : { authorization }
      });
      const env = {
        CRON_SECRET: secret,
        RELAY_API_SECRET: 's',
        NOTIFICATION_PRIVATE_KEY: '11'.repeat(32),
        SCHEDULER_DB: {}
      };
      const res = (await handler({ url, request, platform: { env } } as never)) as Response;
      return res.status;
    };
    const runs = () => sent.all.mock.calls.length + sent.one.mock.calls.length;

    it('runs with the secret, also when it was pasted with a line break', async () => {
      expect(await run('s3cret', 'Bearer s3cret')).toBe(200);
      expect(await run('s3cret\n', 'Bearer s3cret')).toBe(200);
      expect(runs()).toBe(2);
    });

    it('refuses any other caller', async () => {
      for (const given of [undefined, '', 's3cret', 'Bearer', 'Bearer ', 'Bearer s3creT']) {
        expect(await run('s3cret', given)).toBe(401);
      }
      expect(runs()).toBe(0);
    });

    it('refuses everyone while the secret isn’t set, on a local server too', async () => {
      for (const dev of [true, false]) {
        vi.stubEnv('DEV', dev);
        for (const secret of [undefined, '', ' \n']) {
          expect(await run(secret)).toBe(503);
          expect(await run(secret, 'Bearer ')).toBe(503);
          expect(await run(secret, 'Bearer undefined')).toBe(503);
        }
      }
      expect(runs()).toBe(0);
    });
  });
}
