// @vitest-environment jsdom

/** The real components, each with a post its author marked as sensitive. */
import { readFileSync, readdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import type { ComponentType } from 'svelte';
import type { Writable } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));
// Node gets Svelte's server build, where onMount does nothing.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
const relay = vi.hoisted(() => ({ event: null as unknown }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  // Answers every request with the one post a test put in `relay`.
  const subscribe = () => ({
    stop() {},
    on(name: string, call: (event?: unknown) => void) {
      if (name === 'event' && relay.event) setTimeout(() => call(relay.event));
      if (name === 'eose') setTimeout(call, 5);
    }
  });
  const ndk = {
    subscribe,
    fetchEvent: async () => relay.event,
    fetchEvents: async () => new Set()
  };
  return { ndk: writable(ndk), userPublickey: writable(''), getCurrentRelays: () => [] };
});
vi.mock('$lib/voteCache', async () => {
  const { readable } = await import('svelte/store');
  const none = { counts: new Map(), voters: new Set(), votesByPubkey: new Map(), totalVotes: 0 };
  return { getVoteResults: () => ({ results: readable(none), cleanup() {} }) };
});
vi.mock('$lib/zapPollCache', async () => {
  const { readable } = await import('svelte/store');
  const none = {
    satsByOption: new Map(),
    voters: new Set(),
    votesByPubkey: new Map(),
    totalSats: 0
  };
  return { getZapPollResults: () => ({ results: readable(none), cleanup() {} }) };
});
vi.mock('$lib/stores/groups', async () => {
  const { readable, writable } = await import('svelte/store');
  return {
    sortedGroups: writable([]),
    groupsLoading: readable(false),
    groupsSyncing: readable(false),
    setGroupMetadata() {},
    changeGroupVisibility() {},
    removeGroup() {}
  };
});
vi.mock('$lib/stores/groupZapReceipts', async () => {
  const { readable } = await import('svelte/store');
  return { requestZapReceipts() {}, zapReceiptStore: readable(new Map()) };
});
vi.mock('./CustomAvatar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./CustomName.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./Avatar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./AuthorName.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./ZapModal.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./CheffyNoteReview.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./VideoPreview.svelte', () => import('../test/Nothing.svelte'));

import { sortedGroups } from '$lib/stores/groups';
import CheffyNoteReviewTrigger from './CheffyNoteReviewTrigger.svelte';
import FreshMiniPost from './FreshMiniPost.svelte';
import GroupList from '$lib/components/groups/GroupList.svelte';
import GroupMessage from '$lib/components/groups/GroupMessage.svelte';
import MemoryNoteCard from './MemoryNoteCard.svelte';
import NoteContent from './NoteContent.svelte';
import NoteEmbed from './NoteEmbed.svelte';
import PollDisplay from './PollDisplay.svelte';
import VideoEmbedCard from './VideoEmbedCard.svelte';
import VideoNoteBody from './VideoNoteBody.svelte';
import ZapPollDisplay from './ZapPollDisplay.svelte';

const chats = sortedGroups as unknown as Writable<object[]>;
const COOK = 'b'.repeat(64);
const PHOTO = 'https://image.nostr.build/secret.jpg';
let made = 0;
const post = (kind = 1, tags: string[][] = [], reason: string | null = 'raw meat') => ({
  id: (++made).toString(16).padStart(64, '0'),
  pubkey: COOK,
  author: { hexpubkey: COOK },
  kind,
  created_at: 1_700_000_000,
  content: `secret words ${PHOTO}`,
  tags: reason === null ? tags : [['content-warning', reason], ...tags]
});

let shown: { $destroy(): void }[] = [];
const page = () => document.body.innerHTML;
const covers = () => document.querySelectorAll('[data-testid="sensitive-cover"]').length;
const button = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Show sensitive content"]')!;
function open(component: unknown, props: object) {
  const it = new (component as ComponentType)({ target: document.body, props });
  shown.push(it);
}

beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  relay.event = null;
  // jsdom can't draw; the image helper only asks whether WebP works.
  HTMLCanvasElement.prototype.toDataURL = () => '';
});
afterEach(() => {
  shown.forEach((c) => c.$destroy());
  shown = [];
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('a post', () => {
  it('says why it is covered, and loads no photo until Show', async () => {
    const event = post();
    open(NoteContent, { content: event.content, event });
    expect(document.body.textContent).toContain('Sensitive content');
    expect(document.body.textContent).toContain('raw meat');
    expect(page()).not.toContain('secret');

    // Around it is often a link to the post.
    const opened = vi.fn();
    document.body.addEventListener('click', opened);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    button().dispatchEvent(click);
    document.body.removeEventListener('click', opened);
    expect(opened).not.toHaveBeenCalled();
    expect(click.defaultPrevented).toBe(true);

    await vi.waitFor(() => expect(covers()).toBe(0));
    expect(document.body.textContent).toContain('secret words');
    expect(document.querySelector('img')?.outerHTML).toContain('secret.jpg');
  });

  it('gives no reason when the author gave none', () => {
    const event = post(1, [], '');
    open(NoteContent, { content: event.content, event });
    expect(document.querySelector('.label')?.textContent).toBe('Sensitive content');
    expect(document.querySelector('.reason')).toBeNull();
  });

  it('is not covered without a warning', () => {
    const event = post(1, [], null);
    open(NoteContent, { content: event.content, event });
    expect(covers()).toBe(0);
    expect(page()).toContain('secret words');
  });

  it('stays open wherever it is, while another stays covered', async () => {
    const [one, two] = [post(), post()];
    open(NoteContent, { content: one.content, event: one });
    open(NoteContent, { content: one.content, event: one });
    open(NoteContent, { content: two.content, event: two });
    expect(covers()).toBe(3);
    button().click();
    await vi.waitFor(() => expect(covers()).toBe(1));
    open(NoteContent, { content: one.content, event: one });
    expect(covers()).toBe(1);
  });
});

describe('with one Show for all of it', () => {
  const option = [
    ['option', '1', 'secret option'],
    ['option', '2', 'secret other']
  ];
  const zapOption = [
    ['poll_option', '0', 'secret option'],
    ['poll_option', '1', 'secret other']
  ];
  const video = [
    ['title', 'secret title'],
    ['imeta', 'url https://x.test/secret.mp4', 'm video/mp4', `image ${PHOTO}`]
  ];
  const cases: [string, unknown, () => object][] = [
    ['a poll', PollDisplay, () => ({ event: post(1068, option) })],
    ['a zap poll', ZapPollDisplay, () => ({ event: post(6969, zapOption) })],
    ['a video', VideoNoteBody, () => ({ event: post(22, video) })],
    ['a video marked without a reason', VideoNoteBody, () => ({ event: post(22, video, '') })],
    ['a memory', MemoryNoteCard, () => ({ event: post(), yearsAgo: 1 })],
    [
      'a chat message',
      GroupMessage,
      () => ({ id: post().id, sender: COOK, content: 'secret words', warning: '', created_at: 1 })
    ]
  ];
  for (const [name, component, props] of cases) {
    it(name, async () => {
      open(component, props());
      expect(covers()).toBe(1);
      expect(page()).not.toContain('secret');
      button().click();
      await vi.waitFor(() => expect(covers()).toBe(0));
      expect(page()).toContain('secret');
    });
  }

  const quote = (kind: number, tags: string[][] = []) => {
    const event = post(kind, tags);
    relay.event = event;
    return `nostr:${nip19.neventEncode({ id: event.id, kind })}`;
  };
  for (const [name, kind, tags] of [
    ['a quoted post', 1, []],
    [
      'a quoted article',
      30023,
      [
        ['title', 'secret title'],
        ['image', PHOTO],
        ['d', 'x']
      ]
    ]
  ] as [string, number, string[][]][]) {
    it(name, async () => {
      open(NoteEmbed, { nostrString: quote(kind, tags) });
      await vi.waitFor(() => expect(covers()).toBe(1));
      expect(page()).not.toContain('secret');
      button().click();
      await vi.waitFor(() => expect(covers()).toBe(0));
      expect(page()).toContain('secret');
    });
  }
});

describe('small tiles, where a tap opens the post', () => {
  it('a chat in the list of chats', async () => {
    for (const warning of [undefined, '', 'raw meat']) {
      chats.set([{ id: 'g', name: 'Butchers', messages: [{ content: 'secret words', warning }] }]);
      open(GroupList, {});
      expect(page().includes('secret')).toBe(warning === undefined);
      expect(page().includes('Sensitive content')).toBe(warning !== undefined);
      document.body.innerHTML = '';
    }
  });

  it('a video in a post', () => {
    const video = (reason: string | null) =>
      post(
        22,
        [
          ['title', 'secret title'],
          ['imeta', 'url https://x.test/v.mp4', `image ${PHOTO}`]
        ],
        reason
      );
    open(VideoEmbedCard, { event: video(null) });
    expect(page()).toContain('secret');
    document.body.innerHTML = '';
    open(VideoEmbedCard, { event: video('') });
    expect(page()).not.toContain('secret');
    expect(document.body.textContent).toContain('Sensitive content');
  });

  it('a tile on Fresh', () => {
    const tile = (kind: number, reason: string | null) => {
      document.body.innerHTML = '';
      const raw = post(
        kind,
        [
          ['title', 'secret title'],
          ['image', PHOTO],
          ['d', 'x']
        ],
        reason
      );
      open(FreshMiniPost, { raw, event: raw });
      return page();
    };
    for (const kind of [1, 30023]) {
      expect(tile(kind, null)).toContain('secret');
      expect(tile(kind, '')).not.toContain('secret');
      expect(document.body.textContent).toContain('Sensitive content');
    }
  });
});

it('Cheffy, who opens on the photo, waits for Show', async () => {
  const event = post();
  open(CheffyNoteReviewTrigger, { event });
  expect(document.querySelector('button')).toBeNull();
  open(NoteContent, { content: event.content, event });
  button().click();
  await vi.waitFor(() => expect(covers()).toBe(0));
  expect(document.querySelector('button[aria-label*="Cheffy"]')).not.toBeNull();
});

/**
 * NoteContent covers a post itself, but only when it is given the post. A new
 * place that shows a post's words has to pass `event` or put a cover around it.
 */
it('every place that shows the words of a post can cover them', () => {
  const files = (readdirSync('src', { recursive: true }) as string[]).filter((f) =>
    f.endsWith('.svelte')
  );
  const bare: string[] = [];
  for (const file of files) {
    const text = readFileSync(`src/${file}`, 'utf8');
    for (const use of text.matchAll(/<NoteContent\b[^>]*>/g)) {
      const around = text.slice(0, use.index);
      const inside =
        around.split('<SensitiveCover').length > around.split('</SensitiveCover>').length;
      if (!inside && !/\{event\}|\bevent=/.test(use[0])) bare.push(file);
    }
  }
  expect([...new Set(bare)].sort()).toEqual([
    // The writer's own words, and the post being answered (the new composer replaces both).
    'components/PostComposer.svelte',
    'components/ShareNoteImageCard.svelte', // not used anywhere
    // Only for a plate without a warning; with one, CommentCard shows a covered comment.
    'components/comments/PlatedCommentBody.svelte',
    'components/comments/ReplyComposer.svelte',
    'components/comments/ReplyModal.svelte'
  ]);
});
