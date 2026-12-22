/**
 * Clips hidden from /bites for everyone. Anyone can tag anything `foodstr`, so
 * taking a bad clip out is one line here and a deploy. It still opens by link.
 * The phone apps read this same list from /api/bites/hidden.
 *
 *   pubkeys      64-character hex, hides everything from that creator
 *   addresses    34236:<pubkey>:<d>, hides every version of one clip
 *   ids          64-character hex event id (kind 22 clips have no address)
 */
export const HIDDEN_BITES: {
  pubkeys: readonly string[];
  addresses: readonly string[];
  ids: readonly string[];
} = {
  pubkeys: [
    // Three spam accounts, blocked 2026-12-21
    '3c0102537468870c595b65aac0e15869d18e268c055ad044c0aa40db5222b903',
    '22cdf49c0c0b39ab4d7eafb500e1ca69efa7a0c91edf418d9a848b6f18997a67',
    'e859f7912433cf3d3551e07dc31f9c964d4b464e3ff1449ddf0c2fbf8abc8d7f'
  ],
  addresses: [],
  ids: []
};
