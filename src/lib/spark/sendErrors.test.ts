/** What a Spark payment is reported as when the SDK throws: before the send, or once it has started. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  parse: vi.fn(),
  prepareSendPayment: vi.fn(),
  sendPayment: vi.fn(),
  prepareLnurlPay: vi.fn(),
  lnurlPay: vi.fn()
}));

vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock('$lib/encryptionService', () => ({
  hasEncryptionSupport: () => true,
  getBestEncryptionMethod: () => 'nip44'
}));
vi.mock('$lib/sessionCleanup', () => ({ onAccountDataReset: vi.fn() }));
vi.mock('$lib/wallet/legacyBackupNotice', () => ({ settleLegacySparkBackup: vi.fn() }));
vi.mock('./validateMnemonic', () => ({ validateMnemonic: () => true }));
vi.mock('./storage', () => ({
  prepareMnemonic: async () => () => () => {},
  hasMnemonic: () => false,
  hasLegacyMnemonic: () => false
}));
vi.mock('./sdkRequests', async (original: () => Promise<typeof import('./sdkRequests')>) => ({
  ...(await original()),
  payRequestOf: (parsed: { type: string }) => (parsed.type === 'lightningAddress' ? {} : null),
  prepareLnurlRequest: () => ({}),
  lnurlPrepareProblem: () => null,
  prepareSendRequest: () => ({}),
  buildSendPaymentRequest: () => ({})
}));
vi.mock('@breeztech/breez-sdk-spark/web', () => ({
  default: async () => {},
  defaultConfig: () => ({}),
  connect: async () => ({
    ...sdk,
    addEventListener: async () => 'listener',
    removeEventListener: async () => {},
    disconnect: async () => {},
    getInfo: async () => ({ balanceSats: 1000, tokenBalances: new Map() }),
    getUserSettings: async () => ({}),
    syncWallet: async () => ({}),
    getLightningAddress: async () => null
  })
}));

import { PENDING_MESSAGE, fromBreez, fromError } from '$lib/wallet/paymentOutcome';
import { disconnectWallet, initializeSdk, sendPayment } from './index';

const pay = () => sendPayment('somewhere', 21).then(fromBreez, fromError);

beforeEach(async () => {
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const call of [
    sdk.parse,
    sdk.prepareSendPayment,
    sdk.sendPayment,
    sdk.prepareLnurlPay,
    sdk.lnurlPay
  ])
    call.mockReset().mockResolvedValue({});
  sdk.prepareSendPayment.mockResolvedValue({ paymentMethod: { type: 'bolt11Invoice' } });
  await initializeSdk('a'.repeat(64), 'seed', 'key');
});
afterEach(async () => {
  await disconnectWallet();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

for (const [kind, type, prepare, send] of [
  ['an invoice', 'bolt11Invoice', sdk.prepareSendPayment, sdk.sendPayment],
  ['a Lightning address', 'lightningAddress', sdk.prepareLnurlPay, sdk.lnurlPay]
] as const) {
  describe(kind, () => {
    beforeEach(() => void sdk.parse.mockResolvedValue({ type }));

    for (const error of [
      new Error('Network error: connection closed'),
      new Error('Transport error: status: Unavailable'),
      new Error('Timeout error: x'),
      { variant: 'NetworkError' }
    ]) {
      const what = error instanceof Error ? error.message : JSON.stringify(error);
      it(`${what}, once the payment has started: pending`, async () => {
        send.mockRejectedValue(error);
        expect(await pay()).toEqual({ success: false, status: 'pending', error: PENDING_MESSAGE });
      });
    }

    it('a clear refusal of the payment: failed', async () => {
      send.mockRejectedValue(new Error('Insufficient funds'));
      expect(await pay()).toMatchObject({ status: 'failed', error: 'Insufficient funds' });
    });

    it('a network error while preparing: failed, nothing was sent', async () => {
      prepare.mockRejectedValue(new Error('Network error: connection closed'));
      expect(await pay()).toMatchObject({
        status: 'failed',
        error: 'Network error: connection closed'
      });
      expect(send).not.toHaveBeenCalled();
    });
  });
}
