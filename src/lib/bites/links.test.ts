import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import { biteHref, findRecipeHref, linkedRecipe } from './links';

const fetchRecipeEvent = vi.hoisted(() => vi.fn());
vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/streams/recipeCard', async (original) => ({
  ...(await original<typeof import('$lib/streams/recipeCard')>()),
  fetchRecipeEvent
}));

const cook = 'a'.repeat(64);
const address = `30023:${cook}:plum-cake`;
const ndk = {} as any;

describe('View recipe', () => {
  beforeEach(() => fetchRecipeEvent.mockReset());
  it('opens a recipe we show', async () => {
    fetchRecipeEvent.mockResolvedValue({ kind: 30023, tags: [['t', 'zapcooking']] });
    const href = await findRecipeHref(ndk, address);
    const { data } = nip19.decode(href!.split('/').pop()!) as any;
    expect(data).toMatchObject({ kind: 30023, pubkey: cook, identifier: 'plum-cake' });
  });
  it('is not there for a missing recipe or an ordinary article', async () => {
    fetchRecipeEvent.mockResolvedValue(null);
    expect(await findRecipeHref(ndk, address)).toBe(null);
    fetchRecipeEvent.mockResolvedValue({ kind: 30023, tags: [['t', 'essay']] });
    expect(await findRecipeHref(ndk, address)).toBe(null);
  });
  it('never looks up a broken address', async () => {
    expect(await findRecipeHref(ndk, '30023:nope')).toBe(null);
    expect(fetchRecipeEvent).not.toHaveBeenCalled();
  });
  it('only a 30023 address counts, and the first one wins', () => {
    const others = [
      ['a', `30005:${cook}:s`, '', 'series'],
      ['a', `34236:${cook}:v`]
    ];
    expect(linkedRecipe(others)).toBe(null);
    expect(linkedRecipe([...others, ['a', address], ['a', `30023:${cook}:b`]])).toBe(address);
  });
});

describe('a link to a clip', () => {
  const clip = { id: 'b'.repeat(64), pubkey: cook, tags: [['d', 'one']] };
  it('is an naddr for 34236 and an nevent for 22, with relays', () => {
    const relays = ['wss://nos.lol', 'ws://plain.example'];
    expect(nip19.decode(biteHref({ ...clip, kind: 34236 }, relays).slice(1))).toEqual({
      type: 'naddr',
      data: { kind: 34236, pubkey: cook, identifier: 'one', relays: ['wss://nos.lol'] }
    });
    expect(nip19.decode(biteHref({ ...clip, kind: 22 }, relays).slice(1))).toMatchObject({
      type: 'nevent',
      data: { id: clip.id, relays: ['wss://nos.lol'] }
    });
  });
});
