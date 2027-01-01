// @vitest-environment jsdom

/** A tap on a playing video doesn't open the post around it, in a feed or in a reply thread. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComponentType } from 'svelte';

vi.mock('$app/environment', () => ({ browser: true }));
// Node gets Svelte's server build, where onMount does nothing.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
const openNote = vi.hoisted(() => vi.fn());
vi.mock('$lib/shownNotes', () => ({ openNote, rememberNote() {}, rememberedNote: () => null }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const subscribe = () => ({ stop() {}, on() {} });
  const ndk = { subscribe, fetchEvent: async () => null, fetchEvents: async () => new Set() };
  return { ndk: writable(ndk), userPublickey: writable(''), getCurrentRelays: () => [] };
});
vi.mock('./Avatar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./AuthorName.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./CustomName.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./PostActionsMenu.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./NoteActionBar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./NoteReactionPills.svelte', () => import('../test/Nothing.svelte'));

import FreshPostCard from './FreshPostCard.svelte';
import ThreadRow from './comments/ThreadRow.svelte';

const COOK = 'b'.repeat(64);
const event = {
  id: 'a'.repeat(64),
  pubkey: COOK,
  author: { hexpubkey: COOK },
  kind: 1,
  created_at: 1_700_000_000,
  content: 'Dinner tonight https://media.example/1.mp4',
  tags: [],
  sig: ''
};
let shown: { $destroy(): void } | null = null;
let play: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  openNote.mockClear();
  const observer = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  vi.stubGlobal('IntersectionObserver', observer);
  vi.stubGlobal('ResizeObserver', observer);
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  HTMLCanvasElement.prototype.toDataURL = () => '';
});
afterEach(() => {
  shown?.$destroy();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const places: [string, unknown, object][] = [
  ['a feed', FreshPostCard, { event, raw: event, lazy: () => ({ destroy() {} }) }],
  ['a reply thread', ThreadRow, { event, depth: 1, formatTime: () => '1m' }]
];
for (const [name, component, props] of places) {
  it(`in ${name}`, async () => {
    shown = new (component as ComponentType)({ target: document.body, props });
    document.querySelector<HTMLElement>('button[aria-label="Tap to play"]')!.click();
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(1));
    document.querySelector('video')!.click();
    expect(openNote).not.toHaveBeenCalled();
    // The rest of the post still opens it.
    document.querySelector<HTMLElement>('article')!.click();
    expect(openNote).toHaveBeenCalledTimes(1);
  });
}
