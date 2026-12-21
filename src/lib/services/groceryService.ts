/**
 * Grocery List Service
 * 
 * Handles encrypted grocery list storage using NIP-78 (kind 30078) and NIP-44 encryption.
 * Lists are self-encrypted to the user's own pubkey for privacy.
 * 
 * Event Structure:
 * - kind: 30078 (NIP-78 Application-specific Data)
 * - d tag: "grocery-{uniqueId}" (makes it addressable/replaceable)
 * - client tag: "zap.cooking" (for filtering our app's data)
 * - a tags: optional links to recipes (30023:pubkey:slug)
 * - content: NIP-44 encrypted JSON payload
 */

import { browser } from '$app/environment';
import { get } from 'svelte/store';
import { ndk, userPublickey, ndkReady } from '$lib/nostr';
import { NDKEvent, NDKRelaySet, type NDKFilter } from '@nostr-dev-kit/ndk';
import {
  encrypt,
  decrypt,
  detectEncryptionMethod,
  type DecryptOptions,
  type EncryptionMethod
} from '$lib/encryptionService';
import type { AskAgain } from '$lib/askAgain';
import { getOutboxRelays, getInboxRelays } from '$lib/relayListCache';
import { whenExtensionRestored } from '$lib/extensionRestore';
import { readOwnRecords } from '$lib/services/ownRecords';
import { readBeforeSave, tellTabs } from '$lib/services/saveTurn';
import type { SilentRelays } from '$lib/services/silentRelays';
import { readCurrent } from '$lib/services/relayRecheck';
import { CLIENT_TAG_IDENTIFIER } from '$lib/consts';
import {
  canonicalizeGroceryCategory,
  type GroceryCategory
} from '$lib/grocery/categories';
import type { GroceryItemSource } from '$lib/grocery/consolidation';
import {
  isNewerVersion,
  NO_VERSION,
  type ConfirmedDelete,
  type ListVersion
} from '$lib/grocery/deleteStopped';
import { unknownFields } from '$lib/grocery/unknownFields';

export type { GroceryCategory } from '$lib/grocery/categories';
export type { GroceryItemSource } from '$lib/grocery/consolidation';

export type GroceryItemOrigin = 'manual' | 'recipe';

export interface UnresolvedRecipeSource {
  a: string;
  title?: string;
}

// ═══════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════

/**
 * Grocery list item. Persistence is Zap-owned and retailer-agnostic.
 * A future grocery provider adapter should consume `toProviderList`
 * from `$lib/grocery/export` rather than this event payload.
 */
export interface GroceryItem {
  id: string;
  name: string;
  quantity: string;
  category: GroceryCategory;
  checked: boolean;
  recipeId?: string;  // a-tag format: "30023:pubkey:slug"
  addedAt: number;    // Unix timestamp (seconds)
  /** Consolidation key. Optional on lists written before grocery v1.1. */
  normalizedName?: string;
  unit?: string;
  origin?: GroceryItemOrigin;
  sources?: GroceryItemSource[];
  /** User chose "I still need this" for a pantry-matched ingredient. */
  pantryOverride?: boolean;
}

export interface GroceryList {
  id: string;
  title: string;
  items: GroceryItem[];
  recipeLinks: string[];  // a-tag format references to linked recipes
  notes?: string;
  /**
   * Recipe ingredients recognized as already in the user's pantry.
   * Informational only — not shopping items, and pantry inventory is
   * not decremented when this list is generated.
   */
  pantryCovered?: PantryCoveredItem[];
  /**
   * Normalized names the user forced onto the shopping list after a
   * pantry match. Survives meal-plan recalculation.
   */
  pantryOverrides?: string[];
  /** Meal-plan week this list was generated from, e.g. `2026-W29`. */
  sourceWeekId?: string;
  stats?: {
    totalIngredients: number;
    pantryCoveredCount: number;
    addedCount: number;
  };
  /** Planned recipes that could not be loaded when this list was generated. */
  unresolvedRecipes?: UnresolvedRecipeSource[];
  createdAt: number;      // Unix timestamp (seconds)
  updatedAt: number;      // Unix timestamp (seconds)
}

export interface PantryCoveredItem {
  name: string;
  quantity: string;
  recipeId?: string;
  normalizedName?: string;
  unit?: string;
  category?: GroceryCategory;
  sources?: GroceryItemSource[];
}

export interface GroceryListEvent {
  list: GroceryList;
  event: NDKEvent;
  encryptionMethod: EncryptionMethod;
}

// ═══════════════════════════════════════════════════════════════
// CONSTANTS
// ═══════════════════════════════════════════════════════════════

const GROCERY_KIND = 30078;
const GROCERY_D_TAG_PREFIX = 'grocery-';

// ═══════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════

/**
 * Generate a unique ID for a grocery list
 */
export function generateListId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 8);
  return `${timestamp}-${random}`;
}

/**
 * Convert a list ID to a d-tag value
 */
export function listIdToDTag(listId: string): string {
  return `${GROCERY_D_TAG_PREFIX}${listId}`;
}

/**
 * Extract list ID from a d-tag value
 */
function dTagToListId(dTag: string): string | null {
  if (!dTag.startsWith(GROCERY_D_TAG_PREFIX)) {
    return null;
  }
  return dTag.slice(GROCERY_D_TAG_PREFIX.length);
}

function asTrimmed(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().slice(0, max);
  return trimmed || undefined;
}

function sanitizeSources(raw: unknown): GroceryItemSource[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: GroceryItemSource[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const recipeId = asTrimmed(r.recipeId, 200);
    const occurrenceId = asTrimmed(r.occurrenceId, 80);
    if (!recipeId || !occurrenceId) continue;
    const source: GroceryItemSource = {
      ...unknownFields('source', r),
      recipeId,
      occurrenceId,
      quantity: asTrimmed(r.quantity, 80) || ''
    };
    const recipeTitle = asTrimmed(r.recipeTitle, 120);
    if (recipeTitle) source.recipeTitle = recipeTitle;
    const originalName = asTrimmed(r.originalName, 80);
    if (originalName) source.originalName = originalName;
    out.push(source);
  }
  return out.length ? out : undefined;
}

function sanitizeGroceryItem(raw: unknown, fallbackNow: number): GroceryItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = asTrimmed(r.id, 64);
  const name = asTrimmed(r.name, 80);
  if (!id || !name) return null;
  const origin = r.origin === 'manual' || r.origin === 'recipe' ? r.origin : undefined;
  const item: GroceryItem = {
    ...unknownFields('item', r),
    id,
    name,
    quantity: asTrimmed(r.quantity, 80) || '',
    category: canonicalizeGroceryCategory(
      typeof r.category === 'string' ? r.category : undefined,
      name
    ),
    checked: r.checked === true,
    addedAt: typeof r.addedAt === 'number' && Number.isFinite(r.addedAt) ? r.addedAt : fallbackNow
  };
  const recipeId = asTrimmed(r.recipeId, 200);
  if (recipeId) item.recipeId = recipeId;
  const normalizedName = asTrimmed(r.normalizedName, 80);
  if (normalizedName) item.normalizedName = normalizedName;
  const unit = asTrimmed(r.unit, 24);
  if (unit) item.unit = unit;
  if (origin) item.origin = origin;
  else item.origin = recipeId ? 'recipe' : 'manual';
  const sources = sanitizeSources(r.sources);
  if (sources) item.sources = sources;
  if (r.pantryOverride === true) item.pantryOverride = true;
  return item;
}

/** Drop malformed pantryCovered rows so the grocery UI never reads `.name` on null. */
export function sanitizePantryCovered(raw: unknown): PantryCoveredItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PantryCoveredItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const name = typeof r.name === 'string' ? r.name.trim().slice(0, 80) : '';
    if (!name) continue;
    const covered: PantryCoveredItem = {
      ...unknownFields('pantryCovered', r),
      name,
      quantity: typeof r.quantity === 'string' ? r.quantity.trim().slice(0, 40) : ''
    };
    if (typeof r.recipeId === 'string' && r.recipeId.trim()) {
      covered.recipeId = r.recipeId.trim();
    }
    const normalizedName = asTrimmed(r.normalizedName, 80);
    if (normalizedName) covered.normalizedName = normalizedName;
    const unit = asTrimmed(r.unit, 24);
    if (unit) covered.unit = unit;
    if (typeof r.category === 'string') {
      covered.category = canonicalizeGroceryCategory(r.category, name);
    }
    const sources = sanitizeSources(r.sources);
    if (sources) covered.sources = sources;
    out.push(covered);
  }
  return out.length ? out : undefined;
}

function sanitizePantryOverrides(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim().slice(0, 80))
    .filter(Boolean);
  return out.length ? [...new Set(out)] : undefined;
}

function sanitizeStats(raw: unknown): GroceryList['stats'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const totalIngredients = typeof r.totalIngredients === 'number' ? r.totalIngredients : undefined;
  const pantryCoveredCount = typeof r.pantryCoveredCount === 'number' ? r.pantryCoveredCount : undefined;
  const addedCount = typeof r.addedCount === 'number' ? r.addedCount : undefined;
  if (totalIngredients == null || pantryCoveredCount == null || addedCount == null) return undefined;
  return { totalIngredients, pantryCoveredCount, addedCount };
}

export function sanitizeUnresolvedRecipes(raw: unknown): UnresolvedRecipeSource[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: UnresolvedRecipeSource[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as Record<string, unknown>;
    const a = typeof r.a === 'string' ? r.a.trim() : '';
    if (!a.includes(':') || seen.has(a)) continue;
    seen.add(a);
    const title = asTrimmed(r.title, 120);
    out.push(title ? { a, title } : { a });
  }
  return out.length ? out : undefined;
}


const isRecipeLink = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('30023:');

/**
 * A list's recipe links, from the first of these that exists: the encrypted
 * `recipeLinks`, the visible `a` tags, the items (contract rule 1). An empty
 * `recipeLinks` means no links.
 */
function readRecipeLinks(encrypted: unknown, tags: string[][], items: GroceryItem[]): string[] {
  const tagged = tags.filter((tag) => tag[0] === 'a').map((tag) => tag[1]).filter(isRecipeLink);
  const links = Array.isArray(encrypted)
    ? encrypted
    : tagged.length
      ? tagged
      : items.map((item) => item.recipeId);
  return [...new Set(links.filter(isRecipeLink))];
}

/** A list as saved: the decrypted content plus the event's tags and date. */
export function readGroceryList(
  payload: Record<string, any>,
  event: { tags: string[][]; created_at?: number },
  listId: string
): GroceryList {
  const now = event.created_at || Math.floor(Date.now() / 1000);
  const items: GroceryItem[] = [];
  for (const raw of Array.isArray(payload.items) ? payload.items : []) {
    const item = sanitizeGroceryItem(raw, now);
    if (item) items.push(item);
  }

  return {
    ...unknownFields('list', payload),
    id: payload.id || listId,
    title: payload.title || 'Untitled List',
    items,
    recipeLinks: readRecipeLinks(payload.recipeLinks, event.tags, items),
    notes: payload.notes,
    pantryCovered: sanitizePantryCovered(payload.pantryCovered),
    pantryOverrides: sanitizePantryOverrides(payload.pantryOverrides),
    sourceWeekId:
      typeof payload.sourceWeekId === 'string' && /^\d{4}-W\d{2}$/.test(payload.sourceWeekId)
        ? payload.sourceWeekId
        : undefined,
    stats: sanitizeStats(payload.stats),
    unresolvedRecipes: sanitizeUnresolvedRecipes(payload.unresolvedRecipes),
    createdAt: payload.createdAt || now,
    updatedAt: Math.max(Number(payload.updatedAt) || 0, now)
  };
}

/** What to save: the content to encrypt, and the event's tags. */
export function writeGroceryList(list: GroceryList): { content: string; tags: string[][] } {
  return {
    content: JSON.stringify(list),
    tags: [
      ['d', listIdToDTag(list.id)],
      ['client', CLIENT_TAG_IDENTIFIER],
      // Visible copies of the links, for older apps. They go in release 2.
      ...list.recipeLinks.map((link) => ['a', link])
    ]
  };
}

/** Date (seconds) of the newest version of each list read or saved here. */
const newestSeen = new Map<string, number>();

/** The last save of each list signed here, whether or not any relay is known to have it. */
const ownSaves = new Map<string, ListVersion>();

function sawVersion(listId: string, date: number): void {
  newestSeen.set(listId, Math.max(date, newestSeen.get(listId) ?? 0));
}

// ═══════════════════════════════════════════════════════════════
// FETCH OPERATIONS
// ═══════════════════════════════════════════════════════════════

export interface GroceryListsResult {
  lists: GroceryListEvent[];
  /** False when relays didn't answer well enough to say these are all of them. */
  complete: boolean;
  /** False when no relay had anything saved by this cook, of any sort. */
  foundRecords: boolean;
  /** Lists relays returned that couldn't be unlocked. They exist, so never say they don't. */
  locked: LockedGroceryList[];
}

export interface LockedGroceryList {
  id: string;
  /** Date (seconds) of the version that couldn't be unlocked. */
  createdAt: number;
}

/** The cook tapped "Try again", so the signer may be asked again. */
export interface ListTap {
  again: AskAgain;
  /** The one list on that page. Without it, every locked list. */
  listId?: string;
}

/**
 * Fetch all of the current user's grocery lists, most recently updated first.
 */
export async function fetchGroceryLists(tap?: ListTap): Promise<GroceryListsResult> {
  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);

  if (!browser || !pubkey || !ndkInstance) {
    return { lists: [], complete: false, foundRecords: false, locked: [] };
  }

  await ndkReady;

  const { events, complete } = await readOwnRecords(ndkInstance, pubkey, GROCERY_KIND);

  const lists: GroceryListEvent[] = [];
  const locked: LockedGroceryList[] = [];
  const target = tap?.listId && listIdToDTag(tap.listId);
  const dTagOf = (event: NDKEvent) => event.tags.find((t) => t[0] === 'd')?.[1];
  // The list the cook is waiting for goes first.
  const ordered = target
    ? [...events].sort((a, b) => +(dTagOf(b) === target) - +(dTagOf(a) === target))
    : events;
  for (const event of ordered) {
    // Pantry, meal-plan and settings records share this kind.
    const dTag = dTagOf(event);
    if (!dTag?.startsWith(GROCERY_D_TAG_PREFIX)) continue;
    // Null, already logged, when it can't be read. Keep going with the rest.
    const listEvent = await decryptGroceryEvent(
      event,
      pubkey,
      tap && (!target || dTag === target ? { again: tap.again } : { alongside: tap.again })
    );
    if (listEvent) lists.push(listEvent);
    else locked.push({ id: dTagToListId(dTag) || dTag, createdAt: event.created_at ?? 0 });
  }

  lists.sort((a, b) => b.list.updatedAt - a.list.updatedAt);
  console.log(`[GroceryService] Fetched ${lists.length} grocery lists`, {
    complete,
    locked: locked.length
  });
  return { lists, complete, foundRecords: events.length > 0, locked };
}

/**
 * Fetch a single grocery list by ID
 */
export async function fetchGroceryList(listId: string): Promise<GroceryListEvent | null> {
  if (!browser) {
    return null;
  }

  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);

  if (!pubkey || !ndkInstance) {
    return null;
  }

  await ndkReady;

  const dTag = listIdToDTag(listId);
  
  const filter: NDKFilter = {
    kinds: [GROCERY_KIND],
    authors: [pubkey],
    '#d': [dTag],
    limit: 1
  };

  try {
    const event = await ndkInstance.fetchEvent(filter, { groupable: false });
    
    if (!event) {
      return null;
    }

    return await decryptGroceryEvent(event, pubkey);
  } catch (error) {
    console.error('[GroceryService] Failed to fetch grocery list:', error);
    return null;
  }
}

export interface CurrentGroceryList {
  list: GroceryList;
  createdAt: number;
}

/**
 * One list's current version, straight from relays, for checking before a
 * save. Null when it can't be confirmed: relays didn't answer, none returned
 * it, or it couldn't be unlocked. Null never means "there's no such list".
 */
export async function readCurrentGroceryList(
  listId: string,
  again?: AskAgain
): Promise<CurrentGroceryList | null> {
  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);
  if (!browser || !pubkey || !ndkInstance) return null;
  await ndkReady;
  const dTag = listIdToDTag(listId);
  const read = await readCurrent(ndkInstance, pubkey, { kinds: [GROCERY_KIND], '#d': [dTag] });
  const event = read.status === 'confirmed' ? read.events.get(dTag) : undefined;
  const current = event ? await decryptGroceryEvent(event, pubkey, { again }) : null;
  return current && event ? { list: current.list, createdAt: event.created_at ?? 0 } : null;
}

/**
 * Every list's current version, most recently updated first. Reads every page,
 * since one request can miss older lists behind newer records. Null when it
 * can't be confirmed. `locked` counts lists that couldn't be read.
 */
export async function readCurrentGroceryLists(again?: AskAgain): Promise<{
  lists: CurrentGroceryList[];
  locked: number;
} | null> {
  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);
  if (!browser || !pubkey || !ndkInstance) return null;
  await ndkReady;
  const read = await readOwnRecords(ndkInstance, pubkey, GROCERY_KIND, { everyRelay: true });
  if (!read.complete) return null;
  const lists: CurrentGroceryList[] = [];
  let locked = 0;
  for (const event of read.events) {
    if (!event.tags.find((t) => t[0] === 'd')?.[1]?.startsWith(GROCERY_D_TAG_PREFIX)) continue;
    const current = await decryptGroceryEvent(event, pubkey, { again });
    if (current) lists.push({ list: current.list, createdAt: event.created_at ?? 0 });
    else locked++;
  }
  lists.sort((a, b) => b.list.updatedAt - a.list.updatedAt);
  return { lists, locked };
}

/**
 * Decrypt a grocery list event
 */
async function decryptGroceryEvent(
  event: NDKEvent,
  pubkey: string,
  options?: DecryptOptions
): Promise<GroceryListEvent | null> {
  // Extract d-tag to get list ID
  const dTag = event.tags.find(t => t[0] === 'd')?.[1];
  if (!dTag) {
    console.warn('[GroceryService] Event missing d-tag');
    return null;
  }

  const listId = dTagToListId(dTag);
  if (!listId) {
    console.warn('[GroceryService] Invalid grocery d-tag:', dTag);
    return null;
  }

  // Skip events without content (shouldn't happen, but be safe)
  if (!event.content) {
    console.warn('[GroceryService] Event missing content');
    return null;
  }

  try {
    // Detect encryption method from ciphertext format
    const method = detectEncryptionMethod(event.content);

    await whenExtensionRestored();

    // Decrypt content (self-encrypted to own pubkey)
    const plaintext = await decrypt(pubkey, event.content, method, options);
    
    const list = readGroceryList(JSON.parse(plaintext), event, listId);
    sawVersion(list.id, list.updatedAt);

    return {
      list,
      event,
      encryptionMethod: method
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    const errorStack = error instanceof Error ? error.stack : undefined;
    console.error('[GroceryService] Failed to decrypt/parse grocery list:', {
      message: errorMsg,
      stack: errorStack,
      error,
      listId,
      dTag,
      hasContent: !!event.content,
      contentLength: event.content?.length || 0
    });
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════
// SAVE OPERATIONS
// ═══════════════════════════════════════════════════════════════

/** What relays hold for one list, next to the version the caller has. */
export type ListCheck =
  /** Not enough relays answered to know. */
  | { status: 'unavailable' }
  /** Nothing newer. It may even be missing: that alone never means it was deleted. */
  | { status: 'same' }
  /** The cook deleted it on another device, at this date (seconds). */
  | { status: 'deleted'; at: number }
  | { status: 'newer'; list: GroceryList; version: ListVersion }
  /** There's a newer one, but it couldn't be unlocked. */
  | { status: 'locked'; version: ListVersion };
/** During a turn nothing is unlocked: `open` does that afterwards. */
export type FoundList = { status: 'found'; open: () => Promise<ListCheck> };

/**
 * Looks for a newer version of a list, and for its deletion, before it's saved.
 * `known`: date of the newest version known of, if that's later than `have`.
 * `keptAfter`: the cook chose to keep the list after a deletion of this date.
 * `again`: the cook tapped Try again, so the signer may be asked once more.
 * `asked`: it's this tab's turn to save (`inTurn`), so a newer one isn't unlocked yet.
 */
export async function checkBeforeSave(
  listId: string,
  versions: { have: ListVersion; known: number; keptAfter: number },
  silentRelays: SilentRelays,
  again?: AskAgain
): Promise<ListCheck>;
export async function checkBeforeSave(
  listId: string,
  versions: { have: ListVersion; known: number; keptAfter: number },
  silentRelays: SilentRelays,
  again: AskAgain | undefined,
  asked: Promise<void> | undefined
): Promise<ListCheck | FoundList>;
export async function checkBeforeSave(
  listId: string,
  { have, known, keptAfter }: { have: ListVersion; known: number; keptAfter: number },
  silentRelays: SilentRelays,
  again?: AskAgain,
  asked?: Promise<void>
): Promise<ListCheck | FoundList> {
  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);
  if (!browser || !pubkey || !ndkInstance) return { status: 'unavailable' };
  await ndkReady;
  const dTag = listIdToDTag(listId);
  const { read, event } = await readBeforeSave(ndkInstance, pubkey, GROCERY_KIND, dTag, {
    deletions: true,
    asked
  });
  if (!silentRelays.goOn(read, !!again)) return { status: 'unavailable' };
  // Relays apply a deletion to every version up to its date. One of them may have missed it.
  const deletedAt = read.deletedAt.get(dTag) ?? 0;
  if (
    deletedAt > keptAfter &&
    deletedAt >= Math.max(event?.created_at ?? 0, have.at, known)
  ) {
    return { status: 'deleted', at: deletedAt };
  }
  if (!event) return { status: 'same' };
  const version = { at: event.created_at ?? 0, id: event.id };
  if (!isNewerVersion(version, have)) return { status: 'same' };
  const open = async (): Promise<ListCheck> => {
    const found = await decryptGroceryEvent(event, pubkey, { again });
    return found ? { status: 'newer', list: found.list, version } : { status: 'locked', version };
  };
  return asked ? { status: 'found', open } : open();
}

/** The account can change while the signer is asking, or relays are. */
function checkAccount(event: NDKEvent, pubkey: string): void {
  if (event.pubkey !== pubkey || get(userPublickey) !== pubkey) {
    throw new Error('The signed-in account changed');
  }
}

/**
 * Encrypts and signs a list, and publishes nothing.
 * `pubkey`: whose list this is. Nothing is signed for anyone else.
 * `after`: date (seconds) of the version this replaces; the save is dated later.
 */
export async function signGroceryList(
  list: GroceryList,
  { pubkey, after }: { pubkey: string; after: number }
): Promise<NDKEvent> {
  if (!browser) throw new Error('Cannot save grocery list on server');
  const signedIn = get(userPublickey);
  if (!signedIn) throw new Error('Not logged in');
  if (pubkey !== signedIn) throw new Error('The signed-in account changed');
  const ndkInstance = get(ndk);
  if (!ndkInstance?.signer) throw new Error('No signer available. Please log in again.');
  await ndkReady;

  // Always later than the version it replaces, even if this device's clock is
  // behind: relays keep the newest (contract rule 6).
  const now = Math.max(
    Math.floor(Date.now() / 1000),
    Math.max(newestSeen.get(list.id) ?? 0, after) + 1
  );
  const { content, tags } = writeGroceryList({
    ...list,
    updatedAt: now,
    createdAt: list.createdAt || now
  });
  const { ciphertext } = await encrypt(pubkey, content, 'nip44');
  const event = new NDKEvent(ndkInstance);
  event.kind = GROCERY_KIND;
  event.content = ciphertext;
  event.tags = tags;
  event.created_at = now;
  await event.sign();
  checkAccount(event, pubkey);
  return event;
}

/** A save of this list was sent from here, maybe on an earlier visit. */
export function noteOwnSave(listId: string, version: ListVersion): void {
  sawVersion(listId, version.at);
  ownSaves.set(listId, version);
}
/** What it held isn't on screen any more, so a delete has to treat it as anyone's. */
export const forgetOwnSave = (listId: string): void => void ownSaves.delete(listId);

/** Publishes a save from `signGroceryList`. Throws when no relay takes it. */
export async function publishGroceryList(
  listId: string,
  event: NDKEvent,
  pubkey: string
): Promise<void> {
  const writeRelays = await getOutboxRelays(pubkey);
  checkAccount(event, pubkey);
  noteOwnSave(listId, { at: event.created_at ?? 0, id: event.id });
  if (writeRelays.length > 0) {
    await event.publish(NDKRelaySet.fromRelayUrls(writeRelays, get(ndk)));
  } else {
    await event.publish();
  }
}

// ═══════════════════════════════════════════════════════════════
// DELETE OPERATIONS
// ═══════════════════════════════════════════════════════════════

/** What relays hold for lists the cook wants to delete. */
export interface DeleteCheck {
  /** Ids with a version newer than the one the cook confirmed. */
  newer: string[];
  /** The same, with the date of the version that couldn't be unlocked. */
  locked: Map<string, number>;
}

/**
 * Looks for newer versions of these lists before they're deleted. Null when
 * too few relays answered. A save of our own isn't newer: what it holds was on
 * screen. `again`: the cook tapped Try again, so the signer may be asked once more.
 */
export async function checkBeforeDelete(
  { ids, versions }: ConfirmedDelete,
  silentRelays: SilentRelays,
  again?: AskAgain
): Promise<DeleteCheck | null> {
  const pubkey = get(userPublickey);
  const ndkInstance = get(ndk);
  if (!browser || !pubkey || !ndkInstance) return null;
  await ndkReady;
  const read = await readOwnRecords(ndkInstance, pubkey, GROCERY_KIND, {
    dTags: ids.map(listIdToDTag),
    everyRelay: true
  });
  if (!silentRelays.goOn(read, !!again)) return null;

  const result: DeleteCheck = { newer: [], locked: new Map() };
  for (const event of read.events) {
    const listId = dTagToListId(event.tags.find((t) => t[0] === 'd')?.[1] ?? '');
    if (!listId || ownSaves.get(listId)?.id === event.id) continue;
    const date = event.created_at ?? 0;
    const found = { at: date, id: event.id };
    if (!isNewerVersion(found, versions.get(listId) ?? NO_VERSION)) continue;
    if (await decryptGroceryEvent(event, pubkey, { again })) result.newer.push(listId);
    else result.locked.set(listId, date);
  }
  return result;
}

/**
 * Signs one deletion (kind 5) for all these lists, and publishes nothing. Null
 * when none of them was ever saved. It's dated at the newest version the cook
 * confirmed, not now, because relays apply a deletion to every version up to its date.
 */
export async function signGroceryDeletion(
  { ids, versions }: ConfirmedDelete,
  pubkey: string
): Promise<NDKEvent | null> {
  // A save of our own can have reached a relay even if it looked like it failed.
  const dates = new Map(
    ids.map((id) => [id, Math.max(versions.get(id)?.at ?? 0, ownSaves.get(id)?.at ?? 0)])
  );
  const saved = ids.filter((id) => dates.get(id));
  if (!saved.length) return null;

  const ndkInstance = get(ndk);
  if (!ndkInstance?.signer) throw new Error('No signer available. Please log in again.');
  await ndkReady;
  const event = new NDKEvent(ndkInstance);
  event.kind = 5;
  event.content =
    saved.length === 1 ? 'Deleted grocery list' : `Deleted ${saved.length} grocery lists`;
  event.tags = saved.map((id) => ['a', `${GROCERY_KIND}:${pubkey}:${listIdToDTag(id)}`]);
  event.created_at = Math.max(...saved.map((id) => dates.get(id)!));
  await event.sign();
  if (event.pubkey !== pubkey || get(userPublickey) !== pubkey) {
    throw new Error('The signed-in account changed');
  }
  return event;
}

/** Publishes a deletion from `signGroceryDeletion`. Throws when no relay takes it. */
export async function publishGroceryDeletion(event: NDKEvent): Promise<void> {
  const writeRelays = await getOutboxRelays(event.pubkey);
  if (get(userPublickey) !== event.pubkey) throw new Error('The signed-in account changed');
  if (writeRelays.length > 0) {
    await event.publish(NDKRelaySet.fromRelayUrls(writeRelays, get(ndk)));
  } else {
    await event.publish();
  }
  tellTabs(event);
}

// ═══════════════════════════════════════════════════════════════
// UTILITY FUNCTIONS
// ═══════════════════════════════════════════════════════════════

/**
 * Create a new empty grocery list
 */
export function createEmptyList(
  title: string = 'New List',
  extras?: Partial<Pick<GroceryList, 'sourceWeekId' | 'notes'>>
): GroceryList {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: generateListId(),
    title,
    items: [],
    recipeLinks: [],
    sourceWeekId: extras?.sourceWeekId,
    notes: extras?.notes,
    createdAt: now,
    updatedAt: now
  };
}

/**
 * Create a new grocery item
 */
export function createGroceryItem(
  name: string,
  quantity: string = '',
  category: GroceryCategory = 'other',
  recipeId?: string,
  extras?: Partial<
    Pick<GroceryItem, 'normalizedName' | 'unit' | 'origin' | 'sources' | 'pantryOverride'>
  >
): GroceryItem {
  const origin = extras?.origin || (recipeId ? 'recipe' : 'manual');
  const { origin: _ignoredOrigin, ...rest } = extras || {};
  return {
    id: generateListId(),
    name,
    quantity,
    category,
    checked: false,
    recipeId,
    addedAt: Math.floor(Date.now() / 1000),
    origin,
    ...rest
  };
}

/**
 * Build a recipe address (a-tag format) from event data
 */
export function buildRecipeAddress(pubkey: string, dTag: string): string {
  return `30023:${pubkey}:${dTag}`;
}

/**
 * Infer category from item name (basic heuristics)
 */
export function inferCategory(name: string): GroceryCategory {
  const lowercaseName = name.toLowerCase();
  
  // Produce keywords
  const produceKeywords = [
    'apple', 'banana', 'orange', 'lemon', 'lime', 'grape', 'berry', 'strawberry',
    'blueberry', 'raspberry', 'mango', 'pineapple', 'watermelon', 'melon',
    'lettuce', 'spinach', 'kale', 'cabbage', 'broccoli', 'cauliflower',
    'carrot', 'celery', 'cucumber', 'tomato', 'pepper', 'onion', 'garlic',
    'potato', 'sweet potato', 'squash', 'zucchini', 'mushroom', 'avocado',
    'herb', 'basil', 'cilantro', 'parsley', 'mint', 'fruit', 'vegetable'
  ];
  
  // Protein keywords
  const proteinKeywords = [
    'chicken', 'beef', 'pork', 'lamb', 'turkey', 'duck', 'meat',
    'fish', 'salmon', 'tuna', 'shrimp', 'crab', 'lobster', 'seafood',
    'egg', 'tofu', 'tempeh', 'seitan', 'bacon', 'sausage', 'ham'
  ];
  
  // Dairy keywords
  const dairyKeywords = [
    'milk', 'cream', 'butter', 'cheese', 'yogurt', 'sour cream',
    'cottage cheese', 'cream cheese', 'whipped cream', 'half and half'
  ];
  
  // Frozen keywords
  const frozenKeywords = [
    'frozen', 'ice cream', 'popsicle', 'sorbet', 'gelato'
  ];
  
  // Pantry keywords
  const pantryKeywords = [
    'flour', 'sugar', 'salt', 'pepper', 'oil', 'vinegar', 'spice',
    'rice', 'pasta', 'noodle', 'bread', 'cereal', 'oat', 'bean', 'lentil',
    'can', 'canned', 'sauce', 'broth', 'stock', 'honey', 'syrup',
    'nut', 'almond', 'peanut', 'walnut', 'seed', 'chocolate', 'cocoa'
  ];
  
  if (produceKeywords.some(kw => lowercaseName.includes(kw))) {
    return 'produce';
  }
  if (proteinKeywords.some(kw => lowercaseName.includes(kw))) {
    return 'protein';
  }
  if (dairyKeywords.some(kw => lowercaseName.includes(kw))) {
    return 'dairy';
  }
  if (frozenKeywords.some(kw => lowercaseName.includes(kw))) {
    return 'frozen';
  }
  if (pantryKeywords.some(kw => lowercaseName.includes(kw))) {
    return 'pantry';
  }
  
  return 'other';
}
