import { afterEach, describe, expect, it, vi } from 'vitest';

const { createInvoice } = vi.hoisted(() => ({ createInvoice: vi.fn() }));
vi.mock('$env/dynamic/private', () => ({ env: { MEMBERSHIP_ENABLED: 'true' } }));
vi.mock('$lib/bitcoinPrice.server', () => ({ getBitcoinPrice: async () => 100_000 }));
vi.mock('$lib/strikeService.server', () => ({ createInvoice }));

// Whether they may buy is tested in ../cookPlusPayments.test.ts.
vi.mock('$lib/checkoutGuard.server', () => ({
  membershipCheckoutNotice: async () => ({ state: 'clear' })
}));

import { POST as membership } from './+server';
import { POST as genesis } from '../../genesis/create-lightning-invoice/+server';

/**
 * The invoice's details are kept for a week. One paid after that takes the
 * money and can't be matched to a member, so it must expire well before.
 */
describe('membership Lightning invoices', () => {
  afterEach(() => vi.clearAllMocks());

  for (const [name, post, body] of [
    ['Cook+ and Pro Kitchen', membership, { tier: 'cook', period: 'annual' }],
    ['Founders Club', genesis, {}]
  ] as const) {
    it(`${name}: expires after 30 minutes`, async () => {
      createInvoice.mockResolvedValue({
        receiveRequestId: 'r1',
        bolt11: { invoice: 'lnbc1', paymentHash: 'h1' }
      });
      const request = new Request('http://localhost', {
        method: 'POST',
        body: JSON.stringify({ pubkey: 'a'.repeat(64), ...body })
      });
      const response = await post({ request, platform: undefined } as never);
      expect(response.status).toBe(200);
      expect(createInvoice.mock.calls[0][4]).toBe(1800);
    });
  }
});
