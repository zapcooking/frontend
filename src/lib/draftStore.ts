/**
 * Recipe Draft Store
 *
 * Manages saving and loading recipe drafts with support for:
 * - Local storage (offline-first)
 * - NIP-37 remote sync (encrypted drafts on relays)
 * - Automatic background sync with debouncing
 * - Migration of local drafts to remote
 *
 * Only the signed-in account's drafts are ever loaded, changed or synced here
 * (see draftStorage.ts).
 */

import { browser } from '$app/environment';
import { writable, derived, get, type Readable } from 'svelte/store';
import {
  fetchRemoteDraftSet,
  publishDraftDebounced,
  publishDraft,
  deleteDraftRemote,
  isDraftSyncAvailable,
  resumeDraftUploads,
  cancelPendingPublish,
  type RemoteDraft
} from '$lib/nip37DraftService';
import { hasRecipeDraftContent, isConvertedNote, isOwnDraftId } from '$lib/draftContent';
import { draftKey, loadDraftList, saveDraftList, RECIPE_DRAFTS, RELAYS_KEEP_MS } from '$lib/draftStorage';
import { draftOwner, onDraftOwnerChange } from '$lib/draftOwner';
import { recipeAddress } from '$lib/recipeAddress';
import type { RecipeBasis } from '$lib/recipeBasis';
import type { OtherSection } from '$lib/parser';
import { uploadDate, uploadDates } from '$lib/draftUploads';
import { deleteFromRelays, withoutDeleted } from '$lib/draftDeletions';

// ═══════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════

export interface RecipeDraft {
  id: string;
  title: string;
  images: string[];
  /** Per-image alt text keyed by URL (NIP-92 imeta) */
  imageAlts?: Record<string, string>;
  tags: { title: string; emoji?: string }[];
  summary: string;
  chefsnotes: string;
  preptime: string;
  cooktime: string;
  servings: string;
  ingredients: string[];
  directions: string[];
  additionalMarkdown: string;
  /** Parts of the edited recipe that the form has no field for. The cook can't see or change them here. */
  otherSections?: OtherSection[];
  sourceUrl?: string;
  /** When the edited recipe first came out, in Unix seconds. The form doesn't show it. */
  publishedAt?: number;
  /** Not uploaded until the cook saves it. See StoredDraft. */
  localOnly?: boolean;
  /**
   * Where it's published, as `30023:pubkey:d`: the recipe being edited, or one chosen
   * when the draft is first saved, so every copy of it has the same. Drafts saved
   * before this was have none. See recipeAddress().
   */
  address?: string;
  /** The version it started from, and what was sent from it. Older drafts have none. */
  basis?: RecipeBasis;
  createdAt: number;
  updatedAt: number;
}

export interface DraftWithSyncState extends RecipeDraft {
  syncStatus: 'local' | 'syncing' | 'synced' | 'error';
  lastSyncedAt?: number;
  syncError?: string;
}

export interface DraftStoreState {
  drafts: DraftWithSyncState[];
  isLoading: boolean;
  isSyncing: boolean;
  lastSyncAt: number | null;
  syncError: string | null;
  syncAvailable: boolean;
}

// ═══════════════════════════════════════════════════════════════
// CONSTANTS
// ═══════════════════════════════════════════════════════════════

const SYNC_STATE_KEY = 'zapcooking_draft_sync_state';
const MIGRATION_KEY = 'zapcooking_drafts_migrated_to_nip37';

// Auto-sync interval (5 minutes)
const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000;

// Shown after "Sync failed: "
const RELAYS_NOT_READ = "your relays didn't answer";

// ═══════════════════════════════════════════════════════════════
// STATE
// ═══════════════════════════════════════════════════════════════

// Internal state store
const stateStore = writable<DraftStoreState>({
  drafts: [],
  isLoading: false,
  isSyncing: false,
  lastSyncAt: null,
  syncError: null,
  syncAvailable: false
});

// The account whose drafts are in `stateStore`; null until they're first needed.
let loadedFor: string | null = null;

// Drafts this account has on relays, as of the last sync, and their dates there.
let onRelays: ReadonlyMap<string, number> = new Map();
// Whether relays have said which those are, since this account's drafts were loaded.
let relaysRead = false;

// Auto-sync timer
let autoSyncTimer: ReturnType<typeof setInterval> | null = null;

// ═══════════════════════════════════════════════════════════════
// DERIVED STORES (for backward compatibility)
// ═══════════════════════════════════════════════════════════════

// Backward compatible drafts store (just the drafts array)
export const draftsStore: Readable<RecipeDraft[]> = derived(stateStore, ($state) =>
  $state.drafts.filter((d) => !isConvertedNote(d))
);

/** Notes an earlier build saved as recipes. Kept apart until their writer
 *  chooses what to do with them: see convertedNotes.ts. */
export const convertedNotesStore: Readable<RecipeDraft[]> = derived(stateStore, ($state) =>
  $state.drafts.filter(isConvertedNote)
);

// Sync state store
export const draftSyncState: Readable<{
  isSyncing: boolean;
  lastSyncAt: number | null;
  syncError: string | null;
  syncAvailable: boolean;
}> = derived(stateStore, ($state) => ({
  isSyncing: $state.isSyncing,
  lastSyncAt: $state.lastSyncAt,
  syncError: $state.syncError,
  syncAvailable: $state.syncAvailable
}));

// ═══════════════════════════════════════════════════════════════
// LOCAL STORAGE OPERATIONS
// ═══════════════════════════════════════════════════════════════

/**
 * Load drafts from localStorage
 */
function loadLocalDrafts(): DraftWithSyncState[] {
  return loadDraftList<RecipeDraft>(RECIPE_DRAFTS, get(draftOwner)).map((d) => ({
    ...d,
    syncStatus: 'local' as const
  }));
}

/**
 * Save drafts to localStorage
 */
function saveLocalDrafts(drafts: DraftWithSyncState[]): boolean {
  // Strip sync state before saving to localStorage
  const cleanDrafts = drafts.map((d) => {
    const { syncStatus, lastSyncedAt, syncError, ...draft } = d;
    return draft;
  });
  return saveDraftList(RECIPE_DRAFTS, get(draftOwner), cleanDrafts);
}

/**
 * Load sync state from localStorage
 */
function loadSyncState(): { lastSyncAt: number | null } {
  if (!browser) return { lastSyncAt: null };

  try {
    const stored = localStorage.getItem(draftKey(SYNC_STATE_KEY, get(draftOwner)));
    if (stored) {
      return JSON.parse(stored);
    }
  } catch (error) {
    console.error('[DraftStore] Error loading sync state:', error);
  }

  return { lastSyncAt: null };
}

/**
 * Save sync state to localStorage
 */
function saveSyncState(state: { lastSyncAt: number | null }): void {
  if (!browser) return;

  try {
    localStorage.setItem(draftKey(SYNC_STATE_KEY, get(draftOwner)), JSON.stringify(state));
  } catch (error) {
    console.error('[DraftStore] Error saving sync state:', error);
  }
}

// ═══════════════════════════════════════════════════════════════
// MERGE LOGIC
// ═══════════════════════════════════════════════════════════════

/**
 * Merge local and remote drafts
 * - Keeps the newest version of each draft
 * - Remote drafts are marked as synced
 * - Local-only drafts are marked for sync
 */
export function mergeDrafts(
  localDrafts: DraftWithSyncState[],
  remoteDrafts: RemoteDraft[]
): DraftWithSyncState[] {
  const merged = new Map<string, DraftWithSyncState>();

  // Add remote drafts first (they're authoritative if synced)
  for (const remote of remoteDrafts) {
    merged.set(remote.id, normalizeRemoteDraft(remote));
  }

  // Merge local drafts
  for (const local of localDrafts) {
    const existing = merged.get(local.id);

    if (!existing) {
      // New local-only draft
      merged.set(local.id, {
        ...local,
        syncStatus: 'local'
      });
    } else if (Math.floor(local.updatedAt / 1000) === Math.floor(existing.updatedAt / 1000)) {
      // The same save: a relay's copy is dated in whole seconds. Compared to the
      // millisecond it always looked older, and was uploaded again by every sync.
      merged.set(local.id, {
        ...existing,
        ...local,
        address: local.address ?? existing.address,
        basis: local.basis ?? existing.basis,
        otherSections: local.otherSections ?? existing.otherSections,
        localOnly: undefined,
        syncStatus: 'synced',
        lastSyncedAt: existing.lastSyncedAt
      });
    } else if (local.updatedAt > existing.updatedAt) {
      // Local is newer - needs sync
      merged.set(local.id, {
        ...local,
        // A copy from before drafts had these, or from another app, must not lose them.
        address: local.address ?? existing.address,
        basis: local.basis ?? existing.basis,
        otherSections: local.otherSections ?? existing.otherSections,
        syncStatus: 'local',
        lastSyncedAt: existing.lastSyncedAt
      });
    } else {
      // Keep the remote version (it's newer or same)
      merged.set(local.id, {
        ...existing,
        address: existing.address ?? local.address,
        basis: existing.basis ?? local.basis,
        otherSections: existing.otherSections ?? local.otherSections
      });
    }
  }

  // Sort by most recently updated
  return [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

function normalizeRemoteDraft(remote: RemoteDraft): DraftWithSyncState {
  const draft = remote.draft as Partial<RecipeDraft>;
  const now = Date.now();
  return {
    id: remote.id,
    title: draft.title ?? '',
    images: draft.images ?? [],
    tags: draft.tags ?? [],
    summary: draft.summary ?? '',
    chefsnotes: draft.chefsnotes ?? '',
    preptime: draft.preptime ?? '',
    cooktime: draft.cooktime ?? '',
    servings: draft.servings ?? '',
    ingredients: draft.ingredients ?? [],
    directions: draft.directions ?? [],
    additionalMarkdown: draft.additionalMarkdown ?? '',
    otherSections: draft.otherSections,
    sourceUrl: draft.sourceUrl,
    address: draft.address,
    basis: draft.basis,
    publishedAt: draft.publishedAt,
    createdAt: draft.createdAt ?? remote.createdAt ?? now,
    updatedAt: draft.updatedAt ?? remote.createdAt ?? now,
    syncStatus: 'synced',
    lastSyncedAt: remote.createdAt
  };
}

// ═══════════════════════════════════════════════════════════════
// EMPTY-DRAFT SWEEP
// ═══════════════════════════════════════════════════════════════

/**
 * Split drafts into the ones worth keeping and the content-less ones.
 * Empty drafts were created by an earlier build that persisted (and
 * synced) before the user typed anything; they carry nothing worth
 * restoring, so every load and sync sweeps them.
 */
function partitionEmptyDrafts<T extends RecipeDraft>(drafts: T[]): { kept: T[]; empties: T[] } {
  const kept: T[] = [];
  const empties: T[] = [];
  for (const draft of drafts) {
    (hasRecipeDraftContent(draft) ? kept : empties).push(draft);
  }
  return { kept, empties };
}

/**
 * Remove content-less drafts from a list, cancelling any queued publish
 * and tombstoning the ones that exist on relays. Returns the survivors.
 */
function sweepEmptyDrafts(
  drafts: DraftWithSyncState[],
  remote: ReadonlyMap<string, number> = new Map()
): DraftWithSyncState[] {
  const { kept, empties } = partitionEmptyDrafts(drafts);
  if (empties.length === 0) return drafts;

  for (const draft of empties) {
    cancelPendingPublish(draft.id);
    const remoteAt = remote.get(draft.id);
    if (remoteAt !== undefined) {
      deleteDraftRemote(draft.id, 'recipe', get(draftOwner), remoteAt).catch((e) => {
        console.error(`[DraftStore] Failed to remove empty draft ${draft.id} from remote:`, e);
      });
    }
  }
  console.log(`[DraftStore] Swept ${empties.length} empty draft(s)`);
  return kept;
}

// ═══════════════════════════════════════════════════════════════
// INITIALIZATION
// ═══════════════════════════════════════════════════════════════

/**
 * Initialize the draft store
 * Loads local drafts and starts sync if available
 */
export function initializeDraftStore(): void {
  if (!browser) return;

  loadedFor = get(draftOwner);
  onRelays = new Map();
  relaysRead = false;
  const rawLocalDrafts = loadLocalDrafts();
  const localDrafts = sweepEmptyDrafts(rawLocalDrafts);
  if (localDrafts.length !== rawLocalDrafts.length) {
    saveLocalDrafts(localDrafts);
  }
  const syncState = loadSyncState();
  const syncAvailable = isDraftSyncAvailable();

  stateStore.set({
    drafts: localDrafts,
    isLoading: false,
    isSyncing: false,
    lastSyncAt: syncState.lastSyncAt,
    syncError: null,
    syncAvailable
  });

  // Start auto-sync if available
  if (syncAvailable) {
    startAutoSync();
    // Do initial sync in background
    syncDrafts().catch(console.error);
  }
}

/**
 * Have the signed-in account's drafts loaded. A page that only saves one
 * doesn't initialize the store, and would otherwise save over the others.
 */
function ensureLoaded(): void {
  if (!browser || loadedFor === get(draftOwner)) return;
  loadedFor = get(draftOwner);
  onRelays = new Map();
  relaysRead = false;
  stateStore.set({
    drafts: loadLocalDrafts(),
    isLoading: false,
    isSyncing: false,
    lastSyncAt: loadSyncState().lastSyncAt,
    syncError: null,
    syncAvailable: isDraftSyncAvailable()
  });
}

// Another account: its own drafts, and its own sync.
onDraftOwnerChange(() => {
  if (loadedFor === null) return;
  const wasSyncing = autoSyncTimer !== null;
  stopAutoSync();
  ensureLoaded();
  if (wasSyncing) updateSyncAvailability();
});

/**
 * Update sync availability (call when auth state changes)
 */
export function updateSyncAvailability(): void {
  const syncAvailable = isDraftSyncAvailable();

  stateStore.update((s) => ({
    ...s,
    syncAvailable
  }));

  if (syncAvailable && !autoSyncTimer) {
    startAutoSync();
    syncDrafts().catch(console.error);
  } else if (!syncAvailable && autoSyncTimer) {
    stopAutoSync();
  }
}

// ═══════════════════════════════════════════════════════════════
// SYNC OPERATIONS
// ═══════════════════════════════════════════════════════════════

let syncing: { owner: string; done: Promise<boolean> } | null = null;

/**
 * Sync drafts with remote relays. Asked for while one is running, it is that one.
 * Says whether the relays were read.
 */
export function syncDrafts(): Promise<boolean> {
  const owner = get(draftOwner);
  if (syncing?.owner === owner && get(stateStore).isSyncing) return syncing.done;
  const done = runSync().finally(() => {
    if (syncing?.done === done) syncing = null;
  });
  syncing = { owner, done };
  return done;
}

async function runSync(): Promise<boolean> {
  if (!browser) return false;

  ensureLoaded();
  const owner = get(draftOwner);
  // Asked now: the store may have loaded before the sign-in was restored.
  const syncAvailable = isDraftSyncAvailable();
  const state = get(stateStore);
  if (state.syncAvailable !== syncAvailable) stateStore.update((s) => ({ ...s, syncAvailable }));
  if (!syncAvailable || state.isSyncing) return false;

  stateStore.update((s) => ({
    ...s,
    isSyncing: true,
    syncError: null
  }));

  try {
    // Fetch remote drafts. Relays hold recipe AND article drafts under the
    // same kind; only recipe drafts belong in this store.
    const { drafts: fetched, foreignIds, complete } = await fetchRemoteDraftSet();
    // Someone else is signed in by now: these aren't theirs.
    if (get(draftOwner) !== owner) return false;
    // Not known what the relays have: nothing here counts as missing there.
    if (!complete) throw new Error(RELAYS_NOT_READ);
    const allRemote = withoutDeleted(fetched, owner);
    const remoteDrafts = allRemote.filter((d) => d.draftType === 'recipe');
    onRelays = new Map(remoteDrafts.map((d) => [d.id, d.createdAt]));
    relaysRead = true;

    // Local copies of remote *article* drafts are leftovers from when this
    // store merged every draft type. They must never be published back as
    // recipes (same d-tag would replace the article on the relay), so drop
    // them here instead of treating them as local-only.
    const articleIds = new Set(allRemote.filter((d) => d.draftType === 'article').map((d) => d.id));
    // Likewise local copies of OTHER APPS' drafts (Sidecar's notes, under the
    // same kind): an earlier build read them as untitled recipes. Republished
    // as a recipe under the same d-tag, the copy would replace that app's
    // draft on the relays, so it is dropped, and never tombstoned either.
    const notOurs = new Set(foreignIds);
    const localDrafts = loadLocalDrafts().filter((d) => !articleIds.has(d.id) && !notOurs.has(d.id));

    // Merge, then sweep anything content-less on either side
    const merged = sweepEmptyDrafts(mergeDrafts(localDrafts, remoteDrafts), onRelays);

    // Save merged drafts locally
    saveLocalDrafts(merged);

    stateStore.update((s) => ({ ...s, drafts: merged }));

    // Publish any local-only drafts to remote. Skip local copies the relays
    // did not return whose id this app did not create (foreign app drafts).
    const waiting = merged
      .filter(({ id }) => canTouchRemote(id))
      .flatMap(({ id }) => toUpload(id) ?? []);
    const dateFor = await uploadDates(owner, waiting, onRelays);
    if (get(draftOwner) !== owner) return false;
    for (const { id } of waiting) {
      const draft = toUpload(id);
      const changedAt = draft && dateFor(draft);
      if (!draft || !changedAt) continue;
      const success = await publishDraft(draft, owner, changedAt).catch(() => false);
      if (get(draftOwner) !== owner) return false;
      markSynced(draft, success);
    }

    const now = Date.now();
    saveSyncState({ lastSyncAt: now });

    stateStore.update((s) => ({
      ...s,
      isSyncing: false,
      lastSyncAt: now,
      syncError: null
    }));

    console.log(`[DraftStore] Sync complete: ${merged.length} drafts`);
    return true;
  } catch (error) {
    if (get(draftOwner) !== owner) return false;
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('[DraftStore] Sync failed:', error);

    stateStore.update((s) => ({
      ...s,
      isSyncing: false,
      syncError: errorMessage
    }));
    return false;
  }
}

/** The draft as it is now, if it's still here and waiting to be uploaded. */
function toUpload(id: string): DraftWithSyncState | undefined {
  const draft = get(stateStore).drafts.find((d) => d.id === id);
  if (draft?.syncStatus !== 'local' || draft.localOnly) return undefined;
  // Uploading it as a recipe is what went wrong with it.
  if (isConvertedNote(draft)) return undefined;
  // Relays let go of it at its age: it goes there again once it's edited or saved.
  if (!onRelays.has(id) && draft.updatedAt < Date.now() - RELAYS_KEEP_MS) return undefined;
  return draft;
}

/** Note how an upload of `sent` went, unless the cook has changed it since. */
function markSynced(sent: RecipeDraft, success: boolean): void {
  stateStore.update((s) => ({
    ...s,
    drafts: s.drafts.map((d) =>
      d.id !== sent.id || d.updatedAt !== sent.updatedAt
        ? d
        : {
            ...d,
            syncStatus: success ? ('synced' as const) : ('error' as const),
            lastSyncedAt: success ? Date.now() : d.lastSyncedAt,
            syncError: success ? undefined : 'Failed to sync to relays'
          }
    )
  }));
}

/** Where a draft is, next to its copy on relays. 'stale': they have an older one.
 *  'unknown': they haven't been read yet. */
export type DraftRelayState = 'synced' | 'stale' | 'sending' | 'device' | 'unknown';

export function draftRelayState(id: string): DraftRelayState {
  const draft = get(stateStore).drafts.find((d) => d.id === id);
  if (!draft) return 'device';
  if (draft.syncStatus === 'synced') return 'synced';
  if (draft.lastSyncedAt !== undefined) return 'stale';
  if (draft.syncStatus === 'syncing') return 'sending';
  return relaysRead || draft.localOnly ? 'device' : 'unknown';
}

/** Is there something of this draft that relays don't have, and may it go there?
 *  Whether the signer can encrypt it is asked when it is sent: one can connect late. */
export function canSaveDraftToRelays(id: string): boolean {
  const { drafts, isSyncing } = get(stateStore);
  const draft = drafts.find((d) => d.id === id);
  if (!draft || isConvertedNote(draft) || !canTouchRemote(id)) return false;
  const state = draftRelayState(id);
  // Relays are being read: they may turn out to have it.
  return state !== 'synced' && !(state === 'unknown' && isSyncing);
}

/** Save this one draft to relays, now. Nothing is published. Says whether they have it. */
export async function saveDraftToRelays(id: string): Promise<boolean> {
  ensureLoaded();
  const owner = get(draftOwner);
  const here = () => get(stateStore).drafts.find((d) => d.id === id);
  const saved = () => get(draftOwner) === owner && draftRelayState(id) === 'synced';
  if (!isDraftSyncAvailable()) return false;
  resumeDraftUploads();
  // A sync under way may be about to send it.
  if (syncing?.owner === owner) await syncing.done;
  if (saved()) return true;

  const draft = here();
  if (get(draftOwner) !== owner || !draft || !canSaveDraftToRelays(id)) return false;
  const date = await uploadDate(owner, draft);
  if (get(draftOwner) !== owner || !date) return false;
  if (saved()) return true;
  const before = here();
  if (!before) return false;
  if (date.later !== undefined) {
    // From another device, or an earlier save sent late: a sync tells, and merges it.
    await syncDrafts();
    const merged = here();
    if (get(draftOwner) !== owner || !merged) return false;
    if (!sameRecipe(merged, before)) return keepAsOwnDraft(before);
    if (saved()) return true;
    // Not sent, unless that copy was read and holds an older save.
    if ((onRelays.get(id) ?? 0) < date.later) return false;
  }
  // As it is now: it can have been changed or deleted meanwhile, in another tab too.
  const stored = loadLocalDrafts();
  const [mine, theirs] = [here(), stored.find((d) => d.id === id)];
  if (!mine || !theirs) return false;
  const latest = theirs.updatedAt > mine.updatedAt ? theirs : mine;
  cancelPendingPublish(id);
  const sent: DraftWithSyncState = { ...latest, localOnly: undefined, syncStatus: 'syncing' };
  // Only this one is written: another tab may have saved others since.
  if (theirs.localOnly) saveLocalDrafts(stored.map((d) => (d.id === id ? sent : d)));
  stateStore.update((s) => ({ ...s, drafts: s.drafts.map((d) => (d.id === id ? sent : d)) }));
  const success = await publishDraft(sent, owner, Math.max(date.at, sent.updatedAt)).catch(() => false);
  if (get(draftOwner) === owner) markSynced(sent, success);
  return success;
}

type RecipeText = Omit<RecipeDraft, 'id' | 'createdAt' | 'updatedAt'>;
const recipeText = (d: RecipeText) =>
  JSON.stringify([
    d.title, d.images, d.tags.map((t) => t.title), d.summary, d.chefsnotes, d.preptime, d.cooktime, d.servings,
    d.ingredients.filter((i) => i.trim()), d.directions.filter((i) => i.trim()), d.additionalMarkdown
  ]);
const sameRecipe = (a: RecipeText, b: RecipeText) => recipeText(a) === recipeText(b);
/** The same, with what isn't text: saving it would change nothing. */
const unchanged = (a: RecipeText, b: RecipeText) => {
  const rest = (d: RecipeText) =>
    JSON.stringify([d.imageAlts ?? {}, d.sourceUrl || '', d.otherSections ?? null]);
  return sameRecipe(a, b) && rest(a) === rest(b);
};

/** Another device's version took this one's place. This text stays, as a draft of its own, and is sent. */
async function keepAsOwnDraft(draft: DraftWithSyncState): Promise<boolean> {
  await Promise.resolve(); // a composer it is open in may do so itself
  const own = get(stateStore).drafts.find((d) => sameRecipe(d, draft));
  const { title, images, imageAlts, tags, summary, chefsnotes, preptime, cooktime, servings } = draft;
  const { ingredients, directions, additionalMarkdown, otherSections, sourceUrl } = draft;
  const text: RecipeText = {
    title, images, imageAlts, tags, summary, chefsnotes, preptime, cooktime, servings,
    ingredients, directions, additionalMarkdown, otherSections, sourceUrl
  };
  return (await saveDraft(text, own?.id, true).syncPromise) ?? false;
}

/**
 * Start auto-sync timer
 */
function startAutoSync(): void {
  if (autoSyncTimer) return;

  autoSyncTimer = setInterval(() => {
    if (isDraftSyncAvailable()) {
      syncDrafts().catch(console.error);
    }
  }, AUTO_SYNC_INTERVAL_MS);
}

/**
 * Stop auto-sync timer
 */
function stopAutoSync(): void {
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
    autoSyncTimer = null;
  }
}

// ═══════════════════════════════════════════════════════════════
// DRAFT OPERATIONS
// ═══════════════════════════════════════════════════════════════

/**
 * Load all drafts (returns current state)
 */
export function loadDrafts(): RecipeDraft[] {
  if (!browser) return [];

  ensureLoaded();
  return get(stateStore).drafts;
}

/**
 * Generate a unique ID for a draft
 */
/** True when this app owns `id` for relay writes and deletes: either we
 *  generated the id or the relays confirmed it is a recipe draft. Stale local
 *  copies of another app's draft (e.g. a Sidecar note) must never be written
 *  over or tombstoned on relays under the same d-tag. */
function canTouchRemote(id: string): boolean {
  return isOwnDraftId(id) || onRelays.has(id);
}

function generateDraftId(): string {
  return `draft_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

export type SaveDraftResult =
  | {
      draftId: string;
      draft: DraftWithSyncState;
      /** False when the browser's storage is full or blocked: it's only on this page, and maybe on relays. */
      stored: boolean;
      syncPromise?: Promise<boolean>;
      deletedId?: undefined;
    }
  /**
   * Nothing is stored: the draft is content-less. `deletedId` is set when
   * an existing draft was emptied and has therefore been deleted (locally
   * and, when sync is on, tombstoned on relays).
   */
  | { draftId: null; draft: null; stored?: undefined; syncPromise?: undefined; deletedId?: string };

/**
 * Save a new draft or update an existing one.
 * Returns `draftId: null` when the draft has no content: a new draft is
 * not created, and an existing one is deleted rather than kept empty, so
 * a stale contentful copy on a relay cannot resurrect it later.
 * @param draft - The draft data to save
 * @param existingId - Optional ID of existing draft to update
 * @param syncImmediately - If true, syncs to relays immediately instead of debouncing
 * @returns Object with draftId, saved draft, and optional syncPromise
 */
export function saveDraft(
  draft: Omit<RecipeDraft, 'id' | 'createdAt' | 'updatedAt'>,
  existingId?: string,
  syncImmediately: boolean = false
): SaveDraftResult {
  ensureLoaded();
  const owner = get(draftOwner);
  // Asked now: the store may have loaded before the sign-in was restored.
  const syncAvailable = isDraftSyncAvailable();
  let drafts = [...get(stateStore).drafts];
  const now = Date.now();

  const hasContent = hasRecipeDraftContent(draft);
  const existingIndex = existingId ? drafts.findIndex((d) => d.id === existingId) : -1;

  // No title, no body, no attachment, and nothing already on disk: there is
  // nothing to save. Don't allocate an id, don't touch storage, don't sync.
  if (!hasContent && existingIndex === -1) {
    return { draftId: null, draft: null };
  }

  // The user emptied an existing draft. Keeping an empty record locally
  // while the relay still holds the old content would let the next sync
  // (or a load-time sweep followed by a fetch) bring the old content back,
  // so delete it outright: local removal plus a relay tombstone.
  if (!hasContent) {
    deleteDraft(existingId!);
    return { draftId: null, draft: null, deletedId: existingId };
  }

  let draftId: string;
  let savedDraft: DraftWithSyncState;

  if (existingId) {
    // Update existing draft
    const index = drafts.findIndex((d) => d.id === existingId);
    if (index !== -1) {
      draftId = existingId;
      const canSync = syncAvailable && canTouchRemote(draftId);
      savedDraft = {
        ...drafts[index],
        ...draft,
        localOnly: undefined,
        // Saved as it was: still the same draft to a queued recipe, which goes by this time.
        updatedAt: unchanged(drafts[index], { ...drafts[index], ...draft }) ? drafts[index].updatedAt : now,
        syncStatus: canSync ? 'syncing' : 'local'
      };
      drafts[index] = savedDraft;
    } else {
      // ID not found, create new
      draftId = generateDraftId();
      savedDraft = {
        ...draft,
        id: draftId,
        createdAt: now,
        updatedAt: now,
        syncStatus: syncAvailable ? 'syncing' : 'local'
      };
      drafts.unshift(savedDraft);
    }
  } else {
    // Create new draft
    draftId = generateDraftId();
    savedDraft = {
      ...draft,
      id: draftId,
      createdAt: now,
      updatedAt: now,
      syncStatus: syncAvailable ? 'syncing' : 'local'
    };
    drafts.unshift(savedDraft);
  }

  // The stored address wins: another tab may have set it after this one loaded the draft.
  if (owner) {
    const stored = loadLocalDrafts().find((d) => d.id === draftId)?.address;
    savedDraft.address = recipeAddress(
      stored ?? draft.address,
      owner,
      draft.title,
      draftId
    ).address;
  }

  // Sort by most recently updated
  drafts.sort((a, b) => b.updatedAt - a.updatedAt);

  // Save locally and check for errors
  const saveSuccess = saveLocalDrafts(drafts);
  if (!saveSuccess) {
    console.error('[DraftStore] Failed to save draft to localStorage');
    // Still update the store so the draft appears in memory, even if not persisted
  }

  // Update store
  stateStore.update((s) => ({
    ...s,
    drafts
  }));

  // Handle remote sync (never overwrite a foreign d-tag we don't own)
  let syncPromise: Promise<boolean> | undefined;

  if (syncAvailable && canTouchRemote(draftId)) {
    if (syncImmediately) {
      // Sync immediately and return promise
      resumeDraftUploads();
      // One waiting to go would only send older text, and ask the signer again.
      cancelPendingPublish(draftId);
      syncPromise = publishDraft(savedDraft, owner).then((success) => {
        if (get(draftOwner) === owner) markSynced(savedDraft, success);
        return success;
      });
    } else {
      // Queue for debounced sync
      publishDraftDebounced(savedDraft, owner, (success) => {
        if (get(draftOwner) === owner) markSynced(savedDraft, success);
      });
    }
  }

  return { draftId, draft: savedDraft, stored: saveSuccess, syncPromise };
}

/**
 * Get a draft by ID
 */
export function getDraft(id: string): RecipeDraft | undefined {
  ensureLoaded();
  const state = get(stateStore);
  return state.drafts.find((d) => d.id === id);
}

/**
 * Get a draft with sync state by ID
 */
export function getDraftWithSyncState(id: string): DraftWithSyncState | undefined {
  ensureLoaded();
  const state = get(stateStore);
  return state.drafts.find((d) => d.id === id);
}

/**
 * Delete a draft by ID
 */
export function deleteDraft(id: string): boolean {
  const deleted = dropLocalDraft(id);
  if (!deleted) return false;

  // Delete from remote (fire and forget)
  void forget(deleted);

  return true;
}

/** As deleteDraft, done once relays were asked: for deleting many, one signature at a time. */
export async function deleteDraftAndWait(id: string): Promise<void> {
  const deleted = dropLocalDraft(id);
  if (deleted) await forget(deleted);
}

/** Take a draft out of this store only. Its relay copy stays as it is. */
export function dropLocalDraft(id: string): DraftWithSyncState | undefined {
  ensureLoaded();
  const drafts = [...get(stateStore).drafts];
  const index = drafts.findIndex((d) => d.id === id);
  if (index === -1) return undefined;
  const [dropped] = drafts.splice(index, 1);
  cancelPendingPublish(id);
  saveLocalDrafts(drafts);
  stateStore.update((s) => ({ ...s, drafts }));
  return dropped;
}

/** When the copy of this draft on relays is from, in ms, if the last sync found one. */
export function relayDraftDate(id: string): number | undefined {
  return onRelays.get(id);
}

/**
 * Delete from relays a draft that's gone from here. One that was never uploaded
 * may be someone else's, so its id only goes there if the draft is there.
 * Never tombstone an unconfirmed foreign d-tag (e.g. a Sidecar note).
 */
async function forget(draft: DraftWithSyncState): Promise<void> {
  if (!canTouchRemote(draft.id)) return;
  await deleteFromRelays(draft.id, 'recipe', {
    uploaded: !draft.localOnly,
    remoteAt: onRelays.get(draft.id)
  });
}

/**
 * A recipe that was waiting to be sent has been: delete the draft it came from,
 * unless the cook has changed it since. This can run on any page and in any tab,
 * so it goes by what's stored, not by what this tab has loaded.
 */
export function deletePublishedDraft(sent: { id: string; updatedAt: number }): void {
  ensureLoaded();
  const drafts = loadLocalDrafts();
  if (drafts.find((d) => d.id === sent.id)?.updatedAt !== sent.updatedAt) return;
  stateStore.update((s) => ({
    ...s,
    drafts: drafts.map((d) => {
      const loaded = s.drafts.find((l) => l.id === d.id);
      return loaded?.updatedAt === d.updatedAt ? loaded : d;
    }),
    syncAvailable: isDraftSyncAvailable()
  }));
  deleteDraft(sent.id);
}

/**
 * Get the count of drafts
 */
export function getDraftCount(): number {
  return get(stateStore).drafts.length;
}

/**
 * Clear all drafts (use with caution)
 */
export function clearAllDrafts(): void {
  if (!browser) return;

  ensureLoaded();
  const state = get(stateStore);

  localStorage.removeItem(draftKey(RECIPE_DRAFTS, get(draftOwner)));

  stateStore.update((s) => ({
    ...s,
    drafts: []
  }));

  // Delete all from remote (fire and forget)
  state.drafts.forEach((d) => void forget(d));
}

// ═══════════════════════════════════════════════════════════════
// MIGRATION
// ═══════════════════════════════════════════════════════════════

/**
 * Migrate existing local drafts to NIP-37
 * Should be called once when user first enables sync
 */
export async function migrateLocalDraftsToRemote(): Promise<{ migrated: number; failed: number }> {
  if (!browser) return { migrated: 0, failed: 0 };

  ensureLoaded();
  const owner = get(draftOwner);
  const state = get(stateStore);
  if (!state.syncAvailable) {
    return { migrated: 0, failed: 0 };
  }

  // Check if already migrated
  const alreadyMigrated = localStorage.getItem(draftKey(MIGRATION_KEY, owner));
  if (alreadyMigrated) {
    console.log('[DraftStore] Drafts already migrated');
    return { migrated: 0, failed: 0 };
  }

  let migrated = 0;
  let failed = 0;

  for (const { id } of state.drafts) {
    if (!canTouchRemote(id)) continue;
    const draft = toUpload(id);
    if (!draft || !hasRecipeDraftContent(draft)) continue;
    const success = await publishDraft(draft, owner, draft.updatedAt).catch(() => false);
    if (get(draftOwner) !== owner) return { migrated, failed };
    markSynced(draft, success);
    if (success) migrated++;
    else failed++;
  }

  // Mark as migrated
  if (failed === 0) {
    localStorage.setItem(draftKey(MIGRATION_KEY, owner), Date.now().toString());
  }

  console.log(`[DraftStore] Migration complete: ${migrated} migrated, ${failed} failed`);
  return { migrated, failed };
}

// ═══════════════════════════════════════════════════════════════
// UTILITIES
// ═══════════════════════════════════════════════════════════════

/**
 * Format a timestamp for display
 */
export function formatDraftDate(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins} min ago`;
  if (diffHours < 24) return `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`;
  if (diffDays < 7) return `${diffDays} day${diffDays > 1 ? 's' : ''} ago`;

  return date.toLocaleDateString();
}

/**
 * Get sync status summary
 */
export function getSyncStatusSummary(): {
  total: number;
  synced: number;
  pending: number;
  errors: number;
} {
  const state = get(stateStore);

  return {
    total: state.drafts.length,
    synced: state.drafts.filter((d) => d.syncStatus === 'synced').length,
    pending: state.drafts.filter((d) => d.syncStatus === 'local' || d.syncStatus === 'syncing')
      .length,
    errors: state.drafts.filter((d) => d.syncStatus === 'error').length
  };
}

/**
 * Force refresh from remote: the synced copies replace the ones here. Drafts
 * that aren't on relays stay, since this may be their only copy. Known foreign
 * drafts (other apps' kind 31234 notes/polls) are dropped locally.
 */
export async function forceRefreshFromRemote(): Promise<void> {
  if (!isDraftSyncAvailable()) return;

  ensureLoaded();
  const owner = get(draftOwner);
  stateStore.update((s) => ({
    ...s,
    isSyncing: true,
    syncError: null
  }));

  try {
    const { drafts: fetched, foreignIds, complete } = await fetchRemoteDraftSet();
    if (get(draftOwner) !== owner) return;
    if (!complete) throw new Error(RELAYS_NOT_READ);
    const allRemote = withoutDeleted(fetched, owner);
    const remoteDrafts = allRemote.filter((r) => r.draftType === 'recipe');
    onRelays = new Map(remoteDrafts.map((r) => [r.id, r.createdAt]));
    relaysRead = true;

    // Convert remote drafts to local format, sweeping content-less ones
    const known = new Set(allRemote.map((r) => r.id));
    const notOurs = new Set(foreignIds);
    const drafts = sweepEmptyDrafts(
      [
        ...remoteDrafts.map((r) => normalizeRemoteDraft(r)),
        ...loadLocalDrafts().filter((d) => !known.has(d.id) && !notOurs.has(d.id))
      ],
      onRelays
    );

    // Sort by most recently updated
    drafts.sort((a, b) => b.updatedAt - a.updatedAt);

    // Save locally
    saveLocalDrafts(drafts);

    const now = Date.now();
    saveSyncState({ lastSyncAt: now });

    stateStore.update((s) => ({
      ...s,
      drafts,
      isSyncing: false,
      lastSyncAt: now,
      syncError: null
    }));
  } catch (error) {
    if (get(draftOwner) !== owner) return;
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    stateStore.update((s) => ({
      ...s,
      isSyncing: false,
      syncError: errorMessage
    }));
  }
}

// ═══════════════════════════════════════════════════════════════
// CLEANUP
// ═══════════════════════════════════════════════════════════════

/**
 * Cleanup function (call on app unmount or logout)
 */
export function cleanupDraftStore(): void {
  stopAutoSync();
}
