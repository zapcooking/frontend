import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeWebSocket, relay, relays } from '$lib/landing/fakeRelay.testutil';
import type { NostrEvent } from '$lib/relayCollect';
import { PAGE_SETTINGS_KIND, type PageSettings } from './kitchenPage';
import {
  MAX_CONTENT_BYTES,
  PAGE_RELAYS,
  loadPageSettings,
  onlyTurnsOff,
  savePageSettings,
  turnPageOff,
  type CurrentSettings,
  type Unsigned
} from './pageSettings';
import { NOW, everywhere, testCook } from './testCook.testutil';

let cook = testCook();
const OWN = 'wss://relay.made-up-cook.com';
const PANTRY = 'wss://pantry.zap.cooking';
const signer = (e: Unsigned) => cook.sign(e.kind, e.tags, e.content, e.created_at);
const sign = vi.fn(async (e: Unsigned): Promise<NostrEvent | null> => signer(e));
let here = true;

const load = async (own: string[] = []) => loadPageSettings(cook.pubkey, own);
const ready = async (own: string[] = []) => {
  const loaded = await load(own);
  if (loaded.state !== 'ready') throw new Error(loaded.state);
  return loaded;
};
const picks = (over: Partial<PageSettings> = {}): PageSettings => ({
  on: true,
  featured: [cook.recipeAddress('b'), cook.recipeAddress('a')],
  collections: [cook.packAddress('one')],
  links: [],
  more: [],
  ...over
});
const save = (
  base: CurrentSettings,
  choices = picks(),
  more: Partial<Parameters<typeof savePageSettings>[0]> = {}
) =>
  savePageSettings({
    pubkey: cook.pubkey,
    own: [],
    choices,
    base,
    sign,
    stillHere: () => here,
    ...more
  });
const sentTo = (url: string) => relays.get(url)?.sent ?? [];
const allSent = () => [...relays.values()].flatMap((r) => r.sent ?? []);

beforeEach(() => {
  cook = testCook();
  here = true;
  sign.mockClear();
  relays.clear();
  vi.stubGlobal('WebSocket', FakeWebSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('loading', () => {
  it('starts empty and off when there has never been a record', async () => {
    everywhere([]);
    expect(await load()).toEqual({
      state: 'ready',
      settings: { on: false, featured: [], collections: [], links: [], more: [] },
      record: null,
      deleted: false
    });
  });

  it('needs two of the three relays the website reads, whatever the others say', async () => {
    everywhere([], 'down');
    relay(PAGE_RELAYS[0], [cook.settings()]);
    relay('wss://nostr.wine', [cook.settings()]);
    relay(OWN, [cook.settings()]);
    expect(await load([OWN])).toEqual({ state: 'unknown' });
    relay(PAGE_RELAYS[1], []);
    expect((await ready()).settings.on).toBe(true);
    relay(PAGE_RELAYS[1], [], 'closed');
    expect(await load()).toEqual({ state: 'unknown' });
  });

  it('takes the newest genuine one, from the cook’s own relays too', async () => {
    everywhere([cook.settings({ page: 'off' })]);
    relay(OWN, [
      cook.settings({ featured: [cook.recipeAddress('a')] }, NOW + 1),
      { ...cook.settings({}, NOW + 9), sig: '0'.repeat(128) }
    ]);
    expect((await ready([OWN])).settings.featured).toEqual([cook.recipeAddress('a')]);
  });

  it('never opens Pantry or a private address', async () => {
    everywhere([]);
    const asked = [PANTRY, 'ws://plain.example', 'wss://192.168.1.4', OWN].map((u) => relay(u));
    await ready([PANTRY, 'ws://plain.example', 'wss://192.168.1.4', OWN, `${OWN}/`]);
    expect(asked.map((r) => r.reqs.length)).toEqual([0, 0, 0, 2]);
  });

  it('is locked when it can’t be read, or is newer than this version knows', async () => {
    everywhere([cook.settings({ schemaVersion: 2 })]);
    expect(await load()).toEqual({ state: 'locked' });
    everywhere([cook.settings({ schemaVersion: 'x' })]);
    expect(await load()).toEqual({ state: 'locked' });
  });

  it('starts empty after a deletion, or a record that was emptied', async () => {
    everywhere([
      cook.settings(),
      cook.sign(5, [['a', `30078:${cook.pubkey}:zapcooking-kitchen-page`]])
    ]);
    expect(await ready()).toMatchObject({ deleted: true, settings: { on: false } });
    everywhere([cook.sign(PAGE_SETTINGS_KIND, [['d', 'zapcooking-kitchen-page']], '')]);
    expect(await ready()).toMatchObject({ deleted: false, settings: { on: false } });
  });
});

describe('saving', () => {
  it('sends one record to the website’s relays and the cook’s own, never Pantry', async () => {
    everywhere([]);
    relay(OWN);
    relay(PANTRY);
    const base = await ready([OWN, PANTRY]);
    const result = await save(base, picks(), { own: [OWN, PANTRY] });
    expect(result.state).toBe('saved');
    await vi.waitFor(() => expect(sentTo(OWN)).toHaveLength(1));
    for (const url of PAGE_RELAYS) expect(sentTo(url)).toHaveLength(1);
    expect([sentTo(PANTRY), sentTo('wss://nostr.wine')]).toEqual([[], []]);
    expect(sign).toHaveBeenCalledTimes(1);
    const record = sentTo(OWN)[0];
    expect(record.tags).toEqual([
      ['d', 'zapcooking-kitchen-page'],
      ['client', 'Zap Cooking']
    ]);
    expect(JSON.parse(record.content)).toEqual({
      schemaVersion: 1,
      page: 'on',
      featured: [cook.recipeAddress('b'), cook.recipeAddress('a')],
      collections: [cook.packAddress('one')]
    });
    expect((await ready()).settings).toEqual(picks());
  });

  it('keeps fields it doesn’t know, and the choices when the page is turned off', async () => {
    everywhere([cook.settings({ theme: { colour: 'red' } })]);
    await save(await ready(), picks({ on: false }));
    expect(JSON.parse(sentTo(PAGE_RELAYS[0])[0].content)).toEqual({
      schemaVersion: 1,
      theme: { colour: 'red' },
      page: 'off',
      featured: picks().featured,
      collections: picks().collections
    });
  });

  it('is dated after what it replaces, even when that is from the future', async () => {
    const future = Math.floor(Date.now() / 1000) + 600;
    everywhere([cook.settings({}, future)]);
    await save(await ready());
    expect(sentTo(PAGE_RELAYS[0])[0].created_at).toBe(future + 1);
  });

  it('needs two of the website’s relays, then sends the same signed record again', async () => {
    everywhere([]);
    relay(OWN);
    const base = await ready([OWN]);
    for (const url of PAGE_RELAYS.slice(1)) relays.get(url)!.onEvent = 'refuse';
    const first = await save(base, picks(), { own: [OWN] });
    if (first.state !== 'refused') throw new Error(first.state);
    // One relay took it. That isn't someone else's change.
    relays.get(PAGE_RELAYS[1])!.onEvent = 'accept';
    const second = await save(base, picks(), { own: [OWN], signed: first.signed });
    expect(second.state).toBe('saved');
    expect(sign).toHaveBeenCalledTimes(1);
    expect(new Set(allSent().map((e) => e.id)).size).toBe(1);
  });

  it('signs again, later than the first try, when the choices changed since', async () => {
    everywhere([]);
    const base = await ready();
    for (const url of PAGE_RELAYS.slice(1)) relays.get(url)!.onEvent = 'refuse';
    const first = await save(base);
    if (first.state !== 'refused') throw new Error(first.state);
    for (const url of PAGE_RELAYS) relays.get(url)!.onEvent = 'accept';
    const second = await save(base, picks({ featured: [] }), { signed: first.signed });
    expect(second.state).toBe('saved');
    expect(sign.mock.calls[1][0].created_at).toBeGreaterThan(first.signed.created_at);
    expect((await ready()).settings.featured).toEqual([]);
  });

  it('stops when another device saved since, and shows what it saved', async () => {
    everywhere([cook.settings()]);
    const base = await ready();
    // Two relays took the other device's save. One of those is always among any two that answer.
    for (const url of PAGE_RELAYS.slice(0, 2))
      relays.get(url)!.events.push(cook.settings({ page: 'off' }, NOW + 5));
    relays.get(PAGE_RELAYS[0])!.mode = 'down';
    const result = await save(base);
    expect(result).toMatchObject({ state: 'changed', current: { settings: { on: false } } });
    expect(sign).not.toHaveBeenCalled();
    expect(allSent()).toEqual([]);
    // The cook looked, and chose their own.
    if (result.state === 'changed') expect((await save(result.current)).state).toBe('saved');
  });

  it('stops when the record was deleted since', async () => {
    everywhere([cook.settings()]);
    const base = await ready();
    for (const url of PAGE_RELAYS)
      relays
        .get(url)!
        .events.push(cook.sign(5, [['a', `30078:${cook.pubkey}:zapcooking-kitchen-page`]]));
    expect((await save(base)).state).toBe('changed');
    expect(allSent()).toEqual([]);
  });

  it('signs and sends nothing when the current settings can’t be checked', async () => {
    everywhere([cook.settings()]);
    const base = await ready();
    for (const url of PAGE_RELAYS.slice(1)) relays.get(url)!.mode = 'down';
    expect(await save(base)).toEqual({ state: 'unknown' });
    expect(sign).not.toHaveBeenCalled();
    expect(allSent()).toEqual([]);
  });

  it('sends nothing unless it is signed exactly as asked, by this account', async () => {
    everywhere([]);
    const base = await ready();
    const other = testCook();
    const wrong: ((e: Unsigned) => NostrEvent | null)[] = [
      () => null,
      (e) => other.sign(e.kind, e.tags, e.content, e.created_at),
      (e) => cook.sign(e.kind, e.tags, e.content.replace('"on"', '"off"'), e.created_at),
      (e) => cook.sign(e.kind, [...e.tags, ['x', 'y']], e.content, e.created_at),
      (e) => cook.sign(e.kind, e.tags, e.content, e.created_at + 1),
      (e) => ({ ...signer(e), sig: '0'.repeat(128) })
    ];
    for (const bad of wrong) {
      sign.mockImplementationOnce(async (e: Unsigned) => bad(e));
      expect(await save(base)).toEqual({ state: 'unsigned' });
    }
    expect(allSent()).toEqual([]);
  });

  it('sends nothing when the account changes while signing', async () => {
    everywhere([]);
    const base = await ready();
    sign.mockImplementationOnce(async (e: Unsigned) => {
      here = false;
      return signer(e);
    });
    expect(await save(base)).toEqual({ state: 'stopped' });
    sign.mockClear();
    expect(await save(base)).toEqual({ state: 'stopped' });
    expect(sign).not.toHaveBeenCalled();
    expect(allSent()).toEqual([]);
  });
});

describe('links', () => {
  const link = (n: number, title = `Recipe ${n}`) => ({
    title,
    image: `https://made-up.blog/${n}.jpg`,
    url: `https://made-up.blog/${n}/`
  });
  const place = { title: 'My newsletter', url: 'https://news.example/' };

  it('are saved with everything else, in one signature, and read back the same', async () => {
    everywhere([]);
    const links = Array.from({ length: 50 }, (_, i) => link(i));
    expect((await save(await ready(), picks({ links, more: [place] }))).state).toBe('saved');
    expect(sign).toHaveBeenCalledTimes(1);
    expect((await ready()).settings).toEqual(picks({ links, more: [place] }));
  });

  it('are gone from the record once they’re all removed', async () => {
    everywhere([cook.settings({ links: [link(1)], more: [place], later: 'kept' })]);
    const base = await ready();
    expect(base.settings).toMatchObject({ links: [link(1)], more: [place] });
    expect((await save(base, picks())).state).toBe('saved');
    const content = JSON.parse((await ready()).record!.content);
    expect(Object.keys(content)).not.toContain('links');
    expect(Object.keys(content)).not.toContain('more');
    expect(content.later).toBe('kept');
  });

  it('aren’t signed or sent when it’s more than relays are sure to take', async () => {
    everywhere([]);
    const long = Array.from({ length: 50 }, (_, i) => ({
      ...link(i),
      image: `https://made-up.blog/${'x'.repeat(420)}${i}`,
      url: `https://made-up.blog/${'y'.repeat(420)}${i}`
    }));
    expect(await save(await ready(), picks({ links: long }))).toEqual({ state: 'too-big' });
    expect(sign).not.toHaveBeenCalled();
    expect(allSent()).toEqual([]);
  });

  it('never stop a page from being turned off, however big the record is', async () => {
    everywhere([cook.settings({ later: 'x'.repeat(MAX_CONTENT_BYTES) })]);
    const base = await ready();
    expect(await save(base)).toEqual({ state: 'too-big' });
    const result = await turnPageOff({
      pubkey: cook.pubkey,
      own: [],
      base,
      sign,
      stillHere: () => here
    });
    expect(result.state).toBe('saved');
    expect((await ready()).settings.on).toBe(false);
  });
});

describe('turning a page off', () => {
  const turnOff = (base: CurrentSettings, signed: NostrEvent | null = null) =>
    turnPageOff({ pubkey: cook.pubkey, own: [], base, signed, sign, stillHere: () => here });
  const chosen = () => ({ featured: [cook.recipeAddress('a')] });

  it('keeps the choices, and fields it doesn’t know', async () => {
    everywhere([cook.settings({ ...chosen(), later: 'kept' })]);
    const result = await turnOff(await ready());
    expect(result).toMatchObject({ state: 'saved', current: { settings: { on: false } } });
    const loaded = await ready();
    expect(loaded.settings).toEqual({
      on: false,
      collections: [],
      links: [],
      more: [],
      ...chosen()
    });
    expect(JSON.parse(loaded.record!.content).later).toBe('kept');
  });

  it('keeps what another device saved since, and still turns it off', async () => {
    everywhere([cook.settings()]);
    const base = await ready();
    for (const url of PAGE_RELAYS)
      relays.get(url)!.events.push(cook.settings({ page: 'on', ...chosen() }, NOW + 5));
    expect((await turnOff(base)).state).toBe('saved');
    expect((await ready()).settings).toEqual({
      on: false,
      collections: [],
      links: [],
      more: [],
      ...chosen()
    });
  });

  it('keeps them when the first try isn’t confirmed, too', async () => {
    everywhere([cook.settings()]);
    const base = await ready();
    for (const url of PAGE_RELAYS)
      relays.get(url)!.events.push(cook.settings({ page: 'on', ...chosen() }, NOW + 5));
    for (const url of PAGE_RELAYS.slice(1)) relays.get(url)!.onEvent = 'refuse';
    const first = await turnOff(base);
    if (first.state !== 'refused') throw new Error(first.state);
    expect(first.base.settings).toMatchObject(chosen());
    for (const url of PAGE_RELAYS) relays.get(url)!.onEvent = 'accept';
    expect((await turnOff(first.base, first.signed)).state).toBe('saved');
    expect((await ready()).settings).toEqual({
      on: false,
      collections: [],
      links: [],
      more: [],
      ...chosen()
    });
    // The same record both times.
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it('signs nothing when another device already turned it off', async () => {
    everywhere([cook.settings()]);
    const base = await ready();
    for (const url of PAGE_RELAYS)
      relays.get(url)!.events.push(cook.settings({ page: 'off' }, NOW + 5));
    expect((await turnOff(base)).state).toBe('saved');
    expect(sign).not.toHaveBeenCalled();
  });

  it('comes after a save that turned it on and wasn’t confirmed', async () => {
    everywhere([]);
    const base = await ready();
    for (const url of PAGE_RELAYS.slice(1)) relays.get(url)!.onEvent = 'refuse';
    const first = await save(base);
    if (first.state !== 'refused') throw new Error(first.state);
    for (const url of PAGE_RELAYS) relays.get(url)!.onEvent = 'accept';
    expect((await turnOff(base, first.signed)).state).toBe('saved');
    expect((await ready()).settings.on).toBe(false);
  });

  it('is the only change that doesn’t need a membership', () => {
    const saved = picks();
    expect(onlyTurnsOff({ ...saved, on: false }, saved)).toBe(true);
    expect(onlyTurnsOff(saved, { ...saved, on: false })).toBe(false);
    expect(onlyTurnsOff({ ...saved, on: false, featured: [] }, saved)).toBe(false);
    expect(onlyTurnsOff({ ...saved, on: false, collections: [] }, saved)).toBe(false);
    const link = { title: 'a', image: '', url: 'https://a.example/' };
    expect(onlyTurnsOff({ ...saved, on: false, links: [link] }, saved)).toBe(false);
    expect(onlyTurnsOff({ ...saved, on: false, more: [link] }, saved)).toBe(false);
    const swapped = { ...saved, on: false, featured: [...saved.featured].reverse() };
    expect(onlyTurnsOff(swapped, saved)).toBe(false);
  });
});
