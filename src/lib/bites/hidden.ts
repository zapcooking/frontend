import { BLOCKED_PUBKEYS } from '$lib/blockedAccounts';

/**
 * Clips hidden from /bites for everyone. Anyone can tag anything `foodstr`, so
 * taking a bad clip out is one line here and a deploy. It still opens by link.
 * The phone apps read this same list from /api/bites/hidden.
 *
 *   pubkeys      64-character hex, hides everything from that creator. Accounts
 *                blocked across the whole site ($lib/blockedAccounts) are included
 *   addresses    34236:<pubkey>:<d>, hides every version of one clip
 *   ids          64-character hex event id (kind 22 clips have no address)
 */
export const HIDDEN_BITES: {
  pubkeys: readonly string[];
  addresses: readonly string[];
  ids: readonly string[];
} = {
  pubkeys: [...BLOCKED_PUBKEYS],
  addresses: [],
  ids: []
};
