/**
 * Saved Recipe Packs — a per-user NIP-51 bookmark set (kind 30003)
 * tracking which kind:30004 Recipe Packs the current user has saved.
 *
 * Stored as a single replaceable event with d-tag
 * `zapcooking-saved-packs`. Each saved pack appears as an `a` tag in
 * the standard `30004:<pubkey>:<dTag>` format. We keep this separate
 * from the main cookbook list (which holds kind:30023 recipes) so the
 * two concepts don't bleed into each other.
 */

import { writable, derived, get } from 'svelte/store';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { ndk, userPublickey } from '$lib/nostr';
import { addClientTagToEvent } from '$lib/nip89';
import { RECIPE_PACK_KIND } from '$lib/recipePack';
import { OwnListError, editOwnList, rememberOwnList, type OwnList } from '$lib/ownListEdit';

const LIST: OwnList = { kind: 30003, dTag: 'zapcooking-saved-packs', name: 'saved packs' };
/** The tags of a brand-new list; an existing one keeps its own. */
const NEW_LIST_TAGS = [
	['d', LIST.dTag!],
	['title', 'Saved Recipe Packs'],
	['t', 'recipe-pack'],
	['t', 'zap-cooking']
];

/** How a save or an unsave went. `message` is for the member. */
export type PackSaveResult = { ok: true } | { ok: false; message?: string };

const packsIn = (tags: string[][]) =>
	tags.filter((t) => t[0] === 'a' && typeof t[1] === 'string').map((t) => t[1]);

interface SavedPacksState {
	loaded: boolean;
	loading: boolean;
	saved: string[]; // a-tags, e.g. "30004:pubkey:dTag"
}

function packATag(packEvent: NDKEvent): string | null {
	const dTag = packEvent.tags?.find((t) => t[0] === 'd')?.[1];
	if (!dTag || !packEvent.pubkey) return null;
	return `${packEvent.kind ?? RECIPE_PACK_KIND}:${packEvent.pubkey}:${dTag}`;
}

function createSavedPacksStore() {
	const { subscribe, set, update } = writable<SavedPacksState>({
		loaded: false,
		loading: false,
		saved: []
	});

	let lastLoadedPubkey: string | null = null;
	/** What the list held when last read or saved. */
	let confirmed: string[] = [];
	/** Taps still being saved: pack → what the tap asked for. */
	let pending = new Map<string, { saved: boolean }>();

	function forget() {
		confirmed = [];
		pending = new Map();
	}

	/** The list with the taps still being saved on top. */
	function shown(): string[] {
		const kept = confirmed.filter((a) => pending.get(a)?.saved !== false);
		const added = [...pending].filter(([a, tap]) => tap.saved && !kept.includes(a));
		return [...kept, ...added.map(([a]) => a)];
	}

	async function load(force: boolean = false): Promise<void> {
		const pubkey = get(userPublickey);
		const ndkInstance = get(ndk);
		if (!pubkey || !ndkInstance) {
			forget();
			set({ loaded: true, loading: false, saved: [] });
			lastLoadedPubkey = null;
			return;
		}
		if (!force && lastLoadedPubkey === pubkey) return;

		// When the load is for a *different* pubkey than the one we last
		// hydrated, drop the previous account's saved/event before kicking
		// off the fetch. Without this the previous user's bookmark state
		// would briefly bleed into the new session — and if the fetch
		// fails, the catch path would leave it in place permanently.
		const isPubkeyChange = lastLoadedPubkey !== null && lastLoadedPubkey !== pubkey;
		if (isPubkeyChange) {
			forget();
			set({ loaded: false, loading: true, saved: [] });
		} else {
			update((s) => ({ ...s, loading: true }));
		}

		try {
			const evt = await ndkInstance.fetchEvent({
				kinds: [LIST.kind],
				authors: [pubkey],
				'#d': [LIST.dTag!]
			});
			// Re-check the active pubkey at resolution — a fast user switch
			// could have happened during the await; if so, drop this result.
			if (get(userPublickey) !== pubkey) return;

			rememberOwnList(pubkey, LIST, evt);
			confirmed = packsIn(evt?.tags ?? []);
			set({ loaded: true, loading: false, saved: shown() });
			lastLoadedPubkey = pubkey;
		} catch (err) {
			console.warn('[savedPacks] load failed', err);
			// On error after a pubkey change, the optimistic clear above
			// stays in effect — we never let the previous account's data
			// linger. For a same-pubkey reload error, keep whatever was
			// cached from the last successful load.
			update((s) => ({ ...s, loading: false, loaded: true }));
		}
	}

	/**
	 * Save or unsave one pack. The screen shows it at once; the change goes
	 * onto the list as the relays have it ($lib/ownListEdit), and the screen
	 * goes back when it wasn't saved.
	 */
	async function change(packEvent: NDKEvent, saved: boolean): Promise<PackSaveResult> {
		const aTag = packATag(packEvent);
		if (!aTag) return { ok: false };
		const pubkey = get(userPublickey);
		if (!pubkey) return { ok: false };
		await load();
		if (get(userPublickey) !== pubkey) return { ok: false };
		if (get({ subscribe }).saved.includes(aTag) === saved) return { ok: true };

		const tap = { saved };
		pending.set(aTag, tap);
		update((s) => ({ ...s, saved: shown() }));
		const finish = (tags?: string[][]) => {
			if (pending.get(aTag) === tap) pending.delete(aTag);
			// Signed in as someone else meanwhile: their list is on screen.
			if (get(userPublickey) !== pubkey) return;
			if (tags) confirmed = packsIn(tags);
			update((s) => ({ ...s, saved: shown() }));
		};
		try {
			const { list } = await editOwnList(get(ndk), pubkey, LIST, (base) => {
				const content = base?.content ?? '';
				if (!base) {
					if (!saved) return null;
					const first = { tags: [...NEW_LIST_TAGS.map((t) => [...t]), ['a', aTag]] };
					addClientTagToEvent(first as NDKEvent);
					return { ...first, content };
				}
				const isPack = (t: string[]) => t[0] === 'a' && t[1] === aTag;
				if (base.tags.some(isPack) === saved) return null;
				return {
					tags: saved ? [...base.tags, ['a', aTag]] : base.tags.filter((t) => !isPack(t)),
					content
				};
			});
			finish(list?.tags ?? []);
			return { ok: true };
		} catch (err) {
			console.error('[savedPacks] not saved', err);
			finish();
			return { ok: false, message: err instanceof OwnListError ? err.message : undefined };
		}
	}

	const save = (packEvent: NDKEvent) => change(packEvent, true);
	const unsave = (packEvent: NDKEvent) => change(packEvent, false);

	function isSaved(packEvent: NDKEvent | null | undefined): boolean {
		if (!packEvent) return false;
		const aTag = packATag(packEvent);
		if (!aTag) return false;
		return get({ subscribe }).saved.includes(aTag);
	}

	function reset() {
		forget();
		set({ loaded: false, loading: false, saved: [] });
		lastLoadedPubkey = null;
	}

	return { subscribe, load, save, unsave, isSaved, reset };
}

export const savedPacksStore = createSavedPacksStore();
export const savedPackATags = derived(savedPacksStore, ($s) => $s.saved);
export const savedPacksLoaded = derived(savedPacksStore, ($s) => $s.loaded);

// Auto-reload when the signed-in user changes — `load()` early-returns
// if the pubkey hasn't actually moved, so this is cheap.
if (typeof window !== 'undefined') {
	let lastPk = '';
	userPublickey.subscribe((pk) => {
		if (pk === lastPk) return;
		lastPk = pk;
		if (pk) {
			savedPacksStore.load();
		} else {
			savedPacksStore.reset();
		}
	});
}
