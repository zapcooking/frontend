// @vitest-environment jsdom
/** Who a wallet behind Bitcoin Connect says it is. */
import { expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));

import { bitcoinConnectWalletInfo, setBitcoinConnectProvider } from './bitcoinConnect';

const wallet = (more: object) =>
  ({ enable: async () => {}, sendPayment: async () => ({ preimage: '' }), ...more }) as never;
const info = async (more: object) => {
  setBitcoinConnectProvider(wallet(more));
  await new Promise((r) => setTimeout(r));
  return get(bitcoinConnectWalletInfo);
};

it('takes the name and address from the wallet under it, asking once', async () => {
  const getInfo = vi.fn(async () => ({ node: { alias: 'Hub' } }));
  const under = vi.fn(async () => ({ alias: 'Hub', pubkey: 'ab', lud16: 'cook@example.com' }));
  expect(await info({ getInfo, client: { getInfo: under } })).toEqual({
    alias: 'Hub',
    pubkey: 'ab',
    address: 'cook@example.com',
    connected: true
  });
  expect([getInfo.mock.calls.length, under.mock.calls.length]).toEqual([0, 1]);
});

it('has a name and no address where there is only WebLN', async () => {
  expect(await info({ getInfo: async () => ({ node: { alias: 'Phone' } }) })).toMatchObject({
    alias: 'Phone',
    address: undefined,
    connected: true
  });
});

it('does not name the next wallet after the last one', async () => {
  let late = (_: object) => {};
  setBitcoinConnectProvider(wallet({ client: { getInfo: () => new Promise<object>((r) => (late = r)) } }));
  await info({ getInfo: async () => ({ node: { alias: 'New' } }) });
  late({ alias: 'Old', lud16: 'old@example.com' });
  await new Promise((r) => setTimeout(r));
  expect(get(bitcoinConnectWalletInfo).alias).toBe('New');
});
