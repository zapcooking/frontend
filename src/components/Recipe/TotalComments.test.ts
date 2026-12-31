// @vitest-environment jsdom

/** The number of comments in a recipe's action row. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import { writable } from 'svelte/store';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
const quick = vi.hoisted(() => ({ count: null as number | null }));
vi.mock('$lib/countQuery', () => ({ getAddressableCommentCount: async () => quick.count }));

import TotalComments from './TotalComments.svelte';

const event = { kind: 30023, pubkey: 'c', tags: [['d', 'soup']] } as unknown as NDKEvent;
const list = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `${i}` }) as NDKEvent);

async function show(quickCount: number | null) {
  quick.count = quickCount;
  const events = writable<NDKEvent[]>([]);
  const eosed = writable(false);
  const comments = { events, all: events, eosed, addLocal() {}, stop() {} };
  new TotalComments({ target: document.body, props: { event, comments } });
  await new Promise((r) => setTimeout(r));
  const text = async () => {
    await tick();
    return document.querySelector('button')!.textContent!.trim();
  };
  return { events, eosed, text };
}

describe('the number of comments', () => {
  afterEach(() => (document.body.innerHTML = ''));

  it('is the number in the thread, and drops when one is deleted', async () => {
    const { events, eosed, text } = await show(null);
    expect(await text()).toBe('...');
    events.set(list(3));
    expect(await text()).toBe('3');
    eosed.set(true);
    events.set(list(2));
    expect(await text()).toBe('2');
  });

  it("starts with a relay's quick count, until the comments are in", async () => {
    const { events, eosed, text } = await show(5);
    events.set(list(3));
    expect(await text()).toBe('5');
    eosed.set(true);
    expect(await text()).toBe('3');
  });
});
