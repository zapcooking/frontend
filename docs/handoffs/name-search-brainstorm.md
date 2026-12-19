# Handoff: move search off Nostr Archives, onto Brainstorm's search relay

**Status:** not started. This doc is the plan, with everything checked against the live services on 2026-11-17.

## Why

Search depends on two Nostr Archives services, and both have been unreliable:

- `search.nostrarchives.com` (post and recipe search) refused the connection when tested.
- `api.nostrarchives.com` (people search) is a single HTTP provider that every keystroke hits, with no fallback behind it.

`search.nos.today`, the other post search relay, also timed out in the same test (0 events in 8 seconds). So post search currently rests on a relay that may not answer at all.

NosFabrica's Brainstorm runs a NIP-50 search relay, `wss://search.brainstorm.world` (software: [vespa-relay](https://github.com/NosFabrica/vespa-relay)). It serves profile, post and recipe search from one place, ranks by web of trust, and answered every query below in 250 to 810 ms. Move search onto it and keep a second relay behind it.

Frame this as a reliability change in the PR and in any release notes.

## What depends on Nostr Archives today

| Where | What | Hits |
|---|---|---|
| `src/lib/nostrArchives.ts` | `naSuggest(query)`: people search | `api.nostrarchives.com/v1/search/suggest` |
| `src/lib/nostrArchives.ts` | `naMetadata(pubkeys)`: bulk names | `api.nostrarchives.com/v1/profiles/metadata`. **Nothing calls it.** Delete it. |
| `src/lib/profileSearchService.ts:4,215` | merges `naSuggest` with Primal's results | via `naSuggest` |
| `src/components/TagsSearchAutocomplete.svelte:59,398-414` | recipe search in the header dropdown | `search.nostrarchives.com` + `search.nos.today` |
| `src/routes/search/+page.svelte:28,116-118` | posts, polls and recipes on `/search` | the same two relays |
| `src/routes/privacy/+page.svelte:171` | says recipe search goes to `search.nostrarchives.com` | text only |
| `README.md:223` | credits Nostr Archives | text only |
| `src/lib/nostrArchives.test.ts`, `profileSearchService.test.ts` | tests that mock `$lib/nostrArchives` | tests |

`connect-src` in `svelte.config.js` is already `'self' https: wss:`, so no CSP change is needed for a new relay host.

## What Brainstorm's search relay does (verified)

Relay: `wss://search.brainstorm.world`. NIP-11 shows `auth_required: false`, NIPs 1, 9, 11, 40, 42, 45, 50, 62, 77, 86, and `nip50` extensions `observer`, `include:spam`, `sort`, `filter:rank`, `language`, negation and exact phrase.

Rules that shape the code:

1. **A search must name an observer.** The relay ranks through someone's web of trust and refuses a query that names none. A bare `search: "jack"` is answered with `CLOSED ... auth-required: this relay answers through a web of trust ...`.
   Add `observer:<64-hex>` to the search string. Scores are public, so any pubkey works and no signature is needed.
2. **Use the relay's own house observer** so that no user identity is sent:
   `be7bf5de068c1d842ed34a7c270507ec940f5ea51671cfd062a95e9d09420d0a`
   (the same key `POST https://api.brainstorm.world/search/pubkeys` reports as its `observer`).
   If the user is signed in, NIP-42 AUTH would make their own key the observer and personalize ranking. Do not do that without a privacy decision: it ties searches to an identity.
3. **Authors below a trust floor are dropped.** The default floor is 2 on a 0 to 100 scale. Authors with no score are dropped too. So accounts, posts and recipes from brand-new or unscored authors will not appear. This is the biggest behavior change from Nostr Archives. Do not "fix" it with `include:spam`: that lifts the floor and returns unranked spam.
4. **`limit` is not honored for short or prefix queries.** `bitco` with `limit: 5` returned 42 events. Slice client-side.
5. **Prefix matching works** (`bitco` finds Bitcoin accounts, `ja` works), and the relay stems and tolerates typos.
6. **Words that look like `key:value`, and a leading `-`, are instructions to the relay** (`observer:`, `sort:`, `filter:`, `include:`, exclusions). Strip them from what the user typed, or a user can change the viewpoint or lift the spam floor from the search box.
7. **Send the observer token only to this relay.** Other NIP-50 relays have no such extension and may match `observer:...` as literal words, which would empty the results. That means two subscriptions with two different `search` strings (see step 3).
8. **The relay's NIP-11 name is "SearchOverTrust Relay (staging)", version 0.1.0.** Treat it as a good primary, not a guarantee. Keep a second relay behind it.

Live results from 2026-11-17:

| Query | Result |
|---|---|
| `{kinds:[0], search:"jack observer:<house>"}` | 5 profiles, 447 ms |
| `{kinds:[0], search:"bitco observer:<house>"}` | 42 profiles, 358 ms (limit ignored) |
| `{kinds:[1], search:"sourdough observer:<house>"}` | 10 posts, 808 ms |
| `{kinds:[1068], search:"recipe observer:<house>"}` | 4 polls, 801 ms |
| `{kinds:[30023], '#t':['zapcooking','nostrcooking'], search:"soup observer:<house>"}` | 10 recipes (titles like "Saoto soup"), 254 ms |
| `{kinds:[35000], search:"soup observer:<house>"}` | 0 events |

The last row is worth checking before you ship: kind 35000 (`GATED_RECIPE_KIND`) returned nothing. If those were ever found through `search.nostrarchives.com`, say so in the PR. If they only live on the members relay, there is nothing to lose.

## The change

### 1. Replace `src/lib/nostrArchives.ts` with `src/lib/nameSearch.ts`

Keep the shape the callers use (`pubkey`, `name`, `picture`, `nip05`), and rename `naSuggest` to `searchNames`. This sketch follows the app's NDK style; adapt names to what `$lib/nostr` exports.

```ts
import { browser } from '$app/environment';
import { get } from 'svelte/store';
import { NDKRelaySet, type NDKEvent } from '@nostr-dev-kit/ndk';
import { nip19, verifyEvent } from 'nostr-tools';
import { ndk } from '$lib/nostr';

export const SEARCH_RELAY = 'wss://search.brainstorm.world';
// The viewpoint the relay ranks through when the query names none. Its own key, so nothing
// about the person typing is sent.
export const HOUSE_OBSERVER = 'be7bf5de068c1d842ed34a7c270507ec940f5ea51671cfd062a95e9d09420d0a';

export interface NameResult {
	pubkey: string;
	name: string;
	picture: string | null;
	nip05: string | null;
}

const HEX64 = /^[0-9a-f]{64}$/i;
const ASK_MS = 4000;
const DOWN_MS = 30_000;
let downUntil = 0;

/** What was typed, made safe to put in a NIP-50 search string (rule 6). */
export function cleanQuery(raw: string): string {
	return String(raw ?? '')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/^@+/, '')
		.split(/\s+/)
		.filter((w) => w && !/^[a-z]+:\S/i.test(w) && !w.startsWith('-') && !/^["'*]+$/.test(w))
		.join(' ')
		.slice(0, 64)
		.trim();
}

/** The search string for this relay. Never send this form to any other relay (rule 7). */
export const withObserver = (q: string) => `${q} observer:${HOUSE_OBSERVER}`;

const clamp = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
const plain = (v: unknown) =>
	typeof v === 'string' ? clamp(v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(), 80) : '';

/** Kind 0 events to results: signature checked, one per key (the newest), relay order, capped. */
export function toResults(events: Array<Record<string, any>>, limit = 8): NameResult[] {
	const newest = new Map<string, Record<string, any>>();
	const order: string[] = [];
	for (const ev of events) {
		if (!ev || ev.kind !== 0 || typeof ev.pubkey !== 'string' || !HEX64.test(ev.pubkey)) continue;
		try {
			if (!verifyEvent(ev as any)) continue;
		} catch {
			continue;
		}
		const pk = ev.pubkey.toLowerCase();
		const had = newest.get(pk);
		if (!had) order.push(pk);
		if (!had || (ev.created_at || 0) > (had.created_at || 0)) newest.set(pk, ev);
	}
	return order.slice(0, limit).map((pk) => {
		let c: Record<string, any> = {};
		try {
			const v = JSON.parse(newest.get(pk)!.content);
			if (v && typeof v === 'object') c = v;
		} catch {
			/* a profile with no readable content */
		}
		const picture = typeof c.picture === 'string' && /^https?:\/\/\S+$/i.test(c.picture) && c.picture.length <= 2048 ? c.picture : null;
		let fallback = `${pk.slice(0, 10)}…`;
		try {
			fallback = `${nip19.npubEncode(pk).slice(0, 10)}…`;
		} catch {
			/* keep the hex stub */
		}
		return {
			pubkey: pk,
			name: plain(c.display_name) || plain(c.displayName) || plain(c.name) || fallback,
			picture,
			nip05: typeof c.nip05 === 'string' ? clamp(c.nip05, 120) : null
		};
	});
}

/** People search. Returns [] on any failure, and backs off for 30 s after one. */
export async function searchNames(rawQuery: string, limit = 8): Promise<NameResult[]> {
	const q = cleanQuery(rawQuery);
	if (!browser || q.length < 2 || Date.now() < downUntil) return [];
	const instance = get(ndk);
	if (!instance) return [];
	try {
		const relaySet = NDKRelaySet.fromRelayUrls([SEARCH_RELAY], instance, false);
		const { events, answered } = await new Promise<{ events: NDKEvent[]; answered: boolean }>((resolve) => {
			const got: NDKEvent[] = [];
			let answered = false;
			let done = false;
			const sub = instance.subscribe(
				{ kinds: [0], search: withObserver(q), limit },
				{ closeOnEose: true, groupable: false },
				relaySet
			);
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				try { sub.stop(); } catch { /* already closed */ }
				resolve({ events: got, answered });
			};
			const timer = setTimeout(finish, ASK_MS);
			sub.on('event', (e: NDKEvent) => got.push(e));
			sub.on('eose', () => { answered = true; finish(); });
		});
		if (!answered) downUntil = Date.now() + DOWN_MS;
		return toResults(events.map((e) => e.rawEvent()), limit);
	} catch {
		downUntil = Date.now() + DOWN_MS;
		return [];
	}
}
```

Two things to check in your NDK version (2.10.0): that `sub.on('eose')` fires per relay set as expected, and that a relay `CLOSED` with a reason is treated as no answer (the timeout covers it either way). Also watch for an import cycle: this module now imports `$lib/nostr`, and `profileSearchService.ts` imports this module.

### 2. `src/lib/profileSearchService.ts`

- Change the import on line 4 to `import { searchNames } from '$lib/nameSearch';` and the call on line 215 to `searchNames(query)`.
- Rename `naRows` to `searchRows` and fix the two comments that say "sidecar's merge" and "Nostr Archives" (lines near 171 and in `mentionComposer.ts` at 499, 561 and 570).
- The merge and `rankProfiles` stay as they are. Primal still answers first within a tier, and Brainstorm's trust-ranked rows arrive after.
- Delete `src/lib/nostrArchives.ts` (including `naMetadata`, which nothing calls) and `src/lib/nostrArchives.test.ts`.

### 3. Post and recipe search: swap the relay, split the subscription

In `src/routes/search/+page.svelte` (line 28) and `src/components/TagsSearchAutocomplete.svelte` (line 59), replace `wss://search.nostrarchives.com` with `wss://search.brainstorm.world`, keeping `wss://search.nos.today` as the second relay.

Because of rule 7, one filter can no longer go to both relays. Run one subscription per relay, with the observer token on the Brainstorm one only. A small helper keeps it in one place:

```ts
// src/lib/nameSearch.ts
export function searchFor(relayUrl: string, q: string): string {
	return relayUrl === SEARCH_RELAY ? withObserver(q) : q;
}
```

Then, where the app builds `NDKRelaySet.fromRelayUrls(SEARCH_RELAYS, ...)` and subscribes once, subscribe once per URL with `{ ...filter, search: searchFor(url, q) }` against `NDKRelaySet.fromRelayUrls([url], ...)`. Keep the existing dedupe by event id (the page already uses a `seen` set) and the existing "relays fan in out of order, sort newest first" step.

- Run the user's text through `cleanQuery` first, on both relays.
- `recipeSearchFilters(query, limit)` in `src/lib/recipeSearch.ts` builds the filters. Leave its `#t` and kind constraints as they are (they work on Brainstorm: 10 recipes in 254 ms) and apply `searchFor` where the filters are sent, so `recipeSearch.test.ts` keeps testing the plain shape. Update `recipeSearch.test.ts` only if you change the function's signature.
- Keep `recipeSearchResult`'s re-check of kind and tags. It exists because some search relays ignore constraints.
- Brainstorm ignores `limit` for some queries, so cap results on the client, as the page already does with `.slice(0, 8)` for recipes.

### 4. Tests

Port these cases (they are the ones that caught real mistakes in Sidecar's version of this change):

- A forged event (valid shape, tampered content) is dropped. **Build the forgery by parsing the event from JSON first, then changing it.** Copying a freshly signed event with `Object.assign` copies nostr-tools' cached "verified" mark and the forgery passes.
- Only kind 0 with a real 64-hex key counts; one profile per key, newest wins; at most `limit` results; relay order is kept.
- The request's filter is `{ kinds: [0], search: '<text> observer:<house>', limit }` and contains nothing about the signed-in user's key.
- `include:spam alice`, `observer:<hex> alice`, `sort:rank alice` and `-alice` are cleaned to `alice` (or to nothing, which asks nobody).
- A query under 2 characters asks nobody.
- A relay that never answers returns `[]` and the next call within 30 seconds does not ask again.
- A `picture` of `javascript:` or `data:` becomes `null`.
- `searchFor` adds the observer token for the Brainstorm relay and for no other.

Replace `vi.mock('$lib/nostrArchives', ...)` in `profileSearchService.test.ts` with `vi.mock('$lib/nameSearch', ...)`. The merge test ("an exact match beats five loose Primal ones") does not change.

### 5. Wording

- `src/routes/privacy/+page.svelte:171`: the sentence about searching names the wrong service and omits people search through Nostr Archives, which the app currently calls whenever someone searches for a person. After this change it should say that the text you type is sent to the search relay (`search.brainstorm.world`, and `search.nos.today` for posts and recipes) and, for people, to Primal's cache service. It should also say that the search relay is not sent your key, and that it answers with signed events that the app checks before showing.
- `README.md:223`: replace the Nostr Archives credit with [vespa-relay](https://github.com/NosFabrica/vespa-relay) by [NosFabrica](https://github.com/NosFabrica).

### 6. Check it for real

Before opening the PR, run the app and try, signed out and signed in:

- Header search: a name (`jack`), a prefix (`bitco`), a recipe word (`soup`), and a short query (`ja`).
- `/search?q=sourdough` on each tab.
- An @-mention in the reads editor (`mentionSuggestion.ts` goes through `searchProfiles`).
- With `wss://search.brainstorm.world` blocked (browser devtools), confirm names still come from Primal and posts still come from `search.nos.today`, with no console errors.

A scratch check outside the app (Node 22 has a global `WebSocket`):

```js
const HOUSE = 'be7bf5de068c1d842ed34a7c270507ec940f5ea51671cfd062a95e9d09420d0a';
const ws = new WebSocket('wss://search.brainstorm.world');
ws.onopen = () => ws.send(JSON.stringify(['REQ', 's', { kinds: [0], search: 'jack observer:' + HOUSE, limit: 5 }]));
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d[0] === 'EVENT') console.log(JSON.parse(d[2].content).name);
  if (d[0] === 'EOSE' || d[0] === 'CLOSED') { console.log(d[0], d[2] || ''); ws.close(); }
};
```

Expected: five names, then `EOSE`. Drop the `observer:` token and you should see `CLOSED auth-required ...`.

## Things to decide

- **The house observer as a constant.** It is the relay's own key and could change. `POST https://api.brainstorm.world/search/pubkeys` (body `{"query":"jack","limit":3}`, no login) returns the current one in its `observer` field. A test that asserts the constant still works against the relay would flag a change early, but it needs the network, so keep it out of the normal run.
- **Ask before sending queries to a new third party?** Zap Cooking sends searches to third parties already (Primal, the existing search relays), and the privacy page says so. This change keeps the same trade and removes one service from it. Decide whether the privacy page change is enough.
- **Kind 35000 recipes** (see the table above).

## Out of scope here, but affected

`zap_cooking_android` (`RelayConfig.kt`, `MentionSearchRepository.kt`, `ComposeViewModel.kt`, `DraftsViewModel.kt`) and `zapcooking_ios` (`ProfileRepository.swift`, `HashtagFeedViewModel.swift` and others) also reference Nostr Archives. The rules above (observer token for Brainstorm only, clean the query, verify signatures, cap results) apply there unchanged. Do those in their own repos and PRs.

## Process

`AGENTS.md` applies: a branch prefixed for the work (`feat/name-search-relay`), US English, no co-author trailers, and no pull request opened until the maintainer has approved its title and body. Describe the change as a reliability improvement. The PR body should be short: what moved, what the user-visible differences are (trust floor, no more Nostr Archives, privacy text), and what was checked.
