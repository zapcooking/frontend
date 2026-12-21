/** Logging in (NIP-42) to the member's own private message inbox relays. */

import { get } from 'svelte/store';
import { NDKEvent, NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import type { Event } from 'nostr-tools';
import { ndk, userPublickey } from '$lib/nostr';
import { signWithin } from '$lib/savedList';
import { takeAuthPrompt } from '$lib/relayAuthScope';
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

/**
 * @param asked the member just pressed a button that needs this login. If not,
 * a signer that asks them to approve each signature is used once per relay per
 * page load, so a reconnect can't keep prompting them.
 */
export function inboxLogin(pubkey: string, asked = false): SignLogin {
  return async (url, challenge) => {
    const signer = await readySigner(pubkey);
    const ndkInstance = get(ndk);
    if (!signer || get(userPublickey) !== pubkey) return null;
    const prompts = !(signer instanceof NDKPrivateKeySigner);
    // "#inbox": Groups may have logged in to the same relay on its own connection.
    if (!asked && !takeAuthPrompt(`${url}#inbox`, pubkey, prompts)) return null;
    const event = new NDKEvent(ndkInstance);
    event.kind = 22242;
    event.created_at = Math.floor(Date.now() / 1000);
    event.tags = [
      ['relay', url],
      ['challenge', challenge]
    ];
    event.pubkey = pubkey;
    if ((await signWithin(event, signer)) !== 'signed' || event.pubkey !== pubkey) return null;
    return event.rawEvent() as Event;
  };
}
