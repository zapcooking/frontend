/** The zap list beside a wallet outside the app: real signed zap requests, made-up relays. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { makeInvoice } from '../../test/fixtures/invoices';

vi.mock('$lib/recipeZaps', () => ({ ZAP_AGGREGATOR_RELAYS: [] }));
vi.mock('$lib/eventFetch', () => ({ buildPoolRelaySet: () => undefined }));

import { watchZaps, zapFrom, type ZapList } from './zapList';

const mine = generateSecretKey();
const theirs = generateSecretKey();
const ME = getPublicKey(mine);
const THEM = getPublicKey(theirs);
const NOTE = 'e'.repeat(64);
const now = Math.floor(Date.now() / 1000);

let n = 0;
/** 21 sats is `210n`. */
function receipt(
  from: Uint8Array,
  to: string,
  { amount = '210n', asked = '21000', at = now - 100, tags = [] as string[][], content = '', invoice = '' } = {}
) {
  const request = finalizeEvent(
    { kind: 9734, created_at: at, content, tags: [['p', to], ['amount', asked], ...tags] },
    from
  );
  return {
    id: (++n).toString(16).padStart(64, '0'),
    created_at: at,
    tags: [['p', to], ['P', getPublicKey(from)], ['bolt11', invoice || makeInvoice(amount)], ['description', JSON.stringify(request)]]
  };
}

describe('one receipt', () => {
  it('a zap received, with who, how much and why', () => {
    const r = receipt(theirs, ME, { content: 'Great soup', tags: [['e', NOTE]] });
    expect(zapFrom(r, ME)).toMatchObject({ type: 'incoming', amount: 21, pubkey: THEM, comment: 'Great soup' });
    expect(zapFrom(r, ME)?.zap?.post).toMatch(/^\/nevent1/);
  });
  it('a zapped recipe opens by its address', () => {
    const r = receipt(theirs, ME, { tags: [['e', NOTE], ['a', `30023:${ME}:soup: hot`]] });
    expect(zapFrom(r, ME)?.zap?.post).toContain('naddr1');
  });
  it('a zap sent names the one who got it', () => {
    expect(zapFrom(receipt(mine, THEM), ME)).toMatchObject({ type: 'outgoing', pubkey: THEM });
  });
  it('an anonymous one has nobody to show', () => {
    const zap = zapFrom(receipt(theirs, ME, { tags: [['anon', '']] }), ME);
    expect(zap?.pubkey).toBeUndefined();
    expect(zap?.zap?.anonymous).toBe(true);
  });
  it('one that is made up, not theirs, to themselves, or from the future is left out', () => {
    const forged = receipt(theirs, ME);
    forged.tags[3][1] = forged.tags[3][1].replace('"content":""', '"content":"send more"');
    expect(zapFrom(forged, ME)).toBeNull();
    expect(zapFrom(receipt(theirs, NOTE), ME)).toBeNull();
    expect(zapFrom(receipt(mine, ME), ME)).toBeNull();
    expect(zapFrom(receipt(theirs, ME, { at: now + 9999 }), ME)).toBeNull();
  });
  it("one whose amounts don't agree, or without an invoice, is left out", () => {
    expect(zapFrom(receipt(theirs, ME, { asked: '9000000' }), ME)).toBeNull();
    expect(zapFrom(receipt(theirs, ME, { invoice: 'lnbc-nothing' }), ME)).toBeNull();
  });
});

describe('the list', () => {
  type R = ReturnType<typeof receipt>;
  let relays: R[];
  let answer: boolean;
  let live: ((r: R) => void) | undefined;
  let last: ZapList;
  let watch: ReturnType<typeof watchZaps>;
  const ndk = {
    subscribe(filters: Record<string, unknown>[], opts: { closeOnEose: boolean }) {
      const on: Record<string, (r?: R) => void> = {};
      return {
        on: (name: string, f: (r?: R) => void) => (on[name] = f),
        stop: () => {},
        start() {
          if (!opts.closeOnEose) return void (live = on.event);
          if (!answer) return;
          const f = filters[0];
          const by = Object.keys(f).find((k) => k[0] === '#')![1];
          setTimeout(() => {
            relays
              .filter((r) => r.tags.some((t) => t[0] === by && t[1] === ME) && r.created_at <= ((f.until as number) ?? Infinity))
              .sort((a, b) => b.created_at - a.created_at)
              .slice(0, f.limit as number)
              .forEach((r) => on.event(r));
            on.eose();
          }, 5);
        }
      };
    }
  };
  // Every payment has its own invoice; the amounts tell them apart.
  const nth = (from: Uint8Array, to: string, i: number, at: number) =>
    receipt(from, to, { amount: `${(i + 1) * 10}n`, asked: String((i + 1) * 1000), at });
  const start = () => (watch = watchZaps(ndk as never, ME, (l) => (last = l)));

  beforeEach(() => {
    vi.useFakeTimers();
    relays = [];
    answer = true;
  });
  afterEach(() => {
    watch.stop();
    vi.useRealTimers();
  });

  it('newest first, one row for a payment with two receipts', async () => {
    const twice = nth(theirs, ME, 1, now - 50);
    relays = [nth(mine, THEM, 0, now - 90), twice, { ...twice, id: 'f'.repeat(64) }];
    start();
    await vi.advanceTimersByTimeAsync(200);
    expect(last.zaps.map((z) => [z.type, z.amount])).toEqual([['incoming', 2], ['outgoing', 1]]);
    expect(last).toMatchObject({ loading: false, more: false, failed: false });
  });

  it("someone's zap wrapped again with another invoice is not another zap", async () => {
    const real = nth(theirs, ME, 1, now - 50);
    const request = real.tags.find((t) => t[0] === 'description')!;
    const again = receipt(theirs, ME, { amount: '20n', asked: '2000', at: now - 40 });
    again.tags = [...again.tags.filter((t) => t[0] !== 'description'), request];
    relays = [again, real];
    start();
    await vi.advanceTimersByTimeAsync(200);
    expect(last.zaps.map((z) => [z.id, z.amount])).toEqual([[real.id, 2]]);
  });

  it('nothing in between is missing: older ones wait until both directions reach that far', async () => {
    // 60 received in the last minutes, and one sent long ago.
    relays = Array.from({ length: 60 }, (_, i) => nth(theirs, ME, i, now - 100 - i));
    relays.push(nth(mine, THEM, 70, now - 90000));
    start();
    await vi.advanceTimersByTimeAsync(200);
    expect(last.zaps).toHaveLength(50);
    expect(last.more).toBe(true);
    watch.more();
    await vi.advanceTimersByTimeAsync(200);
    expect(last.zaps).toHaveLength(61);
    expect(last.more).toBe(false);
  });

  it('no relay answers: it says so, and another try works', async () => {
    answer = false;
    start();
    await vi.advanceTimersByTimeAsync(9000);
    expect(last).toMatchObject({ zaps: [], loading: false, failed: true });
    answer = true;
    relays = [nth(theirs, ME, 1, now - 5)];
    watch.more();
    await vi.advanceTimersByTimeAsync(200);
    expect(last.zaps).toHaveLength(1);
    expect(last.failed).toBe(false);
  });

  it('a zap that comes in now is added by itself', async () => {
    start();
    await vi.advanceTimersByTimeAsync(200);
    live!(nth(theirs, ME, 3, now));
    await vi.advanceTimersByTimeAsync(200);
    expect(last.zaps).toHaveLength(1);
  });
});
