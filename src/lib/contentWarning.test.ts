// @vitest-environment jsdom

/** What a sensitive post says of itself where there is no room for a Show button. */
import { describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { nip19 } from 'nostr-tools';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('./recipeOg.server', () => ({ fetchRecipeEventForOg: vi.fn() }));
const drawn = vi.hoisted(() => ({ html: '' }));
vi.mock('html2canvas', () => ({
  default: async (box: HTMLElement) => {
    drawn.html = box.innerHTML;
    return { toBlob: (done: (b: Blob) => void) => done(new Blob(['x'])) };
  }
}));

import {
  SENSITIVE_LABEL,
  contentWarning,
  isCovered,
  previewContent,
  revealPost,
  revealedPosts
} from './contentWarning';
import { parseNotification } from './notificationStore';
import { getNoteOgMeta } from './noteOg.server';
import { getRecipeOgMeta } from './recipeOgMeta';
import { fetchRecipeEventForOg } from './recipeOg.server';
import { resolveReadsOgMeta, resolveRecipeOgMeta } from './recipeOgHtml.server';
import { fetchReplyContext, prefetchReplyContexts } from './replyContext';
import { generateImageFilename, generateNoteImage } from './shareNoteImage';
import { resolveNote, resolveRecipe } from './utils/nostrRefs';

const ME = 'a'.repeat(64);
const COOK = 'b'.repeat(64);
const PHOTO = 'https://image.nostr.build/secret.jpg';
const WARNING = ['content-warning', 'raw meat'];
let made = 0;
const post = (tags: string[][] = [WARNING], more: object = {}) =>
  ({
    id: (++made).toString(16).padStart(64, '0'),
    pubkey: COOK,
    kind: 1,
    created_at: 1_700_000_000,
    content: `secret words ${PHOTO}`,
    tags,
    ...more
  }) as unknown as NDKEvent;
const secret = /secret/;

describe('the warning on a post', () => {
  it('is the reason, or empty without one', () => {
    expect(contentWarning(post([WARNING]))).toBe('raw meat');
    expect(contentWarning(post([['content-warning', '']]))).toBe('');
    expect(contentWarning(post([['content-warning']]))).toBe('');
    expect(contentWarning(post([['content-warning', 'x'.repeat(500)]]))).toHaveLength(120);
    expect(contentWarning(post([['t', 'food']]))).toBeNull();
    expect(contentWarning(null)).toBeNull();
    expect(contentWarning({})).toBeNull();
  });

  it('covers one post until it is shown', () => {
    const [one, two, plain] = [post(), post(), post([])];
    expect(isCovered(one, get(revealedPosts))).toBe(true);
    revealPost(one.id);
    expect(isCovered(one, get(revealedPosts))).toBe(false);
    expect(isCovered(two, get(revealedPosts))).toBe(true);
    expect(isCovered(plain, get(revealedPosts))).toBe(false);
  });

  it('leaves the words of other posts alone', () => {
    expect(previewContent(post([]))).toMatch(secret);
    expect(previewContent(post())).toBe(SENSITIVE_LABEL);
  });
});

describe('previews of a sensitive post', () => {
  it('a notification, in the list and on the phone', () => {
    for (const kind of [1, 1111]) {
      const about = (tags: string[][]) =>
        parseNotification(post([['p', ME], ...tags], { kind }), ME)?.content;
      expect(about([WARNING])).toBe(SENSITIVE_LABEL);
      expect(about([])).toMatch(secret);
    }
  });

  it('the post it replies to', async () => {
    const ndkWith = (note: NDKEvent) =>
      ({
        fetchEvent: async () => note,
        fetchEvents: async () => new Set([note]),
        getUser: () => ({ fetchProfile: async () => {}, profile: null })
      }) as unknown as NDK;
    for (const [tags, says] of [
      [[WARNING], SENSITIVE_LABEL],
      [[], 'secret']
    ] as const) {
      const note = post(tags as unknown as string[][]);
      expect((await fetchReplyContext(ndkWith(note), note.id)).notePreview).toContain(says);
      const other = post(tags as unknown as string[][]);
      const reply = post([['e', other.id, '', 'reply']]);
      const all = await prefetchReplyContexts(ndkWith(other), [reply]);
      expect(all.get(other.id)?.notePreview).toContain(says);
    }
  });

  it('a post or recipe named in a line of text', async () => {
    const note = post([WARNING, ['title', 'secret title']]);
    const ndk = { fetchEvent: async () => note } as unknown as NDK;
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: COOK, identifier: 'pie' });
    expect((await resolveNote(nip19.noteEncode(note.id), ndk))?.title).toBe(SENSITIVE_LABEL);
    expect((await resolveRecipe(naddr, ndk))?.title).toBe(SENSITIVE_LABEL);
  });
});

describe('a shared link to a sensitive post', () => {
  it('shows neither its words nor its photo', () => {
    const photo = ['imeta', `url ${PHOTO}`];
    const card = (tags: string[][]) =>
      JSON.stringify(getNoteOgMeta({ event: post([photo, ...tags]), author: { name: 'Cook' } }));
    expect(card([])).toMatch(secret);
    expect(card([WARNING])).not.toMatch(secret);
    expect(card([WARNING])).toContain(SENSITIVE_LABEL);
  });

  it('nor for a recipe or an article', async () => {
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: COOK, identifier: 'pie' });
    for (const resolve of [resolveRecipeOgMeta, resolveReadsOgMeta]) {
      const card = async (tags: string[][]) => {
        const all = [['title', 'secret title'], ['image', PHOTO], ...tags];
        vi.mocked(fetchRecipeEventForOg).mockResolvedValue(post(all, { kind: 30023 }) as never);
        return JSON.stringify(await resolve(naddr));
      };
      expect(await card([])).toMatch(secret);
      expect(await card([WARNING])).not.toMatch(secret);
      expect(await card([WARNING])).toContain(SENSITIVE_LABEL);
    }
  });

  it('nor in the browser tab and head of the page itself', () => {
    // /r/ (where the Reads page and Fresh open an article) and /recipe/ both use this.
    const head = (tags: string[][]) =>
      JSON.stringify(
        getRecipeOgMeta(
          post([['d', 'secret-pie'], ['title', 'secret title'], ['image', PHOTO], ...tags])
        )
      );
    expect(head([])).toMatch(secret);
    expect(head([WARNING])).not.toMatch(secret);
    expect(getRecipeOgMeta(post()).pageTitle).toBe(`${SENSITIVE_LABEL} - zap.cooking`);
  });
});

it('a picture made of a sensitive post is covered, even when the reader has it open', async () => {
  // jsdom loads no pictures; the drawing waits for them.
  vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
  const none = {
    zaps: { totalAmount: 0, count: 0 },
    reactions: { count: 0 },
    comments: { count: 0 }
  };
  const draw = async (event: NDKEvent) => {
    drawn.html = '';
    await generateNoteImage(event, none as never, 'square', false, 'Cook');
    return drawn.html;
  };
  expect(await draw(post([], { content: 'secret words' }))).toMatch(secret);
  const event = post([WARNING], { content: 'secret words' });
  revealPost(event.id);
  const html = await draw(event);
  expect(html).toContain(SENSITIVE_LABEL);
  expect(html).not.toMatch(secret);
});

it('nor does the name of that file say what it is about', () => {
  expect(generateImageFilename(post([]))).toMatch(secret);
  expect(generateImageFilename(post())).toMatch(/^zap-cooking-sensitive-content-/);
});
