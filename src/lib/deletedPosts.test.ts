import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));

const kept = new Map<string, string>();
let full = false;
let onStorage: (e: { key: string }) => void = () => {};
vi.stubGlobal('localStorage', {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (full) throw new Error('quota');
    kept.set(k, v);
  }
});
vi.stubGlobal('window', {
  addEventListener: (_: string, listener: typeof onStorage) => (onStorage = listener)
});

/** The module as a freshly loaded page has it. */
async function pageLoad() {
  vi.resetModules();
  const { deletedPosts, markPostDeleted } = await import('./deletedPosts');
  return { ids: () => [...get(deletedPosts)], markPostDeleted };
}

beforeEach(() => {
  kept.clear();
  full = false;
});

describe('deletedPosts', () => {
  it('still leaves a post out after a reload', async () => {
    (await pageLoad()).markPostDeleted('a');
    expect((await pageLoad()).ids()).toEqual(['a']);
  });

  it('keeps what another tab deleted', async () => {
    const one = await pageLoad();
    const two = await pageLoad();
    one.markPostDeleted('a');
    two.markPostDeleted('b');
    expect((await pageLoad()).ids()).toEqual(['a', 'b']);
  });

  it('hides it in the other open tabs', async () => {
    const page = await pageLoad();
    kept.set('zc_deleted_posts', '["a"]');
    onStorage({ key: 'zc_deleted_posts' });
    expect(page.ids()).toEqual(['a']);
  });

  it('hides it until the reload if it cannot be saved', async () => {
    const page = await pageLoad();
    full = true;
    page.markPostDeleted('a');
    expect(page.ids()).toEqual(['a']);
  });

  it('starts empty if what was saved is unreadable', async () => {
    kept.set('zc_deleted_posts', '{oops');
    expect((await pageLoad()).ids()).toEqual([]);
  });
});
