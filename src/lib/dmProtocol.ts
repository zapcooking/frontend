/**
 * Which format a direct message is sent in: NIP-17 (private) or NIP-04
 * (readable by older apps).
 *
 * Someone whose app only reads NIP-04 never sees a NIP-17 message, and the
 * sender gets no error. So NIP-17 is the default only when the sender's login
 * supports it AND the recipient has set up a NIP-17 inbox. In every other case,
 * including while the lookup runs and when it fails, the default is NIP-04.
 */

import { get, writable, type Readable } from 'svelte/store';
import { ensureNdkConnected, ndk } from '$lib/nostr';
import { hasDMInbox, isNip17Supported } from '$lib/nip17';

export type DmProtocol = 'nip04' | 'nip17';

export interface DmProtocolChoice extends Readable<DmProtocol> {
  /**
   * Work out the default for this conversation. Calling it again for the same
   * sender and recipient does nothing, so a pick the sender made stays.
   */
  start(recipient: string, sender: string): void;
  /** The sender picked the other format; no lookup may change it after this. */
  toggle(): void;
}

async function lookUpInbox(recipient: string): Promise<boolean> {
  // Asking before any relay is connected would look like "no inbox".
  await ensureNdkConnected().catch(() => {});
  return hasDMInbox(get(ndk), recipient);
}

export function createDmProtocol(): DmProtocolChoice {
  const protocol = writable<DmProtocol>('nip04');
  let conversation = '';
  // Identifies the one lookup allowed to set the default. A new conversation
  // replaces it and a pick clears it, so a late answer is dropped.
  let pending: symbol | null = null;

  return {
    subscribe: protocol.subscribe,

    start(recipient, sender) {
      const next = recipient && sender ? `${sender}:${recipient}` : '';
      if (next === conversation) return;
      conversation = next;
      pending = null;
      protocol.set('nip04');
      if (!next) return;

      const lookup = (pending = Symbol());
      lookUpInbox(recipient).then(
        (hasInbox) => {
          if (pending !== lookup) return;
          pending = null;
          if (hasInbox && isNip17Supported().supported) protocol.set('nip17');
        },
        (e) => console.warn('[DM] Inbox lookup failed, staying on NIP-04:', e)
      );
    },

    toggle() {
      pending = null;
      protocol.update((p) => (p === 'nip04' ? 'nip17' : 'nip04'));
    }
  };
}
