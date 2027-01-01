/**
 * One confirmation never starts a second on-chain payment, whatever the wallet
 * answers, and nobody is kept from paying for good. Made-up wallet, no network.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ADDRESS,
  DAY,
  FEE,
  HOUR,
  MINUTE,
  NotSentError,
  USD,
  listed,
  madeUpDevice,
  madeUpWallet
} from '../../test/madeUpOnchainWallet';
import {
  CANT_SAVE_MESSAGE,
  isDamaged,
  UNSETTLED_PREFIX,
  USD_RETRY_MESSAGE,
  wayOut,
  type OnchainResult
} from './onchainSend';

const AMOUNT = 10_000;
let device: ReturnType<typeof madeUpDevice>;
let made: ReturnType<typeof madeUpWallet>;
let sends: ReturnType<ReturnType<typeof madeUpDevice>['tab']>;
beforeEach(() => {
  device = madeUpDevice();
  made = madeUpWallet(device);
  sends = device.tab();
});

async function pay(from = made, using = sends) {
  const { feeQuote, prepareResponse } = await from.wallet.prepare(ADDRESS, AMOUNT);
  return using.send(from.wallet, {
    address: ADDRESS,
    recipientSats: AMOUNT,
    feeSats: feeQuote.fast.feeSats,
    prepareResponse
  });
}
async function again(using = sends) {
  const answer = await using.quoteAgain(made.wallet);
  return answer.kind === 'quote' ? using.sendAgain(made.wallet, answer.quote) : answer;
}
const check = () => sends.check(made.wallet);
const later = (ms: number) => (device.now += ms);
const locked = () => !!sends.read(made.wallet.identity);
/** What a new payment would need by now. */
const out = (result: OnchainResult) =>
  result.kind === 'pending' ? wayOut(result.record, device.now) : result.kind;
/** Two checks far enough apart, the first `after` the last try. */
async function twoChecks(after = HOUR) {
  later(after);
  await check();
  later(10 * MINUTE);
  return check();
}

describe('an answer', () => {
  for (const outcome of ['answers', 'answers pending'] as const)
    it(`${outcome}: it was sent, and nothing is kept`, async () => {
      made.outcome = outcome;
      expect((await pay()).kind).toBe('sent');
      expect(locked()).toBe(false);
    });

  it('failed: says so, and nothing is kept', async () => {
    made.outcome = 'answers failed';
    expect((await pay()).kind).toBe('failed');
    expect(locked()).toBe(false);
    made.outcome = 'answers';
    expect((await pay()).kind).toBe('sent');
    expect(made.asked[0].key).not.toBe(made.asked[1].key);
  });

  it('without a payment in it: stays pending', async () => {
    made.wallet.send = async () => undefined as never;
    expect((await pay()).kind).toBe('pending');
  });
});

describe('the record', () => {
  it('is there before the wallet is asked, and has everything', async () => {
    made.list.push(listed({ id: 'before', timestamp: device.now / 1000 - 60 }));
    let during: unknown;
    made.meanwhile = async () => void (during = sends.read('wallet-a'));
    await pay();
    expect(during).toEqual({
      wallet: 'wallet-a',
      key: 'key-1',
      address: ADDRESS,
      recipientSats: AMOUNT,
      feeSats: FEE,
      startedAt: device.now,
      triedAt: device.now,
      before: { sats: '100000', usd: '5000000' },
      known: ['before'],
      checks: []
    });
  });

  it('can not be saved: nothing is sent', async () => {
    device.full = true;
    expect(await pay()).toEqual({ kind: 'error', message: CANT_SAVE_MESSAGE });
    expect(made.asked).toEqual([]);
  });

  it('is not there after saving: nothing is sent', async () => {
    device.items.set = () => device.items;
    expect(await pay()).toEqual({ kind: 'error', message: CANT_SAVE_MESSAGE });
    expect(made.asked).toEqual([]);
  });

  it('is not made from a balance that keeps changing: nothing is sent', async () => {
    let n = 0n;
    made.wallet.balances = async () => ({ sats: ++n, usd: 0n });
    expect((await pay()).kind).toBe('error');
    expect(made.asked).toEqual([]);
  });
});

describe('a record that can not be read', () => {
  const NAME = UNSETTLED_PREFIX + 'wallet-a';
  const text = () => device.items.get(NAME)!;
  const damagedAt = () => {
    const record = sends.read('wallet-a');
    return record && isDamaged(record) ? record.damagedAt : 'not damaged';
  };
  /** Nothing pays, and nothing but the marker is left. */
  async function staysLocked() {
    made.outcome = 'answers';
    expect((await pay()).kind).toBe('pending');
    expect((await again()).kind).toBe('pending');
    expect((await check()).kind).toBe('pending');
    expect((await sends.startNew(made.wallet, 'checked')).kind).toBe('pending');
    expect((await sends.startNew(made.wallet, 'last')).kind).toBe('pending');
    expect(made.asked).toHaveLength(1);
    expect(locked()).toBe(true);
  }
  beforeEach(async () => {
    made.outcome = 'leaves unlisted, then an error';
    await pay();
  });

  const cutOff: [string, () => string][] = [
    ['cut off', () => text().slice(0, -20)],
    ['empty', () => ''],
    ['null', () => 'null'],
    ['a number', () => '7'],
    ['nothing in it', () => '{}'],
    ['a list', () => '[]']
  ];
  const wrong: [string, unknown][] = [
    ['wallet', 'wallet-b'],
    ['key', ''],
    ['address', ''],
    ['recipientSats', '10000'],
    ['feeSats', -1],
    ['startedAt', null],
    ['triedAt', 'yesterday'],
    ['before', { usd: '1' }],
    ['before', { sats: '1', usd: 1 }],
    ['before', { sats: 'x', usd: '1' }],
    ['known', 'key-1'],
    ['known', [1]],
    ['checks', {}],
    ['checks', ['1']]
  ];
  const cases = [
    ...cutOff,
    ...wrong.flatMap(([field, value]): [string, () => string][] => [
      [
        `${field} is ${JSON.stringify(value)}`,
        () => JSON.stringify({ ...JSON.parse(text()), [field]: value })
      ],
      [`no ${field}`, () => JSON.stringify({ ...JSON.parse(text()), [field]: undefined })]
    ])
  ];
  for (const [name, damage] of cases)
    it(`${name}: locked, and only the time is kept`, async () => {
      device.items.set(NAME, damage());
      await staysLocked();
      expect(JSON.parse(text())).toEqual({ wallet: 'wallet-a', damagedAt: device.now });
    });

  it('fields of a newer version are no damage, and stay', async () => {
    device.items.set(NAME, JSON.stringify({ ...JSON.parse(text()), more: { of: 'it' } }));
    expect(damagedAt()).toBe('not damaged');
    await check();
    expect(JSON.parse(text())).toMatchObject({ key: 'key-1', more: { of: 'it' } });
  });

  it('a new one is possible 8 days after it was first seen, with the stronger yes', async () => {
    device.items.set(NAME, '{');
    expect(out(await check())).toBeNull();
    later(8 * DAY - 1);
    expect(out(await check())).toBeNull();
    await staysLocked();
    later(1);
    expect(out(await check())).toBe('last');
    for (const yes of ['checked', null] as const)
      expect((await sends.startNew(made.wallet, yes)).kind).toBe('pending');
    expect((await sends.startNew(made.wallet, 'last')).kind).toBe('none');
    expect(locked()).toBe(false);
    expect((await pay()).kind).toBe('sent');
  });

  it('a clock that was ahead does not keep it locked for longer', async () => {
    device.items.set(NAME, '{');
    await check();
    later(-400 * DAY);
    await check();
    expect(damagedAt()).toBe(device.now);
    later(8 * DAY);
    expect(out(await check())).toBe('last');
  });

  it('the time can not be saved: locked, and counted once it can', async () => {
    device.items.set(NAME, '{');
    device.full = true;
    await staysLocked();
    later(9 * DAY);
    await staysLocked();
    expect(await check()).toMatchObject({ record: { damagedAt: null } });
    device.full = false;
    await check();
    expect(damagedAt()).toBe(device.now);
  });

  it('looking at it changes nothing, and neither does a check while another tab is at work', async () => {
    device.items.set(NAME, '{');
    expect(damagedAt()).toBeNull();
    device.held.add(NAME);
    expect((await check()).kind).toBe('pending');
    expect(text()).toBe('{');
  });

  it("it is read again once it is this tab's turn", async () => {
    const whole = text();
    device.items.set(NAME, '{');
    device.onTurn = () => void device.items.set(NAME, whole);
    await check();
    expect(JSON.parse(text())).toMatchObject({ key: 'key-1' });
  });

  it('a storage that can not be read sends nothing, and nothing is written over', async () => {
    const [whole, get] = [text(), device.items.get.bind(device.items)];
    device.items.get = () => {
      throw new DOMException('made up');
    };
    expect(await pay()).toEqual({ kind: 'error', message: CANT_SAVE_MESSAGE });
    device.items.get = get;
    expect(text()).toBe(whole);
    expect(made.asked).toHaveLength(1);
  });

  it('another wallet can pay', async () => {
    device.items.set(NAME, '{');
    made.outcome = 'answers';
    expect((await pay(madeUpWallet(device, 'wallet-b'))).kind).toBe('sent');
  });
});

describe('an error', () => {
  const first: [string, Error, 'error' | 'pending'][] = [
    ['the wallet was not asked', new NotSentError('The wallet is not connected'), 'error'],
    ['the fee rose', new Error('Invalid input: The onchain fee rose to 300 sats.'), 'error'],
    [
      'the amount is too low',
      new Error('Invalid input: Amount is below the minimum of 294 sats required for this address'),
      'error'
    ],
    ['another invalid input', new Error('Invalid input: made up'), 'pending'],
    ['too little', new Error('Insufficient funds'), 'pending'],
    ['the network', new Error('Network error: made up'), 'pending'],
    ['anything else', new Error('made up'), 'pending']
  ];
  for (const [name, error, kind] of first) {
    it(`on the first try, ${name}: ${kind}`, async () => {
      made.outcome = error;
      expect((await pay()).kind).toBe(kind);
      expect(locked()).toBe(kind === 'pending');
    });
    it(`on another try, ${name}: stays pending`, async () => {
      made.outcome = 'never starts';
      await pay();
      made.outcome = error;
      expect((await again()).kind).toBe('pending');
      expect(locked()).toBe(true);
    });
  }

  for (const [name, error] of first.slice(1))
    it(`from the USD balance, ${name}: always pending`, async () => {
      made.fromUsd = true;
      made.outcome = error;
      expect((await pay()).kind).toBe('pending');
    });
});

describe('the answer got lost after the money left', () => {
  beforeEach(async () => {
    made.outcome = 'leaves, then an error';
    expect((await pay()).kind).toBe('pending');
  });

  it('a check finds it', async () => {
    expect(await check()).toMatchObject({ kind: 'sent', payment: { id: 'key-1' } });
    expect(locked()).toBe(false);
  });

  for (const status of ['pending', 'failed'] as const)
    it(`a check finds it ${status}`, async () => {
      made.list[0].status = status;
      expect((await check()).kind).toBe(status === 'failed' ? 'failed' : 'sent');
      expect(locked()).toBe(false);
    });

  it('it is found even if the wallet could not be brought up to date', async () => {
    made.syncs = false;
    made.listFails = true;
    expect((await check()).kind).toBe('sent');
  });

  it('trying again finds it and sends nothing', async () => {
    expect((await again()).kind).toBe('sent');
    expect(made.asked).toHaveLength(1);
    expect(made.started.size).toBe(1);
  });

  it('a new payment only shows the earlier one, also after a reload', async () => {
    for (const tab of [sends, device.tab()]) expect((await pay(made, tab)).kind).toBe('pending');
    expect(made.asked).toHaveLength(1);
  });

  it('another wallet can pay, and this one stays locked when it is back', async () => {
    const other = madeUpWallet(device, 'wallet-b');
    expect((await pay(other)).kind).toBe('sent');
    expect((await pay()).kind).toBe('pending');
    expect(made.started.size).toBe(1);
  });
});

describe('the answer got lost and the payment is not in the list', () => {
  beforeEach(async () => {
    made.outcome = 'leaves unlisted, then an error';
    await pay();
  });

  it('trying again, also after a reload, repeats that payment', async () => {
    await check();
    made.outcome = 'answers';
    expect((await again(device.tab())).kind).toBe('sent');
    expect(made.asked).toEqual([
      { key: 'key-1', amount: AMOUNT },
      { key: 'key-1', amount: AMOUNT }
    ]);
    expect(made.started.size).toBe(1);
  });

  it('trying again when the fee rose: the same amount, or nothing', async () => {
    made.fee = 900;
    made.outcome = 'answers';
    const answer = await sends.quoteAgain(made.wallet);
    expect(answer).toMatchObject({ kind: 'quote', quote: { feeSats: 900 } });
    expect(made.prepared.at(-1)).toEqual({ address: ADDRESS, amountSats: AMOUNT });
    made.prepareFails = new Error('Insufficient funds');
    expect(await sends.quoteAgain(made.wallet)).toEqual({
      kind: 'error',
      message: 'Insufficient funds'
    });
    expect(made.asked).toHaveLength(1);
    expect(locked()).toBe(true);
  });

  it('trying again that would use the USD balance sends nothing', async () => {
    made.fromUsd = true;
    expect(await sends.quoteAgain(made.wallet)).toEqual({
      kind: 'error',
      message: USD_RETRY_MESSAGE
    });
    const quote = {
      key: 'key-1',
      feeSats: FEE,
      prepareResponse: { address: ADDRESS, amount: 10_000n, tokenIdentifier: USD }
    };
    expect((await sends.sendAgain(made.wallet, quote)).kind).toBe('error');
    expect(made.asked).toHaveLength(1);
    expect(locked()).toBe(true);
  });

  it('a fee asked for another payment sends nothing', async () => {
    const quote = {
      key: 'key-0',
      feeSats: FEE,
      prepareResponse: { address: ADDRESS, amount: 10_000n }
    };
    expect((await sends.sendAgain(made.wallet, quote)).kind).toBe('pending');
    expect(made.asked).toHaveLength(1);
  });

  it('the balance is lower without a reason: locked until 8 days', async () => {
    expect(out(await twoChecks())).toBeNull();
    later(8 * DAY - HOUR - 10 * MINUTE - 1);
    expect(out(await check())).toBeNull();
    expect((await sends.startNew(made.wallet, 'last')).kind).toBe('pending');
    later(1);
    expect(out(await check())).toBe('last');
    expect((await sends.startNew(made.wallet, 'last')).kind).toBe('none');
    expect(locked()).toBe(false);
  });

  it('money that came in unlisted does not hide it', async () => {
    made.balance.sats += BigInt(AMOUNT + FEE - 1);
    expect(out(await twoChecks())).toBeNull();
  });

  it('a listed payment since then does not hide it', async () => {
    made.receive({ amount: BigInt(AMOUNT + FEE) });
    expect(out(await twoChecks())).toBeNull();
  });
});

describe('a payment that never started', () => {
  beforeEach(async () => {
    made.outcome = 'never starts';
    await pay();
  });

  it('a new one is possible after an hour and two checks 10 minutes apart', async () => {
    expect(out(await check())).toBeNull();
    later(HOUR - 1);
    expect(out(await check())).toBeNull();
    later(1);
    expect(out(await check())).toBeNull();
    later(10 * MINUTE - 1);
    expect(out(await check())).toBeNull();
    expect((await sends.startNew(made.wallet, 'checked')).kind).toBe('pending');
    later(1);
    expect(out(await check())).toBe('checked');
    expect((await sends.startNew(made.wallet, 'checked')).kind).toBe('none');
    made.outcome = 'answers';
    expect((await pay()).kind).toBe('sent');
    expect(made.started.size).toBe(1);
  });

  it('trying again starts the hour again', async () => {
    expect(out(await twoChecks())).toBe('checked');
    await again();
    expect(out(await check())).toBeNull();
    later(10 * MINUTE);
    expect(out(await check())).toBeNull();
    expect(out(await twoChecks(50 * MINUTE))).toBe('checked');
  });

  for (const [name, breaks] of [
    ['the sync', () => (made.syncs = false)],
    ['the lookup', () => (made.findFails = true)],
    ['the list', () => (made.listFails = true)]
  ] as const)
    it(`${name} did not work: the check does not count`, async () => {
      breaks();
      expect(out(await twoChecks())).toBeNull();
      later(8 * DAY);
      expect(out(await check())).toBe('last');
      expect((await sends.startNew(made.wallet, 'last')).kind).toBe('none');
    });

  it('starting new looks once more, and stops if it turns up', async () => {
    await twoChecks();
    made.list.push(listed({ id: 'key-1', paymentType: 'send', method: 'withdraw' }));
    expect((await sends.startNew(made.wallet, 'checked')).kind).toBe('sent');
  });

  it('starting new stops if the balance changed, and the milder yes is not enough later', async () => {
    await twoChecks();
    made.balance.sats -= 1n;
    expect((await sends.startNew(made.wallet, 'checked')).kind).toBe('pending');
    later(8 * DAY);
    expect((await sends.startNew(made.wallet, 'checked')).kind).toBe('pending');
    expect(locked()).toBe(true);
  });

  it('starting new needs a yes', async () => {
    await twoChecks();
    expect((await sends.startNew(made.wallet, null)).kind).toBe('pending');
    expect(locked()).toBe(true);
  });

  it('more money without a reason keeps it locked too', async () => {
    made.balance.sats += 1n;
    expect(out(await twoChecks())).toBeNull();
  });

  it('listed payments since then explain the balance', async () => {
    made.receive();
    made.list.push(
      listed({
        id: 'out',
        paymentType: 'send',
        amount: 300n,
        fees: 3n,
        timestamp: device.now / 1000
      }),
      listed({ id: 'bad', paymentType: 'send', status: 'failed', timestamp: device.now / 1000 }),
      listed({ id: 'soon', status: 'pending', timestamp: device.now / 1000 })
    );
    made.balance.sats -= 303n;
    expect(out(await twoChecks())).toBe('checked');
  });

  it('a clock that was ahead does not keep it locked for longer', async () => {
    later(-400 * DAY);
    await check();
    later(8 * DAY);
    expect(out(await check())).toBe('last');
  });
});

it('a payment on its way in before the send still counts once it arrives', async () => {
  const incoming = listed({ id: 'in', status: 'pending', timestamp: device.now / 1000 - 60 });
  made.list.push(incoming);
  made.outcome = 'never starts';
  await pay();
  incoming.status = 'completed';
  made.balance.sats += 500n;
  expect(out(await twoChecks())).toBe('checked');
});

describe('conversions since then', () => {
  const sats = (amount: bigint) => ({ asset: {}, amount });
  const usd = (amount: bigint) => ({ asset: { identifier: USD }, amount });
  const conversion = (from: object, to: object, status = 'completed') =>
    ({
      status,
      conversions: [{ provider: 'amm', status, from, to }]
    }) as never;
  const at = () => device.now / 1000;
  beforeEach(async () => {
    made.outcome = 'never starts';
    await pay();
  });

  it('both sides listed: explained', async () => {
    made.receive({ conversionDetails: conversion(sats(500n), usd(400_000n)) });
    made.balance.sats -= 500n;
    made.balance.usd += 400_000n;
    expect(out(await twoChecks())).toBe('checked');
  });

  it('the payment is itself the side that came in: counts once', async () => {
    made.receive({ amount: 900n, conversionDetails: conversion(usd(700_000n), sats(900n)) });
    made.balance.usd -= 700_000n;
    expect(out(await twoChecks())).toBe('checked');
  });

  it('the payment is itself the side that went out: counts once', async () => {
    const details = { type: 'token', metadata: { identifier: USD } };
    made.list.push(
      listed({
        paymentType: 'send',
        method: 'token',
        amount: 700_000n,
        details,
        timestamp: at(),
        conversionDetails: conversion(usd(700_000n), sats(900n))
      })
    );
    made.balance.usd -= 700_000n;
    made.balance.sats += 900n;
    expect(out(await twoChecks())).toBe('checked');
  });

  it('only one side happened: locked', async () => {
    made.receive({ conversionDetails: conversion(sats(500n), usd(400_000n)) });
    made.balance.sats -= 500n;
    expect(out(await twoChecks())).toBeNull();
  });

  for (const status of ['pending', 'refundNeeded'])
    it(`${status}: locked`, async () => {
      made.receive({ conversionDetails: conversion(sats(500n), usd(400_000n), status) });
      expect(out(await twoChecks())).toBeNull();
    });

  it('sides not known: locked', async () => {
    made.receive({ conversionDetails: { status: 'pending' } });
    expect(out(await twoChecks())).toBeNull();
  });
});

describe('a payment from the USD balance', () => {
  const withdrawal = (over = {}) =>
    listed({
      id: 'found',
      paymentType: 'send',
      method: 'withdraw',
      amount: BigInt(AMOUNT),
      timestamp: device.now / 1000,
      details: { type: 'withdraw', destinationAddress: ADDRESS },
      ...over
    });
  const noAddress = { type: 'withdraw' };
  async function lost() {
    made.fromUsd = true;
    made.outcome = 'never starts';
    await pay();
  }

  it('has no key, and can not be tried again', async () => {
    await lost();
    expect(sends.read('wallet-a')).toMatchObject({ key: null });
    expect(made.asked).toEqual([{ key: undefined, amount: AMOUNT }]);
    expect((await again()).kind).toBe('pending');
    expect(made.asked).toHaveLength(1);
  });

  it('is found by its address and amount', async () => {
    made.fromUsd = true;
    made.outcome = 'leaves, then an error';
    await pay();
    expect((await check()).kind).toBe('sent');
    expect(locked()).toBe(false);
  });

  const cases: [string, object, 'sent' | 'failed' | 'pending'][] = [
    ['no address, our amount', { details: noAddress }, 'sent'],
    [
      'no address, our amount and fee',
      { details: noAddress, amount: BigInt(AMOUNT + FEE) },
      'sent'
    ],
    ['our address, failed', { status: 'failed' }, 'failed'],
    ['no address, another amount', { details: noAddress, amount: 9_999n }, 'pending'],
    ['our address, another amount', { amount: BigInt(AMOUNT + FEE) }, 'pending'],
    [
      'another address',
      { details: { type: 'withdraw', destinationAddress: 'bc1qother' } },
      'pending'
    ]
  ];
  for (const [name, over, kind] of cases)
    it(`${name}: ${kind}`, async () => {
      await lost();
      const found = withdrawal(over);
      made.list.push(found);
      made.balance.sats -= BigInt(found.amount);
      const result = await twoChecks();
      expect(result.kind).toBe(kind === 'pending' ? 'pending' : 'none');
      expect(locked()).toBe(kind === 'pending');
      // A send that fits neither can't be told apart from ours, whatever the balance says.
      if (kind === 'pending') expect(out(result)).toBeNull();
    });

  for (const [name, over, kind] of cases.slice(0, 3))
    it(`${name}: says ${kind}`, async () => {
      await lost();
      made.list.push(withdrawal(over));
      expect((await check()).kind).toBe(kind);
    });

  it('one that was in the list before is not it', async () => {
    made.list.push(withdrawal());
    await lost();
    expect((await check()).kind).toBe('pending');
  });

  it('one from hours before that shows up late is not it', async () => {
    await lost();
    made.list.push(withdrawal({ timestamp: device.now / 1000 - 2 * 3600 }));
    expect((await check()).kind).toBe('pending');
  });

  it('only USD is lower and nothing is listed: locked', async () => {
    made.fromUsd = true;
    made.outcome = 'leaves unlisted, then an error';
    await pay();
    expect(made.balance.sats).toBe(100_000n);
    expect(out(await twoChecks())).toBeNull();
  });

  it('only the conversion happened, and is listed: a new one is possible', async () => {
    await lost();
    made.receive({
      method: 'spark',
      amount: 10_200n,
      conversionDetails: {
        status: 'completed',
        conversions: [
          {
            provider: 'amm',
            status: 'completed',
            from: { asset: { identifier: USD }, amount: 1_000_000n },
            to: { asset: {}, amount: 10_200n }
          }
        ]
      }
    });
    made.balance.usd -= 1_000_000n;
    expect(out(await twoChecks())).toBe('checked');
  });
});

describe('two tabs', () => {
  it('at once: one payment', async () => {
    const other = device.tab();
    let second: Promise<OnchainResult> | undefined;
    made.meanwhile = async () => {
      second ??= pay(made, other);
      await second;
    };
    expect((await pay()).kind).toBe('sent');
    expect((await second!).kind).toBe('pending');
    expect(made.started.size).toBe(1);
    expect(made.asked).toHaveLength(1);
  });

  it('the first one settled it: the other sends nothing again', async () => {
    made.outcome = 'never starts';
    await pay();
    const other = device.tab();
    const answer = await other.quoteAgain(made.wallet);
    made.outcome = 'answers';
    expect((await again()).kind).toBe('sent');
    if (answer.kind !== 'quote') throw new Error('no fee');
    expect((await other.sendAgain(made.wallet, answer.quote)).kind).toBe('none');
    expect(made.asked).toHaveLength(2);
  });

  it('without locks nothing is sent', async () => {
    const { createOnchainSends } = await import('./onchainSend');
    const without = createOnchainSends({
      storage: { getItem: () => null, setItem() {}, removeItem() {} },
      lock: async () => {
        throw new TypeError('no locks');
      },
      now: () => device.now,
      newKey: () => 'k'
    });
    expect((await pay(made, without)).kind).toBe('error');
    expect(made.asked).toEqual([]);
  });
});
