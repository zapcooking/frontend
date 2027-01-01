/**
 * Server-side recipe resolution and stored Nourish score lookup.
 *
 * Verifies kind-30023 recipe events (either supplied in the request body or
 * fetched from a fixed relay list by address), extracts scoring inputs and
 * content hash from the verified event, and checks relays for an existing
 * kind-30078 Nourish score before invoking AI scoring.
 */

import {
	getEventHash,
	getPublicKey,
	nip19,
	verifyEvent,
	type Event as NostrEvent
} from 'nostr-tools';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { standardRelays } from '$lib/consts';
import { parseMarkdownForEditing } from '$lib/recipeValidator';
import { buildNourishDTag } from './nourishRelay';
import { parseMacrosBlock } from './macrosDisplay';
import { hasValidCoreScores } from './scoreSheet';
import {
	NOURISH_CACHE_VERSION,
	NOURISH_LABEL_NAMESPACE,
	NOURISH_PROMPT_VERSION,
	NOURISH_SERVICE_PUBKEY,
	computeOverallScore,
	type AudienceScores,
	type IngredientSignal,
	type NourishLabel,
	type NourishMacros,
	type NourishScores
} from './types';

const LOWER_HEX_64_RE = /^[a-f0-9]{64}$/;
const LOWER_HEX_128_RE = /^[a-f0-9]{128}$/;
const MAX_DTAG_LENGTH = 200;
const DEFAULT_RELAY_TIMEOUT_MS = 3500;
const MAX_EVENTS_PER_RELAY = 20;

/** Maximum combined UTF-8 byte length of verified recipe fields sent into the Nourish prompt. */
export const MAX_NOURISH_PROMPT_INPUT_BYTES = 20_000;

const utf8Encoder = new TextEncoder();

export const PANTRY_RELAY = 'wss://pantry.zap.cooking';
export const PUBLIC_PUBLISH_RELAYS: readonly string[] = [
	'wss://nos.lol',
	'wss://relay.primal.net'
];

/** Fixed relays queried when resolving a recipe by coordinate (no caller hints). */
export const RECIPE_FETCH_RELAYS: readonly string[] = Array.from(
	new Set([PANTRY_RELAY, ...standardRelays])
);

/** Fixed relays queried for an existing service-published Nourish score. */
export const STORED_SCORE_RELAYS: readonly string[] = Array.from(
	new Set([PANTRY_RELAY, ...PUBLIC_PUBLISH_RELAYS])
);

function decodeServicePrivateKey(raw: string): Uint8Array {
	if (raw.startsWith('nsec1')) {
		const decoded = nip19.decode(raw);
		return decoded.data as Uint8Array;
	}
	if (/^[0-9a-fA-F]{64}$/.test(raw)) {
		return Uint8Array.from(raw.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
	}
	throw new Error('Invalid private key format');
}

export interface VerifiedRecipeEvent {
	event: NostrEvent;
	recipePubkey: string;
	recipeDTag: string;
}

export interface ExtractedRecipe {
	recipePubkey: string;
	recipeDTag: string;
	title: string;
	ingredients: string[];
	tags: string[];
	servings: string;
	contentHash: string;
}

export interface StoredNourishScore {
	scores: NourishScores;
	improvements: string[];
	ingredientSignals: IngredientSignal[];
	audienceScores?: AudienceScores;
	macros?: NourishMacros;
	labels: NourishLabel[];
	contentHash: string;
	promptVersion: string;
	createdAt: number;
	updatedAt?: number;
	eventId: string;
}

export type StoredScoreReadResult =
	| { status: 'hit'; score: StoredNourishScore }
	| { status: 'miss'; scores: StoredNourishScore[] }
	| { status: 'unavailable'; scores: StoredNourishScore[] };

export interface RecipeRelayFetchResult {
	recipe: VerifiedRecipeEvent | null;
	anyRelayFinished: boolean;
}

interface SingleRelayQueryResult {
	url: string;
	ok: boolean;
	reason?: 'closed' | 'timeout' | 'error' | 'aborted';
	events: unknown[];
}

function getDTag(tags: string[][]): string | null {
	const dTag = tags.find((t) => t[0] === 'd')?.[1];
	if (typeof dTag !== 'string' || dTag.trim().length === 0 || dTag.length > MAX_DTAG_LENGTH) {
		return null;
	}
	return dTag;
}

/**
 * Validate NIP-01 structure, kind, event hash, and Schnorr signature.
 * Constructs a clean object before calling `verifyEvent` so no cached symbol
 * or extra properties on untrusted input can affect verification.
 */
export function verifySignedNostrEvent(
	raw: unknown,
	expectedKind: number
): NostrEvent | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;

	if (obj.kind !== expectedKind) return null;
	if (typeof obj.id !== 'string' || !LOWER_HEX_64_RE.test(obj.id)) return null;
	if (typeof obj.pubkey !== 'string' || !LOWER_HEX_64_RE.test(obj.pubkey)) return null;
	if (typeof obj.sig !== 'string' || !LOWER_HEX_128_RE.test(obj.sig)) return null;
	if (
		typeof obj.created_at !== 'number' ||
		!Number.isInteger(obj.created_at) ||
		obj.created_at < 0
	) {
		return null;
	}
	if (typeof obj.content !== 'string') return null;
	if (!Array.isArray(obj.tags)) return null;

	const cleanTags: string[][] = [];
	for (const tag of obj.tags) {
		if (!Array.isArray(tag)) return null;
		const cleanTag: string[] = [];
		for (const item of tag) {
			if (typeof item !== 'string') return null;
			cleanTag.push(item);
		}
		cleanTags.push(cleanTag);
	}

	const clean: NostrEvent = {
		id: obj.id,
		pubkey: obj.pubkey,
		created_at: obj.created_at,
		kind: expectedKind,
		tags: cleanTags,
		content: obj.content,
		sig: obj.sig
	};

	try {
		if (getEventHash(clean) !== clean.id) return null;
		if (!verifyEvent(clean)) return null;
		return clean;
	} catch {
		return null;
	}
}

/** Verify a signed kind-30023 recipe event and extract its coordinates. */
export function verifyRecipeEvent(raw: unknown): VerifiedRecipeEvent | null {
	const event = verifySignedNostrEvent(raw, 30023);
	if (!event) return null;
	const recipeDTag = getDTag(event.tags);
	if (!recipeDTag) return null;
	return {
		event,
		recipePubkey: event.pubkey,
		recipeDTag
	};
}

/** Extract scoring inputs and byte-exact content hash from a verified recipe event. */
export function extractRecipeForScoring(verified: VerifiedRecipeEvent): ExtractedRecipe {
	const { event, recipePubkey, recipeDTag } = verified;
	const title = event.tags.find((t) => t[0] === 'title')?.[1] || recipeDTag;
	const tags = event.tags.filter((t) => t[0] === 't' && t[1]).map((t) => t[1]);
	const info = parseMarkdownForEditing(event.content);
	const servings = info.information?.servings || '';
	const contentHash = bytesToHex(sha256(new TextEncoder().encode(event.content)));

	return {
		recipePubkey,
		recipeDTag,
		title,
		ingredients: info.ingredients,
		tags,
		servings,
		contentHash
	};
}

/**
 * Measure the combined UTF-8 byte length of the verified recipe fields
 * inserted into the Nourish scoring prompt (`title`, `servings`, `tags`,
 * and `ingredients`, including list separators added to the prompt).
 */
export function measureNourishPromptInputBytes(input: {
	title: string;
	servings: string;
	tags: string[];
	ingredients: string[];
}): number {
	const formattedTags = input.tags.join(', ');
	const formattedIngredients = input.ingredients.map((i) => `- ${i}`).join('\n');
	return (
		utf8Encoder.encode(input.title).length +
		utf8Encoder.encode(input.servings).length +
		utf8Encoder.encode(formattedTags).length +
		utf8Encoder.encode(formattedIngredients).length
	);
}

/** Resolve the service pubkey expected to sign stored Nourish events. */
export function resolveServicePubkey(privateKey?: string): string {
	if (typeof privateKey === 'string' && privateKey.trim().length > 0) {
		try {
			return getPublicKey(decodeServicePrivateKey(privateKey.trim())).toLowerCase();
		} catch {
			return NOURISH_SERVICE_PUBKEY;
		}
	}
	return NOURISH_SERVICE_PUBKEY;
}

/**
 * Query one relay via raw WebSocket until EOSE, CLOSED, error, timeout, or abort.
 * Only an explicit EOSE for this subscription sets `ok: true`.
 */
function querySingleRelay(
	url: string,
	filter: Record<string, unknown>,
	timeoutMs: number = DEFAULT_RELAY_TIMEOUT_MS,
	signal?: AbortSignal
): Promise<SingleRelayQueryResult> {
	if (signal?.aborted) {
		return Promise.resolve({ url, ok: false, reason: 'aborted', events: [] });
	}
	if (typeof WebSocket === 'undefined') {
		return Promise.resolve({ url, ok: false, reason: 'error', events: [] });
	}

	return new Promise((resolve) => {
		const events: unknown[] = [];
		const subId = `nr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		let ws: WebSocket | null = null;
		let settled = false;

		const onAbort = () => finish(false, 'aborted');

		const finish = (ok: boolean, reason?: 'closed' | 'timeout' | 'error' | 'aborted') => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (signal) {
				signal.removeEventListener('abort', onAbort);
			}
			if (ws) {
				try {
					if ((ok || reason === 'aborted') && ws.readyState === WebSocket.OPEN) {
						ws.send(JSON.stringify(['CLOSE', subId]));
					}
				} catch {
					/* ignore */
				}
				try {
					ws.close();
				} catch {
					/* ignore */
				}
			}
			resolve(ok ? { url, ok: true, events } : { url, ok: false, reason, events });
		};

		const timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
		if (signal) {
			signal.addEventListener('abort', onAbort, { once: true });
		}

		try {
			ws = new WebSocket(url);
		} catch {
			finish(false, 'error');
			return;
		}

		ws.onopen = () => {
			if (settled || !ws) return;
			try {
				ws.send(JSON.stringify(['REQ', subId, filter]));
			} catch {
				finish(false, 'error');
			}
		};

		ws.onmessage = (msg: MessageEvent) => {
			if (settled) return;
			try {
				const data = JSON.parse(typeof msg.data === 'string' ? msg.data : '');
				if (!Array.isArray(data) || data[1] !== subId) return;
				if (data[0] === 'EVENT' && data[2]) {
					if (events.length < MAX_EVENTS_PER_RELAY) {
						events.push(data[2]);
					}
				} else if (data[0] === 'EOSE') {
					finish(true);
				} else if (data[0] === 'CLOSED') {
					finish(false, 'closed');
				}
			} catch {
				/* ignore malformed frames */
			}
		};

		ws.onerror = () => finish(false, 'error');
		ws.onclose = () => {
			if (!settled) finish(false, 'error');
		};
	});
}

function compareByNewest(a: NostrEvent, b: NostrEvent): number {
	if (a.created_at !== b.created_at) return a.created_at - b.created_at;
	// NIP-01 tiebreak for replaceable events with equal created_at: lowest id wins.
	if (a.id === b.id) return 0;
	return a.id < b.id ? 1 : -1;
}

/** True when `candidate` is strictly newer than `current` by NIP-01 replaceable ordering. */
export function isNewerRecipeEvent(
	candidate: VerifiedRecipeEvent,
	current: VerifiedRecipeEvent
): boolean {
	return compareByNewest(candidate.event, current.event) > 0;
}

/**
 * Fetch a kind-30023 recipe event by address from the fixed relay list,
 * verify every candidate's hash, signature, and coordinate, and return
 * the newest valid event along with whether any relay completed with EOSE.
 */
export async function fetchRecipeFromRelays(
	recipePubkey: string,
	recipeDTag: string,
	opts: { relays?: readonly string[]; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<RecipeRelayFetchResult> {
	const targetPubkey = recipePubkey.trim().toLowerCase();
	const targetDTag = recipeDTag.trim();
	if (!LOWER_HEX_64_RE.test(targetPubkey) || !targetDTag || targetDTag.length > MAX_DTAG_LENGTH) {
		return { recipe: null, anyRelayFinished: false };
	}

	const relays = opts.relays ?? RECIPE_FETCH_RELAYS;
	const filter = {
		kinds: [30023],
		authors: [targetPubkey],
		'#d': [targetDTag],
		limit: 5
	};

	const results = await Promise.all(
		relays.map((url) =>
			querySingleRelay(url, filter, opts.timeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS, opts.signal)
		)
	);

	let newest: VerifiedRecipeEvent | null = null;
	let anyRelayFinished = false;
	for (const res of results) {
		if (res.ok) anyRelayFinished = true;
		for (const raw of res.events) {
			const verified = verifyRecipeEvent(raw);
			if (!verified) continue;
			if (verified.recipePubkey !== targetPubkey || verified.recipeDTag !== targetDTag) {
				continue;
			}
			if (!newest || compareByNewest(verified.event, newest.event) > 0) {
				newest = verified;
			}
		}
	}

	return { recipe: newest, anyRelayFinished };
}

/** Parse a verified kind-30078 Nourish event into the API score shape. */
export function parseStoredNourishEvent(event: NostrEvent): StoredNourishScore | null {
	try {
		const parsedJson: unknown = JSON.parse(event.content);
		if (!hasValidCoreScores(parsedJson)) return null;
		const content = parsedJson as Record<string, any>;

		const contentHash = event.tags.find((t) => t[0] === 'content_hash')?.[1] || '';
		const promptVersion = event.tags.find((t) => t[0] === 'prompt_version')?.[1] || '';
		if (!contentHash || !promptVersion) return null;

		const readDim = (key: string) => {
			const d = content[key] as { score: number; label?: unknown; reason?: unknown };
			return {
				score: d.score,
				label: typeof d.label === 'string' && d.label ? d.label : 'Moderate',
				reason: typeof d.reason === 'string' ? d.reason : ''
			};
		};

		const gut = readDim('gut');
		const protein = readDim('protein');
		const realFood = readDim('realFood');
		const antiInflammatory = readDim('antiInflammatory');
		const bloodSugar = readDim('bloodSugar');
		const immuneSupportive = readDim('immuneSupportive');
		const brainHealth = readDim('brainHealth');
		const heartHealth = readDim('heartHealth');

		const storedOverallScore = content.overall?.score;
		const overallBase =
			typeof storedOverallScore === 'number' && Number.isFinite(storedOverallScore)
				? {
						score: Math.round(Math.max(0, Math.min(10, storedOverallScore))),
						label:
							typeof content.overall?.label === 'string'
								? content.overall.label
								: 'Moderate'
					}
				: computeOverallScore({
						gut: gut.score,
						protein: protein.score,
						realFood: realFood.score,
						antiInflammatory: antiInflammatory.score,
						bloodSugar: bloodSugar.score,
						immuneSupportive: immuneSupportive.score,
						brainHealth: brainHealth.score,
						heartHealth: heartHealth.score
					});

		const scores: NourishScores = {
			gut,
			protein,
			realFood,
			antiInflammatory,
			bloodSugar,
			immuneSupportive,
			brainHealth,
			heartHealth,
			overall: {
				score: overallBase.score,
				label: overallBase.label,
				reason:
					typeof content.overall?.reason === 'string' && content.overall.reason
						? content.overall.reason
						: 'Weighted: Real Food 22%, Gut 18%, Protein/Anti-Inflammatory/Blood Sugar/Heart/Immune/Brain 10% each'
			},
			summary: typeof content.summary === 'string' ? content.summary : '',
			cacheVersion:
				typeof content.cacheVersion === 'string' && content.cacheVersion
					? content.cacheVersion
					: typeof content.version === 'string' && content.version
						? content.version
						: NOURISH_CACHE_VERSION
		};

		let audienceScores: AudienceScores | undefined;
		if (content.audience && typeof content.audience === 'object') {
			const kf = content.audience.kidFriendly;
			if (kf && typeof kf.score === 'number' && Number.isFinite(kf.score)) {
				audienceScores = {
					kidFriendly: {
						score: kf.score,
						label: typeof kf.label === 'string' ? kf.label : 'Moderate',
						reason: typeof kf.reason === 'string' ? kf.reason : ''
					}
				};
			}
		}

		const improvements: string[] = Array.isArray(content.improvements)
			? content.improvements.filter((s: unknown): s is string => typeof s === 'string')
			: [];

		const ingredientSignals: IngredientSignal[] = Array.isArray(content.ingredient_signals)
			? content.ingredient_signals.filter(
					(i: unknown): i is IngredientSignal =>
						!!i && typeof i === 'object' && typeof (i as { name?: unknown }).name === 'string'
				)
			: [];

		const macros = parseMacrosBlock(content.macros);

		const labelsFromContent: string[] = Array.isArray(content.labels)
			? content.labels.filter((l: unknown): l is string => typeof l === 'string')
			: [];
		const labelsFromTags: string[] = event.tags
			.filter((t) => t[0] === 'l' && t[2] === NOURISH_LABEL_NAMESPACE && typeof t[1] === 'string')
			.map((t) => t[1]);
		const labels = (labelsFromContent.length > 0 ? labelsFromContent : labelsFromTags) as NourishLabel[];

		const updatedAtTag = event.tags.find((t) => t[0] === 'updated_at')?.[1];
		const updatedAtParsed = updatedAtTag !== undefined ? Number(updatedAtTag) : NaN;
		const updatedAt = Number.isFinite(updatedAtParsed)
			? updatedAtParsed
			: typeof content.updatedAt === 'number' && Number.isFinite(content.updatedAt)
				? content.updatedAt
				: undefined;

		return {
			scores,
			improvements,
			ingredientSignals,
			audienceScores,
			...(macros ? { macros } : {}),
			labels,
			contentHash,
			promptVersion,
			createdAt: event.created_at,
			...(updatedAt !== undefined ? { updatedAt } : {}),
			eventId: event.id
		};
	} catch {
		return null;
	}
}

function compareStoredScores(a: StoredNourishScore, b: StoredNourishScore): number {
	if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
	const aUpdated = a.updatedAt ?? -1;
	const bUpdated = b.updatedAt ?? -1;
	if (aUpdated !== bUpdated) return aUpdated - bUpdated;
	if (a.eventId === b.eventId) return 0;
	return a.eventId < b.eventId ? 1 : -1;
}

function collectVerifiedStoredScores(
	events: unknown[],
	servicePubkey: string,
	expectedDTag: string,
	targetPromptVersion: string
): StoredNourishScore[] {
	const out: StoredNourishScore[] = [];
	for (const raw of events) {
		const verified = verifySignedNostrEvent(raw, 30078);
		if (!verified) continue;
		if (verified.pubkey !== servicePubkey) continue;
		if (getDTag(verified.tags) !== expectedDTag) continue;

		const parsed = parseStoredNourishEvent(verified);
		if (!parsed) continue;
		if (parsed.promptVersion !== targetPromptVersion) continue;
		out.push(parsed);
	}
	return out;
}

/** Pick the newest verified stored score matching `contentHash`. */
export function pickMatchingStoredScore(
	scores: readonly StoredNourishScore[],
	contentHash: string
): StoredNourishScore | null {
	const target = contentHash.toLowerCase();
	let bestMatch: StoredNourishScore | null = null;
	for (const score of scores) {
		if (score.contentHash.toLowerCase() !== target) continue;
		if (!bestMatch || compareStoredScores(score, bestMatch) > 0) {
			bestMatch = score;
		}
	}
	return bestMatch;
}

/**
 * Check the Pantry and public publish relays for an existing kind-30078
 * Nourish score signed by the service key for this recipe.
 *
 * Returns immediately if the Pantry holds a matching score, without waiting on
 * slower public relays. Otherwise waits for all configured relays.
 *
 * Returns:
 *   - `hit`         if a relay holds a verified score with the same
 *                   `content_hash` and `prompt_version`
 *   - `miss`        if no matching score exists and the Pantry read finished with EOSE
 *   - `unavailable` if no matching score was found and the Pantry read did not finish with EOSE
 */
export async function fetchStoredNourishScore(opts: {
	recipePubkey: string;
	recipeDTag: string;
	contentHash: string;
	servicePubkey: string;
	promptVersion?: string;
	relays?: readonly string[];
	timeoutMs?: number;
}): Promise<StoredScoreReadResult> {
	const relays = opts.relays ?? STORED_SCORE_RELAYS;
	const targetPromptVersion = opts.promptVersion ?? NOURISH_PROMPT_VERSION;
	const expectedDTag = buildNourishDTag(opts.recipePubkey, opts.recipeDTag);
	const servicePubkey = opts.servicePubkey.toLowerCase();
	const timeoutMs = opts.timeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS;

	const filter = {
		kinds: [30078],
		authors: [servicePubkey],
		'#d': [expectedDTag],
		limit: 5
	};

	const abortController = new AbortController();
	const queryEntries = relays.map((url) => ({
		url,
		promise: querySingleRelay(url, filter, timeoutMs, abortController.signal)
	}));

	const finishAll = async (): Promise<StoredScoreReadResult> => {
		const results = await Promise.all(queryEntries.map((entry) => entry.promise));
		const allScores: StoredNourishScore[] = [];
		for (const res of results) {
			allScores.push(
				...collectVerifiedStoredScores(res.events, servicePubkey, expectedDTag, targetPromptVersion)
			);
		}

		const bestMatch = pickMatchingStoredScore(allScores, opts.contentHash);
		if (bestMatch) {
			return { status: 'hit', score: bestMatch };
		}

		const pantryResult = results.find((r) => r.url === PANTRY_RELAY);
		const authoritativeReadOk = pantryResult ? pantryResult.ok : results.some((r) => r.ok);
		if (!authoritativeReadOk) {
			return { status: 'unavailable', scores: allScores };
		}

		return { status: 'miss', scores: allScores };
	};

	const pantryEntry = queryEntries.find((entry) => entry.url === PANTRY_RELAY);
	if (!pantryEntry) {
		return finishAll();
	}

	return new Promise<StoredScoreReadResult>((resolve) => {
		let settled = false;
		const finish = (result: StoredScoreReadResult) => {
			if (settled) return;
			settled = true;
			resolve(result);
		};

		pantryEntry.promise.then((pantryRes) => {
			if (settled) return;
			const pantryScores = collectVerifiedStoredScores(
				pantryRes.events,
				servicePubkey,
				expectedDTag,
				targetPromptVersion
			);
			const pantryMatch = pickMatchingStoredScore(pantryScores, opts.contentHash);
			if (pantryMatch) {
				abortController.abort();
				finish({ status: 'hit', score: pantryMatch });
			}
		});

		finishAll().then(finish);
	});
}
