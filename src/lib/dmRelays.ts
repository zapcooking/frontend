/**
 * Which relays a private message (NIP-17 gift wrap) is delivered to: the
 * person's NIP-17 inbox list (kind 10050), or their regular read relays
 * (NIP-65) if they have no list.
 *
 * auth.nostr1.com is the exception. It's shutting down in December 2026, and
 * our iOS and Android apps published it as the only inbox of every account that
 * had none, so those people would be left without one. Their messages go to
 * their read relays instead. Those are public: the text stays encrypted, but
 * anyone can see that this person got a message and roughly when. So it's only
 * for people with no other inbox, never in addition to one.
 *
 * Someone who doesn't list auth.nostr1.com is not affected by any of this.
 */

import { relayKey } from '$lib/relayAuthScope';

export const CLOSING_INBOX_RELAY = 'wss://auth.nostr1.com';

/**
 * Until this time the closing relay still gets a copy, for people whose app
 * reads nothing else. A day later than announced, in case it closes late.
 */
export const CLOSING_INBOX_LAST_SEND = Date.UTC(2026, 11, 24);

/**
 * Accepts gift wraps, but its login is broken, so nobody can read them back
 * (tested 2026-12-21). Not used as a replacement for the closing relay.
 */
const UNREADABLE_RELAY = 'wss://relay.nostr.net';

/** Used when someone has published no relays at all. */
export const FALLBACK_DM_RELAYS = ['wss://nos.lol', 'wss://relay.primal.net'];

/** The parts of a relay URL that decide which server it is. */
export function sameRelay(a: string, b: string): boolean {
  const host = (url: string) =>
    relayKey(url)
      .replace(/^wss?:\/\//, '')
      .replace(/:443$/, '');
  return host(a) === host(b);
}

export const isClosingInbox = (url: string) => sameRelay(url, CLOSING_INBOX_RELAY);

function unique(urls: string[]): string[] {
  const seen = new Set<string>();
  return urls.filter((url) => {
    const key = relayKey(url);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * @param inbox the person's kind 10050 relays
 * @param readRelays looks up their NIP-65 read relays; only called when needed
 */
export async function chooseDmRelays(
  inbox: string[],
  readRelays: () => Promise<string[]>,
  now = Date.now()
): Promise<string[]> {
  if (!inbox.some(isClosingInbox)) {
    if (inbox.length > 0) return inbox;
    const regular = await readRelays();
    return regular.length > 0 ? regular : [...FALLBACK_DM_RELAYS];
  }

  const others = unique(inbox).filter((url) => !isClosingInbox(url));
  if (others.length > 0) return others;

  const regular = unique(await readRelays()).filter(
    (url) => !isClosingInbox(url) && !sameRelay(url, UNREADABLE_RELAY)
  );
  const relays = regular.length > 0 ? regular : [...FALLBACK_DM_RELAYS];
  if (now < CLOSING_INBOX_LAST_SEND) relays.push(CLOSING_INBOX_RELAY);
  return relays;
}
