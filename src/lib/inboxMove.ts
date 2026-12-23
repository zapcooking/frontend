/**
 * Moving a member's private message inbox off auth.nostr1.com, which shuts
 * down around December 23, 2026, to our own relay.
 *
 * Their inbox list (kind 10050) decides where other people's apps send them
 * messages, so a wrong edit loses messages without anyone noticing. Nothing is
 * published until the new relay has taken a test message and given it back,
 * and never when the current list couldn't be read for certain.
 *
 * Old messages are copied only to our relay. They are never sent to a public
 * one, where anyone could see who received them and when.
 */

import { get, writable } from 'svelte/store';
import { browser } from '$app/environment';
import { NDKEvent, NDKRelaySet } from '@nostr-dev-kit/ndk';
import {
  finalizeEvent,
  generateSecretKey,
  verifyEvent,
  type Event,
  type EventTemplate
} from 'nostr-tools';
import { ndk, userPublickey } from '$lib/nostr';
import { CLOSING_INBOX_RELAY, isClosingInbox, sameRelay } from '$lib/dmRelays';
import { InboxRelay, NO_LOGIN, type Published } from '$lib/inboxClient';
import { inboxLogin } from '$lib/inboxLogin';
import { resetOwnRelayLists } from '$lib/relayAuthScope';
import {
  discoverOwnWriteRelays,
  publishUntilAcked,
  queryRelayNewest,
  signWithin
} from '$lib/savedList';
import {
  LIST_PUBLISH_OK_TIMEOUT_MS,
  SAVED_LIST_READ_TIMEOUT_MS,
  newestList,
  readQuorumMet,
  type ListEvent
} from '$lib/savedListSafety';

export const OUR_INBOX_RELAY = 'wss://inbox.zap.cooking';

/** When auth.nostr1.com was announced to shut down. */
export const INBOX_SHUTDOWN = Date.UTC(2026, 11, 23, 0, 25);

/** Our relay's limit for one message (member-relay, inbox/README.md). */
export const MAX_MESSAGE_BYTES = 64 * 1024;

const KIND_INBOX_LIST = 10050;
const KIND_GIFT_WRAP = 1059;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** The inbox we move from, or the one we move to. */
const isMoveRelay = (url: string) => isClosingInbox(url) || sameRelay(url, OUR_INBOX_RELAY);
const inboxRelays = (tags: string[][]) =>
  tags.filter((t) => t[0] === 'relay' && t[1]).map((t) => t[1]);

// ── What needs doing ────────────────────────────────────────────

export type InboxStatus =
  /** Lists the closing relay. `others`: they also list a relay that stays. */
  | { kind: 'move'; others: boolean }
  /** Already lists ours, and may have messages left on the closing one. */
  | { kind: 'moved' }
  /** Not affected. */
  | { kind: 'none' };

export function inboxStatus(tags: string[][]): InboxStatus {
  const relays = inboxRelays(tags);
  if (relays.some(isClosingInbox)) {
    return { kind: 'move', others: relays.some((r) => !isClosingInbox(r)) };
  }
  return { kind: relays.some((r) => sameRelay(r, OUR_INBOX_RELAY)) ? 'moved' : 'none' };
}

/** The list with our relay in the closing one's place. Everything else stays. */
export function movedTags(tags: string[][]): string[][] {
  let listed = inboxRelays(tags).some((r) => sameRelay(r, OUR_INBOX_RELAY));
  return tags.flatMap((tag) => {
    if (tag[0] !== 'relay' || !tag[1] || !isClosingInbox(tag[1])) return [[...tag]];
    if (listed) return [];
    listed = true;
    return [['relay', OUR_INBOX_RELAY]];
  });
}

/**
 * The newest list read since the page loaded, per account. The relay that had
 * it may not answer the next time, and an older one could lack an inbox.
 */
const newestRead = new Map<string, ListEvent>();

/**
 * The member's inbox list, read directly from the relays it's kept on. Null if
 * too few of them answered to be sure this is the newest one.
 */
export async function readInboxList(
  pubkey: string,
  query = queryRelayNewest
): Promise<{ list: ListEvent | null; relays: string[] } | null> {
  const own = await discoverOwnWriteRelays(pubkey, query);
  if (own.status === 'unknown') return null;
  const { listRelayUrlsFrom } = await import('$lib/nip65Routing');
  const { PURPLEPAGES } = await import('$lib/followSafety');
  const relays = [...(await listRelayUrlsFrom(own.write))];
  // Our apps publish the list to the inbox relays too, so those can have a newer one.
  for (const extra of [PURPLEPAGES, OUR_INBOX_RELAY, CLOSING_INBOX_RELAY]) {
    if (!relays.some((r) => sameRelay(r, extra))) relays.push(extra);
  }
  const filter = { kinds: [KIND_INBOX_LIST], authors: [pubkey], limit: 1 };
  const answers = await Promise.all(
    relays.map((url) =>
      query(url, filter, SAVED_LIST_READ_TIMEOUT_MS).catch(() => ({ url, ok: false, list: null }))
    )
  );
  const isTheirs = (l: ListEvent | null) => {
    const e = l as (ListEvent & { pubkey?: string; kind?: number }) | null;
    return e?.pubkey === pubkey && e?.kind === KIND_INBOX_LIST;
  };
  const list = newestList(
    newestRead.get(pubkey),
    ...answers.map((a) => (isTheirs(a.list) ? a.list : null))
  );
  if (list) newestRead.set(pubkey, list);
  const evidence = answers.filter((a) => !isMoveRelay(a.url));
  if (!readQuorumMet(evidence, own.write)) return null;
  return { list, relays };
}

// ── Steps ───────────────────────────────────────────────────────

/** Send ourselves a message through `relay` and read it back. */
export async function testInbox(relay: InboxRelay, pubkey: string): Promise<Published> {
  const now = Math.floor(Date.now() / 1000);
  const test = finalizeEvent(
    {
      kind: KIND_GIFT_WRAP,
      created_at: now,
      // Not a real message, so apps skip it. The relay deletes it after 10 minutes.
      content: 'test',
      tags: [
        ['p', pubkey],
        ['expiration', String(now + 600)]
      ]
    },
    generateSecretKey()
  );
  const sent = await relay.publish(test);
  if (!sent.ok) return sent;
  const back = await relay.query({ kinds: [KIND_GIFT_WRAP], '#p': [pubkey], ids: [test.id] });
  if (back.events.some((e) => e.id === test.id && e.sig === test.sig)) return { ok: true };
  return { ok: false, reason: back.reason ?? 'the test message did not come back' };
}

export interface CopyReport {
  copied: number;
  /** Larger than our relay can store. */
  tooLarge: number;
  /** Refused or not answered, after retries. */
  failed: number;
  /** Whether every message on the old relay was looked at. */
  finished: boolean;
  /** Set when it stopped early. */
  stopped?: 'old-relay' | 'new-relay' | 'login' | 'full' | 'cancelled';
}

const PAGE = 200;
/** Our relay takes 600 a minute from someone copying their own messages. */
const SPACING_MS = 125;
const IN_FLIGHT = 8;
const TRIES = 3;

type Relay = Pick<InboxRelay, 'query' | 'publish'>;

/**
 * Copy the member's messages from the closing relay to ours, newest first.
 * Safe to run again: our relay keeps one copy of each.
 */
export async function copyMessages(
  from: Relay,
  to: Relay,
  pubkey: string,
  opts: {
    onProgress?: (report: CopyReport) => void;
    cancelled?: () => boolean;
    spacingMs?: number;
    retryMs?: number;
  } = {}
): Promise<CopyReport> {
  const { onProgress, cancelled = () => false, spacingMs = SPACING_MS, retryMs = 5000 } = opts;
  const report: CopyReport = { copied: 0, tooLarge: 0, failed: 0, finished: false };
  const mine = { kinds: [KIND_GIFT_WRAP], '#p': [pubkey] };

  // Our relay asks for a login only when someone reads, and only a logged-in
  // member gets the larger allowance. So this small read comes first, and again
  // whenever the connection may have been lost. Nothing is sent meanwhile.
  let loggingIn: Promise<void> | null = null;
  const logIn = () =>
    (loggingIn ??= (async () => {
      for (let i = 1; !cancelled() && !report.stopped; i++) {
        const ready = await to.query({ ...mine, limit: 1 });
        if (ready.complete) return;
        if (ready.reason === NO_LOGIN) report.stopped ??= 'login';
        else if (i >= TRIES) report.stopped ??= 'new-relay';
        else await wait(retryMs * i);
      }
    })().finally(() => (loggingIn = null)));
  await logIn();
  if (report.stopped) return report;

  const copyOne = async (event: Event): Promise<void> => {
    if (new TextEncoder().encode(JSON.stringify(event)).length > MAX_MESSAGE_BYTES) {
      report.tooLarge++;
      return;
    }
    for (let attempt = 1; ; attempt++) {
      if (cancelled() || report.stopped) return;
      const result = await to.publish(event);
      if (result.ok) {
        report.copied++;
        return;
      }
      if (/daily|out of storage/.test(result.reason)) {
        report.stopped ??= 'full';
        return;
      }
      const final = /^(invalid|restricted|blocked):/.test(result.reason);
      if (final || attempt > TRIES) {
        report.failed++;
        return;
      }
      await logIn();
      await wait(retryMs * (attempt - 1)); // at once the first time: being logged out was likely why
    }
  };

  const seen = new Set<string>();
  let until: number | undefined;
  for (;;) {
    let page = await from.query({
      ...mine,
      limit: PAGE,
      ...(until === undefined ? {} : { until })
    });
    for (let i = 1; !page.complete && page.reason !== NO_LOGIN && i < TRIES; i++) {
      if (cancelled()) break;
      await wait(retryMs * i);
      page = await from.query({ ...mine, limit: PAGE, ...(until === undefined ? {} : { until }) });
    }
    const fresh = page.events.filter(
      (e) =>
        e.kind === KIND_GIFT_WRAP &&
        !seen.has(e.id) &&
        e.tags.some((t) => t[0] === 'p' && t[1] === pubkey)
    );

    const inFlight = new Set<Promise<void>>();
    for (const event of fresh) {
      if (loggingIn) await loggingIn;
      if (cancelled() || report.stopped) break;
      seen.add(event.id);
      const one = copyOne(event).finally(() => {
        inFlight.delete(one);
        onProgress?.({ ...report });
      });
      inFlight.add(one);
      if (inFlight.size >= IN_FLIGHT) await Promise.race(inFlight);
      await wait(spacingMs);
    }
    await Promise.all(inFlight);

    if (cancelled()) report.stopped ??= 'cancelled';
    if (!page.complete) report.stopped ??= page.reason === NO_LOGIN ? 'login' : 'old-relay';
    if (report.stopped) break;
    if (page.events.length === 0 || until === 0) {
      report.finished = true;
      break;
    }
    // Several messages can share the second a page ends on, so it's asked for
    // again until nothing in it is new.
    const oldest = Math.min(...page.events.map((e) => e.created_at));
    until = Math.max(0, fresh.length > 0 ? oldest : Math.min(oldest, until ?? oldest) - 1);
  }
  return report;
}

// ── For the messages page ───────────────────────────────────────

export type MoveProblem = 'list-unknown' | 'relay-failed' | 'login' | 'not-signed' | 'not-saved';

export type InboxMove =
  | { step: 'hidden' }
  | { step: 'offer'; others: boolean; problem?: MoveProblem }
  | { step: 'offer-copy' }
  /** They picked another inbox elsewhere since we offered, so there's nothing to do. */
  | { step: 'changed' }
  | { step: 'testing' }
  | { step: 'saving' }
  /** `moved`: their setting was changed just before this copy. */
  | { step: 'copying'; report: CopyReport; moved: boolean }
  | { step: 'done'; report: CopyReport; moved: boolean };

export const inboxMove = writable<InboxMove>({ step: 'hidden' });

const copiedKey = (pubkey: string) => `zc_inbox_copied_${pubkey}`;

function alreadyCopied(pubkey: string): boolean {
  try {
    return localStorage.getItem(copiedKey(pubkey)) !== null;
  } catch {
    return false;
  }
}

let checked = '';
let checking: Promise<boolean> = Promise.resolve(true);

/**
 * Find out whether to offer the move. Once per account per page load, unless it
 * couldn't be told: then the answer is false, and the next call tries again.
 */
export function checkInbox(pubkey: string): Promise<boolean> {
  if (!browser || !pubkey) return Promise.resolve(true);
  if (checked !== pubkey) {
    checked = pubkey;
    checking = readAndOffer(pubkey);
  }
  return checking;
}

async function readAndOffer(pubkey: string): Promise<boolean> {
  inboxMove.set({ step: 'hidden' });
  const read = await readInboxList(pubkey).catch(() => null);
  if (get(userPublickey) !== pubkey) return true;
  if (!read) {
    checked = '';
    return false;
  }
  const status = inboxStatus(read.list?.tags ?? []);
  if (status.kind === 'move') inboxMove.set({ step: 'offer', others: status.others });
  else if (status.kind === 'moved' && Date.now() < INBOX_SHUTDOWN && !alreadyCopied(pubkey)) {
    inboxMove.set({ step: 'offer-copy' });
  }
  return true;
}

export function hideInboxMove(): void {
  inboxMove.set({ step: 'hidden' });
}

/** On logout or account switch. A running copy stops by itself. */
export function resetInboxMove(): void {
  checked = '';
  newestRead.clear();
  hideInboxMove();
}

let running = false;

/** Test our relay, switch the member's list to it, then copy their old messages. */
export async function moveInbox(pubkey: string, onMoved: () => void): Promise<void> {
  if (running) return;
  running = true;
  const relay = new InboxRelay(OUR_INBOX_RELAY, inboxLogin(pubkey, true));
  const current = () => get(userPublickey) === pubkey;
  let others = false;
  const fail = (problem: MoveProblem) => {
    if (current()) inboxMove.set({ step: 'offer', others, problem });
  };
  try {
    inboxMove.set({ step: 'testing' });
    // Read again: they may have changed it in another app since we offered.
    const [read, test] = await Promise.all([readInboxList(pubkey), testInbox(relay, pubkey)]);
    if (!read?.list) return fail('list-unknown');
    const status = inboxStatus(read.list.tags);
    if (status.kind === 'none') {
      // Messages wouldn't read copies on a relay they don't list.
      if (current()) inboxMove.set({ step: 'changed' });
      return;
    }
    if (status.kind === 'move') others = status.others;
    if (!test.ok) return fail(test.reason === NO_LOGIN ? 'login' : 'relay-failed');
    if (!current()) return;

    const moving = status.kind === 'move';
    if (moving) {
      inboxMove.set({ step: 'saving' });
      const saved = await saveList(pubkey, read.list, read.relays, current);
      if (saved !== 'saved') return fail(saved);
      resetOwnRelayLists();
      onMoved();
    }
    await copy(pubkey, relay, moving);
  } catch (e) {
    console.warn('[inboxMove] the move failed:', e);
    fail('relay-failed');
  } finally {
    relay.close();
    running = false;
  }
}

/** Only the copy, for someone who has already moved. */
export async function copyOldMessages(pubkey: string): Promise<void> {
  if (running) return;
  running = true;
  const relay = new InboxRelay(OUR_INBOX_RELAY, inboxLogin(pubkey, true));
  try {
    // They may have changed it in another app since we offered. If it can't be
    // read now, what we knew when we offered still stands.
    inboxMove.set({ step: 'testing' });
    const read = await readInboxList(pubkey).catch(() => null);
    if (get(userPublickey) !== pubkey) return;
    if (read?.list && inboxStatus(read.list.tags).kind === 'none') {
      inboxMove.set({ step: 'changed' });
      return;
    }
    await copy(pubkey, relay, false);
  } finally {
    relay.close();
    running = false;
  }
}

async function saveList(
  pubkey: string,
  base: ListEvent,
  relays: string[],
  current: () => boolean
): Promise<'saved' | 'not-signed' | 'not-saved'> {
  const ndkInstance = get(ndk);
  const template: EventTemplate = {
    kind: KIND_INBOX_LIST,
    // Always newer than the one it replaces, even if that one is dated ahead.
    created_at: Math.max(Math.floor(Date.now() / 1000), base.created_at + 1),
    content: base.content ?? '',
    tags: movedTags(base.tags)
  };
  const event = new NDKEvent(ndkInstance, { ...template, pubkey } as any);
  if ((await signWithin(event, ndkInstance.signer)) !== 'signed') return 'not-signed';
  if (event.pubkey !== pubkey || !verifyEvent(event.rawEvent() as Event)) return 'not-signed';
  if (!current()) return 'not-saved';
  // Other people's apps look the list up on public relays, so only those count
  // as saved. The two inbox relays get it afterwards: if ours had a newer list
  // than the public ones, we'd read that and never offer the move again.
  const inboxes = relays.filter(isMoveRelay);
  const relaySet = (urls: string[]) => NDKRelaySet.fromRelayUrls(urls, ndkInstance, true);
  try {
    await publishUntilAcked(
      event,
      relaySet(relays.filter((r) => !isMoveRelay(r))),
      LIST_PUBLISH_OK_TIMEOUT_MS
    );
  } catch {
    return 'not-saved';
  }
  if (inboxes.length > 0) {
    // Its own event object, so its confirmations aren't mixed up with the ones above.
    const again = new NDKEvent(ndkInstance, event.rawEvent());
    again.publish(relaySet(inboxes), LIST_PUBLISH_OK_TIMEOUT_MS).catch(() => {});
  }
  return 'saved';
}

async function copy(pubkey: string, to: InboxRelay, moved: boolean): Promise<void> {
  const from = new InboxRelay(CLOSING_INBOX_RELAY, inboxLogin(pubkey, true));
  const current = () => get(userPublickey) === pubkey;
  const nothingYet = { copied: 0, tooLarge: 0, failed: 0, finished: false };
  inboxMove.set({ step: 'copying', report: nothingYet, moved });
  try {
    const report = await copyMessages(from, to, pubkey, {
      cancelled: () => !current(),
      onProgress: (r) => {
        if (current()) inboxMove.set({ step: 'copying', report: r, moved });
      }
    });
    if (!current()) return;
    if (report.finished && report.failed === 0) {
      try {
        localStorage.setItem(copiedKey(pubkey), String(Date.now()));
      } catch {
        /* private browsing: we may offer the copy again, which is harmless */
      }
    }
    inboxMove.set({ step: 'done', report, moved });
  } catch (e) {
    // The setting is already saved here, so this must not read as "nothing changed".
    console.warn('[inboxMove] the copy failed:', e);
    if (current()) {
      inboxMove.set({ step: 'done', report: { ...nothingYet, stopped: 'old-relay' }, moved });
    }
  } finally {
    from.close();
  }
}
