import type NDK from '@nostr-dev-kit/ndk';
import { NDKSubscriptionCacheUsage, type NDKEvent, type NDKRelaySet } from '@nostr-dev-kit/ndk';
import { get } from 'svelte/store';
import { ndk } from '$lib/nostr';
import { buildPoolRelaySet } from '$lib/eventFetch';
import { decrypt, detectEncryptionMethod, encrypt } from '$lib/encryptionService';
import { muteListStore } from '$lib/muteListStore';
import { editOwnList, rememberOwnList, type OwnList } from '$lib/ownListEdit';
import {
  addEventMute,
  addPubkeyMute,
  removeEventMute,
  removePubkeyMute,
  type MuteListContent,
  type MuteListCrypto
} from '$lib/muteListEdit';

/**
 * Mute / unmute from a post or a profile surface (PostActionsMenu,
 * FreshMenuItems, ProfileSheet, /user/[slug]) without touching the rest of
 * the member's NIP-51 mute list.
 *
 * Two rules shape every edit here:
 *
 * 1. **The local list updates first.** The post on screen must vanish the
 *    moment the member mutes its author — not after a relay round-trip
 *    that can take seconds or fail outright. The store (and the legacy
 *    localStorage mirror) are applied up front; the relay edit then
 *    confirms the mute for every other device. If the relay edit fails,
 *    the local mute stands and the caller says the sync failed.
 *
 * 2. **The relay edit starts from the list read for this edit
 *    ($lib/ownListEdit) — never from the in-memory store**, which merges
 *    legacy localStorage mutes and decrypted private mutes. When that read
 *    can't tell what the list holds, nothing is published. The added mutes
 *    are private (self-encrypted NIP-51 content), so they land on the same
 *    private mute list MutABLE and Lazarus read.
 */

export type MuteListFetch =
  | { status: 'found'; event: NDKEvent }
  | { status: 'absent' }
  | { status: 'unavailable' };

export const MUTE_LIST: OwnList = { kind: 10000, name: 'mute list' };

const FETCH_TIMEOUT_MS = 8_000;
/**
 * NDK reports EOSE once about half the pool has answered (plus up to a
 * second), and with closeOnEose the subscription is gone before a slower
 * relay sends the list. An empty EOSE therefore waits this long for a late
 * copy before it counts as "absent" — the store caches an absence for
 * minutes, and a reader's mutes were silently missing when purplepag.es and
 * nostr.wine (no copy) answered before nos.lol and primal (the copy).
 */
export const EOSE_GRACE_MS = 1_500;

/**
 * Fetch the newest kind 10000 for `pubkey`, distinguishing a confirmed
 * absence (a relay sent EOSE with nothing) from an unavailable result.
 * Uses the explicit pool relay set (outbox routing can send an
 * author-filtered REQ nowhere — see $lib/eventFetch) and skips the
 * local cache so a stale copy can't end the query early.
 *
 * For what the screen shows. An edit is never built on its answer alone:
 * "absent" here can be a relay that didn't answer yet.
 */
export function fetchMuteListStrict(
  ndkInstance: NDK,
  pubkey: string,
  opts: { relaySet?: NDKRelaySet; timeoutMs?: number; graceMs?: number } = {}
): Promise<MuteListFetch> {
  const relaySet = opts.relaySet ?? buildPoolRelaySet(ndkInstance);
  if (!relaySet) return Promise.resolve({ status: 'unavailable' });

  return new Promise((resolve) => {
    let newest: NDKEvent | null = null;
    let settled = false;
    const sub = ndkInstance.subscribe(
      { kinds: [10000], authors: [pubkey] },
      // Not closeOnEose: `finish` stops it, after the grace below.
      { closeOnEose: false, cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY },
      relaySet
    );
    const finish = (result: MuteListFetch) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sub.stop();
      if (result.status === 'found') rememberOwnList(pubkey, MUTE_LIST, result.event);
      resolve(result);
    };
    const timer = setTimeout(
      () => finish(newest ? { status: 'found', event: newest } : { status: 'unavailable' }),
      opts.timeoutMs ?? FETCH_TIMEOUT_MS
    );
    sub.on('event', (event: NDKEvent) => {
      if (event.pubkey !== pubkey || event.kind !== 10000) return;
      if (!newest || (event.created_at ?? 0) > (newest.created_at ?? 0)) newest = event;
    });
    // NDK only emits eose after at least one relay actually sent EOSE.
    sub.on('eose', () => {
      if (newest) return finish({ status: 'found', event: newest });
      setTimeout(
        () => finish(newest ? { status: 'found', event: newest } : { status: 'absent' }),
        opts.graceMs ?? EOSE_GRACE_MS
      );
    });
  });
}

function readLocalMutes(): string[] {
  try {
    const stored = JSON.parse(localStorage.getItem('mutedUsers') || '[]');
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

/** Reads and writes the private part of `me`'s list. */
export const muteCryptoFor = (me: string): MuteListCrypto => ({
  decrypt: (ciphertext) => decrypt(me, ciphertext, detectEncryptionMethod(ciphertext)),
  encrypt: async (plaintext) => (await encrypt(me, plaintext)).ciphertext
});

/** Make one change to `me`'s list on the relays, then load it again. */
async function editMutes(
  me: string,
  change: (existing: MuteListContent | null, crypto: MuteListCrypto) => Promise<MuteListContent | null>
): Promise<void> {
  await editOwnList(get(ndk), me, MUTE_LIST, (base) =>
    change(base && { tags: base.tags, content: base.content ?? '' }, muteCryptoFor(me))
  );
  muteListStore.invalidate();
  await muteListStore.load(true);
}

/** Mute or unmute `hex` for `me`. Throws (without publishing) on failure;
 *  the local mute is applied either way. */
export async function setPubkeyMuted(me: string, hex: string, mute: boolean): Promise<void> {
  // Hide (or restore) the content on this device immediately — the relay
  // round-trip below must not keep a muted post on screen.
  muteListStore.applyLocalMute({ pubkey: hex }, mute);
  try {
    const stored = readLocalMutes();
    const next = mute ? [...new Set([...stored, hex])] : stored.filter((pk) => pk !== hex);
    localStorage.setItem('mutedUsers', JSON.stringify(next));
  } catch {
    // Private mode or a full quota — the store overlay still hides.
  }

  await editMutes(me, (existing, crypto) =>
    mute ? addPubkeyMute(existing, hex, crypto) : removePubkeyMute(existing, hex, crypto)
  );
}

/**
 * Mute / unmute an event id — a whole thread (the conversation root) or a
 * single note and its direct replies. Same rules as `setPubkeyMuted`: the
 * local list updates first, and nothing is published over a list that
 * couldn't be read.
 */
export async function setEventMuted(me: string, eventId: string, mute: boolean): Promise<void> {
  muteListStore.applyLocalMute({ eventId }, mute);

  await editMutes(me, (existing, crypto) =>
    mute ? addEventMute(existing, eventId, crypto) : removeEventMute(existing, eventId, crypto)
  );
}
