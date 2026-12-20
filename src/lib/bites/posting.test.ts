import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const h = vi.hoisted(() => ({
  user: null as any,
  steps: null as any,
  finish: null as any,
  runs: 0,
  warned: [] as string[],
  signedIn: true
}));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  h.user = writable('ana');
  return { userPublickey: h.user, ndk: writable({ signer: {} }) };
});
vi.mock('$lib/auth/requireAuth', () => ({ requireAuth: async () => h.signedIn }));
vi.mock('$lib/toast', () => ({ showToast: (_: string, text: string) => h.warned.push(text) }));
vi.mock('./media', () => ({ forgetMedia: vi.fn(async () => {}) }));
vi.mock('./upload', () => ({ uploadBite: vi.fn(), uploadPoster: vi.fn() }));
vi.mock('./post', () => ({
  postBite: (_: unknown, steps: unknown) => {
    h.runs++;
    h.steps = steps;
    return new Promise((go) => (h.finish = go));
  }
}));

import {
  biteComposerOpen,
  biteDeleted,
  bitePosting,
  openBiteComposer,
  savedBiteDraft
} from './composerStore';
import { loadBiteDraft, newBiteDraft, saveBiteDraft, type BiteDraft } from './draft';
import { forgetMedia } from './media';
import { cancelPosting, releaseDraft, startPosting, tryAgain } from './posting';

const clip = { file: new File(['x'], 'bite.mp4'), duration: 3 };
const uploaded = { url: 'https://v.example/a.mp4', mime: 'video/mp4', size: 1, duration: 3 };
const event = { id: 'e' } as any;
const settle = () => new Promise((go) => setTimeout(go));

describe('posting in the background', () => {
  let draft: BiteDraft;
  let page: EventTarget;
  beforeEach(async () => {
    const held = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => held.get(k) ?? null,
      setItem: (k: string, v: string) => void held.set(k, v),
      removeItem: (k: string) => void held.delete(k)
    });
    vi.stubGlobal('window', (page = new EventTarget()));
    h.user.set('ana');
    h.runs = 0;
    h.warned = [];
    draft = { ...newBiteDraft(), caption: 'Toast', media: 'm' };
    saveBiteDraft('ana', draft);
    vi.mocked(forgetMedia).mockClear();
    void startPosting('ana', draft, clip, 'Toast');
    await settle();
  });
  afterEach(async () => {
    vi.useRealTimers();
    h.finish?.(null);
    releaseDraft();
    biteComposerOpen.set(false);
    await settle();
    vi.unstubAllGlobals();
  });

  it('clears the draft and its video only once it is live', async () => {
    h.steps.save({ ...draft, video: uploaded });
    expect(loadBiteDraft('ana')?.video).toEqual(uploaded);
    expect(forgetMedia).not.toHaveBeenCalled();
    h.finish({ status: 'live', event, saved: ['wss://nos.lol'] });
    await settle();
    expect(loadBiteDraft('ana')).toBe(null);
    expect(forgetMedia).toHaveBeenCalledWith('ana');
    expect(get(savedBiteDraft)).toBe(false);
    expect(get(bitePosting)).toMatchObject({ phase: 'live', event, title: 'Toast' });
  });

  it('keeps it when it fails, and tries again from where it got to', async () => {
    h.steps.save({ ...draft, video: uploaded });
    h.finish({ status: 'publish-failed' });
    await settle();
    expect(get(bitePosting)).toMatchObject({
      phase: 'failed',
      error: "Your video is uploaded, but your Bite wasn't published. Try again."
    });
    expect(loadBiteDraft('ana')?.video).toEqual(uploaded);
    tryAgain('Toast');
    expect(get(bitePosting)).toEqual({ phase: 'publishing' });
  });

  it('one at a time', async () => {
    await openBiteComposer();
    expect(get(biteComposerOpen)).toBe(false);
    expect(h.warned).toEqual(['Your last Bite is still posting.']);
    h.finish({ status: 'upload-failed' });
    await settle();
    await openBiteComposer();
    expect(get(biteComposerOpen)).toBe(true);
  });

  it('can be cancelled until it is being published', async () => {
    h.steps.onPublishing();
    cancelPosting();
    expect(get(bitePosting)).toEqual({ phase: 'publishing' });
    expect(h.steps.stopped()).toBe(false);
  });
  it('keeps the draft when cancelled', async () => {
    cancelPosting();
    expect(h.steps.stopped()).toBe(true);
    h.finish({ status: 'stopped' });
    await settle();
    expect(get(bitePosting)).toBe(null);
    expect(loadBiteDraft('ana')).toEqual(draft);
  });

  it('stops for another account, which sees none of it', async () => {
    h.user.set('ben');
    expect(h.steps.stopped()).toBe(true);
    expect(get(bitePosting)).toBe(null);
    expect(get(savedBiteDraft)).toBe(false);
    h.steps.onPublishing();
    h.finish({ status: 'upload-failed' });
    await settle();
    expect(get(bitePosting)).toBe(null);
    tryAgain('Toast');
    await settle();
    expect(h.runs).toBe(1);
    expect(loadBiteDraft('ana')).toEqual(draft);
    expect(loadBiteDraft('ben')).toBe(null);
  });

  const deletedBite = (d: string, owner = 'ana') =>
    biteDeleted.set({ owner, events: [{ kind: 34236, tags: [['d', d]] } as any] });

  it('cannot send a deleted Bite again', async () => {
    h.finish({ status: 'publish-failed' });
    await settle();
    deletedBite('another');
    deletedBite(draft.d, 'ben');
    expect(get(bitePosting)).toMatchObject({ phase: 'failed' });
    deletedBite(draft.d);
    expect(get(bitePosting)).toBe(null);
    tryAgain('Toast');
    await settle();
    expect(h.runs).toBe(1);
  });
  it('stops, and changes nothing more, when it is deleted on the way', async () => {
    deletedBite(draft.d);
    expect(h.steps.stopped()).toBe(true);
    saveBiteDraft('ana', null);
    h.steps.save({ ...draft, video: uploaded });
    h.finish({ status: 'live', event, saved: ['wss://nos.lol'] });
    await settle();
    expect(get(bitePosting)).toBe(null);
    expect(loadBiteDraft('ana')).toBe(null);
  });
  it('does not call a deleted Bite live', async () => {
    const live = { id: 'e', pubkey: 'ana', tags: [['d', draft.d]] };
    h.finish({ status: 'live', event: live, saved: ['wss://nos.lol'] });
    await settle();
    expect(get(bitePosting)).toMatchObject({ phase: 'live' });
    deletedBite(draft.d);
    expect(get(bitePosting)).toBe(null);
  });

  it('does not write over a draft that was opened again', async () => {
    cancelPosting();
    releaseDraft();
    const changed = { ...draft, caption: 'Better toast' };
    saveBiteDraft('ana', changed);
    h.steps.save({ ...draft, video: uploaded });
    h.finish({ status: 'stopped' });
    await settle();
    expect(loadBiteDraft('ana')).toEqual(changed);
  });

  it('stops when the page goes, and says so if it stayed', async () => {
    vi.useFakeTimers();
    page.dispatchEvent(new Event('beforeunload'));
    expect(h.steps.stopped()).toBe(true);
    h.finish({ status: 'stopped' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(get(bitePosting)).toMatchObject({ phase: 'uploading' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(get(bitePosting)).toMatchObject({ phase: 'failed' });
    expect(h.runs).toBe(1);
  });
});
