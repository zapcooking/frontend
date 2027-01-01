// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

// Tests get Svelte's server build, where client mounting does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', () => ({
  ndk: { subscribe: (fn: (v: unknown) => void) => { fn({}); return () => {}; } },
  userPublickey: { subscribe: (fn: (v: string) => void) => { fn(''); return () => {}; } }
}));

import NourishDimensionTile from './NourishDimensionTile.svelte';

let tile: { $destroy(): void } | null = null;

afterEach(() => {
  tile?.$destroy();
  tile = null;
  document.body.innerHTML = '';
});

function mountTile(props: { icon?: string; label: string; score: number; reason?: string }) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  tile = new NourishDimensionTile({ target, props });
  return target;
}

describe('NourishDimensionTile', () => {
  it('applies strong tier class for scores >= 7', () => {
    const root = mountTile({ label: 'Real Food', score: 8, reason: 'Whole ingredients.' });
    const el = root.querySelector('.tile');
    expect(el?.classList.contains('tile-strong')).toBe(true);
    expect(el?.classList.contains('tile-moderate')).toBe(false);
    expect(el?.classList.contains('tile-light')).toBe(false);
  });

  it('applies moderate tier class for scores 4–6', () => {
    const root = mountTile({ label: 'Immune-supportive', score: 5, reason: 'Some vitamin C.' });
    const el = root.querySelector('.tile');
    expect(el?.classList.contains('tile-moderate')).toBe(true);
    expect(el?.classList.contains('tile-light')).toBe(false);
  });

  it('keeps low-tier (<= 3) tiles in neutral tile-light class even when expanded', async () => {
    const root = mountTile({
      label: 'Blood Sugar',
      score: 2,
      reason: 'Refined white pasta lowers steady-energy balance.'
    });
    const el = root.querySelector('.tile');
    const head = root.querySelector<HTMLButtonElement>('button.tile-head');

    expect(el?.classList.contains('tile-light')).toBe(true);
    expect(el?.classList.contains('expanded')).toBe(false);
    expect(root.textContent).toContain('Lightly present');

    head?.click();
    await new Promise((r) => setTimeout(r, 0));

    expect(el?.classList.contains('tile-light')).toBe(true);
    expect(el?.classList.contains('expanded')).toBe(true);
    expect(head?.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('.tile-score')?.textContent).toBe('2/10');
    expect(root.querySelector('.tile-reason')?.textContent).toContain('Refined white pasta');
  });

  it('treats score 3 as light tier (<= 3)', () => {
    const root = mountTile({ label: 'Protein', score: 3, reason: 'Modest protein.' });
    const el = root.querySelector('.tile');
    expect(el?.classList.contains('tile-light')).toBe(true);
    expect(el?.classList.contains('tile-moderate')).toBe(false);
  });
});
