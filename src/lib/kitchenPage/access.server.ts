/**
 * Who has a public cook page. Both settings must be there, and both are read on the server:
 *
 * - `KITCHEN_PAGES_ENABLED` is exactly "true".
 * - `KITCHEN_PAGES_ACCOUNTS` lists the account (npub or hex, separated by commas or spaces).
 *   It's kept as a secret on Cloudflare, because this repository is public.
 */
import { nip19 } from 'nostr-tools';

export type KitchenEnv = Record<string, string | undefined>;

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

export function mayHaveKitchenPage(env: KitchenEnv, pubkey: string): boolean {
  if (!kitchenPagesOn(env)) return false;
  return (env.KITCHEN_PAGES_ACCOUNTS ?? '').split(/[\s,]+/).some((a) => a && toHex(a) === pubkey);
}
