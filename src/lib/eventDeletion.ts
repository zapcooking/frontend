/**
 * Deleting your own events: one signed request (kind 5) naming them all.
 *
 * It counts once a relay the caller trusts has it, so a page can leave the post
 * up until then.
 */
import type { NostrEvent } from './relayCollect';
import type { EventTemplate } from './signAs';
import { signAndSend, type SendRelays, type SendSteps } from './signedSend';

/** Relays refuse events dated much further ahead than this. */
const MAX_AHEAD_SECONDS = 5 * 60;

/** Kinds whose versions share an address: kind, author and `d`. */
const isAddressable = (kind: number) => kind >= 30000 && kind < 40000;

/**
 * Whether a post's menu offers Delete. Recipes, articles and Bites have their
 * own: several versions share an address, or other posts share the video.
 */
export const isPostToDelete = (kind: number | undefined) =>
  kind !== undefined && kind !== 0 && kind !== 3 && kind !== 22 && kind < 10000;

export function deletionTemplate(events: NostrEvent[], now: number): EventTemplate {
  const addresses = events
    .filter((e) => isAddressable(e.kind))
    .map((e) => `${e.kind}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`);
  return {
    kind: 5,
    // An `a` only covers versions up to the request's own date. One dated too
    // far ahead for that is covered by its `e`.
    created_at: Math.max(
      now,
      ...events.map((e) => e.created_at).filter((at) => at <= now + MAX_AHEAD_SECONDS)
    ),
    content: '',
    tags: [
      ...[...new Set(addresses)].map((a) => ['a', a]),
      ...events.map((e) => ['e', e.id]),
      ...[...new Set(events.map((e) => e.kind))].map((k) => ['k', String(k)])
    ]
  };
}

export type DeletionRelays = SendRelays;

export interface DeletionSteps extends SendSteps {
  now?: () => number;
}

export type DeletionResult =
  /** `everywhere`: all the `confirm` relays have it. */
  | { status: 'deleted'; everywhere: boolean }
  | { status: 'not-signed' | 'stopped' }
  /** Try again with `signed`, so it's the same request. */
  | { status: 'unconfirmed'; signed: NostrEvent };

export async function deleteEvents(
  events: NostrEvent[],
  steps: DeletionSteps,
  signed?: NostrEvent
): Promise<DeletionResult> {
  const now = steps.now ?? (() => Math.floor(Date.now() / 1000));
  if (steps.currentAccount() !== steps.account) return { status: 'stopped' };
  if (!events.length || events.some((e) => e.pubkey !== steps.account))
    return { status: 'not-signed' };
  const result = await signAndSend(() => deletionTemplate(events, now()), steps, signed);
  return result.status === 'sent'
    ? { status: 'deleted', everywhere: result.took.length === steps.relays.confirm.length }
    : result;
}
