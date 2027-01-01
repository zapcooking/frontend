/** Whether the signed-in person can be zapped, and names for a Lightning address of their own. */
import type NDK from '@nostr-dev-kit/ndk';
import { loadLatestKind0, withPendingKind0 } from '$lib/ownKind0';

export interface ZapProfile {
  /** The Lightning address on their profile. Null: there is none, for certain. */
  address: string | null;
  /** They have the older kind (`lud06`), which can be zapped too. */
  older: boolean;
  names: unknown[];
}

const text = (value: unknown) => (typeof value === 'string' && value.trim()) || null;

/** Their newest profile, from relays. Throws when it can't be read for certain. */
export async function readZapProfile(ndk: NDK, pubkey: string): Promise<ZapProfile> {
  const loaded = withPendingKind0(ndk, pubkey, await loadLatestKind0(ndk, pubkey));
  return zapProfileOf(loaded.status === 'found' ? loaded.content : {});
}

export function zapProfileOf(fields: Record<string, unknown>): ZapProfile {
  return {
    address: text(fields.lud16),
    older: !!text(fields.lud06),
    names: [fields.name, fields.display_name]
  };
}

export const sameAddress = (a?: string | null, b?: string | null) =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

const MAX = 24;

/** Text as the name of an address: plain lowercase letters and digits. */
export function toAddressName(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, MAX);
}

/** Names to try, best first: their own, variations of it, then ones nobody else is likely to have. */
export function addressNameIdeas(names: unknown[], pubkey: string): string[] {
  const own = names
    .filter((name): name is string => typeof name === 'string')
    .map(toAddressName)
    .filter((name) => name.length >= 3);
  const base = own[0]?.slice(0, 18);
  const more = base ? [`${base}zaps`, `${base}cooks`, `${base}${pubkey.slice(0, 4)}`] : [];
  return [...new Set([...own, ...more, `chef${pubkey.slice(0, 8)}`])];
}
