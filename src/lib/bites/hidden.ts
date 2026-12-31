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
  pubkeys: [
    ...BLOCKED_PUBKEYS,
    // Two accounts that post ads, hidden from Bites only, 2026-12-29
    'ddc82ccd725f6af3576f5e236c3ae9fc07519a9caee8c4369030d75a52b7e377',
    '162cea5879eac84cd9054afb298a89503863ce7676e315ef328f9c58605d9499'
  ],
  addresses: [],
  ids: []
};
