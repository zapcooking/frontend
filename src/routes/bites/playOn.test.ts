// @vitest-environment jsdom

/** /bites, the real page and player: one tap, then the next clips play as they come into view. */
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';

// Node gets Svelte's server build, where onMount does nothing.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));

const h = vi.hoisted(() => ({
  bites: [] as unknown[],
  reported: null as unknown as Writable<ReadonlySet<string>>,
  load: null as unknown as () => void
}));
const nothing = vi.hoisted(() => async () => ({
  default: (await import('../../test/Nothing.svelte')).default
}));
vi.mock('../../components/Avatar.svelte', () => nothing());
vi.mock('../../components/CustomName.svelte', () => nothing());
vi.mock('../../components/PostActionsMenu.svelte', () => nothing());
vi.mock('../../components/Button.svelte', () => nothing());
vi.mock('../../components/PanLoader.svelte', () => nothing());
vi.mock('../../components/bites/BiteDeleteModal.svelte', () => nothing());
vi.mock('../../components/bites/BiteRecipeLink.svelte', () => nothing());
vi.mock('../../components/bites/BiteShareButton.svelte', () => nothing());
vi.mock('../../components/FreshReportModal.svelte', () => nothing());
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/profileStore', async () => {
  const { readable } = await import('svelte/store');
  return { profileFor: () => readable(null), nameLabelFor: () => ({ text: 'Ana' }) };
});
vi.mock('$lib/auth/requireAuth', () => ({ requireAuth: async () => true }));
vi.mock('$lib/hiddenListClient', () => ({ hiddenListReady: async () => {} }));
vi.mock('$lib/bites/composerStore', async () => {
  const { writable } = await import('svelte/store');
  return {
    bitePosting: writable(null),
    savedBiteDraft: writable(null),
    isPosting: () => false,
    openBiteComposer: () => {}
  };
});
vi.mock('$lib/muteListStore', async () => {
  const { writable } = await import('svelte/store');
  return { muteListStore: { ...writable(), load: () => h.load() } };
});
vi.mock('$lib/deletedPosts', async () => {
  const { writable } = await import('svelte/store');
  h.reported = writable(new Set<string>());
  return { reportedPosts: h.reported };
});
vi.mock('$lib/bites/feed', () => ({
  BitesFeed: class {
    constructor(private options: { onChange: (state: unknown) => void }) {}
    async more() {
      this.options.onChange({ bites: h.bites, loading: false, done: true, answered: true });
    }
    stop() {}
    recheck() {}
  }
}));

import { userPublickey } from '$lib/nostr';
import { muteListStore } from '$lib/muteListStore';
import type { MuteList } from '$lib/muteFilter';
import Page from './+page.svelte';

interface MuteListState {
  muteList: MuteList | null;
  loading: boolean;
  error: string | null;
  lastFetched: number | null;
}

const HEIGHT = 100;
const ME = 'e'.repeat(64);
const mutes = muteListStore as unknown as Writable<MuteListState>;
const loaded = (more: Partial<MuteList> = {}): MuteListState => ({
  muteList: { pubkeys: [], words: [], tags: [], threads: [], ...more },
  loading: false,
  error: null,
  lastFetched: 1
});
const NOT_LOADED: MuteListState = {
  muteList: null,
  loading: false,
  error: null,
  lastFetched: null
};

const playing = new Set<HTMLMediaElement>();
/** What the browser refuses to play. */
let refuse: (video: HTMLMediaElement) => boolean = () => false;
let reducedMotion = false;
let hidden = false;
let component: Page | null = null;

const author = (i: number) => String(i).repeat(64);
const bite = (i: number) => ({
  key: `clip-${i}`,
  relays: [],
  event: {
    id: String(i).padStart(64, 'f'),
    pubkey: author(i),
    kind: 34236,
    created_at: 1000 - i,
    sig: '',
    content: `caption ${i}`,
    tags: [
      ['d', `clip-${i}`],
      ['imeta', `url https://media.example/${i}.mp4`, 'm video/mp4', 'dim 540x960']
    ]
  }
});

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((go) => setTimeout(go));
  await tick();
};
const scroller = () => document.querySelector<HTMLElement>('[data-testid=bites-feed]')!;
const slide = () => scroller().children[Math.round(scroller().scrollTop / HEIGHT)];
/** A browser pauses a video that leaves the page. */
const onPage = () => [...playing].filter((video) => video.isConnected);
const nowPlaying = () =>
  onPage()
    .map((video) => video.src.match(/(\d)\.mp4$/)![1])
    .join();
const waits = () => !onPage().length && !!slide().querySelector('.feed-play-icon');

async function open() {
  component = new Page({ target: document.body });
  await settle();
}
async function swipeTo(i: number) {
  scroller().scrollTop = i * HEIGHT;
  scroller().dispatchEvent(new Event('scroll'));
  await settle();
}
async function tap() {
  slide().querySelector<HTMLElement>('.feed-play')!.click();
  await settle();
}
async function lookAway(away: boolean) {
  hidden = away;
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
}
beforeEach(() => {
  h.bites = [1, 2, 3, 4, 5].map(bite);
  h.load = vi.fn();
  h.reported.set(new Set());
  userPublickey.set('');
  mutes.set(NOT_LOADED);
  refuse = () => false;
  reducedMotion = false;
  hidden = false;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private tell: (entries: unknown[]) => void) {}
      observe(target: Element) {
        queueMicrotask(() => this.tell([{ target, contentRect: { width: 56, height: HEIGHT } }]));
      }
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal('matchMedia', () => ({ matches: reducedMotion }));
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(HEIGHT);
  const media = HTMLMediaElement.prototype;
  vi.spyOn(media, 'play').mockImplementation(async function (this: HTMLMediaElement) {
    if (refuse(this)) throw new DOMException('', 'NotAllowedError');
    playing.add(this);
    this.dispatchEvent(new Event('play'));
  });
  vi.spyOn(media, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    if (playing.delete(this)) this.dispatchEvent(new Event('pause'));
  });
  vi.spyOn(media, 'load').mockImplementation(() => {});
  vi.spyOn(media, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return !playing.has(this);
  });
});
afterEach(() => {
  component?.$destroy();
  component = null;
  playing.clear();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('one tap, then the next clips', () => {
  it('plays nothing until the first tap, then each clip as it comes into view', async () => {
    await open();
    expect(waits()).toBe(true);
    await swipeTo(1);
    expect(waits()).toBe(true);
    await tap();
    expect(nowPlaying()).toBe('2');
    await swipeTo(2);
    expect(nowPlaying()).toBe('3');
    await swipeTo(3);
    expect(nowPlaying()).toBe('4');
    await swipeTo(0);
    expect(nowPlaying()).toBe('1');
  });

  it('starts over when the page is opened again', async () => {
    await open();
    await tap();
    await swipeTo(1);
    component!.$destroy();
    playing.clear();
    document.body.innerHTML = '';
    await open();
    expect(waits()).toBe(true);
    await swipeTo(1);
    expect(waits()).toBe(true);
  });

  it('keeps the sound as it was switched', async () => {
    await open();
    await tap();
    slide().querySelector<HTMLElement>('[aria-label="Turn sound on"]')!.click();
    await settle();
    expect(nowPlaying()).toBe('1');
    await swipeTo(1);
    expect(nowPlaying()).toBe('2');
    expect(onPage()[0].muted).toBe(false);
  });

  it('plays on without sound where the browser wants a tap for sound', async () => {
    await open();
    await tap();
    slide().querySelector<HTMLElement>('[aria-label="Turn sound on"]')!.click();
    await settle();
    refuse = (video) => !video.muted;
    await swipeTo(1);
    expect(nowPlaying()).toBe('2');
    expect(onPage()[0].muted).toBe(true);
    expect(slide().querySelector('[aria-label="Turn sound on"]')).not.toBeNull();
  });

  it('shows the play button when the browser refuses to play', async () => {
    await open();
    await tap();
    refuse = () => true;
    await swipeTo(1);
    expect(waits()).toBe(true);
    // Another tab and back doesn't start it either.
    refuse = () => false;
    await lookAway(true);
    await lookAway(false);
    expect(waits()).toBe(true);
  });

  it('goes on after another tab, unless the clip was paused', async () => {
    await open();
    await tap();
    await swipeTo(1);
    await lookAway(true);
    expect(onPage().length).toBe(0);
    await lookAway(false);
    expect(nowPlaying()).toBe('2');
    await tap();
    await lookAway(true);
    await lookAway(false);
    expect(waits()).toBe(true);
    // Coming back to it by a swipe is another matter.
    await swipeTo(0);
    await swipeTo(1);
    expect(nowPlaying()).toBe('2');
  });
});

describe('for everyone', () => {
  for (const [what, state] of Object.entries({
    'nothing muted': loaded(),
    'something muted': loaded({ words: [{ type: 'word', value: 'liver' }] }),
    'a mute list that is still loading': { ...NOT_LOADED, loading: true },
    'a mute list that failed to load': { ...loaded(), error: 'no', lastFetched: null }
  })) {
    it(`signed in, with ${what}`, async () => {
      userPublickey.set(ME);
      mutes.set(state);
      await open();
      expect(waits()).toBe(true);
      await tap();
      await swipeTo(1);
      expect(nowPlaying()).toBe('2');
    });
  }

  it('with a reported clip and a muted person, whose clips stay out', async () => {
    userPublickey.set(ME);
    mutes.set(loaded({ pubkeys: [{ type: 'pubkey', value: author(2) }] }));
    h.reported.set(new Set([bite(3).event.id]));
    await open();
    await tap();
    expect(nowPlaying()).toBe('1');
    await swipeTo(1);
    expect(nowPlaying()).toBe('4');
    expect(scroller().textContent).not.toMatch(/caption [23]/);
  });

  it('goes on after a mute, a report or signing in along the way', async () => {
    await open();
    await tap();
    expect(h.load).not.toHaveBeenCalled();
    userPublickey.set(ME);
    await settle();
    expect(h.load).toHaveBeenCalledTimes(1);
    expect(nowPlaying()).toBe('1');
    mutes.set(loaded({ pubkeys: [{ type: 'pubkey', value: author(1) }] }));
    await settle();
    expect(nowPlaying()).toBe('2');
    h.reported.set(new Set([bite(3).event.id]));
    await settle();
    await swipeTo(1);
    expect(nowPlaying()).toBe('4');
  });

  it('except with reduced motion: then each clip waits for its own tap', async () => {
    reducedMotion = true;
    await open();
    for (const i of [0, 1, 2]) {
      await swipeTo(i);
      expect(waits()).toBe(true);
      await tap();
      expect(nowPlaying()).toBe(String(i + 1));
    }
  });
});
