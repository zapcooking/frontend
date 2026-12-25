/** Every Strike webhook handles only messages signed with our secret, whatever the environment. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const found = vi.hoisted(() => ({ look: vi.fn(async () => null) }));
vi.mock('$lib/invoiceMetadataStore.server', () => ({ getInvoiceMetadata: found.look }));
vi.mock('$lib/sponsorStore.server', () => ({
  getSponsorByReceiveRequestId: found.look,
  activateSponsor: vi.fn()
}));
vi.mock('$lib/boostStore.server', () => ({
  getBoostByReceiveRequestId: found.look,
  activateBoost: vi.fn()
}));

import { POST as boost } from './boost/strike-webhook/+server';
import { POST as membership } from './membership/strike-webhook/+server';
import { POST as sponsor } from './sponsor/strike-webhook/+server';

const SECRET = 'a-made-up-secret';
const BODY = JSON.stringify({
  eventType: 'receive-request.receive-completed',
  data: { entityId: 'rr_1' }
});

async function sign(body: string, secret = SECRET) {
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    bytes.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes.encode(body)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

beforeEach(() => {
  found.look.mockClear();
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

for (const [name, handler] of Object.entries({ membership, sponsor, boost })) {
  for (const dev of [true, false]) {
    describe(`${name} webhook, ${dev ? 'local' : 'deployed'}`, () => {
      beforeEach(() => vi.stubEnv('DEV', dev));

      const send = async (
        signature: string | null,
        settings: Record<string, unknown> = {},
        body = BODY
      ) => {
        const res = (await handler({
          request: new Request('https://zap.cooking/x', {
            method: 'POST',
            headers: signature === null ? {} : { 'x-webhook-signature': signature },
            body
          }),
          platform: {
            env: {
              MEMBERSHIP_ENABLED: 'true',
              STRIKE_API_KEY: 'k',
              STRIKE_WEBHOOK_SECRET: SECRET,
              GATED_CONTENT: {},
              ...settings
            }
          }
        } as never)) as Response;
        return res.status;
      };

      it('handles a signed message', async () => {
        expect(await send(await sign(BODY))).toBe(200);
        expect(found.look).toHaveBeenCalledOnce();
      });

      it('accepts capitals, and a secret pasted with a line break', async () => {
        const signature = (await sign(BODY)).toUpperCase();
        expect(await send(signature, { STRIKE_WEBHOOK_SECRET: ` ${SECRET}\n` })).toBe(200);
      });

      it('refuses a message that isn’t signed with our secret', async () => {
        expect(await send(null)).toBe(401);
        expect(await send('')).toBe(401);
        expect(await send(await sign(BODY, 'another secret'))).toBe(401);
        expect(await send(await sign(BODY + ' '))).toBe(401);
        expect(await send('00', {}, 'not json')).toBe(401);
        expect(found.look).not.toHaveBeenCalled();
      });

      it('asks Strike to try again later while a setting is missing', async () => {
        const signature = await sign(BODY);
        for (const missing of ['STRIKE_WEBHOOK_SECRET', 'STRIKE_API_KEY']) {
          for (const value of [undefined, '', ' \n']) {
            expect(await send(signature, { [missing]: value })).toBe(503);
          }
        }
        expect(await send(await sign(BODY, ' '), { STRIKE_WEBHOOK_SECRET: ' ' })).toBe(503);
        expect(found.look).not.toHaveBeenCalled();
      });

      it('needs its store only when deployed', async () => {
        const status = await send(await sign(BODY), { GATED_CONTENT: undefined });
        expect(status).toBe(dev ? 200 : 503);
      });
    });
  }
}
