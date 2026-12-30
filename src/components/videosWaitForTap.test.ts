// @vitest-environment jsdom

/** Videos in posts and in Bites play only after a tap on that video. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

// Node gets Svelte's server build, where onMount does nothing.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));

import VideoPlayer from './VideoPlayer.svelte';
import VideoPreview from './VideoPreview.svelte';

type Seen = { isIntersecting: boolean; intersectionRatio: number };
/** Each video box, and how to say it scrolled in or out of view. */
const boxes = new Map<Element, (entries: Seen[]) => void>();
const playing = new Set<HTMLMediaElement>();
const mounted: { $destroy(): void }[] = [];
const settle = () => new Promise((go) => setTimeout(go));
const videos = () => [...document.querySelectorAll('video')];

beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private tell: (entries: Seen[]) => void) {}
      observe(box: Element) {
        boxes.set(box, this.tell);
      }
      disconnect() {}
    }
  );
  const media = HTMLMediaElement.prototype;
  vi.spyOn(media, 'play').mockImplementation(async function (this: HTMLMediaElement) {
    playing.add(this);
  });
  vi.spyOn(media, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    playing.delete(this);
  });
  vi.spyOn(media, 'load').mockImplementation(() => {});
  vi.spyOn(media, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return !playing.has(this);
  });
});
afterEach(() => {
  for (const component of mounted.splice(0)) component.$destroy();
  boxes.clear();
  playing.clear();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a video in a post', () => {
  const post = (url: string) => {
    const target = document.body.appendChild(document.createElement('div'));
    const component = new VideoPreview({ target, props: { url } });
    mounted.push(component);
    const box = target.firstElementChild!;
    return {
      component,
      target,
      scroll: async (inView: boolean, share = 1) => {
        boxes.get(box)!([{ isIntersecting: inView, intersectionRatio: inView ? share : 0 }]);
        await settle();
        // The browser has loaded it.
        for (const video of target.querySelectorAll('video')) {
          Object.defineProperty(video, 'readyState', { value: 4, configurable: true });
          for (const name of ['loadedmetadata', 'seeked', 'canplay'])
            video.dispatchEvent(new Event(name));
        }
        await settle();
      },
      press: () => target.querySelector<HTMLElement>('button, [role=button]')!.click()
    };
  };
  const nothingPlays = () => {
    expect(playing.size).toBe(0);
    expect(videos().some((video) => video.autoplay)).toBe(false);
  };

  for (const browser of ['Chrome', 'Safari']) {
    it(`stays paused when it scrolls into view, in ${browser}`, async () => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(`${browser}/18`);
      const one = post('https://media.example/1.mp4');
      await one.scroll(true);
      window.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('touchstart'));
      document.body.click();
      await settle();
      expect(videos().length).toBeGreaterThan(0);
      nothingPlays();
      await one.scroll(false);
      await one.scroll(true);
      nothingPlays();
    });
  }

  it('plays with controls after a tap, and only that one', async () => {
    const one = post('https://media.example/1.mp4');
    const two = post('https://media.example/2.mp4');
    await one.scroll(true);
    await two.scroll(true);
    one.press();
    await settle();
    expect([...playing].map((video) => video.src)).toEqual(['https://media.example/1.mp4']);
    expect(one.target.querySelector('video')!.controls).toBe(true);
    expect(two.target.querySelector('video')!.controls).toBe(false);
    expect(two.target.querySelector('button')).not.toBeNull();
  });

  it('asks the browser to play during the tap, which iPhone Safari needs', async () => {
    const one = post('https://media.example/1.mp4');
    await one.scroll(true);
    playing.clear();
    one.press();
    expect(playing.size).toBe(1);
  });

  it('pauses when it scrolls away and stays paused when it is back', async () => {
    const one = post('https://media.example/1.mp4');
    await one.scroll(true);
    one.press();
    await settle();
    await one.scroll(false);
    expect(playing.size).toBe(0);
    await one.scroll(true);
    nothingPlays();
  });

  it('pauses when it scrolls away after a tap while less than half of it showed', async () => {
    const one = post('https://media.example/1.mp4');
    await one.scroll(true, 0.3);
    one.press();
    await settle();
    await one.scroll(true, 0.25);
    expect(playing.size).toBe(1);
    await one.scroll(false);
    expect(playing.size).toBe(0);
  });

  it('keeps a tap on the playing video away from the post, which would open', async () => {
    const one = post('https://media.example/1.mp4');
    await one.scroll(true);
    one.press();
    await settle();
    const opened = vi.fn();
    one.target.addEventListener('click', opened);
    one.target.querySelector('video')!.click();
    expect(opened).not.toHaveBeenCalled();
  });

  it('does not carry a tap over to another video in its place', async () => {
    const one = post('https://media.example/1.mp4');
    await one.scroll(true);
    one.press();
    await settle();
    playing.clear();
    one.component.$set({ url: 'https://media.example/2.mp4' });
    await settle();
    nothingPlays();
    expect(one.target.querySelector('button')).not.toBeNull();
  });

  it('shows the first frame when there is no picture, or it is missing', async () => {
    for (const url of ['https://media.example/1.mp4', 'https://v.nostr.build/av/1.mp4']) {
      const { target, scroll } = post(url);
      await scroll(true);
      target.querySelector('img')?.dispatchEvent(new Event('error'));
      await settle();
      expect(target.querySelector('img')).toBeNull();
      expect(target.querySelector('video')!.classList.contains('opacity-0')).toBe(false);
    }
  });
});

describe('a Bite', () => {
  const bite = (name: string, active: boolean, poster = true, more: string[][] = []) => {
    const target = document.body.appendChild(document.createElement('div'));
    const imeta = ['imeta', `url https://media.example/${name}.mp4`, 'm video/mp4'];
    if (poster) imeta.push(`image https://media.example/${name}.jpg`);
    const tags = [['d', name], imeta, ...more];
    const event = { kind: 34236, content: '', tags } as unknown as NDKEvent;
    const component = new VideoPlayer({ target, props: { event, feed: true, active } });
    mounted.push(component);
    return {
      component,
      video: target.querySelector('video')!,
      icon: () => target.querySelector('.feed-play-icon'),
      tap: async () => {
        target.querySelector<HTMLElement>('.feed-play')!.click();
        await settle();
      }
    };
  };
  const online = async () => {
    window.dispatchEvent(new Event('online'));
    await settle();
  };

  it('waits for its own tap, also after a swipe from one that plays', async () => {
    const one = bite('1', true);
    const two = bite('2', false);
    await settle();
    expect(playing.size).toBe(0);
    expect(one.icon()).not.toBeNull();
    await one.tap();
    expect([...playing]).toEqual([one.video]);
    expect(one.icon()).toBeNull();

    one.component.$set({ active: false });
    two.component.$set({ active: true });
    await settle();
    expect(playing.size).toBe(0);
    expect(two.icon()).not.toBeNull();
    // Swiping back starts nothing either.
    two.component.$set({ active: false });
    one.component.$set({ active: true });
    await settle();
    expect(playing.size).toBe(0);
    expect(one.icon()).not.toBeNull();
  });

  it('starts nothing when the connection comes back', async () => {
    const one = bite('1', true);
    await settle();
    playing.clear();
    await online();
    expect(playing.size).toBe(0);
    expect(one.icon()).not.toBeNull();
  });

  it('starts nothing when its first address fails and the second one loads', async () => {
    const second = ['imeta', 'url https://media.example/backup.mp4', 'm video/mp4'];
    const one = bite('1', true, true, [second]);
    await settle();
    playing.clear();
    one.video.dispatchEvent(new Event('error'));
    await settle();
    expect(one.video.src).toBe('https://media.example/backup.mp4');
    expect(playing.size).toBe(0);
    expect(one.icon()).not.toBeNull();
  });

  it('goes on after the connection comes back if it was tapped', async () => {
    const one = bite('1', true);
    await settle();
    if (!playing.size) await one.tap();
    playing.clear();
    await online();
    expect([...playing]).toEqual([one.video]);
  });

  it('stays paused when only the sound is switched', async () => {
    const one = bite('1', true);
    one.component.$set({ muted: false });
    await settle();
    expect(playing.size).toBe(0);
    // Played, then paused by the viewer.
    await one.tap();
    await one.tap();
    one.component.$set({ muted: true });
    await settle();
    expect(playing.size).toBe(0);
  });

  it('shows its first frame when it has no poster', async () => {
    const [bare, covered] = [bite('1', true, false), bite('2', false)];
    for (const { video } of [bare, covered]) video.dispatchEvent(new Event('loadedmetadata'));
    expect(bare.video.currentTime).toBeGreaterThan(0);
    expect(covered.video.currentTime).toBe(0);
  });
});
