/** What a payment from a connected (NWC) wallet is reported as, by the answer that comes back. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey, nip04 } from 'nostr-tools';
import { bytesToHex } from '@noble/hashes/utils.js';

type Answer = (event: { content: string }) => void;
type Request = {
  pubkey: string;
  content: string;
  relays: string[];
  authors: string[];
  answer: Answer;
};

const h = vi.hoisted(() => ({
  requests: [] as Request[],
  publishError: null as null | Error,
  signing: null as null | Promise<void>
}));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  let last: { authors: string[]; answer: Answer };
  return {
    ndkReady: Promise.resolve(),
    ndk: writable({
      pool: { relays: new Map() },
      lastSubscription: () => last,
      subscribe: (filter: { authors: string[] }) => {
        last = { authors: filter.authors, answer: () => {} };
        const mine = last;
        return {
          on: (name: string, heard: Answer) => {
            if (name === 'eose') heard({ content: '' });
            if (name === 'event') mine.answer = heard;
          },
          off: () => {},
          stop: () => {}
        };
      }
    })
  };
});
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKRelay: class {
    connectivity = { isAvailable: () => true };
    constructor(public url: string) {}
  },
  NDKRelaySet: class {
    constructor(public relays: Set<{ url: string }>) {}
  },
  NDKPrivateKeySigner: class {},
  NDKEvent: class {
    pubkey = '';
    content = '';
    constructor(private ndk: { lastSubscription: () => { authors: string[]; answer: Answer } }) {}
    async sign() {
      await h.signing;
    }
    async publish(set: { relays: Set<{ url: string }> }) {
      if (h.publishError) throw h.publishError;
      const { authors, answer } = this.ndk.lastSubscription();
      const relays = [...set.relays].map((r) => r.url);
      h.requests.push({ pubkey: this.pubkey, content: this.content, relays, authors, answer });
    }
  }
}));

import { connectNwc, disconnectNwc, NWC_PAY_TIMEOUT_MS, payNwcInvoice } from './nwc';
import { fromError, fromPreimage, PENDING_MESSAGE, type PaymentResult } from './paymentOutcome';

const PREIMAGE = 'cd'.repeat(32);
const first = wallet('first');
const second = wallet('second');

function wallet(name: string) {
  const key = generateSecretKey();
  const pubkey = getPublicKey(key);
  const secret = bytesToHex(generateSecretKey());
  return {
    key,
    pubkey,
    relay: `wss://${name}.example/`,
    url: `nostr+walletconnect://${pubkey}?relay=wss://${name}.example/&secret=${secret}`
  };
}

/** The outcome as the wallet manager reports it. */
const pay = (): Promise<PaymentResult> =>
  payNwcInvoice('lnbc1').then((r) => fromPreimage(r.preimage), fromError);

async function asked(): Promise<Request> {
  await vi.waitFor(() => expect(h.requests).toHaveLength(1));
  return h.requests[0];
}

async function answerWith(from: typeof first, content: string) {
  const request = await asked();
  request.answer({ content: await nip04.encrypt(from.key, request.pubkey, content) });
}

beforeEach(async () => {
  Object.assign(h, { requests: [], publishError: null, signing: null });
  await connectNwc(first.url);
});
afterEach(async () => {
  vi.useRealTimers();
  await disconnectNwc();
});

describe('another wallet is connected while a payment is on its way', () => {
  it('reads the answer as coming from the wallet that was asked', async () => {
    const paid = pay();
    await asked();
    await connectNwc(second.url);
    await answerWith(first, JSON.stringify({ result: { preimage: PREIMAGE } }));
    expect(await paid).toEqual({ success: true, status: 'completed', preimage: PREIMAGE });
  });

  it('sends the whole request to the wallet it started with', async () => {
    let signed!: () => void;
    h.signing = new Promise<void>((resolve) => (signed = resolve));
    const paid = pay();
    await connectNwc(second.url);
    signed();
    const request = await asked();
    expect(request.relays).toEqual([first.relay]);
    expect(request.authors).toEqual([first.pubkey]);
    await answerWith(first, JSON.stringify({ result: { preimage: PREIMAGE } }));
    expect((await paid).status).toBe('completed');
  });
});

describe('an answer that does not say what happened: pending', () => {
  const pending = { success: false, status: 'pending', error: PENDING_MESSAGE };

  it('cannot be decrypted', async () => {
    const paid = pay();
    (await asked()).answer({ content: 'AAAA?iv=AAAA' });
    expect(await paid).toEqual(pending);
  });

  it('is not JSON', async () => {
    const paid = pay();
    await answerWith(first, 'nope');
    expect(await paid).toEqual(pending);
  });

  for (const [code, message] of [
    ['INTERNAL', 'context deadline exceeded'],
    ['PAYMENT_FAILED', 'payment is in transition'],
    ['INTERNAL', 'rpc error: code = Unavailable desc = connection error'],
    ['OTHER', 'read tcp: connection reset by peer']
  ]) {
    it(`${code}: ${message}`, async () => {
      const paid = pay();
      await answerWith(first, JSON.stringify({ error: { code, message } }));
      expect(await paid).toEqual({ ...pending, code });
    });
  }

  it('the connection breaks while the request goes out', async () => {
    h.publishError = new Error('socket closed');
    expect(await pay()).toEqual(pending);
  });

  it('never comes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const paid = pay();
    await asked();
    await vi.advanceTimersByTimeAsync(NWC_PAY_TIMEOUT_MS);
    expect(await paid).toEqual(pending);
  });
});

describe('nothing was paid: failed, and can be tried again', () => {
  for (const [code, message] of [
    ['PAYMENT_FAILED', 'no route'],
    ['INSUFFICIENT_BALANCE', 'not enough balance'],
    ['UNAUTHORIZED', 'this connection has no permission to pay']
  ]) {
    it(`${code}: ${message}`, async () => {
      const paid = pay();
      await answerWith(first, JSON.stringify({ error: { code, message } }));
      expect(await paid).toEqual({ success: false, status: 'failed', error: message, code });
    });
  }

  it('it stops before the request goes out', async () => {
    h.signing = Promise.reject(new Error('Network error: no signer'));
    expect(await pay()).toMatchObject({ status: 'failed', error: 'Network error: no signer' });
    expect(h.requests).toEqual([]);
  });
});
