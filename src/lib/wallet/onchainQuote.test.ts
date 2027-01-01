/**
 * A prepared on-chain payment is sent only for the address, amount, "send all"
 * choice and wallet it was prepared for.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createOnchainQuotes, preparedFor, type OnchainAsk } from './onchainQuote';

const ask: OnchainAsk = { address: 'bc1qone', amountSats: 5000, sendAll: false, walletId: 1 };
const others: [string, OnchainAsk][] = [
  ['address', { ...ask, address: 'bc1qtwo' }],
  ['amount', { ...ask, amountSats: 6000 }],
  ['"send all" choice', { ...ask, sendAll: true }],
  ['wallet', { ...ask, walletId: 2 }]
];

const speed = (feeSats: number) => ({ feeSats });
const result = (address: string, amount: number, fee: number) => ({
  feeQuote: { fast: speed(fee), medium: speed(fee), slow: speed(fee) } as never,
  prepareResponse: { address, amount }
});

/** Prepares with the fees given, in order, and keeps the amounts asked for. */
function preparing(...fees: number[]) {
  const amounts: number[] = [];
  const quotes = createOnchainQuotes(async (address: string, amount: number) => {
    amounts.push(amount);
    return result(address, amount, fees[Math.min(amounts.length, fees.length) - 1]);
  });
  return { amounts, quotes };
}

/** Prepares when told to. */
function waiting() {
  const answers: { ok: () => void; fail: () => void }[] = [];
  const quotes = createOnchainQuotes(
    (address: string, amount: number) =>
      new Promise<ReturnType<typeof result>>((resolve, reject) =>
        answers.push({
          ok: () => resolve(result(address, amount, 100)),
          fail: () => reject(new Error('No route'))
        })
      )
  );
  return { answers, quotes };
}

async function quoteFor(now: OnchainAsk, ...fees: number[]) {
  const answer = await preparing(...fees).quotes.get(now, () => now);
  if (answer?.kind !== 'quote') throw new Error(`No quote: ${JSON.stringify(answer)}`);
  return answer.quote;
}

describe('asking for a fee', () => {
  it('prepares the amount in the box', async () => {
    const quote = await quoteFor(ask, 100);
    expect(quote.recipientSats).toBe(5000);
    expect(quote.prepareResponse).toEqual({ address: 'bc1qone', amount: 5000 });
    expect(quote.feeQuote.fast.feeSats).toBe(100);
  });

  it('passes an error on', async () => {
    const { answers, quotes } = waiting();
    const answer = quotes.get(ask, () => ask);
    answers[0].fail();
    expect(await answer).toEqual({ kind: 'error', message: 'No route' });
  });

  for (const [what, now] of others) {
    for (const how of ['ok', 'fail'] as const) {
      it(`ignores a late ${how === 'ok' ? 'answer' : 'error'} for another ${what}`, async () => {
        const { answers, quotes } = waiting();
        const answer = quotes.get(ask, () => now);
        answers[0][how]();
        expect(await answer).toEqual({ kind: 'changed' });
      });
    }
  }

  for (const how of ['ok', 'fail'] as const) {
    it(`ignores a late ${how === 'ok' ? 'answer' : 'error'} once it was dropped`, async () => {
      const { answers, quotes } = waiting();
      const answer = quotes.get(ask, () => ask);
      quotes.forget();
      answers[0][how]();
      expect(await answer).toBeNull();
    });
  }

  it('counts only the latest ask, whichever answer comes first', async () => {
    const { answers, quotes } = waiting();
    const first = quotes.get(ask, () => ask);
    const second = quotes.get(ask, () => ask);
    answers[1].ok();
    answers[0].ok();
    expect((await second)?.kind).toBe('quote');
    expect(await first).toBeNull();
  });
});

describe('"send all"', () => {
  const all: OnchainAsk = { ...ask, sendAll: true };

  it('prepares the amount in the box minus the fee', async () => {
    const quote = await quoteFor(all, 100);
    expect(quote.recipientSats).toBe(4900);
    expect(quote.prepareResponse.amount).toBe(4900);
  });

  it('prepares again when the fee turns out different', async () => {
    const quote = await quoteFor(all, 100, 250);
    expect(quote.recipientSats).toBe(4750);
    expect(quote.prepareResponse.amount).toBe(4750);
  });

  it('is still sent while the box holds the full amount', async () => {
    const quote = await quoteFor(all, 100);
    expect(preparedFor(quote, { ...all })).toBe(quote.prepareResponse);
  });

  it('says so when the balance is too low for the fee', async () => {
    const { amounts, quotes } = preparing(5000);
    expect(await quotes.get(all, () => all)).toEqual({
      kind: 'error',
      message: 'Balance is too low to cover the network fee'
    });
    expect(amounts).toEqual([1000]);
  });
});

describe('at the click', () => {
  it('sends what was prepared', async () => {
    const quote = await quoteFor(ask, 100);
    expect(preparedFor(quote, { ...ask })).toBe(quote.prepareResponse);
  });

  it('sends nothing without a prepared payment', () => {
    expect(preparedFor(null, ask)).toBeNull();
  });

  for (const [what, now] of others) {
    it(`sends nothing for another ${what}`, async () => {
      expect(preparedFor(await quoteFor(ask, 100), now)).toBeNull();
    });
  }
});

// The window itself isn't rendered here, so its wiring is read from the source.
describe('the send window', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../../components/wallet/WalletPanel.svelte', import.meta.url)),
    'utf8'
  );
  const between = (start: string, end: string): string => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    if (from < 0 || to < 0) throw new Error(`Not found: ${start}`);
    return source.slice(from, to);
  };
  const locked = 'isSending || isSendingOnchain || isPreparingOnchain';

  it('locks everything that changes the values while a fee loads', () => {
    expect(between('bind:value={sendInput}', '/>')).toContain(`disabled={${locked} ||`);
    expect(between('on:click={startQrCamera}', '</button>')).toContain(`disabled={${locked} ||`);
    expect(between('sendingMaxBalance = true;', '</button>')).toContain(`disabled={${locked}}`);
    expect(between('bind:value={sendAmountInput}', '/>')).toContain(`disabled={${locked} ||`);
    expect(between('function scanQrFrame()', 'HAVE_ENOUGH_DATA')).toContain(
      'if (isPreparingOnchain || isSendingOnchain) {'
    );
  });

  it('drops the prepared payment when a value, the window or the wallet changes', () => {
    for (const part of [
      between('bind:value={sendInput}', '/>'),
      between('sendingMaxBalance = true;', '</button>'),
      between('bind:value={sendAmountInput}', '/>'),
      between('sendInput = decoded;', 'return;'),
      between('function resetOnchainSendState()', '\n  }'),
      between('function dropOnchainQuoteOnSwitch(', '\n  }')
    ]) {
      expect(part).toContain('dropOnchainQuote();');
    }
    expect(source).toContain('$: dropOnchainQuoteOnSwitch($activeWallet?.id);');
    expect(between('function resetSendModal()', '\n  }')).toContain('resetOnchainSendState();');
    const drop = between('function dropOnchainQuote()', '\n  }');
    expect(drop).toContain('onchainQuotes.forget();');
    expect(drop).toContain('onchainQuote = null;');
  });

  it('drops the last prepared payment before asking for a new fee', () => {
    expect(between('async function handlePrepareOnchainSend()', 'await ')).toContain(
      'dropOnchainQuote();'
    );
  });

  it('touches nothing on the page for a late answer', () => {
    const rest = between('await onchainQuotes.get(onchainAsk(), onchainAsk);', '\n  }');
    expect(rest.split('\n')[1].trim()).toBe('if (!answer) return;');
  });

  it('checks the match at the click, and sends only that payment', () => {
    const send = between('async function handleSendOnchain()', '// Handle sending payment');
    const check = send.indexOf('const prepared = preparedFor(onchainQuote, onchainAsk());');
    const stop = send.indexOf('if (!prepared || !onchainQuote) {');
    const pay = send.indexOf('onchainSends.send(wallet, quote,');
    expect(check).toBeGreaterThan(0);
    expect(stop).toBeGreaterThan(check);
    expect(pay).toBeGreaterThan(stop);
    expect(send.slice(stop, pay)).toMatch(
      /^if \(!prepared \|\| !onchainQuote\) \{\s+dropOnchainQuote\(\);[^}]*return;/
    );
    expect(send.slice(stop, pay)).toContain('prepareResponse: prepared');
    expect(source.match(/\bonchainSends\.send\(/g)).toHaveLength(1);
  });

  it('sends a prepared payment once, unless sending it failed', () => {
    const send = between('async function handleSendOnchain()', '// Handle sending payment');
    const order = [
      'if (usedOnchain.has(prepared)) return;',
      'usedOnchain.add(prepared);',
      'await onchainSends.send(',
      "if (result.kind === 'pending') {",
      "if (result.kind === 'sent' && saved) {\n        dropOnchainQuote();",
      'usedOnchain.delete(prepared);'
    ].map((part) => send.indexOf(part));
    expect(order[0]).toBeGreaterThan(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('asks for no new fee while sending, or before the window resets after a send', () => {
    expect(between('async function handlePrepareOnchainSend()', 'await ')).toMatch(
      /if \(isSendingOnchain \|\| onchainPending \|\| sendSuccess\) return;[\s\S]*dropOnchainQuote\(\);/
    );
    const button = between('on:click={handlePrepareOnchainSend}', '</button>');
    expect(button).toMatch(/disabled=\{[^}]*isSendingOnchain \|\|\s+!!sendSuccess \|\|/);
    expect(between('function resetSendModal()', '\n  }')).toContain("sendSuccess = '';");
  });
});
