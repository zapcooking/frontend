import { describe, expect, it, vi } from 'vitest';
import type NDK from '@nostr-dev-kit/ndk';
import { nip19 } from 'nostr-tools';

vi.mock('$app/environment', () => ({ browser: false, building: false, dev: false, version: 't' }));
vi.mock('$lib/nostr', async () => {
  const { writable, readable } = await import('svelte/store');
  return {
    userPublickey: writable('a'.repeat(64)),
    ndk: writable(null),
    ndkReady: Promise.resolve(),
    ndkConnected: readable(false),
    getNdkInstance: () => null
  };
});
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(async (_: string, plaintext: string) => ({ ciphertext: plaintext }))
}));

import { encryptDraftContent, parseRecipeToDraft } from './nip37DraftService';
import { recipeAddress } from './recipeAddress';
import { findSourceDuplicate } from './recipeSource';

function relay() {
  const listeners: Record<string, (event?: unknown) => void> = {};
  const stop = vi.fn();
  const subscribe = vi.fn((_filter: unknown, _options: unknown) => ({
    on: (name: string, fn: (event?: unknown) => void) => {
      listeners[name] = fn;
    },
    stop
  }));
  return { ndk: { subscribe } as unknown as NDK, subscribe, stop, listeners };
}
const pubkey = 'a'.repeat(64);
describe('import source duplicates', () => {
  it('checks the signed-in cook only and returns the existing recipe without publishing', async () => {
    const r = relay();
    const result = findSourceDuplicate(r.ndk, pubkey, 'https://example.com/soup#recipe');
    expect(r.subscribe.mock.calls[0][0]).toMatchObject([
      { authors: [pubkey], '#r': ['https://example.com/soup'] }
    ]);
    r.listeners.event({
      pubkey,
      kind: 30023,
      tags: [
        ['d', 'soup'],
        ['r', 'https://example.com/soup']
      ]
    });
    expect(await result).toMatch(/^\/recipe\/naddr/);
    expect(r.stop).toHaveBeenCalledOnce();
  });
  it('does not mistake another cook or an unrelated source for a duplicate', async () => {
    const r = relay();
    const result = findSourceDuplicate(r.ndk, pubkey, 'https://example.com/soup');
    r.listeners.event({
      pubkey: 'b'.repeat(64),
      kind: 30023,
      tags: [
        ['d', 'soup'],
        ['r', 'https://example.com/soup']
      ]
    });
    r.listeners.eose();
    expect(await result).toBeNull();
  });
  const link = 'https://example.com/soup';
  const recipe = (d: string, r: string[] = [link]) => ({
    pubkey,
    kind: 30023,
    tags: [['d', d], ...r.map((url) => ['r', url])]
  });
  const opened = (href: string | null) =>
    href && (nip19.decode(href.split('/').pop()!).data as { identifier: string }).identifier;

  it('lets a published recipe be edited when another one has the same link', async () => {
    // Whichever comes first, and also when the published one has no link yet.
    for (const events of [
      [recipe('soup'), recipe('soup-2')],
      [recipe('soup-2'), recipe('soup')],
      [recipe('soup-2'), recipe('soup', [])]
    ]) {
      const r = relay();
      const result = findSourceDuplicate(r.ndk, pubkey, link, 'soup');
      expect(r.subscribe.mock.calls[0][0]).toMatchObject([
        { authors: [pubkey], '#r': [link] },
        { authors: [pubkey], '#d': ['soup'] }
      ]);
      for (const event of events) r.listeners.event(event);
      r.listeners.eose();
      expect(await result).toBeNull();
      expect(r.stop).toHaveBeenCalledOnce();
    }
  });
  it('lets one be edited from a synced draft, on a device that has nothing else', async () => {
    const draft = {
      id: 'draft_1',
      title: 'Soup',
      images: [],
      tags: [],
      summary: '',
      chefsnotes: '',
      preptime: '',
      cooktime: '',
      servings: '',
      ingredients: ['1 leek'],
      directions: ['Boil.'],
      additionalMarkdown: '',
      sourceUrl: link,
      address: `30023:${pubkey}:soup`,
      createdAt: 1000,
      updatedAt: 1000
    };
    const synced = parseRecipeToDraft(
      JSON.parse(await encryptDraftContent(draft, pubkey)),
      draft.id
    );
    const { identifier } = recipeAddress(synced.address, pubkey, synced.title);
    expect(identifier).toBe('soup');
    const r = relay();
    const result = findSourceDuplicate(r.ndk, pubkey, synced.sourceUrl ?? '', identifier);
    r.listeners.event(recipe('soup-2'));
    r.listeners.event(recipe('soup'));
    expect(await result).toBeNull();
    expect(r.subscribe).toHaveBeenCalledOnce();
  });
  it('still stops a new recipe, whose draft has an address before it is published', async () => {
    const { identifier } = recipeAddress(undefined, pubkey, 'Soup', 'draft_1');
    const r = relay();
    const result = findSourceDuplicate(r.ndk, pubkey, link, identifier);
    r.listeners.event(recipe('soup'));
    r.listeners.event(recipe('soup-2'));
    // Somebody else's recipe at the same address isn't this one.
    r.listeners.event({ ...recipe(identifier), pubkey: 'b'.repeat(64) });
    r.listeners.eose();
    expect(opened(await result)).toBe('soup');
  });
  it('still stops a new recipe when a relay never finishes', async () => {
    vi.useFakeTimers();
    try {
      const r = relay();
      const result = findSourceDuplicate(r.ndk, pubkey, link, 'new', 100);
      r.listeners.event(recipe('soup'));
      await vi.advanceTimersByTimeAsync(100);
      expect(opened(await result)).toBe('soup');
    } finally {
      vi.useRealTimers();
    }
  });
  it('stops a silent subscription at its bound', async () => {
    vi.useFakeTimers();
    try {
      const r = relay();
      const result = findSourceDuplicate(r.ndk, pubkey, 'https://example.com/soup', undefined, 100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await result).toBeNull();
      expect(r.stop).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
