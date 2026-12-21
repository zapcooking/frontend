import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, getPublicKey } from 'nostr-tools';
import type { NostrEvent } from '$lib/relayCollect';
import { isBlank, loadBiteDraft, newBiteDraft, saveBiteDraft, type BiteDraft } from './draft';
import { biteTemplate, biteTitle, isUpToDate } from './event';
import { linkedRecipe } from './links';
import { postBite, type PostSteps } from './post';
import { clipKey, titleToShow, whyNotABite } from './rules';
import { ana } from './testClip';
import { ZAP_COOKING_HANDLER_ADDRESS } from '$lib/nip89';

vi.mock('$app/environment', () => ({ browser: true }));

const me = getPublicKey(ana);
const START = 1_800_000_000;
const video = { url: 'https://v.example/a.mp4', mime: 'video/mp4', size: 900, duration: 12.34 };
const fresh = (): BiteDraft => ({ ...newBiteDraft(), caption: ' Plum cake \nYum' });

/** One relay that behaves like a real one: the newest per address wins. */
function world() {
  const posts = new Map<string, NostrEvent>();
  const w = {
    posts,
    clock: START,
    uploads: 0,
    signed: 0,
    sent: [] as NostrEvent[],
    draft: null as BiteDraft | null,
    upload: async () => video,
    sign: async (t: Parameters<PostSteps['sign']>[0]) =>
      JSON.parse(JSON.stringify(finalizeEvent(t, ana))) as NostrEvent,
    stopped: () => false,
    /** What happens to the event, and what we hear back. */
    relay: 'takes it' as 'takes it' | 'unreachable' | 'takes it, says nothing' | 'says too old',
    steps: {} as PostSteps
  };
  const keep = (e: NostrEvent) => {
    const held = posts.get(clipKey(e));
    if (!held || e.created_at > held.created_at) posts.set(clipKey(e), e);
  };
  w.steps = {
    upload: () => (w.uploads++, w.upload()),
    sign: (t) => (w.signed++, w.sign(t)),
    save: (d) => (w.draft = d),
    stopped: () => w.stopped(),
    now: () => w.clock,
    send: async (e) => {
      w.sent.push(e);
      if (w.relay === 'unreachable') return { saved: [], refused: ['connection error'] };
      if (w.relay === 'says too old' && e.created_at < w.clock - 60)
        return { saved: [], refused: ['invalid: created_at too far off'] };
      keep(e);
      return w.relay === 'takes it, says nothing'
        ? { saved: [], refused: ['publish timed out awaiting OK'] }
        : { saved: ['wss://nos.lol'], refused: [] };
    },
    find: async (id) => ([...posts.values()].some((e) => e.id === id) ? ['wss://nos.lol'] : [])
  };
  return w;
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('posting a Bite ends with exactly one post', () => {
  it('when all goes well', async () => {
    const w = world();
    const result = await postBite(fresh(), w.steps);
    expect(result).toMatchObject({ status: 'live', saved: ['wss://nos.lol'], of: 3 });
    expect(w.posts.size).toBe(1);
  });

  it('when the upload fails, then works', async () => {
    const w = world();
    const draft = fresh();
    w.upload = async () => Promise.reject(new Error('offline'));
    expect(await postBite(draft, w.steps)).toEqual({ status: 'upload-failed' });
    expect(w.signed + w.posts.size).toBe(0);
    w.upload = async () => video;
    expect(await postBite(w.draft ?? draft, w.steps)).toMatchObject({ status: 'live' });
    expect(w.posts.size).toBe(1);
  });

  it('when publishing fails, without uploading or signing again', async () => {
    const w = world();
    w.relay = 'unreachable';
    expect(await postBite(fresh(), w.steps)).toEqual({ status: 'publish-failed' });
    expect(w.draft).toMatchObject({ caption: ' Plum cake \nYum', video });
    w.relay = 'takes it';
    w.clock += 3600;
    expect(await postBite(w.draft!, w.steps)).toMatchObject({ status: 'live' });
    expect([w.uploads, w.signed, w.posts.size]).toEqual([1, 1, 1]);
    expect(w.sent[1]).toEqual(w.sent[0]);
  });

  it('when a relay takes it but the answer is lost', async () => {
    const w = world();
    w.relay = 'takes it, says nothing';
    expect(await postBite(fresh(), w.steps)).toMatchObject({ status: 'live' });
    expect(w.posts.size).toBe(1);
  });

  it('when even looking for it fails, and it is sent again', async () => {
    const w = world();
    w.relay = 'takes it, says nothing';
    const find = w.steps.find;
    w.steps.find = async () => Promise.reject(new Error('offline'));
    expect(await postBite(fresh(), w.steps)).toEqual({ status: 'publish-failed' });
    w.steps.find = find;
    expect(await postBite(w.draft!, w.steps)).toMatchObject({ status: 'live' });
    expect(w.posts.size).toBe(1);
    expect(w.signed).toBe(1);
  });

  it('when it is changed after a lost answer', async () => {
    const w = world();
    w.relay = 'takes it, says nothing';
    w.steps.find = async () => [];
    await postBite(fresh(), w.steps);
    w.relay = 'takes it';
    w.clock -= 100; // even if the clock went back
    const result = await postBite({ ...w.draft!, caption: 'Plum tart' }, w.steps);
    expect(result).toMatchObject({ status: 'live' });
    expect(w.posts.size).toBe(1);
    const [post] = w.posts.values();
    expect(post.tags).toContainEqual(['title', 'Plum tart']);
    expect(post.created_at).toBe(START + 1);
    expect(post.tags).toContainEqual(['published_at', String(START)]);
  });

  it('when relays say the saved event is too old', async () => {
    const w = world();
    w.relay = 'unreachable';
    await postBite(fresh(), w.steps);
    w.relay = 'says too old';
    w.clock += 7200;
    expect(await postBite(w.draft!, w.steps)).toMatchObject({ status: 'live' });
    expect([w.uploads, w.signed, w.posts.size]).toEqual([1, 2, 1]);
  });

  it('when Post is tapped twice', async () => {
    const w = world();
    const draft = fresh();
    const both = await Promise.all([postBite(draft, w.steps), postBite(draft, w.steps)]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect([w.uploads, w.signed, w.sent.length, w.posts.size]).toEqual([1, 1, 1, 1]);
  });

  it('when the app closes after the upload', async () => {
    const w = world();
    let closed = false;
    w.upload = async () => ((closed = true), video);
    w.stopped = () => closed;
    expect(await postBite(fresh(), w.steps)).toEqual({ status: 'stopped' });
    expect(w.draft?.video).toEqual(video);
    expect(w.posts.size).toBe(0);
    closed = false;
    w.upload = async () => Promise.reject(new Error('should not upload again'));
    expect(await postBite(w.draft!, w.steps)).toMatchObject({ status: 'live' });
    expect(w.posts.size).toBe(1);
  });

  it('when the app closes while the poster is uploading', async () => {
    const w = world();
    let closed = false;
    w.stopped = () => closed;
    let finish: (url: string) => void = () => {};
    const poster = vi.fn(() => new Promise<string>((go) => (finish = go)));
    const posting = postBite(fresh(), { ...w.steps, poster });
    await vi.waitFor(() => expect(poster).toHaveBeenCalled());
    expect(w.draft?.video).toEqual(video);
    closed = true;
    const left = (w.draft = { ...w.draft!, caption: 'Changed after coming back' });
    finish('https://v.example/a.jpg');
    expect(await posting).toEqual({ status: 'stopped' });
    expect(w.draft).toBe(left);
    closed = false;
    expect(await postBite(w.draft!, w.steps)).toMatchObject({ status: 'live' });
    expect([w.uploads, w.posts.size]).toEqual([1, 1]);
  });

  it('with its poster, or without one that failed', async () => {
    for (const [poster, image] of [
      [async () => 'https://v.example/a.jpg', 'image https://v.example/a.jpg'],
      [async () => Promise.reject(new Error('no')), undefined]
    ] as const) {
      const w = world();
      expect(await postBite(fresh(), { ...w.steps, poster })).toMatchObject({ status: 'live' });
      const imeta = w.sent[0].tags.find((t) => t[0] === 'imeta')!;
      expect(imeta.find((s) => s.startsWith('image '))).toBe(image);
    }
  });

  it('nothing is sent when the account changes while signing', async () => {
    const w = world();
    let changed = false;
    const sign = w.sign;
    w.sign = async (t) => ((changed = true), sign(t));
    w.stopped = () => changed;
    expect(await postBite(fresh(), w.steps)).toEqual({ status: 'stopped' });
    expect(w.sent).toEqual([]);
  });

  it('a declined signature keeps the upload', async () => {
    const w = world();
    w.sign = async () => Promise.reject(new Error('declined'));
    expect(await postBite(fresh(), w.steps)).toEqual({ status: 'publish-failed' });
    expect(w.draft?.video).toEqual(video);
  });
});

describe('the event', () => {
  const recipe = `30023:${me}:plum-cake`;
  const draft = {
    ...fresh(),
    video: { ...video, dim: { w: 720, h: 1280 } },
    recipe: { a: recipe, title: 'Plum Cake' }
  };
  const event = biteTemplate(draft, START);
  it('follows the contract', () => {
    expect(event).toEqual({
      kind: 34236,
      created_at: START,
      content: 'Plum cake \nYum',
      tags: [
        ['d', draft.d],
        ['title', 'Plum cake'],
        ['published_at', String(START)],
        ['alt', 'Cooking video: Plum cake'],
        ['duration', '12.3'],
        [
          'imeta',
          'url https://v.example/a.mp4',
          'm video/mp4',
          'dim 720x1280',
          'size 900',
          'duration 12.3'
        ],
        ['t', 'zapcooking'],
        ['t', 'foodstr'],
        ['a', recipe, 'wss://nos.lol'],
        ['client', 'Zap Cooking', ZAP_COOKING_HANDLER_ADDRESS]
      ]
    });
  });
  it('is named after the caption, then the recipe, then nothing', () => {
    const named = (caption: string, recipe: string | null) =>
      biteTemplate(
        { ...draft, caption, recipe: recipe ? { a: 'x', title: recipe } : null },
        START
      ).tags.filter((t) => t[0] === 'title' || t[0] === 'alt');
    expect(named('Best toast\nButter it', 'Toast')).toEqual([
      ['title', 'Best toast'],
      ['alt', 'Cooking video: Best toast']
    ]);
    expect(named('  ', ' Plum Cake ')).toEqual([
      ['title', 'Plum Cake'],
      ['alt', 'Cooking video: Plum Cake']
    ]);
    expect(named('', null)).toEqual([['alt', 'Cooking video']]);
  });
  it('cuts a long title at a word', () => {
    const title = (caption: string) => biteTitle({ caption, recipe: null });
    const exact = `${'word '.repeat(19)}12345`;
    expect(title(exact)).toBe(exact);
    expect(title(`${exact} more`)).toBe(exact);
    expect(title(`${exact}6`)).toBe('word '.repeat(19).trim());
    expect([...title('🍞'.repeat(120))]).toHaveLength(100);
  });
  it('is not shown twice when the caption starts with the title', () => {
    for (const caption of ['Plum cake', 'Plum cake\nYum', `${'long words '.repeat(20)}`])
      expect(titleToShow(biteTitle({ caption, recipe: null }), caption)).toBe('');
    expect(titleToShow('Plum cake', 'Yum')).toBe('Plum cake');
    expect(titleToShow('Plum cake', '')).toBe('Plum cake');
    expect(titleToShow(undefined, 'Yum')).toBe('');
  });
  it('qualifies for /bites, and its recipe is found', () => {
    expect(whyNotABite({ ...event, id: '', pubkey: me }, START)).toBe(null);
    expect(linkedRecipe(event.tags)).toBe(recipe);
  });
  it('a hashtag in the caption stays text', () => {
    const tags = biteTemplate({ ...draft, caption: '#nsfw #cake' }, START).tags;
    expect(tags.filter((t) => t[0] === 't')).toHaveLength(2);
  });
  it('knows when the signed one is out of date', () => {
    const signed = { ...event, id: 'x', sig: 'x', pubkey: me };
    expect(isUpToDate({ ...draft, signed })).toBe(true);
    expect(isUpToDate({ ...draft, signed, caption: 'Plum cake \nYum  ' })).toBe(true);
    for (const change of [
      { caption: 'Tart' },
      { caption: '' },
      { recipe: null },
      { video: { ...video, url: 'https://v.example/b.mp4' } }
    ])
      expect(isUpToDate({ ...draft, signed, ...change })).toBe(false);
  });
});

describe('the saved draft', () => {
  beforeEach(() => {
    const held = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => held.get(k) ?? null,
      setItem: (k: string, v: string) => void held.set(k, v),
      removeItem: (k: string) => void held.delete(k)
    });
  });
  it('is only there for the account that made it', () => {
    const draft = fresh();
    expect(saveBiteDraft('ana', draft)).toBe(true);
    expect(loadBiteDraft('ana')).toEqual(draft);
    expect(loadBiteDraft('ben')).toBe(null);
  });
  it('an empty one is not kept', () => {
    saveBiteDraft('ana', fresh());
    const blank = newBiteDraft();
    expect(isBlank(blank)).toBe(true);
    saveBiteDraft('ana', blank);
    expect(loadBiteDraft('ana')).toBe(null);
  });
  it('one from when Bites had a title keeps its words', () => {
    const { caption: _, media: __, ...old } = fresh();
    localStorage.setItem(
      'zapcooking_bite_draft:ana',
      JSON.stringify({ ...old, title: 'Plum cake', caption: 'Yum' })
    );
    const draft = loadBiteDraft('ana')!;
    expect(draft).toMatchObject({ d: old.d, caption: 'Plum cake\nYum', media: null });
    expect(draft).not.toHaveProperty('title');
  });
  it('one this device will not store lasts until the page closes', () => {
    const draft = fresh();
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    expect(saveBiteDraft('ana', draft)).toBe(false);
    expect(loadBiteDraft('ana')).toEqual(draft);
    expect(loadBiteDraft('ben')).toBe(null);
    saveBiteDraft('ana', null);
    expect(loadBiteDraft('ana')).toBe(null);
  });
  it('a damaged one is ignored', () => {
    localStorage.setItem('zapcooking_bite_draft:ana', '{"d":');
    expect(loadBiteDraft('ana')).toBe(null);
  });
});
