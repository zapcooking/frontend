/**
 * Who has a public cook page, and who can change one. All settings are read on the server:
 *
 * - `KITCHEN_PAGES_ENABLED` is exactly "true", or there are no pages at all.
 * - `KITCHEN_PAGES_ALL_MEMBERS` is exactly "true": pages are for every Cook+ member. Anything
 *   else keeps them to the accounts below, for a pilot.
 * - `KITCHEN_PAGES_ACCOUNTS` lists those accounts (npub or hex, separated by commas or spaces).
 *   It's kept as a secret on Cloudflare, because this repository is public.
 *
 * Seeing a page never depends on a membership, so a page stays up when one ends. Making or
 * changing one does. Page settings are the cook's own signed record on relays, so this covers
 * Zap Cooking only: a cook can still change theirs from another app.
 */
import { nip19 } from 'nostr-tools';
import { normalizeTier } from '$lib/membership/tier';
import { checkMembership } from '$lib/membershipApi.server';

export type KitchenEnv = Record<string, string | undefined>;
/** `unknown`: the membership couldn't be checked. Never call that "not a member". */
export type MayEdit = 'yes' | 'no' | 'unknown';

const HEX = /^[0-9a-f]{64}$/;

export const kitchenPagesOn = (env: KitchenEnv) => env.KITCHEN_PAGES_ENABLED === 'true';

function toHex(value: string): string | null {
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  try {
    const decoded = nip19.decode(value);
    return decoded.type === 'npub' ? decoded.data : null;
  } catch {
    return null;
  }
}

/** Whether this account's page, if it has one, can be seen. It never asks about a membership. */
export function mayShowKitchenPage(env: KitchenEnv, pubkey: string): boolean {
  if (!kitchenPagesOn(env) || !HEX.test(pubkey)) return false;
  if (env.KITCHEN_PAGES_ALL_MEMBERS === 'true') return true;
  return (env.KITCHEN_PAGES_ACCOUNTS ?? '').split(/[\s,]+/).some((a) => a && toHex(a) === pubkey);
}

/** Whether this account can make or change a page here. Turning one off doesn't need this. */
export async function mayEditKitchenPage(env: KitchenEnv, pubkey: string): Promise<MayEdit> {
  if (!mayShowKitchenPage(env, pubkey)) return 'no';
  if (!env.RELAY_API_SECRET) return 'unknown';
  const check = await checkMembership(pubkey, env.RELAY_API_SECRET);
  if (check.state === 'unknown') {
    console.warn('[kitchen page] Could not check a membership:', check.reason);
    return 'unknown';
  }
  if (check.state === 'active') return 'yes';
  // Founders are members for life, but some have an old end date in Pantry. /api/membership
  // and the themes make the same exception.
  const founder =
    check.found && normalizeTier(check.member.tier, check.member.payment_id) === 'founders';
  return founder ? 'yes' : 'no';
}
