// @vitest-environment jsdom
/** Old zap polls stay readable (question, choices, results), but nobody can vote on them here. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Node gets Svelte's server build, where onMount does nothing.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
const relay = vi.hoisted(() => ({ receipts: [] as object[] }));
const ME = 'a'.repeat(64);
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const subscribe = () => ({
    stop() {},
    on(name: string, call: (event?: unknown) => void) {
      if (name === 'event') relay.receipts.forEach((r: object) => setTimeout(() => call(r)));
      if (name === 'eose') setTimeout(call, 5);
    }
  });
  return {
    ndk: writable({ subscribe }),
    userPublickey: writable('a'.repeat(64)),
    getCurrentRelays: () => []
  };
});
vi.mock('$lib/zapAmount', () => ({
  extractZapAmountSats: (e: { sats: number }) => ({ sats: e.sats })
}));
vi.mock('./NoteContent.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./CustomAvatar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./CustomName.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./ZapModal.svelte', () => import('../test/Nothing.svelte'));

import ZapPollDisplay from './ZapPollDisplay.svelte';

const DAY = 86_400;
const nowSecs = () => Math.floor(Date.now() / 1000);
let made = 0;
const id = () => (++made).toString(16).padStart(64, '0');
const receipt = (poll: string, option: string, sats: number, pubkey: string) => ({
  id: id(),
  kind: 9735,
  sats,
  tags: [
    ['e', poll],
    ['description', JSON.stringify({ pubkey, tags: [['poll_option', option]] })]
  ]
});

let shown: { $destroy(): void } | null = null;
async function open(closedAt?: number, votes: [string, number, string][] = []) {
  const poll = {
    id: id(),
    pubkey: 'b'.repeat(64),
    kind: 6969,
    created_at: nowSecs() - 10 * DAY,
    content: 'Which roast?',
    tags: [
      ['poll_option', '0', 'Lamb'],
      ['poll_option', '1', 'Beef'],
      ['value_minimum', '21'],
      ...(closedAt ? [['closed_at', String(closedAt)]] : [])
    ]
  };
  relay.receipts = votes.map(([option, sats, who]) => receipt(poll.id, option, sats, who));
  shown = new (ZapPollDisplay as never as new (o: object) => { $destroy(): void })({
    target: document.body,
    props: { event: poll }
  });
  await new Promise((r) => setTimeout(r, 40));
}
const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.zp-row')];
const words = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

beforeEach(() => {
  document.body.innerHTML = '';
});
afterEach(() => {
  shown?.$destroy();
  shown = null;
});

describe('an old zap poll, signed in', () => {
  it('that nobody closed shows its choices and results, and says voting is off', async () => {
    await open(undefined, [
      ['0', 100, 'c'.repeat(64)],
      ['1', 2100, 'd'.repeat(64)]
    ]);
    expect(rows().map(words)).toEqual(['Lamb 100 sats', 'Beef 2.1K sats']);
    expect(words(document.querySelector('.zp-footer'))).toContain('2.2K sats · 2 voters · Voting is off');
  });

  it('that has not reached its closing time does not say when it ends', async () => {
    await open(nowSecs() + 3 * DAY);
    const footer = words(document.querySelector('.zp-footer'));
    expect(footer).toContain('Voting is off');
    expect(footer).not.toMatch(/Ends|min /);
  });

  it('that has ended says when', async () => {
    await open(nowSecs() - 3 * DAY);
    expect(words(document.querySelector('.zp-footer'))).toContain('Ended 3 days ago');
  });

  it('has no way to vote: a choice without votes does nothing, one with votes lists who voted', async () => {
    await open(undefined, [['1', 21, 'd'.repeat(64)]]);
    const [lamb, beef] = rows();
    expect(lamb.disabled).toBe(true);
    beef.click();
    await new Promise((r) => setTimeout(r));
    expect(document.querySelectorAll('.zp-voter')).toHaveLength(1);
  });

  it('marks the choice you voted for', async () => {
    await open(undefined, [['0', 21, ME]]);
    expect(rows().map((r) => !!r.querySelector('.zp-row-check'))).toEqual([true, false]);
  });
});
