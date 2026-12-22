/** Where a deletion or a report of a post goes. */
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { getRecipientInboxRelays, ownAndAppRelayUrls } from './nip65Routing';
import type { SendRelays } from './signedSend';

/** Anyone can put relays in a link, so only this many of the others are used. */
const MAX_OTHERS = 8;

const urls = (list: (string | undefined)[]) => [
  ...new Set(
    list.filter((u): u is string => !!u?.startsWith('wss://')).map((u) => u.replace(/\/+$/, ''))
  )
];

/** Reports go to your own relays and the app's, like your other posts. */
export async function reportRelays(account: string): Promise<SendRelays> {
  return { confirm: urls(await ownAndAppRelayUrls(account)), also: [] };
}

/** A deletion also goes wherever copies may be: where it was seen, and to people it was sent to. */
export async function deletionRelays(event: NDKEvent, account: string): Promise<SendRelays> {
  const [confirm, inboxes] = await Promise.all([
    ownAndAppRelayUrls(account),
    getRecipientInboxRelays(event, account).catch(() => [])
  ]);
  const seenOn = [event.relay?.url, ...(event.onRelays ?? []).map((r) => r.url)];
  const ours = urls(confirm);
  return {
    confirm: ours,
    also: urls([...seenOn, ...inboxes])
      .filter((u) => !ours.includes(u))
      .slice(0, MAX_OTHERS)
  };
}
