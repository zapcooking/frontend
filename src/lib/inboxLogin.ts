/** Logging in (NIP-42) to the member's own private message inbox relays. */

import { get } from 'svelte/store';
import { NDKEvent, NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import type { Event } from 'nostr-tools';
import { ndk, userPublickey } from '$lib/nostr';
import { signWithin } from '$lib/savedList';
import { relayKey } from '$lib/relayAuthScope';
import type { SignLogin } from '$lib/inboxClient';

/** The page can ask for messages while the member's signer is still being set up. */
const SIGNER_WAIT_MS = 15_000;

async function readySigner(pubkey: string) {
  const deadline = Date.now() + SIGNER_WAIT_MS;
  while (!get(ndk).signer && get(userPublickey) === pubkey && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return get(ndk).signer;
}

/** The least time between two requests we make by ourselves for one inbox. */
export const ASK_AGAIN_MS = 10 * 60_000;

/** The last login we asked for by ourselves, by account and relay. */
const lastAsked = new Map<string, { at: number; answer: 'waiting' | 'approved' | 'declined' }>();

const lookingAtMessages = () =>
  document.visibilityState === 'visible' && /^\/messages(\/|$)/.test(location.pathname);

/**
 * Whether we may ask the member again by ourselves. A login is lost with its
 * connection, after sleep for example, and new messages stop until the next one.
 * If they approved the last request, this waits until they're looking at
 * Messages and it's been a while. If they didn't, it doesn't ask again.
 */
async function mayAsk(slot: string, wanted: () => boolean): Promise<boolean> {
  for (;;) {
    const last = lastAsked.get(slot);
    if (!wanted() || last?.answer === 'declined') return false;
    if (!last) return true;
    // This also waits out a request that's still open: signers get a minute at most.
    if (Date.now() - last.at >= ASK_AGAIN_MS && lookingAtMessages()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/**
 * @param asked the member just pressed a button that needs this login. If not,
 * a signer that asks them to approve each signature is used sparingly, so
 * reconnecting can't keep prompting them.
 */
export function inboxLogin(pubkey: string, asked = false): SignLogin {
  return async (url, challenge, wanted) => {
    const signer = await readySigner(pubkey);
    const ndkInstance = get(ndk);
    const current = () => wanted() && get(userPublickey) === pubkey;
    if (!signer || !current()) return null;
    const limited = !asked && !(signer instanceof NDKPrivateKeySigner);
    const slot = `${pubkey}|${relayKey(url)}`;
    if (limited) {
      if (!(await mayAsk(slot, current))) return null;
      lastAsked.set(slot, { at: Date.now(), answer: 'waiting' });
    }
    const event = new NDKEvent(ndkInstance);
    event.kind = 22242;
    event.created_at = Math.floor(Date.now() / 1000);
    event.tags = [
      ['relay', url],
      ['challenge', challenge]
    ];
    event.pubkey = pubkey;
    const signed = (await signWithin(event, signer)) === 'signed' && event.pubkey === pubkey;
    if (limited) lastAsked.set(slot, { at: Date.now(), answer: signed ? 'approved' : 'declined' });
    return signed ? (event.rawEvent() as Event) : null;
  };
}
