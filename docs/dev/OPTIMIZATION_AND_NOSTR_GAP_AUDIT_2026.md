# Zap Cooking Web — 2026 Performance Optimization & Nostr / Social Gap Audit

**Date:** 2026-12-13  
**Branch / Baseline:** `upstream/main` @ `60da6f83` (`v4.2.1214`, SvelteKit `2.70.4`, Svelte `4.2.20`, Vite `5.4.21`, NDK `2.10.0`, Tailwind v4, Cloudflare Pages)  
**Scope:** Full production build & bundle telemetry, Vitest suite, `svelte-check`, NDK/relay/caching/API/SSR/SW/media/rendering audit, and Nostr NIP + modern social media client gap analysis.

---

## 1. Executive Summary & Baseline Health

Since the previous phased performance audit (Jan 2026: `FEED_PERFORMANCE_ANALYSIS.md`, `RELAY_STRATEGY_ANALYSIS.md`, and Jul 2026 `ndk-readiness-discovery.md`), the codebase has grown to **310,680 non-test lines** across `src/` with substantial engineering wins already landed:

- **Test & Type Health (Measured):**
  - `pnpm test` (Vitest): **429 / 429 test files passed, 5,974 / 5,974 tests passed** in `22.89s`.
  - `pnpm check` (`svelte-check`): **0 errors**, **124 warnings across 42 files** (predominantly Svelte A11y warnings: 20 unassociated labels, 14 click-without-key-events, 18 non-interactive `<div>` role/listener warnings, plus 23 unused dark-mode CSS selectors).
  - `pnpm build` (Cloudflare Pages adapter): **Succeeded in 2m 10s** (requires `NODE_OPTIONS=--max-old-space-size=6144`).
- **Prior Audit Items Shipped & Working:**
  - `/explore` migrated to SSR with `responsiveImg` + `fetchpriority="high"` hero preload (`src/routes/explore/+page.svelte`).
  - `/recent` 301-redirected to `/recipes`; `Feed.svelte` gained module-level memoized markdown validation (`validationCache`, capped at 1,000).
  - NDK Dexie cache LRUs bounded to `15k/15k/15k` + daily 50k prune (`src/lib/ndkCacheMaintenance.ts`).
  - `waitForRelayQuorum()` replaced `waitForFirstRelay()` (`src/lib/connectionManager.ts`); `cookbookStore` cold-session refresh & `fetchEventWithRelayHints` landed.
  - Self-hosted variable fonts (`albert-sans-var-latin.woff2`) with `font-display: swap` & `<link rel="preload">`.
  - Lazy loading applied to `LongformEditorModal` (TipTap), `CheffyMessenger` (`markdown-it`), `hls.js`, `html2canvas`, `jspdf`, `jsqr`, `google-translate-api-browser`, and Spark WASM (`@breeztech/breez-sdk-spark`).
  - Cloudflare Image Transformations (`/cdn-cgi/image/`) + `images.weserv.nl` host-aware routing (`src/lib/imageOptimizer.ts`).

**However, rapid feature expansion introduced critical performance regressions, broken caching/engagement loops, and key Nostr/social parity gaps:**

| Metric / Dimension | Measured Current State | Target / Benchmark | Severity |
|---|---|---|---|
| **Root Layout Payload (`nodes/0`, EVERY route)** | **3,029 KB raw / 985 KB gz JS** (199 chunks) + **521 KB raw / 77 KB gz CSS** (22 files) = **1,062 KB gz** | `< 220 KB gz` total, `< 30` chunks | **P0 Critical** |
| **`/explore` Initial Load** | **1,105 KB gz** (206 JS chunks + 25 CSS) | `< 180 KB gz` | **P0 Critical** |
| **`/feed` Initial Load** | **1,495 KB gz** (255 JS chunks + 41 CSS) | `< 350 KB gz` | **P0 Critical** |
| **`/recipe/[slug]` Initial Load** | **1,374 KB gz** (255 JS chunks + 35 CSS) | `< 300 KB gz` | **P0 Critical** |
| **Server `_layout.svelte.js` Chunk** | **1,480.5 KB** | `< 350 KB` | **P0 Critical** |
| **Spark Wallet WASM (`breez_sdk_spark_wasm_bg.wasm`)** | **12,470 KB raw / 5,153 KB gz** — triggered eagerly on login via `initializeWalletManager()` | Load strictly on wallet/zap interaction | **P0 Critical** |
| **SSR Direct-Visit TTFB (`/recipe`, `/[nip19]`, `/user`, `/reads`)** | Uncached sync Nostr WS (up to 4s) + remote 256 KB image probe (up to 2.5s) = **up to 6.5s** for EVERY human visitor | Edge-cached `< 150ms` TTFB | **P0 Critical** |
| **Server `/api/counts/batch` Sockets** | **80–120 unpooled WebSockets/POST** (CF Workers cap: 6 concurrent sockets) | **2 multiplexed sockets/POST** | **P0 Critical** |
| **Client Engagement Pipeline** | Inverted `NDKRelayStatus !== 1`, discarded fast-path, count wipe back to `0`, 6 per-card `t=0ms` subs (2× `NoteTotalZaps`) | Single batched coordinator, 0 wasted calls | **P0 Critical** |
| **`/recipes` Feed Cache** | **0% hit rate** (`DataCloneError` on raw `NDKEvent` + circular JSON) + 4s quorum block before cache check | `< 80ms` warm hit via plain `NostrEvent` / Dexie | **P0 Critical** |
| **Service Worker (`static/sw.js`)** | Network-First on `/_app/immutable/*` + unbounded chunk cache + `/cdn-cgi/image/` evicts self-hosted fonts | Cache-First immutable chunks, isolated caches | **P0 Critical** |
| **Nostr / Social Parity** | DMs default to deprecated **NIP-04**; **NIP-65 read-only** in Settings; **no EXIF/GPS strip** on uploads; **no NIP-36 CW**, **no unreact/unrepost/own-note delete**, **no PWA manifest** | Modern Nostr (Primal/Damus/Amethyst/Coracle) & Web Social parity | **P0–P2** |

---

## 2. Measured Production Bundle Breakdown

From `pnpm build` output (`.svelte-kit/output/client/_app/immutable/` & `.svelte-kit/output/server/manifest-full.js`):

- **Total Client Immutable Assets:** `600` files — `25,376.9 KB` raw (`9,104.7 KB` gzip)
  - `.wasm`: `1` file — `12,469.8 KB` raw (`5,152.6 KB` gz) (`breez_sdk_spark_wasm_bg.wasm`)
  - `.js`: `483` files — `11,893.8 KB` raw (`3,780.5 KB` gz)
  - `.css`: `116` files — `1,013.3 KB` raw (`184.4 KB` gz)

### Per-Route Initial Download Payload (Entry + Root Layout + Route)

| Route | JS Chunks | JS Raw | JS Gzip | CSS Files | CSS Raw | CSS Gzip | **Total Gzip** |
|---|---:|---:|---:|---:|---:|---:|---:|
| `/` | 201 | 3,081 KB | 1,000 KB | 22 | 520 KB | 77 KB | **1,077 KB** |
| `/explore` | 206 | 3,146 KB | 1,021 KB | 25 | 559 KB | 84 KB | **1,105 KB** |
| `/wallet` | 202 | 3,082 KB | 1,000 KB | 22 | 520 KB | 77 KB | **1,077 KB** |
| `/notifications` | 205 | 3,143 KB | 1,021 KB | 24 | 526 KB | 79 KB | **1,100 KB** |
| `/live` | 216 | 3,174 KB | 1,034 KB | 25 | 523 KB | 78 KB | **1,113 KB** |
| `/messages` | 210 | 3,222 KB | 1,050 KB | 23 | 521 KB | 77 KB | **1,128 KB** |
| `/recipes` | 211 | 3,248 KB | 1,072 KB | 25 | 523 KB | 78 KB | **1,151 KB** |
| `/create` | 212 | 3,319 KB | 1,092 KB | 25 | 522 KB | 78 KB | **1,170 KB** |
| `/search` | 217 | 3,372 KB | 1,096 KB | 29 | 541 KB | 83 KB | **1,179 KB** |
| `/reads` | 216 | 3,341 KB | 1,100 KB | 25 | 527 KB | 79 KB | **1,180 KB** |
| `/[nip19]` | 220 | 3,488 KB | 1,135 KB | 33 | 559 KB | 87 KB | **1,222 KB** |
| `/my-kitchen` | 230 | 3,619 KB | 1,187 KB | 28 | 528 KB | 80 KB | **1,267 KB** |
| `/recipe/[slug]` | 255 | 3,885 KB | 1,284 KB | 35 | 571 KB | 89 KB | **1,374 KB** |
| `/user/[slug]/[[tab]]` | 252 | 4,199 KB | 1,370 KB | 40 | 582 KB | 93 KB | **1,463 KB** |
| `/feed` | 255 | 4,282 KB | 1,401 KB | 41 | 585 KB | 94 KB | **1,495 KB** |

> **Key Diagnostic:** `/wallet` adds **1 KB** over `/` because the entire 7,422-line `WalletPanel.svelte` and its wallet stack are statically bundled inside `nodes/0` (`+layout.svelte`). Every visitor to `/explore` downloads **206 JS chunks** (61 of which are `< 2 KB`) and **1.1 MB gzipped** of wallet UI, composer, stream dock, `NoteContent`, `CookingToolsWidget`, and auth cards they may never open.

### Largest Chunks in Root Layout (`nodes/0`)

| Chunk | Raw | Gzip | Primary Contents |
|---|---:|---:|---|
| `nodes/0.BvU3_k29.js` | 1,013.5 KB | 276.5 KB | `WalletModal`/`WalletPanel` (7,422 LOC), `PostModal`/`PostComposer` (2,953 LOC), `CookingToolsWidget` (1,533 LOC), `LoginOverlay`/`SignInCard` (1,499 LOC), `StreamDock`/`StreamEngine`, `ProfilePreviewModal`, `CookPlusDiscoveryModal`, `DOMPurify` |
| `chunks/D9zlzuEY.js` | 436.0 KB | 131.0 KB | NDK, `nostr-tools`, Dexie, shared Nostr/wallet core |
| `chunks/DOZlmK0G.js` | 147.5 KB | 44.8 KB | `NoteContent` + embeds (pulled into root layout by `PostComposer`!) |
| `chunks/lat61YfO.js` | 109.2 KB | 40.4 KB | Wallet/crypto dependencies |
| `chunks/CipdtFHh.js` | 65.0 KB | 21.5 KB | `trackingParams` + URL/content helpers |
| `chunks/CzY-BswD.js` | 64.7 KB | 19.9 KB | `authManager` (2,386 LOC) |
| `chunks/CIi6wrwM.js` | 56.1 KB | 21.0 KB | `oneTapZap` / zap stack |
| `chunks/DtveSStz.js` | 50.0 KB | 14.4 KB | `zapAmount` / zap helpers |
| `chunks/DklB5GnQ.js` | 44.3 KB | 14.3 KB | `CheffyNoteReviewTrigger` |
| `assets/0.BYo01I_j.css` | 435.4 KB | 57.9 KB | Global + Tailwind + all eager modal/panel styles |

---

## 3. Performance Optimization Findings (Evidence-Backed)

### A. Critical Correctness & Performance Bugs (P0)

#### P0-1. Broken Engagement & Counts Pipeline (Client + Server)
- **Inverted `NDKRelayStatus` enum (`src/lib/engagementCache.ts:708`):** Checks `relay.connectivity?.status !== 1` before calling `await relay.connect()`. In NDK `2.10.0`, `1 = DISCONNECTED` and `5 = CONNECTED` — so **every already-connected relay triggers `relay.connect()`** while disconnected relays are skipped.
- **Fast-path structurally discarded (`src/lib/engagementCache.ts:537-701`):** Fires unawaited `getEngagementCounts(eventId)` before checking `existingPersistent`, then synchronously adds `eventId` to `subscriptionCountingInProgress` before the first `await` — causing the fast-path callback to always discard its own response.
- **Batch counts wiped back to zero (`src/lib/engagementCache.ts:1411-1521`):** `batchFetchEngagement` writes server counts (`loading: false`), then lines `1449-1474` (`isFirstInit`) immediately reset `reactions/comments/reposts/zaps` to `0` and `loading: true`. Line `1521` resolves its 10s timeout **without calling `sub.stop()`**, leaking stalled subscriptions.
- **Per-card `t=0ms` fan-out beats batching (`src/components/FoodstrFeedOptimized.svelte:5480-5540`):** Every visible card immediately mounts 6 engagement children — including **two separate `<NoteTotalZaps>` instances** (`onlyPills` + `showPills={false}`, each mounting `<ZappersListModal>` and `profileFor`) — and `NoteTotalComments`, `NoteRepost`, and both `NoteTotalZaps` call `fetchEngagement()` in `onMount` before the 100–200ms debounced batcher, spawning persistent `groupable: false, closeOnEose: false` subscriptions per card.
- **Cloudflare Worker WebSocket exhaustion (`src/routes/api/counts/batch/+server.ts:30, 177-286` & `[eventId]/+server.ts:20, 37, 108, 284`):**
  - `batch` opens `CONCURRENCY=10 × 4 kinds × 2 relays = 80` simultaneous unpooled WebSockets per POST (up to **120** with fallback), smashing Cloudflare Workers' 6-concurrent-socket ceiling; leaks sockets on timeout; executes up to 50 sequential KV RTTs; picks relay 0's `0` over relay 1's real count; and leaks an unbounded in-memory `countCache` Map.
  - `[eventId]` queries blocked `wss://nostr.wine` + non-NIP-45 `wss://relay.primal.net`, has no `limit` on fallback, and registers a module-level `setInterval`.

#### P0-2. Uncached Synchronous SSR OG Resolution Blocks Human TTFB (Up to 6.5s)
- **Files:** `src/hooks.server.ts:178-193`, `src/lib/recipeOgHtml.server.ts:163`, `src/lib/recipeOg.server.ts:22`, `src/lib/imageDimensions.server.ts:29-37`.
- Every direct GET to `/recipe/*`, `/r/*`, `/note1*`, `/nevent1*`, `/reads/*`, `/live/s/*`, `/user/*`, `/npub1*` awaits raw Nostr relay WebSockets (4s timeout) **and** a remote image header fetch up to 256 KB (2.5s timeout) before sending HTML byte 1 — with **no Cloudflare Cache API / KV caching** and no `Cache-Control` / `s-maxage` header. Worse, the client then downloads JS, boots NDK, and fetches the exact same Nostr event a second time.

#### P0-3. Root Layout Bundle Bloat & Eager 12.5 MB Wallet WASM Boot
- **Files:** `src/routes/+layout.svelte:18-80, 466, 522`, `src/lib/wallet/walletManager.ts:1224`.
- Staggering **1,062 KB gz across 199 JS + 22 CSS files** on every route due to static imports of `WalletModal`/`WalletPanel` (7,422 LOC), `PostModal`/`PostComposer` (2,953 LOC → pulls `NoteContent`), `CookingToolsWidget` (1,533 LOC), `LoginOverlay`/`SignInCard` (1,499 LOC), `StreamDock`/`StreamEngine`, `ProfilePreviewModal`, `CookPlusDiscoveryModal`, and `syncService`.
- For logged-in users, `initializeWalletManager()` triggers `restoreActiveWallet()` → `connectSparkWallet()` on every page load, downloading and initializing the **12.5 MB raw (5.15 MB gz)** Breez Spark WASM even on read-only visits.

#### P0-4. Service Worker Anti-Patterns (`static/sw.js`)
- **File:** `static/sw.js:15-42, 152-206` (registered in production via `src/hooks.client.ts:28`).
- Forces **Network-First** on every content-hashed `/_app/immutable/*.js` chunk and `/appearance.js`, adding network latency to repeat visits and dynamic imports.
- Calls `cache.put()` in the `isAppCode` branch **without trimming**, growing indefinitely across deploys.
- Caches `/_app/version.json` every 60s and caches same-origin `/cdn-cgi/image/...` resized feed images into the same 400-entry `zapcooking-v3` bucket — **evicting self-hosted fonts** (`albert-sans-var-latin.woff2`) once a user scrolls 400 images.
- `static/models/nspam.bin` (874 KB) is excluded from SW caching and lacks immutable cache headers.

#### P0-5. `/recipes` Feed Caching Completely Broken (`DataCloneError`) + O(N²) Render
- **Files:** `src/routes/recipes/+page.svelte:205-295`, `src/lib/feedCache.ts:99-111`, `src/lib/cache.ts:23-24, 67, 79`.
- Passes raw `NDKEvent[]` (circular `this.ndk` / WebSockets) to IndexedDB (`DataCloneError`) and `localStorage` (`TypeError`); races unawaited `initIndexedDB()`; blocks up to 4s on `ensureNdkConnected()` *before* checking cache; omits `closeOnEose: true`; and clones/re-sorts `events = [...fetchedEvents]` on every arriving event.

#### P0-6. Recipe Page Zap Double-Counting, Duplicate Fetches & Async Comment Sub Leak
- **Files:** `src/components/Recipe/TotalZaps.svelte:30-60`, `TopZappers.svelte:27`, `TotalComments.svelte:19-96`, `src/lib/recipeZaps.ts:19-47`.
- `TotalZaps` adds `fetchZapTally` sats without seeding `processedZapIds`, then opens an unbounded `$ndk.subscribe` (no `since`) that re-sums every historical zap receipt. `fetchZapTally` omits `#a` tags and hits blocked `nostr.wine` / `offchain.pub`; `TopZappers` duplicates the 5-relay fetch.
- `TotalComments` duplicates `Recipe.svelte`'s existing comment subscription and leaks it if unmounted during its `await` window.

#### P0-7. Recipe Grids Bypass Image Optimization + Per-Card Observers + Extra `HEAD` Requests
- **Files:** `src/components/RecipeCard.svelte:53-62, 90`, `src/lib/lazyLoad.ts:32, 85-96`.
- Explicitly skips `optimizeImageUrl` (`// skip optimization for now`), loads multi-MB originals into CSS `background-image` `<div>`s, creates 1 `IntersectionObserver` per card (100–500 observers), and fires an extra CORS `HEAD` request before every `nostr.build` image.

---

### B. High-Impact Runtime, Media & Relay Bottlenecks (P1)

1. **`src/lib/parser.ts:1-14` Side Effects Defeat Tree-Shaking:** Top-level `new MarkdownIt` + `tlds` (1,500+ TLDs) + `DOMPurify` get pulled into `Feed.svelte` and `FoodstrFeedOptimized.svelte` solely because they import regex-only `validateMarkdownTemplate`.
2. **Unconditional `<FullEmojiPicker>` Mount (`ReactionTrigger.svelte:170-175`, `FullEmojiPicker.svelte:18-24, 78-86`):** Triggers `import('emoji-picker-element')` immediately on the first visible feed card and leaks `emoji-click` listeners on every open.
3. **Unoptimized Images on Recipe Hero (LCP), `NoteContent`, and Video Posters:**
   - `Recipe.svelte:884-890`: Raw unoptimized hero `<img>` with no `srcset` and no `fetchpriority="high"`.
   - `NoteContent.svelte:555-612`: Omits `optimizeUrl` on `<MediaCarousel>` (falls back to raw URLs) and ignores NIP-92 `dim` aspect ratios (causing CLS); `VideoEmbedCard.svelte:119` renders raw posters.
4. **Dead Double-Parsing & Unkeyed List in `NoteContent.svelte:356, 446`:** `$: parsedContent = parseContent(content)` is unused dead code executed on every note before `finalParsedContent`; `{#each renderParts as part, i}` is unkeyed despite `part.key` existing.
5. **Render-Blocking `/appearance.js` (`src/app.html:25`, `_headers` `Cache-Control: no-cache`, `sw.js` Network-First) + Dead Capacitor Interceptor (`app.html:37-71`) + `user-scalable=no` (`app.html:80`).**
6. **Contradictory Relay Configuration & Broken Health Probes (`consts.ts:5-7`, `connectionManager.ts:104, 192`, `profileResolver.ts:154`, `FoodstrFeedOptimized.svelte:506-507`):**
   - `wss://nostr.wine` and `wss://offchain.pub` are in `BLOCKED_RELAYS` yet hardcoded as defaults across 5 files.
   - `wss://purplepag.es` (profiles/lists only) is in `standardRelays` (skewing 3-of-4 quorum), queried for kind `1/6/1068` notes, and health-probed with `{ kinds: [1], limit: 1 }` (guaranteed 5s timeout).
   - `connectionManager.ts:192` captures `startTime` *inside* `handleRelayConnect`, reporting fake `0–1ms` latency for every relay.
7. **`FoodstrFeedOptimized.svelte` Cold-Start Block, 60s Full-Fetch Polling & N+1 Reply Lookups (`:2232, 3025, 4110-4195, 5690-5694`):**
   - Waits up to 4s on `ensureNdkConnected()` before reading already-in-flight `primalPrefetch`.
   - Polls `limit: 300` global kind `[1, 6, 1068]` every 60s across `primal`, `nostr.wine`, and `purplepag.es`.
   - Fires per-card N+1 `$ndk.fetchEvent` + `fetchProfile` in `resolveReplyContext`.
   - Keeps animated `<FeedPostSkeleton />` mounted for every offscreen scrolled-past note instead of a plain height spacer with `contain: strict`.
8. **Storage Fragmentation (7 IndexedDB DBs) & Unbounded Growth (`eventStore.ts`, `engagementCache.ts`, `relayListCache.ts`, `followOutbox.ts`):**
   - 7 separate IndexedDB databases + 3 redundant NIP-65 caches.
   - `eventStore.ts` never enforces `MAX_CACHED_EVENTS = 5000` and runs full-table `store.getAll()`.
   - `engagementCache.ts` leaks `engagementStores`/`fetchEpochs` Map entries and writes unbounded `engagement_*` `localStorage` keys (5 MB quota risk).
9. **`VideoPreview.svelte:234-388`:** Leaks 3 `window` listeners per video card, creates 1 `IntersectionObserver` per video, and renders up to 3 `<video>` elements.

### C. Build, Asset & Medium Polish Wins (P2)

- **Missing `manualChunks` & Broad Node Polyfills (`vite.config.ts:27-67`):** Adding vendor chunk grouping (`ndk/nostr-tools`, `dexie`, `svelte`) cuts root layout HTTP chunk fan-out from 199 chunks down to ~15–25 chunks; narrowing `vite-plugin-node-polyfills` to `include: ['buffer', 'process']` trims build memory and client shims.
- **Duplicate Dependencies (`package.json`):** Both `date-fns` + `timeago.js`, and both `@svelte-put/qr` + `qrcode-generator`.
- **Unoptimized Static Assets:** `static/downloads/native-feed.png` (2.0 MB), `static/downloads/native-start.png` (884 KB), `static/game/pantry-atlas.png` (2.1 MB), `static/why-hero.png` (224 KB), `static/zap-qr-logo.png` (228 KB) — converting to WebP/AVIF saves >3.5 MB; 6 debug screenshots committed to repo root (`reply-no-caption.png`, etc.); 5.6 KB duplicated SVG data URIs in `src/app.css:235-248`.
- **Eager Closed Modals on Recipe Pages (`Recipe.svelte:754-775`, `PrintRecipeModal.svelte:89-99`):** `PrintRecipeModal` runs `parseMarkdown` on every recipe load even when closed.
- **Legacy Dead/Churned Modules:** `src/lib/exploreUtils.ts` (~900 lines of N+1 code with only 1 remaining caller `SuggestedFollowsModal.svelte`); `src/lib/profileCache.ts` full-store clone on every fetch; `src/lib/compressedCache.ts` `String.fromCharCode(...buf)` stack overflow above 64 KB; `prepare` hook in `package.json:21` fails in git worktrees (`cp: .git/hooks/pre-commit: Not a directory`).

---

## 4. Nostr Protocol & Modern Social Media Gap Audit

Benchmarked against **Primal, Damus, Amethyst, Snort, Coracle, Nostur, Jumble, Yakihonne, Highlighter** and **X, Bluesky, Instagram, Threads, Substack / NYT Cooking**.

### Strengths Already Ahead of Most Nostr Clients
- Passkey WebAuthn PRF vault + cross-device sync + Google Drive PIN backup (`src/lib/passkeyVault.ts`)
- NIP-46 bunker & `nostrconnect://` QR pairing + `nsec` paste guard (`src/lib/authManager.ts`)
- Best-in-class NIP-51 Mute List editor (public & encrypted private People/Words/Hashtags/Threads) + Lazarus Recovery (`MuteListEditor.svelte`, `LazarusRecoverySection.svelte`)
- NIP-13 PoW mining + `PowBadge`, NIP-88 & Zap Polls, NIP-22 + NIP-10 unified threading, `nspam` on-device reply spam classifier, BUD-10 `blossom:` read resolution, CLINK (`noffer1…`) + inline BOLT11 cards, rich `PostEngagementDrawer` ("Seen on" relays + client tag).

### Verified Protocol & Feature Gap Matrix

| Domain | Status | Key Gaps (Code-Verified) |
|---|---|---|
| **DM Privacy & NIP-17** | **Critical Gap** | `MessageThread.svelte:22` **defaults to deprecated NIP-04** (`sendProtocol = 'nip04'`); incoming gift-wrap subs ignore user's kind `10050` DM relays (`nip17.ts:358,393`); 3-day `since` drops NIP-59 randomized-timestamp messages >1 day old; skips inner kind-13 Seal `verifyEvent`; double decrypt storm on login (`messages.ts:297-335`); no kind `10050` relay editor, no group DMs, no DM media (kind 15). |
| **Relay List & Diagnostics (NIP-65 / NIP-11 / NIP-42)** | **Critical Gap** | Settings NIP-65 display is **read-only** (`settings/+page.svelte:1042-1130`) — manual relay edits only write `localStorage` and **never publish kind `10002`**. No NIP-11 relay metadata inspector, no true RTT latency or NIP-42 AUTH consent UI. |
| **Media Privacy & Blossom (BUD-03/04)** | **Critical Gap** | `mediaUpload.ts` uploads raw phone photos **without stripping EXIF/GPS coordinates** or client-side compression. No kind `10063` Blossom server manager in Settings, no BUD-04 multi-server mirroring, no Blossom blob list/delete UI. |
| **Content Safety & Actions (NIP-36 / 09 / 56 / 18 / 25)** | **High Gap** | **Zero NIP-36 Content Warning** read/write support (`NoteContent.svelte`, `PostComposer.svelte`). **No NIP-09 delete** for own notes in `PostActionsMenu.svelte:351-486`. **NIP-56 reporting** only wired on Fresh feed, missing from global feeds & profiles. **No unreact** (`ReactionTrigger.svelte:70`), **no unrepost**, **no NIP-18 kind 16 generic repost** (for recipes/videos/polls). |
| **Identity & Multi-Account** | **High Gap** | **No NIP-49 `ncryptsec` encrypted export** (import works, export is plaintext only in `KeyBackupGate.svelte`). **No multi-account switching**, **no read-only `npub` lurker login**, **no general third-party NIP-05 verification badge** inline (`CustomName.svelte`), no NIP-06 Nostr mnemonic import. |
| **PWA, Web Platform & Culinary SEO** | **High Gap** | **No Web App Manifest** (`static/manifest.json` absent; no `<link rel="manifest">` in `app.html`) → no installable PWA, no **Web Share Target**, no **`web+nostr:` protocol handler**. **No Web Push** (foreground notifications only). **No browser tab unread count** (`(3) Zap Cooking`). **No `@type: Recipe` Schema.org JSON-LD** on `/recipe/[slug]` and **no RSS/Atom feeds**. |
| **Composer, Drafts & Social UX** | **High Gap** | **No multi-post thread composer**. **No NIP-37 synced drafts for short notes** (only recipes & articles sync; notes use 1 `localStorage` slot). **No inline translate on social notes** (even though `src/lib/translation.ts` already exists for `Recipe.svelte`!). **No custom bookmark folders** (flat `30003` `'bookmarks'` only; no kind `10003` sync). |
| **Profiles, Discovery & WoT** | **Medium-High Gap** | **No Pinned Posts (NIP-51 kind `10001`)**. **No profile search** ("search this cook's posts/recipes"). **Followers count is unclickable static text**. **NIP-85 WoT** (`src/routes/market/trust`) is siloed to `/market` — not exposed as a global feed/reply/notification/DM spam filter alongside `nspam`. **No custom NIP-51 Follow Set (`30000`) / Relay / Media-only feeds** on `/feed`. |
| **Zaps, Value-for-Value & Ecosystem NIPs** | **Medium Gap** | **No anonymous/private zap toggle for signed-in users** (`ZapModal.svelte:524-546`). **No Zap Splits** (`zap` tags for recipe co-authors/forks). **No NIP-75 Zap Goals**, **no Cashu / NIP-60 wallet / NIP-61 Nutzaps**. Missing **NIP-84 Highlights (kind 9802)** (huge win for `/reads` & recipes), **NIP-68 Picture Events (kind 20)**, **NIP-30 Custom Emoji**, **NIP-58 Badges**, **NIP-52 Calendar Events**, and **external NIP-29 group relays** (`nip29.ts` hardcoded to Pantry). |
| **Power-User UX** | **Medium Gap** | **No keyboard shortcuts (`j`/`k`/`n`/`/`) or `Cmd+K` command palette**; **no interactive raw event JSON inspector modal**; `jsqr` scanner only wired inside Wallet send, not for `npub`/`bunker://`/`nostrconnect://`; **no Quotes tab** in `PostEngagementDrawer`; **no Settings cache/storage manager**. |

---

## 5. Prioritized Phased Remediation Roadmap

### Phase 1 — Emergency Fixes & Instant Wins (1–2 Weeks, Low Risk, Massive Impact)
*Fixes broken correctness, Cloudflare Worker socket exhaustion, SSR TTFB cliffs, and privacy defaults.*

1. **Fix Engagement & Counts End-to-End:**
   - `src/lib/engagementCache.ts`: Fix `NDKRelayStatus.CONNECTED` check (`:708`), stop discarding fast-path (`:537-701`), stop wiping server counts in `batchFetchEngagement` (`:1449-1474`), call `sub.stop()` on timeout (`:1521`), cap `engagement_*` `localStorage` & prune Maps in `cleanupEngagement`.
   - `src/routes/api/counts/batch/+server.ts` & `[eventId]/+server.ts`: Multiplex `COUNT` frames over **1 WebSocket per relay** (2 sockets total vs 80–120), close sockets in `finally`, parallelize KV ops, unify valid NIP-45 relays, remove module `setInterval`.
   - `src/components/FoodstrFeedOptimized.svelte`: Disable per-card `fetchEngagement` auto-fetch (`autoFetch={false}`) so the batcher wins; eliminate duplicate `<NoteTotalZaps>` mount per card.
2. **Fix Recipe Page Zaps, Comments & `/recipes` Cache:**
   - `TotalZaps.svelte` / `TopZappers.svelte` / `recipeZaps.ts`: Seed `processedZapIds` (stops double-counting!), share 1 tally, include `#a`, drop `nostr.wine`/`offchain.pub`.
   - `TotalComments.svelte`: Reuse `Recipe.svelte`'s existing comment store (eliminates duplicate sub + unmount leak).
   - `recipes/+page.svelte` & `feedCache.ts`: Serialize plain `NostrEvent` (`rawEvent()`), check cache before `ensureNdkConnected()`, add `closeOnEose: true`, batch incoming renders.
3. **Fix Relay Lists & Health Monitoring:**
   - Remove `wss://nostr.wine` and `wss://purplepag.es` from `standardRelays` (keep `purplepag.es` in outbox/profile pools only); fix `connectionManager.ts` latency timing (`:192`) and health probe filter (`:104`).
4. **Fix Service Worker & SSR OG Caching:**
   - `static/sw.js`: Switch `/_app/immutable/*` to **Cache-First**, exclude `/_app/version.json` and `/cdn-cgi/image/`, cache `/models/nspam.bin`, isolate font/static caches from image caches, add `static/_headers` immutable rules.
   - `src/hooks.server.ts` + `recipeOgHtml.server.ts`: Cache resolved OG + image dimensions in Cloudflare `caches.default` / KV (15–30 min TTL + `ctx.waitUntil` SWR), cutting human TTFB from up to 6.5s to `< 150ms`.
5. **Quick Safety & Privacy Fixes:**
   - Flip `MessageThread.svelte:22` default from `'nip04'` → `'nip17'`.
   - Delete dead `parsedContent` double-parse (`NoteContent.svelte:356`), key `{#each renderParts as part (part.key)}` (`:446`), wrap `<FullEmojiPicker>` in `{#if showFullPicker}` (`ReactionTrigger.svelte:170`), fix `VideoPreview.svelte` listener leak.
   - Strip EXIF/GPS metadata & compress camera uploads client-side in `src/lib/mediaUpload.ts`.

### Phase 2 — Bundle Diet, Media & Core Rendering Speed (2–3 Weeks, High Impact)
*Targets cutting initial route payload by **60–75%** (1.1–1.5 MB gz → < 350 KB gz) and eliminating LCP/CLS penalties.*

1. **Lazy-Load Heavy Overlays Off Root Layout (`src/routes/+layout.svelte`):**
   - Extend `createLazyLoader` to `WalletModal` (7,422 LOC), `PostModal` (2,953 LOC + `NoteContent`), `StreamDock`, `LoginOverlay` (1,499 LOC), `ProfilePreviewModal`, `CookingToolsWidget` (1,533 LOC), and `CookPlusDiscoveryModal`.
   - Defer `initializeWalletManager()` / `restoreActiveWallet()` (5.15 MB gz Spark WASM) and `syncService` to `requestIdleCallback` or first wallet/zap interaction.
2. **Tree-Shaking & Chunk Consolidation:**
   - Split `validateMarkdownTemplate` out of `src/lib/parser.ts` into a zero-dep `recipeValidator.ts` (removes `markdown-it` + `tlds` + `DOMPurify` from feeds & recipe grids).
   - Add Rollup `manualChunks` in `vite.config.ts` and narrow `vite-plugin-node-polyfills` to `include: ['buffer', 'process']`.
   - Consolidate duplicate libs (`date-fns`/`timeago.js`, `@svelte-put/qr`/`qrcode-generator`), remove dead `exploreUtils.ts`, and optimize `static/downloads/*.png` + `pantry-atlas.png` to WebP/AVIF.
3. **Complete Image Optimization & Rendering Polish:**
   - `RecipeCard.svelte`: Replace `use:lazyLoad` CSS `background-image` + `HEAD` preflight with native `<img loading="lazy" decoding="async" srcset sizes>` through `optimizeImageUrl`.
   - `Recipe.svelte`: Route hero image through `responsiveImg` + `fetchpriority="high"`; gate 6 closed modals behind `{#if open}`.
   - `NoteContent.svelte` & `VideoEmbedCard.svelte`: Pass `optimizeUrl` to `<MediaCarousel>`, apply NIP-92 `dim` `aspect-ratio` to eliminate CLS.
   - `src/app.html`: Inline minimal pre-paint theme read, defer `appearance.js` delegation, remove Capacitor fetch interceptor and `user-scalable=no`.
   - `FoodstrFeedOptimized.svelte`: Unblock `primalPrefetch` from `ensureNdkConnected()`, replace offscreen animated `<FeedPostSkeleton />` with height spacers (`contain: strict`), replace 60s full-fetch Global poll with `#t`-filtered `since` sub, and batch `resolveReplyContext` fetches.
   - Storage consolidation: Retire/bound `eventStore.ts` (`getAll()`), unify the 3 NIP-65 caches onto NDK Dexie.

### Phase 3 — Core Nostr Protocol Parity & Trust/Safety (3–4 Weeks)
*Closes the biggest gaps vs Primal, Damus, Amethyst, and Coracle.*

1. **Writable Settings for User Lists:**
   - **NIP-65 (kind `10002`) Relay List Editor & Publisher** (`settings/+page.svelte`) with Read/Write toggles + NIP-11 relay info & true RTT/AUTH diagnostics.
   - **BUD-03 (kind `10063`) Blossom Server Manager** + **BUD-04 multi-server mirroring** (`blossomUpload.ts`) + Blossom blob gallery/deletion.
   - **NIP-17 (kind `10050`) DM Relay Manager** + fix incoming kind `10050` subscription routing, NIP-59 timestamp window, Seal `verifyEvent`, and deduplicated history/live loading (`nip17.ts`, `messages.ts`).
2. **Essential Event Interactions & Safety:**
   - **NIP-36 Content Warnings** (blur/reveal in `NoteContent.svelte` + CW toggle in `PostComposer.svelte`).
   - **NIP-09 Own-Note Deletion** + **Global NIP-56 Reporting** in `PostActionsMenu.svelte` and profiles.
   - **Unreact (NIP-25 + kind 5)**, **Unrepost**, and **NIP-18 kind 16 Generic Repost** (for recipes, videos, polls).
   - **NIP-49 (`ncryptsec1…`) Password-Encrypted Key Export** in `KeyBackupGate.svelte` & Settings.
   - **Global WoT & Spam Controls:** Promote existing NIP-85 provider config (`/market/trust`) + `nspam` settings into Settings and add a feed/reply/notification/DM WoT filter toggle.
3. **PWA, SEO & Core Social Polish:**
   - Add `static/manifest.json` + `<link rel="manifest">` + `web+nostr:` protocol handler + **Web Share Target** + browser tab unread badge `(N) Zap Cooking` + Web Push notifications.
   - Add **`@type: Recipe` Schema.org JSON-LD** on `/recipe/[slug]` and RSS/Atom feeds for recipes/cooks.
   - Wire existing `src/lib/translation.ts` into social notes/replies (`PostActionsMenu` / `NoteContent`).

### Phase 4 — Modern Social UX & Ecosystem Differentiation (4–6 Weeks)
*Elevates Zap.Cooking into a best-in-class daily-driver Nostr + Culinary super-client.*

1. **Creator & Publishing Power Tools:**
   - **Multi-Post Thread Composer** + **NIP-37 encrypted multi-draft sync for short notes** + kind `10013` private relay UI.
   - **Signed-In Anonymous/Private Zap Toggle** & **NIP-57 Zap Splits (`zap` tags)** for recipe co-authors/forks.
   - **NIP-84 Highlights (kind `9802`)** on `/reads/[naddr]` and recipes (highlight & quote passages directly into the feed).
   - **NIP-68 Picture Events (kind `20`)** & Media-Only feed mode on `/feed` for food photography.
2. **Profiles, Feeds & Discovery:**
   - **Pinned Posts (NIP-51 kind `10001`)**, **Profile Search**, clickable **Followers list**, **inline verified NIP-05 badges**, and **Custom Bookmark Folders** (multiple `30003` sets + `10003` sync).
   - **Custom Feeds** (pin NIP-51 Follow Sets `30000`, individual relays, or hashtags as feed tabs) + **Quotes list** in `PostEngagementDrawer`.
3. **Power-User & Next-Gen Nostr:**
   - **Multi-Account Switcher** & **Read-Only `npub` Login**.
   - **Keyboard Shortcuts (`j`/`k`/`n`/`/`) & `Cmd+K` Command Palette** + **Raw Event Inspector Modal** + general QR scanner (`npub`/`bunker://`/`nostrconnect://`).
   - **NIP-30 Custom Emoji**, **NIP-58 Badges**, **NIP-52 Calendar Events** (supper clubs / scheduled streams), **NIP-17 Group DMs & Encrypted Media (kind 15)**, **external NIP-29 group relays**, **NIP-75 Zap Goals**, and **Cashu / NIP-60 & NIP-61 Nutzaps**.
