/** Paying a Lightning address from a connected (NWC) wallet: what the wallet is asked to pay. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey, nip04 } from 'nostr-tools';
import { bytesToHex } from '@noble/hashes/utils.js';

const wallet = vi.hoisted(() => ({ requests: [] as { pubkey: string; content: string }[] }));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const subscription = {
    on: (name: string, heard: () => void) => name === 'eose' && heard(),
    off: () => {},
    stop: () => {}
  };
  return {
    ndkReady: Promise.resolve(),
    ndk: writable({ pool: { relays: new Map() }, subscribe: () => subscription })
  };
});
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKRelay: class {
    connectivity = { isAvailable: () => true };
  },
  NDKRelaySet: class {},
  NDKPrivateKeySigner: class {},
  NDKEvent: class {
    pubkey = '';
    content = '';
    async sign() {}
    async publish() {
      wallet.requests.push({ pubkey: this.pubkey, content: this.content });
    }
  }
}));

import { InvoiceAmountError } from '$lib/invoiceAmount';
import { RIGHT_INVOICE, WRONG_INVOICES } from '../../test/fixtures/invoices';
import { connectNwc, isNwcConnectedTo, payNwcLightningAddress } from './nwc';

const walletKey = generateSecretKey();

function serverAnswers(invoice: unknown) {
  const fetched = vi.fn(async (url: string) =>
    Response.json(
      url.includes('amount=') ? { pr: invoice } : { callback: 'https://pay.example/callback' }
    )
  );
  vi.stubGlobal('fetch', fetched);
  return fetched;
}

beforeEach(async () => {
  wallet.requests = [];
  const secret = bytesToHex(generateSecretKey());
  await connectNwc(
    `nostr+walletconnect://${getPublicKey(walletKey)}?relay=wss://relay.example&secret=${secret}`
  );
});
afterEach(() => vi.unstubAllGlobals());

it('asks the wallet to pay the invoice it asked for, once', async () => {
  serverAnswers(RIGHT_INVOICE);
  void payNwcLightningAddress('cook@pay.example', 21).catch(() => {});
  await vi.waitFor(() => expect(wallet.requests).toHaveLength(1));
  const [{ pubkey, content }] = wallet.requests;
  expect(JSON.parse(await nip04.decrypt(walletKey, pubkey, content))).toEqual({
    method: 'pay_invoice',
    params: { invoice: RIGHT_INVOICE }
  });
});

for (const [what, invoice] of WRONG_INVOICES) {
  it(`never asks the wallet to pay: ${what}`, async () => {
    const fetched = serverAnswers(invoice);
    const refused = payNwcLightningAddress('cook@pay.example', 21);
    if (invoice === '') await expect(refused).rejects.toThrow('No invoice');
    else await expect(refused).rejects.toBeInstanceOf(InvoiceAmountError);
    expect(wallet.requests).toEqual([]);
    expect(fetched).toHaveBeenCalledTimes(2);
  });
}

it('connecting a wallet while another is still connecting ends up on the one asked for last', async () => {
  const to = () =>
    `nostr+walletconnect://${getPublicKey(walletKey)}?relay=wss://relay.example&secret=${bytesToHex(generateSecretKey())}`;
  const [first, second] = [to(), to()];
  await Promise.all([connectNwc(first), Promise.resolve().then(() => connectNwc(second))]);
  expect(isNwcConnectedTo(second)).toBe(true);
});

it('pays nothing when another wallet was picked while the invoice was on its way', async () => {
  const connection = (secret = bytesToHex(generateSecretKey())) =>
    `nostr+walletconnect://${getPublicKey(walletKey)}?relay=wss://relay.example&secret=${secret}`;
  const [first, second] = [connection(), connection()];
  await connectNwc(first);
  let answer!: (r: Response) => void;
  vi.stubGlobal('fetch', (url: string) =>
    url.includes('amount=')
      ? new Promise((r) => (answer = r))
      : Promise.resolve(Response.json({ callback: 'https://pay.example/callback' }))
  );
  const paying = payNwcLightningAddress('cook@pay.example', 21, undefined, first);
  const refused = expect(paying).rejects.toThrow('nothing was sent');
  await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
  await connectNwc(second);
  answer(Response.json({ pr: RIGHT_INVOICE }));
  await refused;
  expect(wallet.requests).toEqual([]);
});
