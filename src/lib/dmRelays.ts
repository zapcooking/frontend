/**
 * Which relays a private message (NIP-17 gift wrap) is delivered to.
 *
 * Normally that's the person's NIP-17 inbox list (kind 10050) and nothing else.
 * Two relays need care, because sending there and seeing it accepted doesn't
 * mean anyone can read the message:
 *
 * - auth.nostr1.com is shutting down in December 2026. Our iOS and Android apps
 *   published it as the only inbox of every account that had none, so skipping
 *   it leaves those people without any inbox.
 * - relay.nostr.net accepts gift wraps, but its login is broken, so nobody can
 *   read them back (tested 2026-12-21). It's one of our Android default relays.
 *
 * Someone left without an inbox that works gets their messages on their regular
 * read relays (NIP-65). Those are public: the text stays encrypted, but anyone
 * can see that this person got a message and roughly when. So it's only for
 * people with no other choice, never in addition to an inbox that works.
 */

import { relayKey } from '$lib/relayAuthScope';

export const CLOSING_INBOX_RELAY = 'wss://auth.nostr1.com';

/**
 * Until this time the closing relay still gets a copy, for people whose app
 * reads nothing else. A day later than announced, in case it closes late.
 */
export const CLOSING_INBOX_LAST_SEND = Date.UTC(2026, 11, 24);

const UNREADABLE_RELAY = 'wss://relay.nostr.net';

/** Used when someone has published no relays at all. */
export const FALLBACK_DM_RELAYS = ['wss://nos.lol', 'wss://relay.primal.net'];

/** The parts of a relay URL that decide which server it is. */
function sameRelay(a: string, b: string): boolean {
  const host = (url: string) =>
    relayKey(url)
      .replace(/^wss?:\/\//, '')
      .replace(/:443$/, '');
  return host(a) === host(b);
}

const isClosing = (url: string) => sameRelay(url, CLOSING_INBOX_RELAY);

/** Can a message accepted by this relay be read back by the person it's for? */
function isReadableDmRelay(url: string): boolean {
  return !sameRelay(url, UNREADABLE_RELAY);
}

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
  const works = (url: string) => !isClosing(url) && isReadableDmRelay(url);

  const inboxes = unique(inbox).filter(works);
  if (inboxes.length > 0) return inboxes;

  const regular = unique(await readRelays()).filter(works);
  const relays = regular.length > 0 ? regular : [...FALLBACK_DM_RELAYS];
  if (inbox.some(isClosing) && now < CLOSING_INBOX_LAST_SEND) relays.push(CLOSING_INBOX_RELAY);
  return relays;
}
