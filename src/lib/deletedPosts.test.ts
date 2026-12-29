import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));

const kept = new Map<string, string>();
let full = false;
type StorageListener = (e: { key: string }) => void;
let listeners: StorageListener[] = [];
const onStorage: StorageListener = (e) => listeners.forEach((listener) => listener(e));
vi.stubGlobal('localStorage', {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (full) throw new Error('quota');
    kept.set(k, v);
  }
});
vi.stubGlobal('window', {
  addEventListener: (_: string, listener: StorageListener) => listeners.push(listener)
});

/** The module as a freshly loaded page has it. */
async function pageLoad() {
  vi.resetModules();
  const m = await import('./deletedPosts');
  return {
    ids: () => [...get(m.deletedPosts)],
    reported: () => [...get(m.reportedPosts)],
    hidden: () => [...get(m.hiddenPosts)],
    markPostDeleted: m.markPostDeleted,
    markPostReported: m.markPostReported,
    markCommentDeleted: m.markCommentDeleted
  };
}

beforeEach(() => {
  kept.clear();
  listeners = [];
  full = false;
});

describe('deletedPosts', () => {
  it('keeps what was deleted here when others delete many comments', async () => {
    const page = await pageLoad();
    page.markPostDeleted('mine');
    for (let i = 0; i <= 2000; i++) page.markCommentDeleted(`c${i}`);
    const hidden = (await pageLoad()).hidden();
    expect(hidden).toContain('mine');
    expect(hidden).toContain('c2000');
    expect(hidden).not.toContain('c0');
  });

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

  it('hides a reported post too, without calling it deleted', async () => {
    const page = await pageLoad();
    page.markPostDeleted('a');
    page.markPostReported('b');
    const again = await pageLoad();
    expect(again.ids()).toEqual(['a']);
    expect(again.reported()).toEqual(['b']);
    expect(again.hidden()).toEqual(['a', 'b']);
  });
});
