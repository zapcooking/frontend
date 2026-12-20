/**
 * Deleting your own events: one signed request (kind 5) naming them all.
 *
 * It counts once a relay the caller trusts has it, so a page can leave the post
 * up until then. Not through publishQueue: a deletion waiting in a queue isn't
 * a deletion.
 */
import { publishToRelay } from './rawPublish';
import { collect, type NostrEvent } from './relayCollect';
import { signAs, type EventTemplate } from './signAs';

const SEND_MS = 10_000;
const FIND_MS = 5000;
/** Relays refuse events dated much further ahead than this. */
const MAX_AHEAD_SECONDS = 5 * 60;

/** Kinds whose versions share an address: kind, author and `d`. */
const isAddressable = (kind: number) => kind >= 30000 && kind < 40000;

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

export interface DeletionRelays {
  /** One of these has to take it. */
  confirm: string[];
  /** Sent it too, but not waited for. */
  also: string[];
}

export interface DeletionSteps {
  /** Who asked. Signing by anyone else, or a change of account, stops it. */
  account: string;
  signer: Parameters<typeof signAs>[1];
  currentAccount: () => string;
  relays: DeletionRelays;
  sign?: typeof signAs;
  send?: typeof sendDeletion;
  find?: typeof findEvent;
  now?: () => number;
}

export type DeletionResult =
  /** `everywhere`: all the `confirm` relays have it. */
  | { status: 'deleted'; everywhere: boolean }
  | { status: 'not-signed' | 'stopped' }
  /** Try again with `signed`, so it's the same request. */
  | { status: 'unconfirmed'; signed: NostrEvent };

/** The `confirm` relays that took it. */
export async function sendDeletion(
  event: NostrEvent,
  { confirm, also }: DeletionRelays
): Promise<string[]> {
  const send = (url: string) =>
    publishToRelay(url, { ...event }, SEND_MS, (u) => new WebSocket(u)).then(
      () => true,
      () => false
    );
  for (const url of new Set(also)) if (!confirm.includes(url)) void send(url);
  const answers = await Promise.all(confirm.map(send));
  return confirm.filter((_, i) => answers[i]);
}

/** Which of these relays have this exact event. */
export async function findEvent(id: string, relays: string[]): Promise<string[]> {
  const found = await Promise.all(
    relays.map(async (url) => {
      const { events } = await collect(url, { it: { ids: [id] } }, { timeoutMs: FIND_MS });
      return events.it.some((e) => e.id === id);
    })
  );
  return relays.filter((_, i) => found[i]);
}

export async function deleteEvents(
  events: NostrEvent[],
  steps: DeletionSteps,
  signed?: NostrEvent
): Promise<DeletionResult> {
  const { account, relays, sign = signAs, send = sendDeletion, find = findEvent } = steps;
  const now = steps.now ?? (() => Math.floor(Date.now() / 1000));
  const stopped = () => steps.currentAccount() !== account;
  if (stopped()) return { status: 'stopped' };
  if (!events.length || events.some((e) => e.pubkey !== account)) return { status: 'not-signed' };
  if (!signed) {
    try {
      signed = await sign(account, steps.signer, deletionTemplate(events, now()));
    } catch (error) {
      console.error('Deletion not signed:', error);
      return { status: stopped() ? 'stopped' : 'not-signed' };
    }
  }
  if (stopped()) return { status: 'stopped' };
  let took = await send(signed, relays);
  // One may have taken it without our hearing back.
  if (!took.length) took = await find(signed.id, relays.confirm).catch(() => []);
  return took.length
    ? { status: 'deleted', everywhere: took.length === relays.confirm.length }
    : { status: 'unconfirmed', signed };
}
