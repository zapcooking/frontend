/**
 * Article Draft Store
 * Manages article drafts in localStorage with NIP-37 sync support. Only the
 * signed-in account's drafts are ever loaded, changed or synced here (see
 * $lib/draftStorage).
 */

import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import {
	type ArticleDraft,
	type DraftStatus,
	createEmptyDraft
} from '$lib/articleEditor';
import {
	cancelPendingPublish,
	publishArticleDraftDebounced,
	publishArticleDraft,
	deleteDraftRemote,
	isDraftSyncAvailable,
	resumeDraftUploads,
	fetchRemoteDraftSet,
	findRemoteDrafts,
	type RemoteDraft
} from '$lib/nip37DraftService';
import { hasArticleDraftContent } from '$lib/draftContent';
import { ARTICLE_DRAFTS, RELAYS_KEEP_MS, loadDraftList, saveDraftList } from '$lib/draftStorage';
import { draftOwner, onDraftOwnerChange } from '$lib/draftOwner';
import { uploadDate, uploadDates } from '$lib/draftUploads';
import { deleteFromRelays, keepDraft, withoutDeleted } from '$lib/draftDeletions';

// Store for all drafts
export const drafts = writable<ArticleDraft[]>([]);

// Drafts this account has on relays, as of the last sync, and their dates there.
let onRelays: ReadonlyMap<string, number> = new Map();

// The drafts known to be on relays, and which save of each (its `updatedAt`).
export const uploadedArticles = writable<ReadonlyMap<string, number>>(new Map());

// Whether relays have said which drafts they have, since this account signed in.
export const articlesChecked = writable<boolean>(false);

// Store for the currently active draft ID
export const currentDraftId = writable<string | null>(null);

// A freshly opened draft the user hasn't typed into yet. It lives here,
// not in `drafts`, so nothing is persisted or synced until it has content.
export const pendingDraft = writable<ArticleDraft | null>(null);

// Store for draft save status
export const draftStatus = writable<DraftStatus>('saved');

// Store to control editor modal visibility
export const longformEditorOpen = writable<boolean>(false);

// Derived store for the current draft
export const currentDraft = derived(
	[drafts, currentDraftId, pendingDraft],
	([$drafts, $currentDraftId, $pendingDraft]) => {
		if (!$currentDraftId) return null;
		const stored = $drafts.find((d) => d.id === $currentDraftId);
		if (stored) return stored;
		return $pendingDraft?.id === $currentDraftId ? $pendingDraft : null;
	}
);

/**
 * Drop content-less drafts from a list. Returns the survivors and the
 * empties so callers can tombstone the ones that reached a relay.
 */
function partitionEmptyDrafts(list: ArticleDraft[]): { kept: ArticleDraft[]; empties: ArticleDraft[] } {
	const kept: ArticleDraft[] = [];
	const empties: ArticleDraft[] = [];
	for (const draft of list) {
		(hasArticleDraftContent(draft) ? kept : empties).push(draft);
	}
	return { kept, empties };
}

/**
 * Load all drafts from localStorage
 */
export function loadDrafts(): ArticleDraft[] {
	if (!browser) return [];
	
	// Sweep empties left behind by builds that persisted before content
	const { kept, empties } = partitionEmptyDrafts(
		loadDraftList<ArticleDraft>(ARTICLE_DRAFTS, get(draftOwner))
	);
	if (empties.length > 0) {
		console.log(`[ArticleDrafts] Swept ${empties.length} empty draft(s)`);
		persistDrafts(kept);
	}
	drafts.set(kept);
	return kept;
}

/**
 * Save all drafts to localStorage
 */
function persistDrafts(allDrafts: ArticleDraft[]): void {
	if (!browser) return;
	if (!saveDraftList(ARTICLE_DRAFTS, get(draftOwner), allDrafts)) draftStatus.set('error');
}

/**
 * Delete from relays a draft that's gone from here. One that was never uploaded
 * may be someone else's, so its id only goes there if the draft is there.
 */
const forget = (draft: ArticleDraft) =>
	deleteFromRelays(draft.id, 'article', {
		uploaded: !draft.localOnly,
		remoteAt: onRelays.get(draft.id)
	});

/** Relays have this save of a draft now. */
function noteUploaded({ id, updatedAt }: ArticleDraft, owner: string): void {
	if (get(draftOwner) !== owner) return;
	uploadedArticles.update((known) =>
		(known.get(id) ?? 0) >= updatedAt ? known : new Map(known).set(id, updatedAt)
	);
}

/** Where a draft is, next to its copy on relays: as draftRelayState in $lib/draftStore. */
export function articleRelayState(
	draft: ArticleDraft,
	uploaded: ReadonlyMap<string, number> = get(uploadedArticles),
	checked: boolean = get(articlesChecked)
): 'synced' | 'stale' | 'device' | 'unknown' {
	const sent = uploaded.get(draft.id);
	if (sent !== undefined) return draft.updatedAt > sent ? 'stale' : 'synced';
	return draft.localOnly || checked ? 'device' : 'unknown';
}

/** Save this one draft to relays, now. Nothing is published. Says whether they have it. */
export async function saveDraftToRelays(id: string): Promise<boolean> {
	if (!isDraftSyncAvailable()) return false;
	const owner = get(draftOwner);
	const here = () => (get(draftOwner) === owner ? get(drafts).find((d) => d.id === id) : undefined);
	resumeDraftUploads();
	const draft = here();
	if (!draft) return false;
	const date = await uploadDate(owner, draft);
	const before = here();
	if (!date || !before) return false;
	if (date.later !== undefined) {
		// From another device, or an earlier save sent late: a sync tells, and merges it.
		await syncDraftsFromRemote();
		const merged = here();
		if (!merged) return false;
		if (!sameArticle(merged, before)) return keepAsOwnDraft(before);
		// Not sent, unless that copy was read and holds an older save.
		if ((onRelays.get(id) ?? 0) < date.later) return false;
		if (articleRelayState(merged) === 'synced') return true;
	}
	// As it is now: it can have been changed or deleted meanwhile, in another tab too.
	const stored = loadDraftList<ArticleDraft>(ARTICLE_DRAFTS, owner);
	const [mine, theirs] = [here(), stored.find((d) => d.id === id)];
	if (!mine || !theirs) return false;
	const latest = theirs.updatedAt > mine.updatedAt ? theirs : mine;
	cancelPendingPublish(id);
	const sent = { ...latest, localOnly: undefined };
	// Only this one is written: another tab may have saved others since.
	if (theirs.localOnly) persistDrafts(stored.map((d) => (d.id === id ? sent : d)));
	drafts.update((all) => all.map((d) => (d.id === id ? sent : d)));
	const success = await publishArticleDraft(sent, owner, Math.max(date.at, sent.updatedAt)).catch(() => false);
	if (success) noteUploaded(sent, owner);
	return success;
}

const articleText = (d: ArticleDraft) =>
	JSON.stringify([d.title, d.subtitle, d.content, d.coverImage, d.tags || [], d.customSlug || '']);
const sameArticle = (a: ArticleDraft, b: ArticleDraft) => articleText(a) === articleText(b);

/** Another device's version took this one's place. This text stays, as a draft of its own, and is sent. */
async function keepAsOwnDraft(text: ArticleDraft): Promise<boolean> {
	await Promise.resolve(); // a composer it is open in may do so itself
	const { id, createdAt } = get(drafts).find((d) => sameArticle(d, text)) ?? createEmptyDraft();
	return (await saveDraft({ ...text, id, createdAt }, true).syncPromise) ?? false;
}

/**
 * Save or update a draft
 * Optionally sync to NIP-37 relays if available
 */
export function saveDraft(draft: ArticleDraft, syncToRelays: boolean = true): { draftId: string; syncPromise?: Promise<boolean> } {
	const hasContent = hasArticleDraftContent(draft);
	const storedDraft = get(drafts).find((d) => d.id === draft.id);

	// No title, no body, no attachment, and nothing on disk yet: keep it
	// pending. Don't persist, don't sync. The id stays stable so the editor
	// keeps working on the same draft once the user does type something.
	if (!hasContent && !storedDraft) {
		pendingDraft.update((p) => (p?.id === draft.id ? { ...draft } : p));
		draftStatus.set('saved');
		return { draftId: draft.id };
	}

	// The user emptied a stored draft. An empty local record next to a
	// contentful relay copy would be resurrected by the next merge, so drop
	// it from storage, tombstone it on relays, and return it to pending so
	// the open editor keeps working on the same id.
	if (!hasContent && storedDraft) {
		drafts.update((allDrafts) => {
			const newDrafts = allDrafts.filter((d) => d.id !== draft.id);
			persistDrafts(newDrafts);
			return newDrafts;
		});
		pendingDraft.set({ ...draft, localOnly: storedDraft.localOnly });
		void forget(storedDraft);
		draftStatus.set('saved');
		return { draftId: draft.id };
	}

	draftStatus.set('saving');
	if (!storedDraft) keepDraft(draft.id);
	const pending = get(pendingDraft);
	const before = storedDraft ?? (pending?.id === draft.id ? pending : undefined);
	
	const updatedDraft = {
		...draft,
		// An autosave isn't the author choosing to save it.
		localOnly: syncToRelays ? undefined : before?.localOnly,
		updatedAt: Date.now()
	};
	
	drafts.update((allDrafts) => {
		const existingIndex = allDrafts.findIndex((d) => d.id === draft.id);
		
		let newDrafts: ArticleDraft[];
		if (existingIndex >= 0) {
			// Update existing draft
			newDrafts = [...allDrafts];
			newDrafts[existingIndex] = updatedDraft;
		} else {
			// Add new draft
			newDrafts = [...allDrafts, updatedDraft];
		}
		
		persistDrafts(newDrafts);
		return newDrafts;
	});
	pendingDraft.update((p) => (p?.id === draft.id ? null : p));
	
	// Sync to relays if available and requested
	let syncPromise: Promise<boolean> | undefined;
	if (syncToRelays && isDraftSyncAvailable()) {
		resumeDraftUploads();
		// It goes now: one waiting to go would send older text, and ask the signer again.
		cancelPendingPublish(updatedDraft.id);
		const owner = get(draftOwner);
		syncPromise = publishArticleDraft(updatedDraft, owner);
		void syncPromise.then(
			(sent) => {
				if (sent) noteUploaded(updatedDraft, owner);
			},
			() => {}
		);
	}
	
	draftStatus.set('saved');
	
	return { draftId: updatedDraft.id, syncPromise };
}

/**
 * Delete a draft by ID
 * Also deletes from remote relays if NIP-37 sync is available
 */
export async function deleteDraft(draftId: string): Promise<void> {
	const deleted = get(drafts).find((d) => d.id === draftId);
	pendingDraft.update((p) => (p?.id === draftId ? null : p));
	drafts.update((allDrafts) => {
		const newDrafts = allDrafts.filter((d) => d.id !== draftId);
		persistDrafts(newDrafts);
		return newDrafts;
	});
	
	// Delete from remote relays if available
	if (deleted) {
		await forget(deleted);
	}
	
	// Clear current draft if it was deleted
	const $currentDraftId = get(currentDraftId);
	if ($currentDraftId === draftId) {
		currentDraftId.set(null);
	}
}

/**
 * Create a new draft and set it as current
 */
export function createNewDraft(): ArticleDraft {
	const newDraft = createEmptyDraft();
	// Not saved: an empty draft is held in memory until it has content
	pendingDraft.set(newDraft);
	currentDraftId.set(newDraft.id);
	return newDraft;
}

/**
 * Open the editor with a specific draft
 */
export function openDraft(draftId: string): void {
	currentDraftId.set(draftId);
	longformEditorOpen.set(true);
}

/**
 * Open the editor with a new draft
 */
export function openNewDraft(): void {
	createNewDraft();
	longformEditorOpen.set(true);
}

/**
 * Close the editor
 */
export function closeEditor(): void {
	longformEditorOpen.set(false);
	// Don't clear currentDraftId - keep it for potential re-opening
}

/**
 * Get draft count
 */
export function getDraftCount(): number {
	return get(drafts).length;
}

/**
 * Ask relays which of these drafts they have. Nothing is uploaded, and no draft
 * is decrypted or changed.
 */
export async function checkUploadedArticles(): Promise<void> {
	if (!browser || !isDraftSyncAvailable()) return;
	const owner = get(draftOwner);
	const found = await findRemoteDrafts(owner);
	// None at all may be a read that failed.
	if (get(draftOwner) !== owner || !found.length) return;
	const here = new Map(get(drafts).map((d) => [d.id, d.updatedAt]));
	uploadedArticles.update((known) => {
		const next = new Map(known);
		for (const { id, draftType, createdAt, expiresAt } of found) {
			const saved = here.get(id);
			if (draftType !== 'article' || saved === undefined || known.has(id)) continue;
			if (expiresAt && expiresAt <= Date.now()) continue;
			// A relay's copy is dated in whole seconds, when it was sent: after the save it holds.
			next.set(id, Math.floor(saved / 1000) * 1000 <= createdAt ? saved : createdAt);
		}
		return next;
	});
	articlesChecked.set(true);
}

/**
 * Sync drafts from remote relays
 * Merges remote drafts with local ones, keeping the newest version
 */
export async function syncDraftsFromRemote(): Promise<void> {
	if (!browser || !isDraftSyncAvailable()) return;
	
	try {
		const owner = get(draftOwner);
		const { drafts: fetched, foreignIds, complete } = await fetchRemoteDraftSet();
		// Someone else is signed in by now: these aren't theirs.
		if (get(draftOwner) !== owner) return;
		// Not known what the relays have: nothing here counts as missing there.
		if (!complete) return;
		const remoteDrafts = withoutDeleted(fetched, owner);
		
		// Filter for article drafts only
		const articleDrafts = remoteDrafts
			.filter(rd => rd.draftType === 'article')
			.map(rd => rd.draft as ArticleDraft);
		onRelays = new Map(
			remoteDrafts.filter((rd) => rd.draftType === 'article').map((rd) => [rd.id, rd.createdAt])
		);
		
		if (fetched.length || foreignIds.length) articlesChecked.set(true);
		// A relay's copy is dated in whole seconds: the same save, if it is that second.
		const seconds = (ms: number) => Math.floor(ms / 1000);
		// None at all may be a fetch that failed: what is known stays.
		if (articleDrafts.length) uploadedArticles.set(
			new Map(
				articleDrafts.map((remote) => {
					const here = get(drafts).find((d) => d.id === remote.id)?.updatedAt ?? 0;
					const same = seconds(here) === seconds(remote.updatedAt);
					return [remote.id, same ? here : remote.updatedAt];
				})
			)
		);

		// Exclude remote recipe IDs and foreign app draft IDs (notes/polls under
		// the same kind 31234) so stale cached local copies are never republished
		// over another draft type with the same d-tag.
		const notOurs = new Set(foreignIds);
		const recipeIds = new Set(
			remoteDrafts.filter((rd) => rd.draftType === 'recipe').map((rd) => rd.id)
		);
		const localDrafts = get(drafts).filter(
			(d) => !notOurs.has(d.id) && !recipeIds.has(d.id)
		);
		const mergedMap = new Map<string, ArticleDraft>();
		
		// Add remote drafts first
		for (const remote of articleDrafts) {
			mergedMap.set(remote.id, remote);
		}
		
		// Merge local drafts (keep if newer)
		for (const local of localDrafts) {
			const existing = mergedMap.get(local.id);
			if (!existing || local.updatedAt > existing.updatedAt) {
				mergedMap.set(local.id, local);
			}
		}
		
		// Sweep content-less drafts on either side; tombstone the remote ones
		const { kept, empties } = partitionEmptyDrafts(Array.from(mergedMap.values()));
		for (const empty of empties) {
			const remoteAt = onRelays.get(empty.id);
			if (remoteAt !== undefined) {
				deleteDraftRemote(empty.id, 'article', owner, remoteAt).catch((e) => {
					console.error(`[ArticleDrafts] Failed to remove empty draft ${empty.id} from remote:`, e);
				});
			}
		}
		if (empties.length > 0) {
			console.log(`[ArticleDrafts] Swept ${empties.length} empty draft(s)`);
		}
		
		// Update store
		const merged = kept.sort((a, b) => b.updatedAt - a.updatedAt);
		drafts.set(merged);
		persistDrafts(merged);
		
		// Nothing came back (no drafts, or only relays without them answered):
		// don't treat every local draft as new and republish the lot.
		if (articleDrafts.length === 0) return;
		
		// Sync any local-only or newer drafts back to remote
		const waiting = merged.filter((draft) => {
			if (draft.localOnly || notOurs.has(draft.id) || recipeIds.has(draft.id)) return false;
			const remoteAt = onRelays.get(draft.id);
			// Relays let go of it at its age: it goes there again once it's edited or saved.
			if (remoteAt === undefined && draft.updatedAt < Date.now() - RELAYS_KEEP_MS) return false;
			return remoteAt === undefined || seconds(draft.updatedAt) > seconds(remoteAt);
		});
		const dateFor = await uploadDates(owner, waiting, onRelays);
		if (get(draftOwner) !== owner) return;
		for (const { id } of waiting) {
			// As it is now: it can have been changed or deleted meanwhile.
			const draft = get(drafts).find((d) => d.id === id);
			const changedAt = draft && dateFor(draft);
			if (!draft || !changedAt) continue;
			publishArticleDraftDebounced(draft, owner, changedAt, (sent) => {
				if (sent) noteUploaded(draft, owner);
			});
		}
	} catch (error) {
		console.error('[ArticleDrafts] Error syncing from remote:', error);
	}
}

// Another account: its own drafts. Someone who has just signed in keeps the
// article they were writing open.
onDraftOwnerChange((from) => {
	onRelays = new Map();
	uploadedArticles.set(new Map());
	articlesChecked.set(false);
	if (from) {
		longformEditorOpen.set(false);
		currentDraftId.set(null);
		pendingDraft.set(null);
		draftStatus.set('saved');
	}
	loadDrafts();
});

// Initialize drafts on module load (browser only)
if (browser) {
	loadDrafts();
	// Sync from remote in background if available
	if (isDraftSyncAvailable()) {
		syncDraftsFromRemote().catch(console.error);
	}
}
