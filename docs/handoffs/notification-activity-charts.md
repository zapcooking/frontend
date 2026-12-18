# Handoff: activity charts on the notifications tab across all three apps

**Status:** web done on `feat/notification-activity-charts` (this doc ships with that
branch). `zap_cooking_android` and `zapcooking_ios`: to implement, one at a time, each from
this doc, each in its own worktree off `origin/main`.

**Source:** dmnyc/sidecar PR #796, *Add comment and like activity charts to the bell* (merged
2026-12-13). It added the notes and reactions charts beside Sidecar's earlier zap activity
chart. None of the three apps has the zap chart yet, so each port brings the whole card:
zaps, notes and reactions.

**Sidecar reference code:** on Sidecar's `main`.

| What | Where |
|---|---|
| Chart math | `zap-activity-chart.js` (all of it) |
| 7-day backfill | `sidepanel.js`: `ACTIVITY_TYPES`, `activityTypeOf`, `activityHorizons`, `ensureActivityHistory7d`, `collectAccountActivity` |
| The card | `sidepanel.js`: `buildZapActivityWidget(pubkey, opts)` and its call in `showNotifModal` |
| Look and motion | `styles.css`: `.zap-activity-*`, `.zap-chart-*`, `.activity-*` |
| Behaviors to match | `test/activity-charts.browser.test.js`, `test/zap-activity-chart.browser.test.js` |

A copy sits in `/tmp/sidecar-main/` on the maintainer's machine until it reboots; otherwise
take `https://raw.githubusercontent.com/dmnyc/sidecar/main/<path>`.

## What the user gets

An activity chart card above the notification list, drawn for the tab the user is on.

- **Bar row:** a small uppercase title at the left; at the right a two-segment `24h | 7d`
  toggle and a show/hide button (chart-line icon).
- **Card:** a summary line, a range label, and the chart.
  - Single-series tabs: a glyph in the series color, the count ("31 notes"); on the zaps
    chart also " · 2.1k sats".
  - All: a glyph and a count per series, in the app's tab order: the series whose tab
    comes first leads (web: zaps, replies, mentions, reactions, one line per tab).
    Sidecar's bell uses notes, reactions, zaps. The colored glyphs are the legend.
  - Range label: "Last 24h" or "Last 7 days". While a bucket is scrubbed it reads that
    bucket's range instead ("2 PM – 3 PM", "Mon, Dec 8").
- **Chart** (plot area 360 × 92 units, scaled to the card's width): y labels at the left (0,
  step, top), faint gridlines, x labels below. 24h labels buckets 0, 6, 12, 18, 23 with short
  hours ("12a", "6a", "12p"); 7d labels each day's short weekday.
  - One series: a line with a gradient fill beneath it (series color, opacity 0.34 → 0.08 at
    70% → 0), and on 7d a dot on every non-zero bucket.
  - All: three lines, no fills (three fills stacked muddy all three), one y-axis for the
    largest count among them. Draw order reactions, notes, zaps: zaps, usually the scarcest,
    stay on top.
  - Nothing to draw: a dashed baseline.
- **Scrubbing:** a press or drag snaps to the nearest bucket and shows a dashed guide, a
  dot with a halo on each drawn series, and that bucket's numbers in the summary and range
  label. On release, back to the window totals.

## The cross-platform contract

These rules are the deliverable. Each follows Sidecar, and each has a reason.

1. **The counts match the list.** A chart counts exactly what its list would show for the
   same tab, never more. The user's own events, muted authors, spam the spam judge hides,
   strangers the web-of-trust sort folds away, and (Android) group-chat rows when chat rooms
   are off are left out, because the list leaves them out. A burst of spam the list hides
   must not draw a peak. Count items, not rows merged for display.
2. **One 7-day backfill for all three.** The list's own fetches are capped, so the chart
   keeps its own history: one REQ per relay carrying three filters — zaps `kinds [9735]`,
   notes `kinds [1, 1111]`, reactions `kinds [7, 6]` — each `#p` = the user's pubkey,
   `since` = now minus 7 days, `limit` = 500. Ask the relays the list asks.
   - Keep it apart from the list: it must not feed the list, change unread state, play
     sounds or fire effects.
   - Every backfilled event passes the SAME acceptance checks the list applies before it
     counts. Reuse the list's code; do not re-implement the rules.
   - Single-flight, not re-asked within 60 s unless forced; entries older than the window
     are dropped first; cleared on account change; fetched whenever the card shows, on
     either period (a busy day can outrun the list's caps too), and on refresh.
   - The chart's input is the list's items for its series united with the backfill's,
     de-duplicated by event id. Live arrivals count by being list items.
3. **A busy week reads as "at least".** A relay that answers a filter with the full 500 sent
   its newest events and stopped, so it only speaks for the time since its oldest one.
   - Count PER RELAY, per series, every copy that relay sent for this REQ: own, muted and
     duplicate copies too, because they used up its limit. A relay whose count for a series
     reaches 500 was capped at its oldest event's `created_at`.
   - A series' horizon is the latest such time among capped relays (none: 0).
   - Before the horizon a count is "at least": the window total gains a plus sign ("500+")
     when the window starts before the horizon; a scrubbed bucket that starts before it
     reads "0+"; the line is not drawn over buckets that start before the horizon (it begins
     at the first bucket starting at or after it) and gets no hover dot there.
   - Never take the cap from the merged, de-duplicated set: three relays with 200 different
     events each are a complete week.
4. **One setting across tabs.** The period and the open/closed state are shared by every
   tab and persist across restarts. Defaults: 24h and open. Tapping a period while the card
   is closed opens it.
5. **Motion with an exit.** The card opens and closes with motion (about 0.24 s on height,
   0.18 s on the fade) and instantly under the OS's reduced-motion setting. Closed, it takes
   no space and is out of the tab order.
6. **Same math, same strings.** Port the chart math exactly (below) and use the same English,
   so the three apps read as one.

### Tabs and series

| Series | Web (`/notifications` tabs) | Android and iOS (summary-bar filters) |
|---|---|---|
| All | **All** tab: "Activity", three lines | no single filter isolated: "Activity", three lines |
| notes | **Replies**: "Reply activity" (comments only). **Mentions**: "Note activity" (mentions + comments, as its list shows). In All, notes are drawn as two lines, replies (blue 💬) and mentions alone (purple @) | **Replies**: "Reply activity". **Mentions**: "Mention activity" (mentions + quotes) |
| reactions | **Reactions** tab (added with this port; lists reactions + reposts): "Reaction activity" | **Reactions**: "Reaction activity". **Reposts**: "Repost activity" |
| zaps | **Zaps**: "Zap activity", count and sats | **Zaps**: "Zap activity", count and sats |
| none | — | **Votes** or **DMs** isolated: those types have no series, so the card is not drawn |

- Series membership: notes = replies and comments + mentions; reactions = reactions +
  reposts; zaps = zaps, private zaps included. Each app follows its own list, so a quote
  repost counts with notes where the list files it under Mentions (native) and with
  reactions where the store types it `repost` (web).
- In "Activity", a series is left out (no line, no legend entry) when none of the filters
  that feed it is enabled, and it counts only items whose filter is enabled.
- On Android the summary bar and list only show when the filtered list is non-empty; keep
  that structure. On web and iOS the card shows above the empty states too.

### Colors

Zaps keep the zap gold, notes take the blue/lavender accent, reactions the red/pink. Every
mark of a series (line, dots, fill, glyph, hover dot) shares its color. Where two of a
theme's accents sit too close to tell apart (CIE ΔE under 20, measured), borrow another
accent that theme already has; where they are all one family, dash two of the lines in All
(notes `5 3`, reactions `1.5 3`), as Sidecar does for Film Noir and Cast Iron.

### Strings

| Use | Text |
|---|---|
| Titles | "Activity", "Reply activity", "Note activity" (web Mentions tab), "Mention activity" (native), "Reaction activity", "Repost activity", "Zap activity" |
| Range | "Last 24h", "Last 7 days"; period buttons "24h", "7d" |
| Controls | "Show activity chart" / "Hide activity chart"; period group "Activity time range" |
| Counts | "note"/"notes", "reaction"/"reactions", "zap"/"zaps", "reply"/"replies", "mention"/"mentions", "repost"/"reposts"; at-least is number, plus sign, noun: "500+ reactions" |
| Sats | each app's existing compact sats formatting and "sats" string |
| Chart label | "Activity: 30 notes, 5 reactions, 2 zaps, Last 24h"; "Zap activity: 2 zaps, 1.2k sats, Last 24h" |

Android translates new strings into every locale under `app/src/main/res/values-*/`
(de, es, fr, it, ja, ko, nl, pt, ru, zh), appended at the end of each file. Web and iOS use
English literals, as their screens do.

## Chart math (port `zap-activity-chart.js` exactly)

- 24h: 24 hourly buckets anchored on the current hour (the last is the hour in progress).
  7d: 7 local-calendar-day buckets (the last is today). Events are placed by scanning the
  buckets, which stays right across DST, and are de-duplicated by id.
- y-axis: max 0 or 1 gives top 1 with ticks `[0, 1]`; 2 gives `[0, 1, 2]`; otherwise
  step = ceil(max / 2), top = 2 × step, ticks `[0, step, top]`.
- Lines: Fritsch–Carlson monotone cubic Hermite spline, which never dips below the baseline
  on flat-zero runs. One point draws a bare `M x y`.
- Layout: view 360 × 92, padTop 10, padBottom 20, padRight 10; padLeft 30 when the top is
    at least 100, else 24. Points sit at `padLeft + i × plotW / (n − 1)`.
- Scrub: clamp to the plot, round the ratio to the nearest bucket.
- Compact sats: under 1k whole, under 1M one decimal with `k`, else `M`.

## Per-repo implementation

### zapcooking web — done

Branch `feat/notification-activity-charts`, from `upstream/main`.

**What shipped.**

| File | What |
|---|---|
| `src/lib/notificationActivityChart.ts` | The chart math, tab modes and series, `chartHorizon`, `firstFullBucket`, `isAtLeast` |
| `src/lib/notificationActivityHistory.ts` | `ensureActivityHistory7d` (one REQ, four filters: notes ask `#p` and `#P` for NIP-22), `activityHistory`, `chartNotifications` |
| `src/lib/notificationActivityPrefs.ts` | Period and open in `localStorage` (`zc_notification_activity_chart`) |
| `src/lib/notificationStore.ts` | `visibleFrom` extracted from `visibleNotifications`; `parseNotification` and `buildSubscriptionRelaySet` exported |
| `src/components/notifications/ActivityChart.svelte` | The card |
| `src/routes/notifications/+page.svelte` | List left-aligned like the Community feed instead of centered; card mounted between the tabs and the list (a right-rail placement on wide screens was tried and dropped); pull-to-refresh forces the backfill |
| `src/lib/notificationActivity{Chart,History}.test.ts` | The test matrix |

Web draws one line per tab: All shows zaps, replies, mentions and reactions in the tabs'
order, colored like the rows (gold ⚡, blue 💬, purple @, red ❤️). Replies and mentions share
the notes filter, so they share its relay cap (`FETCH_SERIES_OF`). The page gained a
Reactions tab (reactions + reposts) so every line has a tab.

Differences from the plan below: the modules sit flat in `src/lib/` beside
`notificationStore.ts` instead of under `src/lib/notifications/`, and the plot uses
`touch-action: pan-y` so a vertical swipe over the chart still scrolls the page. The
SVG is drawn one unit to a pixel (`chartLayout(yMax, viewW)` with the measured width, at
least 280) instead of scaling a fixed 360-unit drawing, so labels and strokes keep their
size on a 640px card; the height stays 92. Native ports should do the same: measure the
width, keep the text size.


- `src/routes/notifications/+page.svelte` is the tab: All / Zaps / Replies / Mentions, a
  list from `visibleNotifications` filtered per tab, with replies into a known hellthread
  hidden by referenced id. Nothing is counted and nothing is charted.
- `src/lib/notificationStore.ts` holds `notifications` (the latest 100 persisted),
  `visibleNotifications` (a derived store that removes muted pubkeys, muted threads,
  spam-judge authors and hidden plates), `buildNotificationFilters` (the `#p` routes for
  kinds 7, 9735, 1, 6, 16 and 1111, plus `#e`/`#q` on the user's own note ids),
  `parseNotification`, and `buildSubscriptionRelaySet`.
- The bell dropdown (`src/components/NotificationBell.svelte`, tabs All / Replies / Zaps /
  DMs, eight preview rows) is not part of this port. See Open items.

**How to do it here.**
1. `src/lib/notifications/activityChart.ts`: the math above, plus `activityHorizons` and
   the first-fully-counted-bucket index. Pure TypeScript, no Svelte.
2. The backfill, beside the store: `ensureActivityHistory7d(ndk, pubkey, force)` on
   `buildSubscriptionRelaySet`'s relays, three filters as in the contract, `closeOnEose`
   with a 6 s cap. Count copies per relay from the subscription's own events: NDK 2.10
   emits the first copy of an id as `event` and each later copy as `event:dup`, both with
   the relay. Events go through `parseNotification` and the visibility rules
   `visibleNotifications` applies; extract those into one function both can call. The
   history lives in its own per-pubkey store and is never added to `notifications`.
3. Preferences in `localStorage`: period and open, one setting for all four tabs.
4. `src/components/notifications/ActivityChart.svelte`: props are the items, the mode and
   the horizon, so the bell dropdown could take the same card later. SVG in markup; pointer
   events for the scrub with `touch-action: none`; the slot trick from Sidecar's CSS for
   the open/close motion (`grid-template-rows: 0fr → 1fr`, none under reduced motion);
   `inert` while closed.
5. Mount it in `+page.svelte` between the tabs and the list, on every tab. Items follow the
   page's own tab predicate and its hellthread filter.
6. Colors: zaps `#f59e0b`, notes `#3b82f6`, reactions `#ef4444`, the row icon colors this
   page already uses. Use the page's `--color-*` tokens for everything else; the layout
   tokens (`--header-h`) are law.

**Check.** `pnpm test` and `pnpm check` (7-error baseline, no new errors or warnings).
Screenshots of the real tab at 390, 1024 and 1280, from the app's own rendering (a
temporary dev-only route with fixture data is the accepted rig; remove it before commit).

### zap_cooking_android (`~/GitHub/zap_cooking_android`) — to implement

Work in a worktree off `origin/main` (the root checkout sits on other work).
`local.properties` is gitignored: a fresh worktree needs `sdk.dir=/opt/homebrew/share/android-commandlinetools`.
Follow `AGENTS.md` and `CLAUDE.md`; Gradle tasks are flavor-qualified.

**The gap.**
- `ui/screen/NotificationsScreen.kt`: the `LazyColumn` opens with `item(key = "summary_24h")
  { DailySummaryBar(...) }`, whose stats count the last 24h and isolate a filter.
  `val itemIndex = index + 1 // +1 for summary header` feeds the inline reply composer's
  scroll and assumes one header item.
- `viewmodel/NotificationsViewModel.kt`: `enabledTypes`, `isolateType`, `chatRoomsEnabled`,
  `notifTypeToFilter`, `isItemEnabled`, `filteredFlatNotifications`.
- `repo/NotificationRepository.kt`: `addEvent` holds every acceptance check (blocked users,
  WoT, p-tag, poll ownership, referenced-event ownership, muted thread) and dedupes through
  `seenEvents`; `flatNotifications` is the list's item source.
- `relay/RelayPool.kt`: `relayEvents: SharedFlow<RelayEvent(event, relayUrl, subscriptionId)>`,
  `eoseSignals`, `registerDedupBypass(prefix)` (a subscription so prefixed gets every
  relay's copy instead of only the first) and `ClientMessage.req(subscriptionId, filters)`.
- `viewmodel/EventRouter.kt` routes events to `notifRepo.addEvent` by subscription id.

**How to do it here.**
1. `nostr/NotificationActivityChart.kt`: the math and the horizon logic, no Android imports.
2. The backfill at repository or view-model level: one REQ with three filters under a
   subscription id with a dedupe bypass, counted per relay from `relayEvents`, closed on
   EOSE with a time cap. Make sure `EventRouter` does not route that id into the list.
3. Split `addEvent` so the acceptance checks can run without recording, and run every
   backfilled event through them.
4. Chart state in the view model (or a small class it owns); period and open in the
   existing `wisp_settings` SharedPreferences.
5. `ui/screen/NotificationsActivityChart.kt`: `Canvas`, scrubbing with `pointerInput`, the
   open/close animation, no animation at animator duration scale 0. A new LazyColumn item
   after the summary bar; fix `itemIndex` for the extra header.
6. Colors: the theme's zap gold, primary and red/pink; prove them apart with a ΔE test over
   every shipped theme, light and dark.

**Check.** `./gradlew compilePlayDebugKotlin compileZapstoreDebugKotlin` and
`./gradlew testZapstoreDebugUnitTest`, with new JVM tests from the matrix below.

### zapcooking_ios (`~/GitHub/zapcooking_ios`) — to implement

Work in a worktree off `origin/main` (the root checkout sits on other work). Follow
`AGENTS.md`: new files under `wisp/` join the target by themselves, root-level files need a
`project.pbxproj` entry, and a UI change ships simulator screenshots under
`docs/screenshots/`. Use the `iPhone 17` simulator; `iPhone 17 Pro` is usually in use.

**The gap.**
- `NotificationsView.swift`: `list` is a `ScrollView`/`LazyVStack` opening with
  `DailySummaryBar(viewModel:)`, whose stats isolate a filter.
- `NotificationsViewModel.swift`: `enabledTypes`, `isolateType`, `filteredItems`,
  `hiddenSpamPubkeys`, `backfillRecent()` (`#p`, limit 300), `openSubscriptions()`,
  `notifRelays`.
- `NotificationRepository.swift`: `ingest(_:relayUrl:isFromDmRelay:isPrivate:persist:)` and
  the `classify*` functions hold the acceptance rules.
- `SafetyFilter.swift`: `shouldDrop(event:context: .notifications)` runs before every ingest.
- `RelayPool.swift`: `NostrFilter(kinds:pTags:limit:since:)`; `subscribe(queries:id:)` gives
  a per-relay stream of `(event, relayUrl)` and a per-relay end-of-stream observer. `query`
  stops at the first EOSE and de-duplicates, so it cannot see per-relay caps.

**How to do it here.**
1. The math in a file with no UIKit/SwiftUI imports.
2. The backfill in the view model: `subscribe(queries:id:)` with one query per relay and
   three filters, counted per relay, ended per relay with a time cap. Backfilled events pass
   `SafetyFilter` and the repository's classification; reuse them, with a path that records
   into the chart's cache instead of the list.
3. Chart state in the view model; period and open in UserDefaults beside the filter.
4. The card as its own view after `DailySummaryBar`: a custom `Path` or Swift Charts (no
   file imports `Charts` yet), scrubbing by drag, open/close honoring
   `accessibilityReduceMotion`.
5. Colors: the zap color and pink the summary bar already uses, plus the primary accent for
   notes; a ΔE test over every preset in `Themes.swift`, light and dark, with the dash
   fallback (the Monochrome preset needs it).
6. Screenshots through a DEBUG harness launch argument in `wisp/wispApp.swift` that hosts
   the real card with fixture data, driven by a UI test, as `AGENTS.md` describes.

**Check.** `xcodebuild -project wisp.xcodeproj -scheme wisp -destination 'platform=iOS
Simulator,name=iPhone 17' build`, then `test` with `-only-testing:wispTests/<new suites>`
(Swift Testing), plus the screenshots.

## Test matrix (all platforms)

Run the code; a test that only reads source text is not verification.

| Case | Expected |
|---|---|
| 30 replies today, 1 three days ago, 4 reactions and a repost today, 1 reaction five days ago, 2 zaps today; one reply from a muted author; three from a spammer the list folds away | All, 24h: notes 30, reactions 5, zaps 2. All, 7d: notes 31, reactions 6. The muted and spam replies are never counted |
| Notes tab | Its title, one line with a fill, count "31 notes", no sats |
| Zaps tab | "Zap activity", "2 zaps · <compact> sats" |
| 600 reactions in five hours, 10 replies | Reactions "500+" on 24h and 7d; notes "10"; the reactions line starts where the fetch does, the notes line spans the window; scrubbing earlier shows no reactions dot and "0+" |
| Three relays, 200 different events each | No plus sign: a complete week |
| One capped relay, one complete one | Horizon is the capped relay's oldest event |
| Card closed | No height, out of the tab order, stays closed after restart; tapping 24h opens it on 24h |
| Narrow (320) and right-to-left | No overflow in the bar, summary or card; the plot runs left to right |
| Series colors, every theme | ΔE ≥ 20 between each pair, or the documented fallback |

## Open items

- **Web bell dropdown.** `NotificationBell.svelte` has its own tabs and no chart. The card
  takes items and a mode as props, so it can be added there later.
- **Web Reactions tab includes reposts.** Web has no Reposts tab, so reposts list and count
  with reactions, as Sidecar files them.
- **Votes and DMs** (native) have no series and no backfill route; their filters show no card.
- **Acceptance checks that depend on a cache.** Android rejects a reaction or zap whose
  referenced note is neither cached nor in the own-note id set; the chart inherits that, as
  the list does.
