/**
 * Picking what counts from what relays sent. Relays can send anything, so signatures are
 * checked before a newest version is chosen. Used on the server and in the browser.
 */
import { verifyEvent } from 'nostr-tools/pure';
import type { NostrEvent } from '$lib/relayCollect';
import { tagValue } from './kitchenPage';

export function genuine(e: NostrEvent): boolean {
  try {
    return verifyEvent(e as Parameters<typeof verifyEvent>[0]);
  } catch {
    return false;
  }
}

/** Newest first. Relays keep the lowest id when two have the same date. */
export const newerFirst = (a: NostrEvent, b: NostrEvent) =>
  b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The newest genuine version at each address. */
export function newestVersions(
  events: NostrEvent[] = [],
  kind: number,
  pubkey: string
): NostrEvent[] {
  const newest = new Map<string, NostrEvent>();
  const sorted = events.filter((e) => e.kind === kind && e.pubkey === pubkey).sort(newerFirst);
  for (const e of sorted) {
    const d = kind === 0 ? '' : tagValue(e, 'd');
    if ((d || kind === 0) && !newest.has(d) && genuine(e)) newest.set(d, e);
  }
  return [...newest.values()];
}

/**
 * Whether the cook asked for this version to be deleted (NIP-09). Checking a signature is
 * slow, so it's only done for deletions that name something on the page.
 */
export function deletedBy(deletions: NostrEvent[] = [], pubkey: string) {
  const naming = new Map<string, NostrEvent[]>();
  for (const e of deletions) {
    if (e.kind !== 5 || e.pubkey !== pubkey) continue;
    for (const [name, value] of e.tags) {
      if (name !== 'e' && name !== 'a') continue;
      const named = naming.get(`${name} ${value}`);
      if (named) named.push(e);
      else naming.set(`${name} ${value}`, [e]);
    }
  }
  const checked = new Map<NostrEvent, boolean>();
  const real = (e: NostrEvent) => {
    if (!checked.has(e)) checked.set(e, genuine(e));
    return checked.get(e);
  };
  return (e: NostrEvent) =>
    !!naming.get(`e ${e.id}`)?.some(real) ||
    !!naming
      .get(`a ${e.kind}:${e.pubkey}:${tagValue(e, 'd')}`)
      ?.some((d) => d.created_at >= e.created_at && real(d));
}
