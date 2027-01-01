/**
 * Someone's zaps, sent and received, read from the public receipts (NIP-57).
 *
 * A wallet outside the app doesn't share its payments, so this is what can be shown
 * beside it. It covers every wallet and app they zap with, and nothing but zaps.
 * A receipt is only as good as the server that signed it: this checks that the zap
 * request is genuine and the amounts agree, not that the payment was made.
 */
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent, NDKFilter, NDKSubscription } from '@nostr-dev-kit/ndk';
import { verifyEvent, type Event } from 'nostr-tools';
import { buildPoolRelaySet } from '$lib/eventFetch';
import { invoiceMsats } from '$lib/invoiceAmount';
import { ZAP_AGGREGATOR_RELAYS } from '$lib/recipeZaps';
import { parseCoordinate } from '$lib/coordinate';
import { coordinateHref, eventIdPath } from '$lib/utils/eventUrl';
import type { Transaction } from './walletManager';

const KIND = 9735;
const PAGE = 50;
const LIMIT_MS = 8000;
/** Clocks differ a little. Anything later is made up, and would sit on top for good. */
const AHEAD_SECS = 600;

type Receipt = Pick<NDKEvent, 'id' | 'tags'> & { created_at?: number };

const HEX = /^[0-9a-f]{64}$/;
const tag = (tags: string[][], name: string) => tags.find((t) => t[0] === name)?.[1];

/** What was zapped, as a page here. */
function postOf(tags: string[][]): string | undefined {
  // A recipe or a stream is named by its address, and its page opens by that.
  const address = parseCoordinate(tag(tags, 'a') ?? '');
  const page = address && coordinateHref(address);
  if (page) return page;
  const id = tag(tags, 'e');
  return id && HEX.test(id) ? eventIdPath(id) : undefined;
}

/** The zap in a receipt, or null when it isn't theirs or doesn't add up. */
export function zapFrom(receipt: Receipt, me: string, now = Date.now() / 1000): Transaction | null {
  if (!receipt.created_at || receipt.created_at > now + AHEAD_SECS) return null;
  let request: Event;
  try {
    request = JSON.parse(tag(receipt.tags, 'description') ?? '');
    if (request?.kind !== 9734 || !verifyEvent(request)) return null;
  } catch {
    return null;
  }
  const to = tag(request.tags, 'p');
  const incoming = to === me;
  // Zapping yourself moves nothing.
  if (!to || incoming === (request.pubkey === me)) return null;
  const msats = invoiceMsats(tag(receipt.tags, 'bolt11'));
  const asked = tag(request.tags, 'amount');
  if (msats === null || (asked !== undefined && Number(asked) !== msats)) return null;
  // An anonymous zap is signed with a key made for it: nobody to show.
  const anonymous = incoming && request.tags.some((t) => t[0] === 'anon');
  return {
    id: receipt.id,
    type: incoming ? 'incoming' : 'outgoing',
    amount: Math.floor(msats / 1000),
    comment: request.content || undefined,
    signed: { by: request.pubkey, said: request.content },
    timestamp: receipt.created_at,
    status: 'completed',
    pubkey: anonymous ? undefined : incoming ? request.pubkey : to,
    zap: { request: request.id, post: postOf(request.tags), anonymous }
  };
}

export interface ZapList {
  zaps: Transaction[];
  loading: boolean;
  /** There may be older ones. */
  more: boolean;
  /** No relay answered. */
  failed: boolean;
}

/** Keeps the list up to date until `stop`. `more` loads older ones, and tries again after a failure. */
export function watchZaps(
  ndk: NDK,
  me: string,
  show: (list: ZapList) => void
): { more: () => void; stop: () => void } {
  const relays = buildPoolRelaySet(ndk, ZAP_AGGREGATOR_RELAYS);
  /**
   * One zap request is one row, whichever way its receipts came. Requests are public, so
   * anyone can wrap one in a new receipt: the first is kept.
   */
  const rows = new Map<string, Transaction>();
  /** And an invoice belongs to one request. */
  const requestOf = new Map<string, string>();
  const directions = [{ '#p': [me] }, { '#P': [me] }].map((by: NDKFilter) => ({
    by,
    seen: new Set<string>(),
    until: undefined as number | undefined,
    done: false
  }));
  const open = new Set<NDKSubscription>();
  let loading = false;
  let failed = false;
  let stopped = false;
  let drawing: ReturnType<typeof setTimeout> | undefined;

  function draw() {
    clearTimeout(drawing);
    drawing = undefined;
    if (stopped) return;
    // One direction can reach further back than the other: up to there, nothing is missing.
    const from = loading ? 0 : Math.max(0, ...directions.map((d) => (d.done ? 0 : (d.until ?? 0))));
    show({
      zaps: [...rows.values()]
        .filter((z) => z.timestamp >= from)
        .sort((a, b) => b.timestamp - a.timestamp),
      loading,
      more: directions.some((d) => !d.done),
      failed
    });
  }

  function add(receipt: Receipt) {
    const zap = zapFrom(receipt, me);
    if (!zap) return;
    const invoice = tag(receipt.tags, 'bolt11')!.toLowerCase();
    const request = zap.zap!.request;
    if ((requestOf.get(invoice) ?? request) !== request) return;
    const shown = rows.get(request);
    if (shown && shown.timestamp <= zap.timestamp) return;
    requestOf.set(invoice, request);
    rows.set(request, zap);
    drawing ??= setTimeout(draw, 100);
  }

  function listen(filters: NDKFilter[], closeOnEose: boolean) {
    const sub = ndk.subscribe(filters, { closeOnEose, groupable: false }, relays, false);
    open.add(sub);
    return sub;
  }

  /** The next page of one direction. False when no relay answered. */
  function load(direction: (typeof directions)[number]): Promise<boolean> {
    return new Promise((resolve) => {
      const page = new Map<string, number>();
      const sub = listen(
        [{ kinds: [KIND], ...direction.by, limit: PAGE, ...(direction.until ? { until: direction.until } : {}) }],
        true
      );
      let ended = false;
      const end = (answered: boolean) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        sub.stop();
        open.delete(sub);
        if (!answered && !page.size) return resolve(false);
        const times = [...page.values()].sort((a, b) => b - a);
        const fresh = [...page.keys()].some((id) => !direction.seen.has(id));
        for (const id of page.keys()) direction.seen.add(id);
        // Every relay gave its newest PAGE, so together they are complete that far.
        if (times.length >= PAGE && fresh) direction.until = times[PAGE - 1];
        else direction.done = true;
        resolve(true);
      };
      const timer = setTimeout(() => end(false), LIMIT_MS);
      sub.on('event', (event: NDKEvent) => {
        page.set(event.id, event.created_at ?? 0);
        add(event);
      });
      sub.on('eose', () => end(true));
      void sub.start();
    });
  }

  async function more() {
    if (loading || stopped) return;
    loading = true;
    failed = false;
    draw();
    const answers = await Promise.all(directions.filter((d) => !d.done).map(load));
    loading = false;
    failed = answers.includes(false);
    draw();
  }

  const live = listen(
    directions.map(
      (d) => ({ kinds: [KIND], ...d.by, since: Math.floor(Date.now() / 1000) - 60 })
    ),
    false
  );
  live.on('event', add);
  void live.start();
  void more();

  return {
    more: () => void more(),
    stop() {
      stopped = true;
      clearTimeout(drawing);
      for (const sub of open) sub.stop();
      open.clear();
    }
  };
}
