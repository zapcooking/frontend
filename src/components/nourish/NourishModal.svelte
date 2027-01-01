<script lang="ts">
	import type { NDKEvent } from '@nostr-dev-kit/ndk';
	import { ndk } from '$lib/nostr';
	import Modal from '../Modal.svelte';
	import Button from '../Button.svelte';
	import LockIcon from 'phosphor-svelte/lib/Lock';
	import RefreshIcon from '../icons/RefreshIcon.svelte';
	import { parseMarkdownForEditing } from '$lib/recipeValidator';
	import {
		setNourishScores,
		clearNourishCache,
		type NourishCacheKey
	} from '$lib/nourish/cache';
	import { generateSuggestions, mergeImprovements } from '$lib/nourish/suggestions';
	import { ingredientStore } from '$lib/nourish/ingredientStore';
	import { computeContentHash, queryNourishEvent } from '$lib/nourish/nourishRelay';
	import { nourishRequestHeaders } from '$lib/nourish/nourishAuth';
	import { resolveScore, purgeMemory, type ResolveResult } from '$lib/nourish/scoreResolver';
	import type { NourishScores, NourishMacros } from '$lib/nourish/types';
	import { NOURISH_PROMPT_VERSION } from '$lib/nourish/types';
	import { parseMacrosBlock } from '$lib/nourish/macrosDisplay';
	import type { FlagTarget } from '$lib/nourish/flagSubmit';
	import { onMount, onDestroy } from 'svelte';
	import NourishResult from './NourishResult.svelte';
	import NourishLoadingState from './NourishLoadingState.svelte';

	export let open = false;
	export let event: NDKEvent;
	export let hasMembership = false;

	// Flag target for the per-dimension flag affordance inside NourishResult.
	// Derived from the recipe's NIP-01 addressable form. The Nourish event's
	// own id isn't tracked on this component today, so the `a`-tag is the
	// sole identifier in the flag; admin aggregation uses the a-tag to group.
	$: flagTarget = scores
		? ({
				kind: 'recipe',
				aTag: `${event.kind}:${event.author?.hexpubkey || event.pubkey}:${
					event.tags.find((t) => t[0] === 'd')?.[1] || ''
				}`
			} satisfies FlagTarget)
		: null;

	let scores: NourishScores | null = null;
	/** v4 macros — undefined on v3 / degraded; NourishResult omits the row. */
	let macros: NourishMacros | undefined = undefined;
	/** Hash of the recipe text the shown score was made for. Set wherever `macros` is. */
	let scoreHash: string | undefined = undefined;
	let improvements: string[] = [];
	let loading = false;
	let checking = false;
	let stale = false;
	let scoredNewerVersion = false;
	let analyzedAt = 0;
	let error = '';
	// In-flight flag for user-triggered rescore (upgrade + refresh button
	// variants on the card). Separate from `loading` so the existing
	// first-time-compute and stale-refresh flows retain their current
	// spinner behavior while the card itself stays visible during a
	// rescore — the result swap is in-place instead of through the
	// empty-state loading card.
	let isRescoring = false;
	// PromptVersion that produced the currently-rendered score. Passed
	// to NourishResult → NourishDimensionBar → NourishFlagButton so flag
	// events carry the score's actual version, not the global constant
	// at render time (closes 1c gap #3 from Phase 1 Stability). Defaults
	// to the current constant; overwritten on hit + API-success paths.
	let resolvedPromptVersion: string = NOURISH_PROMPT_VERSION;
	// updatedAt from the resolved score, if present. Populated on hit
	// paths from pantry events published with an `updated_at` tag (admin
	// rescore endpoint, PR 4 commit 9b). Undefined on first-time scores —
	// pill intentionally hidden for those.
	//
	// Render-time check only: isRecentlyUpdated evaluates when the modal
	// mounts and doesn't reactively hide the pill at the 24h boundary if
	// the modal is still open. Acceptable — nobody stares at a modal for
	// 24h; next mount re-evaluates.
	let resolvedUpdatedAt: number | undefined = undefined;
	// Pantry-timeout state — set when resolveScore returns
	// { status: 'timeout' } (drift #1 fix: no more silent compute on
	// pantry failure). Retry UI consumes attemptCount to decide when
	// to surface the "Score now" escape hatch.
	let pantryTimeout = false;
	let attemptCount = 0;
	let isOffline = false;

	// Latch to prevent the reactive open-guard from re-firing fetchScores
	// when the `checking` flag flips false → false on a miss. Without
	// this, miss/timeout states would loop because the guard's deps
	// re-evaluate on every `checking` transition. Cleared on modal close
	// and on explicit handleRetry so retries still fire.
	let fetched = false;

	// Online/offline listeners — low-cost navigator.onLine check per
	// the Phase 2 refinement. Accepts occasional false "offline"
	// states; retry button dismisses it anyway.
	function handleOnline() { isOffline = false; }
	function handleOffline() { isOffline = true; }
	onMount(() => {
		if (typeof navigator === 'undefined') return;
		isOffline = !navigator.onLine;
		window.addEventListener('online', handleOnline);
		window.addEventListener('offline', handleOffline);
	});
	onDestroy(() => {
		if (typeof window === 'undefined') return;
		window.removeEventListener('online', handleOnline);
		window.removeEventListener('offline', handleOffline);
	});

	// Open modal: anyone can VIEW existing scores, only members can GENERATE new ones
	$: if (open && !scores && !loading && !checking && !pantryTimeout && !fetched) {
		fetched = true;
		fetchScores();
	}
	$: if (!open) {
		error = '';
		stale = false;
		scoredNewerVersion = false;
		pantryTimeout = false;
		attemptCount = 0;
		fetched = false;
		macros = undefined;
		resolvedPromptVersion = NOURISH_PROMPT_VERSION;
		resolvedUpdatedAt = undefined;
	}

	function getRecipeCoordinates() {
		const recipePubkey = event.author?.hexpubkey || event.pubkey;
		const recipeDTag = event.tags.find((t) => t[0] === 'd')?.[1] || '';
		return { recipePubkey, recipeDTag };
	}

	function serializeRecipeEvent(ev: NDKEvent) {
		const raw = typeof ev.rawEvent === 'function' ? ev.rawEvent() : ev;
		if (
			raw &&
			typeof raw.id === 'string' &&
			typeof raw.pubkey === 'string' &&
			typeof raw.sig === 'string' &&
			typeof raw.created_at === 'number' &&
			typeof raw.kind === 'number' &&
			typeof raw.content === 'string' &&
			Array.isArray(raw.tags)
		) {
			return {
				id: raw.id,
				pubkey: raw.pubkey,
				created_at: raw.created_at,
				kind: raw.kind,
				tags: raw.tags,
				content: raw.content,
				sig: raw.sig
			};
		}
		return undefined;
	}

	// The resolver (scoreResolver.ts) owns the hex-64 + non-empty-d-tag
	// guard on read paths. analyzeRecipe's post-API write still needs a
	// local guard so a malformed recipe event doesn't write a colliding
	// localStorage key.
	const HEX_64_RE = /^[a-fA-F0-9]{64}$/;
	function toCacheKey(recipePubkey: string, recipeDTag: string) {
		if (!recipeDTag || !HEX_64_RE.test(recipePubkey)) return null;
		return { recipePubkey, recipeDTag, promptVersion: NOURISH_PROMPT_VERSION };
	}

	async function fetchScores() {
		const { recipePubkey, recipeDTag } = getRecipeCoordinates();
		const key: NourishCacheKey = {
			recipePubkey,
			recipeDTag,
			promptVersion: NOURISH_PROMPT_VERSION
		};

		checking = true;
		error = '';
		scoredNewerVersion = false;
		pantryTimeout = false;
		let result: ResolveResult = { status: 'miss' };
		try {
			result = await resolveScore($ndk, key);
		} finally {
			checking = false;
		}

		if (result.status === 'hit') {
			scores = result.entry.scores;
			macros = result.entry.macros;
			scoreHash = result.entry.contentHash;
			improvements = [];
			buildImprovements(result.entry.scores, result.entry.improvements);
			analyzedAt = result.entry.createdAt;
			resolvedPromptVersion = result.entry.promptVersion;
			resolvedUpdatedAt = result.entry.updatedAt;

			// Preserve the original ingredient-store semantics: save only on
			// a pantry hit (first-time surfacing of this event in a session).
			// L2/memory and L3/localStorage hits were written from a prior
			// pantry hit that already saved the signals.
			if (result.source === 'pantry' && result.entry.ingredientSignals?.length) {
				ingredientStore
					.saveIngredients(
						result.entry.ingredientSignals,
						'recipe',
						event.id,
						result.entry.promptVersion
					)
					.catch(() => {});
			}

			// Preserve the original blocking-vs-nonblocking staleness pattern:
			// pantry hit awaits the content-hash comparison (so stale renders
			// before the modal settles); L2/L3 hits fire-and-forget (so the
			// score displays immediately and the stale badge lights up after).
			if (result.entry.contentHash) {
				const pending = computeContentHash(event.content || '').then((currentHash) => {
					if (currentHash !== result.entry.contentHash) stale = true;
				}).catch(() => {});
				if (result.source === 'pantry') await pending;
			}
			return;
		}

		if (result.status === 'timeout') {
			// Drift #1 fix: pantry is unreachable and we have no local
			// score. Surface a retry UI instead of silently computing a
			// fresh score via /api/nourish — compute now requires an
			// explicit user click.
			pantryTimeout = true;
			attemptCount = result.attemptCount;
			return;
		}

		// Miss — pantry confirmed no event. Members see an [Analyze]
		// button via NourishLoadingState; non-members see the lock-state
		// membership upsell. Compute fires only on explicit click — no
		// more silent fall-through.
	}

	async function analyzeRecipe() {
		loading = true;
		error = '';
		stale = false;
		scoredNewerVersion = false;
		try {
			const info = parseMarkdownForEditing(event.content);

			if (info.ingredients.length === 0) { error = 'No ingredients found in this recipe.'; loading = false; return; }

			// Compute content hash for local staleness tracking
			const contentHash = await computeContentHash(event.content || '');
			const { recipePubkey, recipeDTag } = getRecipeCoordinates();
			const recipeEvent = serializeRecipeEvent(event);

			const bodyString = JSON.stringify({
				eventId: event.id,
				recipePubkey,
				recipeDTag,
				...(recipeEvent ? { recipeEvent } : {})
			});
			const res = await fetch('/api/nourish', {
				method: 'POST',
				headers: await nourishRequestHeaders($ndk, '/api/nourish', bodyString),
				body: bodyString
			});
			const data = await res.json();
			if (!data.success) { error = data.error || 'Failed to analyze recipe.'; return; }

			scores = data.scores;
			macros = parseMacrosBlock(data.macros);
			scoreHash = data.contentHash ?? contentHash;
			scoredNewerVersion = Boolean(data.contentHash && data.contentHash !== contentHash);
			analyzedAt = data.createdAt ?? Math.floor(Date.now() / 1000);
			resolvedPromptVersion = data.promptVersion ?? NOURISH_PROMPT_VERSION;
			resolvedUpdatedAt = typeof data.updatedAt === 'number' ? data.updatedAt : undefined;
			const writeKey = toCacheKey(recipePubkey, recipeDTag);
			if (writeKey) {
				setNourishScores(
					{ ...writeKey, promptVersion: data.promptVersion ?? NOURISH_PROMPT_VERSION },
					data.scores,
					{
						contentHash: data.contentHash ?? contentHash,
						createdAt: data.createdAt,
						updatedAt: resolvedUpdatedAt,
						macros,
						improvements: data.improvements,
						ingredientSignals: data.ingredient_signals
					}
				);
			}
			buildImprovements(data.scores, data.improvements);

			if (data.ingredient_signals?.length > 0) {
				ingredientStore
					.saveIngredients(data.ingredient_signals, 'recipe', event.id, data.promptVersion)
					.catch(() => {});
			}
		} catch (err) {
			console.error('[Nourish] Fetch error:', err);
			error = 'Could not analyze this recipe. Please try again.';
		} finally { loading = false; }
	}

	function buildImprovements(s: NourishScores, llm?: string[]) {
		improvements = mergeImprovements(generateSuggestions(s), llm || []);
	}

	function retry() { scores = null; macros = undefined; analyzeRecipe(); }

	// Refresh the stale banner's score without unconditionally burning
	// an LLM call. Flow:
	//   1. Purge local cache under the current key (L2 + L3)
	//   2. Query pantry directly — skipping resolveScore avoids a
	//      speculative write-through of whatever pantry returns, since
	//      we only want to cache a score whose contentHash matches the
	//      recipe as it exists NOW.
	//   3. If pantry has a fresh-hash version (e.g. another client
	//      already rescored), use it + write through.
	//   4. Otherwise fall through to analyzeRecipe — this path was
	//      always the old behavior; it's the expensive fallback.
	// Closes drift source #5 (refresh button unconditionally computes).
	async function reanalyze() {
		scores = null;
		macros = undefined;
		stale = false;
		scoredNewerVersion = false;

		const { recipePubkey, recipeDTag } = getRecipeCoordinates();
		const key: NourishCacheKey = {
			recipePubkey,
			recipeDTag,
			promptVersion: NOURISH_PROMPT_VERSION
		};

		purgeMemory(key);
		clearNourishCache(key);

		checking = true;
		try {
			const currentHash = await computeContentHash(event.content || '');
			const pantry = await queryNourishEvent($ndk, recipePubkey, recipeDTag);
			if (pantry.status === 'hit' && pantry.result.contentHash === currentHash) {
				// Pantry already has the fresh-hash version — use it, no
				// LLM call. Write-through so subsequent mounts skip the
				// pantry query.
				scores = pantry.result.scores;
				macros = pantry.result.macros;
				scoreHash = pantry.result.contentHash;
				analyzedAt = pantry.result.createdAt;
				resolvedPromptVersion = pantry.result.promptVersion;
				resolvedUpdatedAt = pantry.result.updatedAt;
				buildImprovements(pantry.result.scores, pantry.result.improvements);
				setNourishScores(
					{ ...key, promptVersion: pantry.result.promptVersion },
					pantry.result.scores,
					{
						contentHash: pantry.result.contentHash,
						createdAt: pantry.result.createdAt,
						updatedAt: pantry.result.updatedAt,
						macros: pantry.result.macros,
						improvements: pantry.result.improvements,
						ingredientSignals: pantry.result.ingredientSignals
					}
				);
				return;
			}
		} finally {
			checking = false;
		}

		// Pantry miss, timeout, or pantry's version still carries the
		// old (stale) content hash → compute fresh.
		await analyzeRecipe();
	}

	// Retry-UI handlers. handleRetry re-runs the resolver (next pantry
	// query); handleAnalyze commits to an explicit compute. The "Score
	// now" escape hatch also routes through handleAnalyze — member
	// gating is enforced both by NourishLoadingState hiding the button
	// for non-members AND by the existing paywall path below.
	function handleRetry() {
		// Clear the flags and let the reactive guard re-fire fetchScores.
		// Calling fetchScores directly here would double-fire because
		// the guard re-evaluates when pantryTimeout flips to false.
		pantryTimeout = false;
		fetched = false;
	}
	function handleAnalyze() {
		pantryTimeout = false;
		if (!hasMembership) return;
		analyzeRecipe();
	}

	/**
	 * User-triggered rescore — driven by the upgrade/refresh button on
	 * NourishResult. Unlike `reanalyze()`, this doesn't short-circuit on
	 * a fresh-hash pantry hit: the whole point is to re-run the LLM and
	 * pick up the latest prompt version. Purges local caches so the
	 * rescore result lands cleanly.
	 *
	 * Member-gated at the call site (rescoreVariant stays null for
	 * non-members) AND at the server (requireMembership on /api/nourish).
	 */
	async function rescoreRecipe() {
		if (!hasMembership || isRescoring) return;
		const { recipePubkey, recipeDTag } = getRecipeCoordinates();
		const key: NourishCacheKey = {
			recipePubkey,
			recipeDTag,
			promptVersion: NOURISH_PROMPT_VERSION
		};

		isRescoring = true;
		error = '';
		scoredNewerVersion = false;
		try {
			// Purge local layers so the fresh server response is what the
			// card renders next. Pantry gets overwritten server-side via
			// the kind-30078 d-tag replacement on publish.
			purgeMemory(key);
			clearNourishCache(key);

			const info = parseMarkdownForEditing(event.content);
			if (info.ingredients.length === 0) {
				error = 'No ingredients found in this recipe.';
				return;
			}
			const contentHash = await computeContentHash(event.content || '');
			const recipeEvent = serializeRecipeEvent(event);

			const bodyString = JSON.stringify({
				eventId: event.id,
				recipePubkey,
				recipeDTag,
				...(recipeEvent ? { recipeEvent } : {})
			});
			const res = await fetch('/api/nourish', {
				method: 'POST',
				headers: await nourishRequestHeaders($ndk, '/api/nourish', bodyString),
				body: bodyString
			});
			const data = await res.json();
			if (!data.success) {
				error = data.error || 'Rescore failed.';
				return;
			}

			// Swap in the fresh result without flushing the existing card —
			// the user sees the card update in place, not disappear and
			// come back.
			scores = data.scores;
			macros = parseMacrosBlock(data.macros);
			scoreHash = data.contentHash ?? contentHash;
			scoredNewerVersion = Boolean(data.contentHash && data.contentHash !== contentHash);
			analyzedAt = data.createdAt ?? Math.floor(Date.now() / 1000);
			resolvedPromptVersion = data.promptVersion ?? NOURISH_PROMPT_VERSION;
			resolvedUpdatedAt = typeof data.updatedAt === 'number' ? data.updatedAt : undefined;
			stale = false;
			buildImprovements(data.scores, data.improvements);

			const writeKey = toCacheKey(recipePubkey, recipeDTag);
			if (writeKey) {
				setNourishScores(
					{ ...writeKey, promptVersion: data.promptVersion ?? NOURISH_PROMPT_VERSION },
					data.scores,
					{
						contentHash: data.contentHash ?? contentHash,
						createdAt: data.createdAt,
						updatedAt: resolvedUpdatedAt,
						macros,
						improvements: data.improvements,
						ingredientSignals: data.ingredient_signals
					}
				);
			}
			if (data.ingredient_signals?.length > 0) {
				ingredientStore
					.saveIngredients(data.ingredient_signals, 'recipe', event.id, data.promptVersion)
					.catch(() => {});
			}
		} catch (err) {
			console.error('[Nourish] Rescore error:', err);
			error = 'Could not rescore this recipe. Please try again.';
		} finally {
			isRescoring = false;
		}
	}

	// Two-faced rescore UI:
	//   - `'upgrade'` when the currently-rendered score was produced by
	//     a prior prompt version. Prominent banner at the top of the
	//     card — the main v1 → current-version migration nudge.
	//   - `'refresh'` when the versions match but the member wants a
	//     fresh pass anyway (new-ingredient swaps, after edits, etc.).
	//   - `null` for non-members — the member gate is explicit and the
	//     button never renders. Server-side requireMembership is the
	//     actual enforcement.
	let rescoreVariant: 'upgrade' | 'refresh' | null = null;
	$: rescoreVariant = !hasMembership
		? null
		: resolvedPromptVersion !== NOURISH_PROMPT_VERSION
			? 'upgrade'
			: 'refresh';

	// Derived state for the shared NourishLoadingState component. Order
	// of precedence: offline > pending (network in flight) > timeout >
	// miss (no data, show [Analyze] for members). Explicit type so the
	// ternary chain doesn't widen to `string` for the child prop.
	let loadingState: 'pending' | 'timeout' | 'miss' | 'offline' = 'pending';
	$: loadingState = isOffline
		? 'offline'
		: checking || loading
			? 'pending'
			: pantryTimeout
				? 'timeout'
				: 'miss';

	function formatAnalyzedAt(ts: number): string {
		if (!ts) return '';
		const diff = Math.floor(Date.now() / 1000) - ts;
		if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
		if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
		if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
		return new Date(ts * 1000).toLocaleDateString();
	}
</script>

<Modal bind:open compact noHeader>
	<h2 id="title" class="sr-only">Nourish analysis</h2>
	{#if scores}
		<!-- ── Stale banner ── -->
		{#if stale}
			<div class="stale-banner">
				<p class="stale-text">This recipe has been updated since this profile was created.</p>
				{#if hasMembership}
					<button class="stale-refresh" on:click={reanalyze}>
						<RefreshIcon size={14} />
						Refresh
					</button>
				{/if}
			</div>
		{:else if scoredNewerVersion}
			<div class="stale-banner">
				<p class="stale-text">This profile reflects a newer version of this recipe. Reload the page to view the latest recipe.</p>
			</div>
		{/if}

		{#if resolvedUpdatedAt && Date.now() / 1000 - resolvedUpdatedAt < 86400}
			<!-- "Updated" pill — shown for 24h after an admin rescore so returning
			     users notice the score changed. Render-time check (see the
			     resolvedUpdatedAt state comment for intentional non-reactivity). -->
			<span class="updated-pill" title="Recently updated by moderator">Updated</span>
		{/if}

		<NourishResult
			{scores}
			{macros}
			recipeContent={event.content || ''}
			{scoreHash}
			{improvements}
			{flagTarget}
			promptVersion={resolvedPromptVersion}
			{rescoreVariant}
			{isRescoring}
			onRescore={hasMembership ? rescoreRecipe : null}
			compact
		/>

		<div class="modal-footer">
			<p class="footer-disclaimer">
				{#if analyzedAt}
					Analyzed {formatAnalyzedAt(analyzedAt)}.
				{/if}
				<a href="/nourish" class="footer-link">Explore Nourish</a>
			</p>
		</div>

	{:else if !hasMembership}
		<!-- Lock state — non-members see the membership upsell regardless
		     of pantry reachability. They can't compute, so the retry UI
		     and "not yet scored" miss state wouldn't be actionable. -->
		<div class="lock-state">
			<div class="lock-icon-wrap">
				<LockIcon size={24} weight="fill" class="text-primary" />
			</div>
			<h3 class="lock-title">Unlock Nourish</h3>
			<p class="lock-desc">See how this recipe scores for gut health, protein, and real food quality.</p>
			<a href="/membership" class="w-full"><Button primary>Unlock Cook+</Button></a>
		</div>

	{:else if error}
		<div class="error-state">
			<p class="error-text">{error}</p>
			<Button primary={false} on:click={retry}>Try Again</Button>
		</div>

	{:else}
		<!-- Shared loading/retry/miss/offline UI. loadingState is derived
		     above; the component dispatches retry/score-now/analyze. -->
		<NourishLoadingState
			state={loadingState}
			{attemptCount}
			{hasMembership}
			on:retry={handleRetry}
			on:score-now={handleAnalyze}
			on:analyze={handleAnalyze}
		/>
	{/if}
</Modal>

<style lang="postcss">
	@reference "../../app.css";

	/* ── Lock ── */
	.lock-state { @apply flex flex-col items-center text-center gap-3 py-4; }
	.lock-icon-wrap {
		@apply w-12 h-12 rounded-full flex items-center justify-center;
		background-color: rgba(249, 115, 22, 0.08);
	}
	.lock-title { @apply text-lg font-semibold; color: var(--color-text-primary); }
	.lock-desc { @apply text-sm; color: var(--color-text-secondary); }

	/* ── Stale banner ── */
	.stale-banner {
		@apply flex items-center justify-between gap-2 px-3 py-2 rounded-lg mb-3 text-xs;
		background-color: rgba(234, 179, 8, 0.1);
		border: 1px solid rgba(234, 179, 8, 0.2);
	}
	.stale-text { color: var(--color-text-secondary); }
	.stale-refresh {
		@apply inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium cursor-pointer whitespace-nowrap;
		color: #eab308;
		background: rgba(234, 179, 8, 0.1);
		border: none;
	}
	.stale-refresh:hover { background: rgba(234, 179, 8, 0.2); }

	/* ── Updated pill (24h post-admin-rescore) ── */
	.updated-pill {
		@apply inline-flex items-center gap-1 self-start px-2 py-0.5 rounded-full text-xs font-medium mb-2;
		color: var(--color-nourish);
		background: color-mix(in srgb, var(--color-nourish) 10%, transparent);
		border: 1px solid color-mix(in srgb, var(--color-nourish) 22%, transparent);
	}

	/* ── Loading / Error ── */
	.error-state { @apply flex flex-col items-center text-center gap-3 py-4; }
	.error-text { @apply text-sm; color: var(--color-text-secondary); }

	/* ── Footer ── */
	.modal-footer {
		@apply pt-3 mt-3 text-center;
		border-top: 1px solid var(--color-bg-tertiary, rgba(255, 255, 255, 0.04));
	}
	.footer-disclaimer {
		@apply text-xs;
		color: var(--color-text-secondary);
		opacity: 0.4;
	}
	.footer-link {
		color: var(--color-primary);
	}
	.footer-link:hover { text-decoration: underline; }
</style>
