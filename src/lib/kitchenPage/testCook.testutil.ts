/** A made-up cook and their events, for the kitchen page tests. */
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { relay, type RelayMode } from '$lib/landing/fakeRelay.testutil';
import { standardRelays } from '$lib/consts';
import type { NostrEvent } from '$lib/relayCollect';
import { PAGE_SETTINGS_D, PAGE_SETTINGS_KIND } from './kitchenPage';

export const NOW = 1_800_000_000;

export function testCook() {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  const sign = (kind: number, tags: string[][], content = '', created_at = NOW): NostrEvent =>
    ({ ...finalizeEvent({ kind, tags, content, created_at }, secret) }) as NostrEvent;
  return {
    pubkey,
    sign,
    recipeAddress: (d: string) => `30023:${pubkey}:${d}`,
    packAddress: (d: string) => `30004:${pubkey}:${d}`,
    profile: (content: object = { name: 'Test Cook', about: 'Made-up food.' }) =>
      sign(0, [], JSON.stringify(content)),
    settings: (body: object = {}, created_at = NOW) =>
      sign(
        PAGE_SETTINGS_KIND,
        [['d', PAGE_SETTINGS_D]],
        JSON.stringify({ schemaVersion: 1, page: 'on', ...body }),
        created_at
      ),
    recipe: (
      d: string,
      {
        title = `Recipe ${d}`,
        at = NOW,
        publishedAt = 0,
        tags = [] as string[][],
        text = 'flour'
      } = {}
    ) =>
      sign(
        30023,
        [
          ['d', d],
          ['title', title],
          ['t', 'zapcooking'],
          ['image', `https://image.example/${d}.jpg`],
          ...(publishedAt ? [['published_at', String(publishedAt)]] : []),
          ...tags
        ],
        `## Details\n\n- ⏲️ Prep time: 5 min\n- 🍳 Cook time: 10 min\n- 🍽️ Servings: 2\n\n## Ingredients\n\n- 1 cup ${text}\n- 2 eggs\n\n## Directions\n\n1. Mix it all.\n2. Bake it well.\n`,
        at
      ),
    pack: (d: string, recipes: string[]) =>
      sign(30004, [
        ['d', d],
        ['title', `Pack ${d}`],
        ['t', 'recipe-pack'],
        ...recipes.map((a) => ['a', a])
      ])
  };
}

/** The same events on every relay the website reads. */
export const everywhere = (events: NostrEvent[], mode: RelayMode = 'ok') =>
  standardRelays.map((url) => relay(url, [...events], mode));
