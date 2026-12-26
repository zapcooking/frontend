// @vitest-environment jsdom

/** Articles their author marked as sensitive: in lists, and on the article page. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentType } from 'svelte';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({ goto() {}, afterNavigate() {}, beforeNavigate() {} }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({
      subscribe: () => ({ on() {}, stop() {} }),
      fetchEvents: async () => new Set()
    }),
    userPublickey: writable(''),
    getCurrentRelays: () => [],
    ndkConnected: writable(false)
  };
});
vi.mock('$lib/eventFetch', () => ({ buildPoolRelaySet: () => undefined }));
vi.mock('./CustomAvatar.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./AuthorName.svelte', () => import('../test/Nothing.svelte'));
// The parts of the article page that aren't the article.
vi.mock('./AuthorProfile.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./SaveButton.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./comments/CommentThread.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./NoteRepost.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./Recipe/TotalLikes.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./Recipe/RecipeReactionPills.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./Recipe/TopZappers.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./Recipe/TotalZaps.svelte', () => import('../test/Nothing.svelte'));
vi.mock('./Recipe/TotalComments.svelte', () => import('../test/Nothing.svelte'));

import ArticleCard from './ArticleCard.svelte';
import TableCard from './table/ArticleCard.svelte';
import Recipe from './Recipe/Recipe.svelte';
import { curateCover, type ArticleData } from '$lib/articleUtils';
import { fetchAuthorContent } from '$lib/authorContent';
import { revealPost } from '$lib/contentWarning';

const COOK = 'b'.repeat(64);
const PHOTO = 'https://image.nostr.build/secret.jpg';
const LABEL = 'Sensitive content';
let made = 0;
function article(reason: string | null, extra: string[][] = []) {
  const id = (++made).toString(16).padStart(64, '0');
  const tags = [
    ['d', `secret-${made}`],
    ['title', 'secret title'],
    ['summary', 'secret summary'],
    ['image', PHOTO],
    ...(reason === null ? [] : [['content-warning', reason]]),
    ...extra
  ];
  return {
    id,
    kind: 30023,
    pubkey: COOK,
    author: { pubkey: COOK, hexpubkey: COOK, npub: '' },
    created_at: 1_700_000_000 + made,
    content: '## Morning\n\nsecret words',
    tags,
    tagValue: (k: string) => tags.find((t) => t[0] === k)?.[1],
    getMatchingTags: (k: string) => tags.filter((t) => t[0] === k),
    replaceableDTag: () => tags[0][1],
    rawEvent: () => ({ id, tags })
  } as unknown as NDKEvent;
}
const data = (event: NDKEvent) =>
  ({
    event,
    id: event.id,
    title: 'secret title',
    content: event.content,
    preview: 'secret summary',
    author: { pubkey: event.id, npub: '' },
    imageUrl: PHOTO,
    tags: [],
    publishedAt: 1_700_000_000,
    readTimeMinutes: 1,
    articleUrl: '/reads/x'
  }) as ArticleData;

let shown: { $destroy(): void }[] = [];
const page = () => document.body.innerHTML;
const text = () => document.body.textContent ?? '';
function open(component: unknown, props: object) {
  document.body.innerHTML = '';
  shown.push(new (component as ComponentType)({ target: document.body, props }));
}
beforeEach(() => {
  HTMLCanvasElement.prototype.toDataURL = () => '';
});
afterEach(() => {
  shown.forEach((c) => c.$destroy());
  shown = [];
  document.body.innerHTML = '';
});

describe('in lists', () => {
  const cards: [string, (event: NDKEvent) => void][] = [
    ['a card', (event) => open(ArticleCard, { ...data(event), readTime: 1 })],
    [
      'a card with a sized picture',
      (event) => open(ArticleCard, { ...data(event), readTime: 1, routeImage: true })
    ],
    ...(['hero', 'secondary', 'tertiary'] as const).map(
      (size): [string, (event: NDKEvent) => void] => [
        `a ${size} card`,
        (event) => open(TableCard, { article: data(event), size })
      ]
    )
  ];
  for (const [name, show] of cards) {
    it(name, () => {
      show(article(null));
      expect(text()).toContain('secret title');
      expect(page()).toContain('secret.jpg');

      const marked = article('');
      show(marked);
      expect(page()).not.toContain('secret');
      expect(text()).toContain(LABEL);

      // Shown on its own page: the lists show it too.
      revealPost(marked.id);
      show(marked);
      expect(text()).toContain('secret title');
    });
  }

  it('it is never a cover story', () => {
    const marked = data(article('raw meat'));
    const fine = data(article(null));
    const cover = curateCover([marked, fine], true);
    expect(cover?.hero.id).toBe(fine.id);
    expect(cover?.secondary).toEqual([]);
    expect(curateCover([marked], true)).toBeNull();
  });

  it('more from this author', async () => {
    const events = [article(null), article('')];
    const ndk = { fetchEvents: async () => new Set(events) } as unknown as NDK;
    const rows = (await fetchAuthorContent(ndk, COOK)).articles;
    expect(rows.map((r) => [r.title, r.image])).toEqual([
      [LABEL, ''],
      ['secret title', PHOTO]
    ]);
  });
});

describe('the article page', () => {
  const show = () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="Show sensitive content"]');

  it('has one Show for the title, picture and text', async () => {
    open(Recipe, { event: article('raw meat') });
    expect(text()).toContain('raw meat');
    expect(text()).not.toContain('secret');
    expect(page()).not.toContain('secret.jpg');
    expect(document.querySelectorAll('[data-testid="sensitive-cover"]').length).toBe(1);

    show()!.click();
    await vi.waitFor(() => expect(show()).toBeNull());
    for (const part of ['secret title', 'secret summary', 'secret words'])
      expect(text()).toContain(part);
    expect(page()).toContain('secret.jpg');
  });

  it('leaves other articles, and recipes, as they were', () => {
    open(Recipe, { event: article(null) });
    expect(show()).toBeNull();
    expect(text()).toContain('secret words');
    open(Recipe, { event: article('x', [['t', 'zapcooking']]) });
    expect(show()).toBeNull();
    expect(text()).toContain('secret title');
  });
});
