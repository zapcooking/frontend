/**
 * The /bites feed: reads every source relay on its own, page by page, and
 * keeps the newest genuine version of each qualifying clip.
 *
 * - Own sockets (relayCollect), so browsing never prompts a signer.
 * - A slow or dead relay never holds back the others: a page waits at most
 *   GRACE_MS once one relay has answered, and late answers are added after.
 * - Before a clip is shown, the same relays are asked for a newer version (a
 *   newer one may have lost its cooking tag) and for the creator's deletion.
 * - A kind 22 clip goes when its creator's 34236 copy of the same video was
 *   deleted, hidden or got a content warning, so those copies are looked for too.
 */
import { verifyEvent } from 'nostr-tools';
import { isShownToOwnerOnly } from '$lib/blockedAccounts';
import { DIVINE_VIDEO_RELAY, KIND_ADDRESSABLE_SHORT, KIND_VIDEO_SHORT, dTagOf } from '$lib/nip71';
import { collect, type Filter, type NostrEvent } from '$lib/relayCollect';
import {
  COOKING_TAGS,
  MAX_FUTURE_SECONDS,
  clipKey,
  hasWarning,
  isDeletedBy,
  isHidden,
  isSameVideo,
  newestFirst,
  whyNotABite,
  withoutRepeats
} from './rules';

export interface BiteSource {
  url: string;
  tags: string[];
}

export const BITE_SOURCES: BiteSource[] = [
  { url: 'wss://nos.lol', tags: COOKING_TAGS },
  { url: 'wss://relay.nostr.net', tags: COOKING_TAGS },
  { url: 'wss://relay.primal.net', tags: COOKING_TAGS },
  { url: 'wss://nostr.wine', tags: COOKING_TAGS },
  // Answers for this tag alone; asked for several at once it returns nothing.
  { url: DIVINE_VIDEO_RELAY, tags: ['foodstr'] }
];

export const PAGE_SIZE = 100;
export const PAGE_TIMEOUT_MS = 8000;
export const GRACE_MS = 1500;
const CHECK_TIMEOUT_MS = 4000;
const CHECK_BATCH = 20;
/** Relays can't be asked for a video URL, only for what its creator posted. */
const MAX_COPIES = 200;
const MAX_FAILURES = 2;

export interface Bite {
  key: string;
  event: NostrEvent;
  /** Relays it was seen on, for links. */
  relays: string[];
  /** Shown to its creator only. */
  ownerOnly: boolean;
}

export interface BitesState {
  bites: Bite[];
  loading: boolean;
  /** Every relay has been read to the end, or given up on. */
  done: boolean;
  /** At least one relay has answered. */
  answered: boolean;
}

interface Relay extends BiteSource {
  until: number;
  oldest: number;
  failures: number;
  answered: boolean;
  finished: boolean;
  reading: Promise<void> | null;
}

export interface BitesFeedOptions {
  onChange: (state: BitesState) => void;
  sources?: BiteSource[];
  ask?: typeof collect;
  now?: () => number;
  graceMs?: number;
}

export class BitesFeed {
  private relays: Relay[];
  private versions = new Map<string, NostrEvent[]>();
  private deletions = new Map<string, NostrEvent[]>();
  private genuine = new WeakMap<NostrEvent, boolean>();
  private seenOn = new Map<string, Set<string>>();
  /** Clip → the version already checked for deletions and newer copies. */
  private checked = new Map<string, string>();
  /** Once shown, a clip stays, however late a slow relay joins in. */
  private shown = new Set<string>();
  private checking: Promise<void> = Promise.resolve();
  private working: Promise<void> | null = null;
  private abort = new AbortController();
  private ask: typeof collect;
  private now: () => number;
  private graceMs: number;
  private onChange: (state: BitesState) => void;

  constructor(opts: BitesFeedOptions) {
    this.ask = opts.ask ?? collect;
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.graceMs = opts.graceMs ?? GRACE_MS;
    this.onChange = opts.onChange;
    this.relays = (opts.sources ?? BITE_SOURCES).map((source) => ({
      ...source,
      until: this.now() + MAX_FUTURE_SECONDS,
      oldest: Infinity,
      failures: 0,
      answered: false,
      finished: false,
      reading: null
    }));
  }

  /** What is hidden for everyone changed. */
  recheck(): void {
    this.emit();
  }

  stop(): void {
    this.abort.abort();
  }

  get state(): BitesState {
    return {
      bites: this.visible(),
      loading: this.working !== null,
      done: this.relays.every((r) => r.finished && !r.reading),
      answered: this.relays.some((r) => r.answered)
    };
  }

  /** Read on until `count` more clips are showing or there are no more. */
  more(count: number): Promise<void> {
    this.working ??= (async () => {
      const target = this.visible().length + count;
      this.emit();
      while (!this.abort.signal.aborted && !this.state.done && this.visible().length < target) {
        await this.readPage();
      }
    })().finally(() => {
      this.working = null;
      this.emit();
    });
    return this.working;
  }

  private emit(): void {
    if (!this.abort.signal.aborted) this.onChange(this.state);
  }

  private async readPage(): Promise<void> {
    let late = false;
    const reads = this.relays
      .filter((r) => !r.finished || r.reading)
      .map((relay) => {
        relay.reading ??= this.read(relay).finally(() => (relay.reading = null));
        return relay.reading.then(() => {
          if (late) void this.check().then(() => this.emit());
          return relay;
        });
      });
    // Once one has answered, the rest get a moment.
    const answer = Promise.any(
      reads.map(async (read) => {
        if (!(await read).answered) throw new Error('no answer');
      })
    ).catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = answer.then(() => new Promise((go) => (timer = setTimeout(go, this.graceMs))));
    await Promise.race([Promise.all(reads), grace]);
    clearTimeout(timer);
    late = true;
    await this.check();
    this.emit();
  }

  private async read(relay: Relay): Promise<void> {
    const filter: Filter = {
      kinds: [KIND_VIDEO_SHORT, KIND_ADDRESSABLE_SHORT],
      '#t': relay.tags,
      limit: PAGE_SIZE,
      until: relay.until
    };
    const { events, done, closed } = await this.ask(
      relay.url,
      { clips: filter },
      { timeoutMs: PAGE_TIMEOUT_MS, signal: this.abort.signal, keepHidden: true }
    );
    const page = events.clips ?? [];
    const added = this.add(relay.url, page);
    if (!done.clips || closed.clips !== undefined) {
      if (++relay.failures >= MAX_FAILURES) relay.finished = true;
      return;
    }
    relay.failures = 0;
    relay.answered = true;
    // `until` is inclusive, so a page always repeats the last second read.
    if (!added && page.length < PAGE_SIZE) {
      relay.finished = true;
      return;
    }
    relay.oldest = Math.min(relay.oldest, ...page.map((e) => e.created_at));
    relay.until = added ? relay.oldest : relay.until - 1;
  }

  /** Keep what a relay sent. Returns how many copies were new from this relay. */
  private add(url: string, events: NostrEvent[]): number {
    let added = 0;
    for (const event of events) {
      const at = this.seenOn.get(event.id) ?? new Set<string>();
      if (at.has(url)) continue;
      added++;
      this.seenOn.set(event.id, at.add(url));
      const store = event.kind === 5 ? this.deletions : this.versions;
      const key = event.kind === 5 ? event.pubkey : clipKey(event);
      const held = store.get(key) ?? [];
      // Same id, different signature or content: keep both until one verifies.
      if (held.some((e) => e.id === event.id && this.isGenuine(e))) continue;
      store.set(key, [...held, event]);
    }
    return added;
  }

  private isGenuine(event: NostrEvent): boolean {
    let ok = this.genuine.get(event);
    if (ok === undefined) {
      try {
        // A copy, so a result can't be carried over on the object itself.
        ok = verifyEvent({ ...event });
      } catch {
        ok = false;
      }
      this.genuine.set(event, ok);
    }
    return ok;
  }

  /** The newest genuine version of each clip, where that version qualifies. */
  private candidates(): NostrEvent[] {
    const now = this.now();
    const found: NostrEvent[] = [];
    for (const versions of this.versions.values()) {
      // Signatures are slow to check: skip clips no version of which could show.
      if (!versions.some((e) => !whyNotABite(e, now))) continue;
      const newest = this.newest(versions);
      if (!newest || whyNotABite(newest, now) || this.isDeleted(newest)) continue;
      if (this.copiesOf(newest).some((c) => hasWarning(c) || isHidden(c) || this.isDeleted(c)))
        continue;
      found.push(newest);
    }
    return withoutRepeats(found);
  }

  private newest(versions: NostrEvent[]): NostrEvent | undefined {
    return [...versions].sort(newestFirst).find((e) => this.isGenuine(e));
  }

  private isDeleted(event: NostrEvent): boolean {
    const deletions = this.deletions.get(event.pubkey) ?? [];
    return deletions.some((d) => isDeletedBy(d, event) && this.isGenuine(d));
  }

  /** For a kind 22 clip: the newest version of its creator's 34236 copies. */
  private copiesOf(event: NostrEvent): NostrEvent[] {
    if (event.kind !== KIND_VIDEO_SHORT) return [];
    const copies: NostrEvent[] = [];
    for (const versions of this.versions.values()) {
      if (versions[0].kind !== KIND_ADDRESSABLE_SHORT || versions[0].pubkey !== event.pubkey)
        continue;
      // Any version: the newest may have a new upload of the same clip.
      if (!versions.some((v) => isSameVideo(v, event) && this.isGenuine(v))) continue;
      copies.push(this.newest(versions)!);
    }
    return copies;
  }

  private visible(): Bite[] {
    // Relays go back at different speeds. Nothing older than the slowest
    // working one has reached is shown yet, or it would arrive out of order.
    const reached = Math.max(
      -Infinity,
      ...this.relays.filter((r) => r.answered && !r.finished && !r.failures).map((r) => r.oldest)
    );
    const bites: Bite[] = [];
    for (const event of this.candidates()) {
      const key = clipKey(event);
      if (!this.checked.has(key)) continue;
      if (!this.shown.has(key)) {
        if (event.created_at < reached) continue;
        if (this.copiesOf(event).some((c) => !this.checked.has(clipKey(c)))) continue;
      }
      this.shown.add(key);
      bites.push({
        key,
        event,
        relays: [...(this.seenOn.get(event.id) ?? [])],
        ownerOnly: [event, ...this.copiesOf(event)].some(isShownToOwnerOnly)
      });
    }
    return bites;
  }

  private check(): Promise<void> {
    this.checking = this.checking.then(async () => {
      for (;;) {
        const clips = this.candidates();
        const batch = [...new Set([...clips, ...clips.flatMap((e) => this.copiesOf(e))])]
          .filter((e) => this.checked.get(clipKey(e)) !== e.id)
          .slice(0, CHECK_BATCH);
        if (!batch.length || this.abort.signal.aborted) return;
        await this.checkBatch(batch);
        for (const e of batch) this.checked.set(clipKey(e), e.id);
      }
    });
    return this.checking;
  }

  private async checkBatch(batch: NostrEvent[]): Promise<void> {
    const authors = [...new Set(batch.map((e) => e.pubkey))];
    const addressable = batch.filter((e) => e.kind === KIND_ADDRESSABLE_SHORT);
    const subs: Record<string, Filter> = {
      byId: { kinds: [5], authors, '#e': batch.map((e) => e.id) }
    };
    if (addressable.length) {
      subs.byAddress = { kinds: [5], authors, '#a': addressable.map(clipKey) };
      subs.versions = {
        kinds: [KIND_ADDRESSABLE_SHORT],
        authors,
        '#d': addressable.map((e) => dTagOf(e.tags))
      };
    }
    const others = batch.filter((e) => e.kind === KIND_VIDEO_SHORT).map((e) => e.pubkey);
    if (others.length)
      subs.copies = {
        kinds: [KIND_ADDRESSABLE_SHORT],
        authors: [...new Set(others)],
        limit: MAX_COPIES
      };
    let late = false;
    let first: () => void = () => {};
    const answered = new Promise<void>((resolve) => (first = resolve));
    const all = Promise.all(
      this.relays.map(async ({ url }) => {
        const { events, done } = await this.ask(url, subs, {
          timeoutMs: CHECK_TIMEOUT_MS,
          signal: this.abort.signal,
          keepHidden: true
        });
        this.add(url, Object.values(events).flat());
        if (Object.values(done).some(Boolean)) first();
        if (late) void this.check().then(() => this.emit());
      })
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = answered.then(
      () => new Promise<void>((go) => (timer = setTimeout(go, this.graceMs)))
    );
    await Promise.race([all, grace]);
    clearTimeout(timer);
    late = true;
  }
}
