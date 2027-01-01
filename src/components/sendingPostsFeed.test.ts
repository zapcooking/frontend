// @vitest-environment jsdom
/** Which feed previews a post on its way out, for whom, and what it loads before it is out. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import type { Writable } from 'svelte/store';

// The first test to load a component waits for it to compile.
vi.setConfig({ testTimeout: 30000 });

// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/contentProcessor', () => ({ processContentWithProfiles: async () => {} }));
vi.mock('./Avatar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./CustomName.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./NoteEmbed.svelte', () => import('../test/Loads.svelte'));
vi.mock('./LinkPreview.svelte', () => import('../test/Loads.svelte'));
vi.mock('./VideoPreview.svelte', () => import('../test/Loads.svelte'));
vi.mock('./TwitterEmbed.svelte', () => import('../test/Loads.svelte'));
vi.mock('./YouTubeEmbed.svelte', () => import('../test/Loads.svelte'));
vi.mock('./MediaCarousel.svelte', () => import('../test/Loads.svelte'));

import { userPublickey } from '$lib/nostr';
import { addSendingPost, forgetSent, markSendingPost, sendingPosts } from '$lib/stores/sendingPosts';
import { get } from 'svelte/store';
import { nip19 } from 'nostr-tools';
import SendingPosts from './SendingPosts.svelte';

const ME = 'a'.repeat(64);
const signedIn = userPublickey as Writable<string>;
const add = (content: string, over = {}) =>
  addSendingPost({ pubkey: ME, targetId: null, kind: 1, content, tags: [], state: 'mining', ...over });
let feed: SendingPosts;
const show = (props = {}) => (feed = new SendingPosts({ target: document.body, props }));
const shown = () => [...document.querySelectorAll('article .note-content')].map((n) => n.textContent!.trim());

beforeEach(() => signedIn.set(ME));
afterEach(() => {
  feed?.$destroy();
  for (const p of get(sendingPosts)) markSendingPost(p.id, 'sent');
  forgetSent(() => true);
});

it('shows a Pantry only post or poll in the Pantry feed alone, also after switching feeds', async () => {
  add('For members', { pantryOnly: true });
  add('Members vote', { pantryOnly: true, kind: 1068, tags: [['option', 'a', 'Ham']] });
  add('For everyone');
  show();
  expect(shown()).toEqual(['For everyone']);
  feed.$set({ pantry: true });
  await tick();
  expect(shown()).toEqual(['For members', 'Members vote']);
  feed.$set({ pantry: false });
  await tick();
  expect(shown()).toEqual(['For everyone']);
});

it('shows a reply in its own thread, wherever it goes', () => {
  add('A reply', { targetId: 'note' });
  add('A members reply', { targetId: 'note', pantryOnly: true });
  add('A post');
  show({ targets: ['note'] });
  expect(shown()).toEqual(['A reply', 'A members reply']);
});

it('shows it to nobody but its author', async () => {
  add('Mine');
  show();
  expect(shown()).toEqual(['Mine']);
  signedIn.set('b'.repeat(64));
  await tick();
  expect(shown()).toEqual([]);
});

it('looks nothing up until the post is out, then shows it all', async () => {
  const quoted = nip19.noteEncode('c'.repeat(64));
  const id = add(
    `Look at https://mid.example/a today\nhttps://own.example/b\nhttps://pics.example/c.jpg\n` +
      `https://pics.example/d.mp4\nhttps://youtu.be/dQw4w9WgXcQ\nnostr:${quoted}`
  );
  show();
  const loads = () => document.querySelectorAll('article [data-loads], article img, article video, article iframe').length;
  expect(loads()).toBe(0);
  expect(shown()[0]).toContain('https://mid.example/a');
  expect(shown()[0]).toContain('2 attachments');
  markSendingPost(id, 'sending');
  await tick();
  expect(loads()).toBe(0);
  markSendingPost(id, 'sent');
  await tick();
  const all = [...document.querySelectorAll<HTMLElement>('article [data-loads]')].map((e) => e.dataset.loads).join(' ');
  for (const part of ['mid.example', 'own.example', 'c.jpg', 'd.mp4', quoted]) expect(all).toContain(part);
});

it('shows a custom emoji in it as its picture', () => {
  const url = 'https://i.example/soup.png';
  add('Dinner :soup:', { tags: [['emoji', 'soup', url]] });
  show();
  expect(document.querySelector<HTMLImageElement>('article img.custom-emoji')!.src).toBe(url);
});
