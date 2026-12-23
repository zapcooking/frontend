/**
 * THE NOTIFICATIONS TAB'S ACTIVITY HISTORY, one 7-day backfill per account (Sidecar's
 * ensureActivityHistory7d, dmnyc/sidecar#796). The list's own fetches are capped, so the
 * charts keep a week of their own: asked of the list's relays in one REQ with a filter per
 * series, and kept apart from the list so it cannot disturb paging or the unread count.
 *
 * Every event is read through the list's own parse and visibility rules (visibleFrom), so a
 * chart counts what its list would show. A relay that answers a filter with the full limit
 * sent its newest events and stopped: it only speaks for the time since its oldest one. That
 * is counted per relay, on every copy the relay sent, into `horizon`, where each series'
 * counts become complete.
 */
import { derived, get, writable } from 'svelte/store';
import { NDKKind, NDKSubscriptionCacheUsage } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent, NDKFilter, NDKRelay } from '@nostr-dev-kit/ndk';
import { userPublickey } from '$lib/nostr';
import { muteListStore, mutedPubkeys } from '$lib/muteListStore';
import { hiddenPosts } from '$lib/deletedPosts';
import { readsModerationVersion } from '$lib/reads/moderationClient';
import { platedRecipeLookups } from '$lib/plated/notification';
import { judgeReplies, nspamHiddenAuthors } from '$lib/nspam/spamFilter';
import {
  buildSubscriptionRelaySet,
  loadOwnNoteIds,
  notifications,
  parseNotification,
  visibleFrom,
  type Notification
} from './notificationStore';
import { isHellthread } from './notificationUtils';
import {
  chartHorizon,
  type ActivityFetchSeries,
  type ActivitySeriesMark
} from './notificationActivityChart';

export const ACTIVITY_HISTORY_DAYS = 7;
export const ACTIVITY_HISTORY_TTL_MS = 60 * 1000;
export const ACTIVITY_HISTORY_LIMIT = 500;
// A relay that never sends EOSE must not leave the fetch open.
const ACTIVITY_FETCH_MAX_MS = 6000;
const NIP22_COMMENT = 1111 as NDKKind;

const SERIES_KINDS: Record<ActivityFetchSeries, number[]> = {
  zaps: [NDKKind.Zap],
  notes: [NDKKind.Text, NIP22_COMMENT],
  reactions: [NDKKind.Reaction, NDKKind.Repost, NDKKind.GenericRepost]
};

function seriesOfKind(kind: number): ActivityFetchSeries | null {
  for (const series of Object.keys(SERIES_KINDS) as ActivityFetchSeries[]) {
    if (SERIES_KINDS[series].includes(kind)) return series;
  }
  return null;
}

// One REQ, a filter per chart. Notes ask both of the list's routes: a NIP-22 comment on a
// recipe tags its root author with `P`, and would be missed by the `p` route alone.
function buildActivityFilters(pubkey: string, since: number): NDKFilter[] {
  const limit = ACTIVITY_HISTORY_LIMIT;
  return [
    { kinds: SERIES_KINDS.zaps, '#p': [pubkey], since, limit },
    { kinds: SERIES_KINDS.notes, '#p': [pubkey], since, limit },
    { kinds: [NIP22_COMMENT], '#P': [pubkey], since, limit },
    { kinds: SERIES_KINDS.reactions, '#p': [pubkey], since, limit }
  ];
}

export type ActivityHorizon = Partial<Record<ActivityFetchSeries, number>>;

export interface ActivityHistory {
  pubkey: string;
  /** The week's notifications the backfill found, parsed the way the list parses its own. */
  items: Notification[];
  /** Where each series' counts become complete (unix seconds); absent is a complete week. */
  horizon: ActivityHorizon;
  loadedAt: number;
}

export const activityHistory = writable<ActivityHistory | null>(null);

/**
 * Everything the charts may count: the notifications the list shows, plus the week's
 * history under the same mute and spam rules, de-duplicated by id. The history counts only
 * for the account it was fetched for.
 */
export const chartNotifications = derived(
  [
    notifications,
    activityHistory,
    userPublickey,
    mutedPubkeys,
    muteListStore,
    readsModerationVersion,
    platedRecipeLookups,
    nspamHiddenAuthors,
    hiddenPosts
  ],
  // readsModerationVersion is a dependency only: a moderation change re-runs this, as it does
  // the list. The empty slot below is its unused value.
  ([$notifications, $history, $pubkey, $muted, $muteState, , $lookups, $spamHidden, $hidden]) => {
    const shown = visibleFrom(
      $notifications,
      $muted,
      $muteState.muteList,
      $lookups,
      $spamHidden,
      $hidden
    );
    if (!$history || $history.pubkey !== $pubkey) return shown;
    const seen = new Set(shown.map((n) => n.id));
    const week = visibleFrom(
      $history.items,
      $muted,
      $muteState.muteList,
      $lookups,
      $spamHidden,
      $hidden
    );
    return shown.concat(week.filter((n) => !seen.has(n.id)));
  }
);

// The spam judge scores an author's bundle on the main thread. The list pays that per
// arrival; a week of replies arrives at once, so they go in in batches across tasks rather
// than as one long block.
const JUDGE_BATCH = 25;
function judgeInBatches(replies: NDKEvent[]): void {
  for (let i = 0; i < replies.length; i += JUDGE_BATCH) {
    const batch = replies.slice(i, i + JUDGE_BATCH);
    setTimeout(() => judgeReplies(batch), (i / JUDGE_BATCH) * 16);
  }
}

async function fetchActivityHistory(ndk: NDK, pubkey: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const since = now - ACTIVITY_HISTORY_DAYS * 86400;
  const cutoff = since - 3600;
  const previous = get(activityHistory);
  const kept =
    previous?.pubkey === pubkey ? previous.items.filter((n) => n.createdAt >= cutoff) : [];

  // A quote repost is typed from the user's own note ids, as the list types it.
  await Promise.race([
    loadOwnNoteIds(ndk, pubkey),
    new Promise((resolve) => setTimeout(resolve, 3000))
  ]);
  const relaySet = await buildSubscriptionRelaySet(ndk, pubkey);

  return new Promise<void>((resolve) => {
    const collected: Notification[] = [];
    const replies: NDKEvent[] = [];
    const ids = new Set(kept.map((n) => n.id));
    const seen = new Map<string, ActivitySeriesMark>();
    const perRelay = new Map<string, Set<string>>();
    let settled = false;

    const sub = ndk.subscribe(
      buildActivityFilters(pubkey, since),
      { closeOnEose: true, cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY },
      relaySet ?? undefined
    );

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(capTimer);
      sub.stop();
      judgeInBatches(replies);
      activityHistory.set({
        pubkey,
        items: kept.concat(collected),
        horizon: chartHorizon(perRelay.values(), seen, ACTIVITY_HISTORY_LIMIT),
        loadedAt: Date.now()
      });
      resolve();
    };
    const capTimer = setTimeout(finish, ACTIVITY_FETCH_MAX_MS);

    sub.on('event', (event: NDKEvent, relay?: NDKRelay) => {
      const series = event?.id ? seriesOfKind(event.kind ?? -1) : null;
      if (!series) return;
      // Every copy counts toward its relay's limit: the user's own and muted ones took up
      // that limit all the same.
      seen.set(event.id, { series, at: event.created_at ?? 0 });
      if (relay?.url) {
        let copies = perRelay.get(relay.url);
        if (!copies) perRelay.set(relay.url, (copies = new Set()));
        copies.add(event.id);
      }
      if (event.pubkey === pubkey && event.kind !== NDKKind.Zap) return;
      if (isHellthread(event)) return;
      if (event.kind === NDKKind.Text) replies.push(event);
      const notification = parseNotification(event, pubkey);
      if (!notification || ids.has(notification.id)) return;
      ids.add(notification.id);
      collected.push(notification);
    });
    // A copy of an id another relay already sent: it counts toward this relay's limit.
    sub.on('event:dup', (eventId: string, relay?: NDKRelay) => {
      if (!relay?.url) return;
      let copies = perRelay.get(relay.url);
      if (!copies) perRelay.set(relay.url, (copies = new Set()));
      copies.add(eventId);
    });
    sub.on('eose', finish);
  });
}

const runs = new Map<string, Promise<void>>();

/**
 * Make sure the week's history is loaded for `pubkey`: at most one fetch per account at a
 * time, and none within ACTIVITY_HISTORY_TTL_MS of the last unless `force` is set.
 */
export function ensureActivityHistory7d(
  ndk: NDK | null,
  pubkey: string,
  force = false
): Promise<void> {
  if (!ndk || !pubkey) return Promise.resolve();
  const running = runs.get(pubkey);
  if (running) return running;
  const current = get(activityHistory);
  if (
    !force &&
    current?.pubkey === pubkey &&
    Date.now() - current.loadedAt < ACTIVITY_HISTORY_TTL_MS
  ) {
    return Promise.resolve();
  }
  const run = fetchActivityHistory(ndk, pubkey).finally(() => {
    if (runs.get(pubkey) === run) runs.delete(pubkey);
  });
  runs.set(pubkey, run);
  return run;
}
