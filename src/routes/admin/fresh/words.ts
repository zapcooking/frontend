import { nip19 } from 'nostr-tools';
import { ADMIN_PUBKEY } from '$lib/adminAuth';
import { readSource, type ListSource, type TierList, type TierReason } from '$lib/freshAdmin';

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

/** What each list is, in plain words first. */
export const TIER_NAMES: Record<TierList, { name: string; tier: string }> = {
  t1: { name: 'Admins, members and approved recipe authors', tier: 'T1' },
  t3: { name: 'Picked cooks', tier: 'T3' },
  t2: { name: 'Followed by a member or admin', tier: 'T2' },
  blocked: { name: 'Blocked', tier: '' }
};

const day = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString('en-US', { dateStyle: 'medium' });

function followedBy({ by = [], count = 0 }: TierReason): string {
  const names = by.map((f) => f.name || `${nip19.npubEncode(f.pubkey).slice(0, 12)}…`);
  const more = count - names.length;
  if (!names.length) return 'Followed by a member or admin.';
  if (more > 0) return `Followed by ${names.join(', ')} and ${more} more.`;
  const last = names.pop();
  return `Followed by ${names.length ? `${names.join(', ')} and ` : ''}${last}.`;
}

/** Why someone is on a list. */
export function reasonText(reason: TierReason): string {
  const { type, source = '', note = '', added_at } = reason;
  const date = added_at ? ` since ${day(added_at)}` : '';
  switch (type) {
    case 'admin':
      return 'Admin.';
    case 'member':
      return 'Cook+ member.';
    case 'recipe-author':
    case 'client+recipe':
      return `Approved recipe author${date}.`;
    case 'client+curator':
      return 'Picked cook who has posted from Zap Cooking.';
    case 'picked':
      return `Picked cook${date}. ${sourceText(readSource(source, note))}`;
    case 'blocked':
      return `Blocked${date}. ${sourceText(readSource(source, note))}`;
    case 'followed':
      return followedBy(reason);
    default:
      return `Another reason: ${type}.`;
  }
}
