import { nip19 } from 'nostr-tools';
import { ADMIN_PUBKEY } from '$lib/adminAuth';
import type { ListSource } from '$lib/freshAdmin';

const who = (pubkey = '') =>
  pubkey === ADMIN_PUBKEY
    ? 'the main admin'
    : /^[0-9a-f]{64}$/.test(pubkey)
      ? nip19.npubEncode(pubkey)
      : 'an admin';

/** Where a place on a list comes from, in plain words. */
export function sourceText({ from, by, note, wasIn }: ListSource): string {
  if (from === 'built-in') return 'On the built-in list.';
  if (from === 'signed-list') return `On a list signed by ${who(by)}.`;
  const before =
    wasIn === undefined ? '' : wasIn ? ' Was in Fresh already.' : ' Wasn’t in Fresh before.';
  const said = note ? ` Note: ${note}` : '';
  return from === 'button' ? `Set by ${who(by)}.${before}${said}` : note || 'No reason saved.';
}
