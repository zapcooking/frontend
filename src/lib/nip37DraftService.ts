/**
 * NIP-37 Draft Storage Service
 *
 * Implements encrypted draft event storage per NIP-37:
 * - Kind 31234: Draft wrapper events (encrypted, addressable)
 * - Kind 10013: Relay list for private content (encrypted relay URLs)
 *
 * Features:
 * - NIP-44 encryption for draft content
 * - Private relay list discovery with fallbacks
 * - Debounced publishing to prevent spam
 * - Deduplication of fetched drafts
 * - Expiration handling (90-day default)
 */

import { sourceUrl as normalizeSourceUrl } from '$lib/anonImport';
import { parseCoordinate } from '$lib/coordinate';
import { recipePublishedAt } from '$lib/recipeAddress';
import { browser } from '$app/environment';
import { get } from 'svelte/store';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  NDKEvent,
  NDKRelaySet,
  NDKSubscriptionCacheUsage,
  type NDKFilter
} from '@nostr-dev-kit/ndk';
import { getNdkInstance, userPublickey, ndkReady } from '$lib/nostr';
import {
  encrypt,
  decryptWithSource,
  noteLegacyMigration,
  hasEncryptionSupport,
  detectEncryptionMethod,
  type DecryptSource
} from '$lib/encryptionService';
import { isUnapproved } from '$lib/askAgain';
import { getOutboxRelays } from '$lib/relayListCache';
import type { RecipeDraft } from '$lib/draftStore';
import { parseRecipeBasis } from '$lib/recipeBasis';
import type { OtherSection } from '$lib/parser';
import type { ArticleDraft } from '$lib/articleEditor';
import { hasRecipeDraftContent, hasArticleDraftContent } from '$lib/draftContent';
// NOTE: $lib/sidecar/readBridge (which pulls in turndown) is imported lazily
// inside encryptArticleDraftContent — this module sits on the layout's static
// graph via articleDraftStore, and a static import would ship it to every page.

// ═══════════════════════════════════════════════════════════════
// CONSTANTS
// ═══════════════════════════════════════════════════════════════

// NIP-37 Event Kinds
export const KIND_DRAFT_WRAP = 31234;
export const KIND_PRIVATE_RELAY_LIST = 10013;

// Recipe draft kind (what's inside the wrapper)
export const KIND_RECIPE = 30023;

// Default expiration: 90 days
const DEFAULT_EXPIRATION_DAYS = 90;

// Debounce delay for publishing (5 seconds)
const PUBLISH_DEBOUNCE_MS = 5000;

// Network timeout
const NETWORK_TIMEOUT_MS = 15000;

// Default private relays (fallback if no kind:10013)
const DEFAULT_PRIVATE_RELAYS = [
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://eden.nostr.land'
];

// ═══════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════

export interface RemoteDraft {
  id: string;                    // d-tag value (draft identifier)
  eventId: string;               // Nostr event ID
  draft: RecipeDraft | ArticleDraft;  // Decrypted draft content
  draftType: 'recipe' | 'article';    // Type of draft
  createdAt: number;             // Event created_at timestamp (ms)
  expiresAt: number | null;      // Expiration timestamp (ms) or null if no expiration
  relayUrl?: string;             // Relay this was fetched from
}

export interface DraftSyncState {
  isSyncing: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  pendingPublish: Set<string>;   // Draft IDs pending publish
}

export interface PrivateRelayList {
  pubkey: string;
  relays: string[];
  updatedAt: number;
}

// ═══════════════════════════════════════════════════════════════
// STATE
// ═══════════════════════════════════════════════════════════════

// Debounce timers for publishing
const publishDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

// Last local publish/delete per draft id (d-tag), so a background legacy
// migration (#897) can tell its fetched copy has been superseded.
const lastDraftWriteAt = new Map<string, number>();

// What the author last wanted for each draft id, and the date (in seconds) last
// put on it. Signing can be slow: an upload must not land on top of a deletion
// made meanwhile, or the other way around, and the last one must count as newest.
const wanted = new Map<string, 'uploaded' | 'deleted'>();
const lastDate = new Map<string, number>();
// When the last version signed of each draft was changed (ms).
const lastChange = new Map<string, number>();

// In-memory cache of private relay list, scoped per account.
let cachedPrivateRelays: PrivateRelayList | null = null;

// The account that turned down an upload. Nothing more is uploaded for it until it
// asks: drafts sync every few minutes, and each try would be another prompt.
let uploadsDeclinedBy = '';

// One question at a time: several drafts can be due at once, and a "no" to the first
// has to reach the rest. A signer that never answers holds them up only so long.
let lastAnswer: Promise<unknown> = Promise.resolve();
const ANSWER_MS = 60_000;

/** The cook asked to save or sync, so the signer can be asked again. */
export function resumeDraftUploads(): void {
  uploadsDeclinedBy = '';
  lastAnswer = Promise.resolve();
}

/** Something the signer has to approve for an upload. A "no" stops the next ones. */
export async function askToUpload<T>(pubkey: string, ask: () => Promise<T>): Promise<T> {
  const turn = lastAnswer.then(() => askNow(pubkey, ask));
  let timer: ReturnType<typeof setTimeout>;
  lastAnswer = Promise.race([
    turn.catch(() => {}),
    new Promise((resolve) => (timer = setTimeout(resolve, ANSWER_MS)))
  ]).finally(() => clearTimeout(timer));
  return turn;
}

async function askNow<T>(pubkey: string, ask: () => Promise<T>): Promise<T> {
  // Getting here takes a while: the account may have changed.
  if (get(userPublickey) !== pubkey) throw new Error('Account changed');
  if (uploadsDeclinedBy === pubkey) throw new Error('Uploads were declined');
  try {
    return await ask();
  } catch (e) {
    if (isUnapproved(e)) uploadsDeclinedBy = pubkey;
    throw e;
  }
}

// Track in-flight fetches per pubkey.
let fetchInProgress: { pubkey: string; drafts: Promise<RemoteDraftSet> } | null = null;

/**
 * Sign as `pubkey`, or throw if another account is signed in by now: getting here
 * takes a while, and a draft must never go out under anyone but its author.
 */
async function signAs(
  event: NDKEvent,
  pubkey: string,
  draft?: { id: string; want: 'uploaded' | 'deleted'; after?: number; changedAt?: number }
): Promise<void> {
  const signer = getNdkInstance().signer;
  if (!signer) throw new Error('No signer');
  const signedIn = (await signer.user()).pubkey;
  if (signedIn !== pubkey || get(userPublickey) !== pubkey) throw new Error('Account changed');
  if (draft) {
    if (wanted.get(draft.id) !== draft.want) throw new Error(`No longer to be ${draft.want}`);
    const changed = lastChange.get(draft.id) ?? 0;
    // One that waited on the signer while a later save went out.
    if (draft.changedAt !== undefined && draft.changedAt < changed) throw new Error('A later save was sent');
    const last = lastDate.get(draft.id) ?? 0;
    event.created_at =
      draft.changedAt === undefined
        ? Math.max(Math.floor(Date.now() / 1000), last + 1, (draft.after ?? 0) + 1)
        : Math.max(Math.ceil(draft.changedAt / 1000), changed < draft.changedAt ? last + 1 : last);
    lastDate.set(draft.id, event.created_at);
    if (draft.changedAt !== undefined) lastChange.set(draft.id, draft.changedAt);
  }
  // Passed in, so an account signing in now can't sign this.
  await event.sign(signer);
}

// ═══════════════════════════════════════════════════════════════
// PRIVATE RELAY LIST (KIND 10013)
// ═══════════════════════════════════════════════════════════════

/**
 * Fetch and decrypt the user's private relay list (kind 10013)
 * Falls back to NIP-65 write relays, then default relays
 */
/**
 * The private relay list's decrypted content, read leniently. NIP-37 writes
 * a tag list, [["relay", "wss://…"], …] (Sidecar writes that); this app has
 * written a plain array of URLs or { relays: [...] }. All three are read, so
 * a list made in another client is used instead of falling back to the
 * defaults and sending drafts somewhere the account never named.
 */
export function parsePrivateRelayContent(data: unknown): string[] {
  let list: unknown = data;
  if (list && !Array.isArray(list) && Array.isArray((list as { relays?: unknown }).relays)) {
    list = (list as { relays: unknown[] }).relays;
  }
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const entry of list) {
    const raw =
      typeof entry === 'string'
        ? entry
        : Array.isArray(entry) && entry[0] === 'relay' && typeof entry[1] === 'string'
          ? entry[1]
          : null;
    const url = raw?.trim();
    if (url && /^wss?:\/\/\S+$/i.test(url) && !out.includes(url)) out.push(url);
  }
  return out;
}

export async function getPrivateRelays(pubkey: string): Promise<string[]> {
  if (!browser) return DEFAULT_PRIVATE_RELAYS;

  // Return cached if fresh (less than 5 minutes old)
  if (cachedPrivateRelays?.pubkey === pubkey && Date.now() - cachedPrivateRelays.updatedAt < 5 * 60 * 1000) {
    return cachedPrivateRelays.relays;
  }

  try {
    await ndkReady;
    const ndkInstance = getNdkInstance();

    // Try to fetch kind 10013 event
    const filter: NDKFilter = {
      kinds: [KIND_PRIVATE_RELAY_LIST as any],
      authors: [pubkey],
      limit: 1
    };

    const events = await Promise.race([
      ndkInstance.fetchEvents(filter),
      new Promise<Set<NDKEvent>>((_, reject) =>
        setTimeout(() => reject(new Error('Timeout')), NETWORK_TIMEOUT_MS)
      )
    ]);

    if (events.size > 0) {
      const event = [...events][0];

      // Content is NIP-44 encrypted relay URLs
      if (event.content) {
        try {
          const method = detectEncryptionMethod(event.content);
          const { plaintext: decrypted, source } = await decryptWithSource(
            pubkey,
            event.content,
            method
          );
          const relayData = JSON.parse(decrypted);

          // Extract relay URLs from decrypted content
          // Format: array of relay URLs or object with 'relays' key
          const relays = parsePrivateRelayContent(relayData);

          if (relays.length > 0) {
            cachedPrivateRelays = { pubkey, relays, updatedAt: Date.now() };
            console.log('[NIP-37] Found private relay list:', relays);
            // Encrypted under a legacy key (#897): republish under the
            // session key through the normal guarded path.
            if (source !== 'session') {
              void setPrivateRelays(relays).then((ok) => {
                if (ok) noteLegacyMigration('private relay list', source);
              });
            }
            return relays;
          }
        } catch (e) {
          console.warn('[NIP-37] Failed to decrypt private relay list:', e);
        }
      }

      // Check for unencrypted relay tags (some implementations)
      const relayTags = event.tags.filter(t => t[0] === 'relay' && t[1]);
      if (relayTags.length > 0) {
        const relays = relayTags.map(t => t[1]);
        cachedPrivateRelays = { pubkey, relays, updatedAt: Date.now() };
        console.log('[NIP-37] Found private relays from tags:', relays);
        return relays;
      }
    }
  } catch (e) {
    console.warn('[NIP-37] Failed to fetch private relay list:', e);
  }

  // Fallback: Use NIP-65 outbox relays
  try {
    const outboxRelays = await getOutboxRelays(pubkey);
    if (outboxRelays.length > 0) {
      console.log('[NIP-37] Using NIP-65 outbox relays as fallback:', outboxRelays);
      cachedPrivateRelays = { pubkey, relays: outboxRelays, updatedAt: Date.now() };
      return outboxRelays;
    }
  } catch (e) {
    console.warn('[NIP-37] Failed to get outbox relays:', e);
  }

  // Final fallback
  console.log('[NIP-37] Using default private relays');
  return DEFAULT_PRIVATE_RELAYS;
}

/**
 * Publish/update the user's private relay list (kind 10013)
 */
export async function setPrivateRelays(relays: string[]): Promise<boolean> {
  if (!browser) return false;

  const pubkey = get(userPublickey);
  if (!pubkey) {
    console.error('[NIP-37] Cannot set private relays: not logged in');
    return false;
  }

  if (!hasEncryptionSupport()) {
    console.error('[NIP-37] Cannot set private relays: encryption not supported');
    return false;
  }

  try {
    await ndkReady;
    const ndkInstance = getNdkInstance();

    if (get(userPublickey) !== pubkey) throw new Error('Account changed');

    // Encrypt relay list to self
    const content = JSON.stringify({ relays });
    const { ciphertext } = await encrypt(pubkey, content);

    // Create kind 10013 event
    const event = new NDKEvent(ndkInstance);
    event.kind = KIND_PRIVATE_RELAY_LIST;
    event.content = ciphertext;
    event.tags = [];

    // Sign and publish to NIP-65 write relays
    await signAs(event, pubkey);

    const writeRelays = await getOutboxRelays(pubkey);
    if (writeRelays.length > 0) {
      const relaySet = NDKRelaySet.fromRelayUrls(writeRelays, ndkInstance);
      await event.publish(relaySet);
    } else {
      await event.publish();
    }

    // Update cache
    cachedPrivateRelays = { pubkey, relays, updatedAt: Date.now() };

    console.log('[NIP-37] Private relay list published');
    return true;
  } catch (e) {
    console.error('[NIP-37] Failed to publish private relay list:', e);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════
// DRAFT ENCRYPTION/DECRYPTION
// ═══════════════════════════════════════════════════════════════

/**
 * Create encrypted draft content for NIP-37 (recipe)
 * Contains the unsigned recipe event data
 */
export async function encryptDraftContent(draft: RecipeDraft, pubkey: string): Promise<string> {
  // Whose recipe it is goes with the `d` tag: it may not be this account's.
  const address = parseCoordinate(draft.address);
  const content = buildRecipeMarkdown(draft);
  // Create the unsigned event content that would be published as kind 30023
  const unsignedEvent = {
    kind: KIND_RECIPE,
    ...(address && { pubkey: address.pubkey }),
    content,
    tags: buildRecipeTags(draft, content),
    created_at: Math.floor(draft.updatedAt / 1000)
  };

  const plaintext = JSON.stringify(unsignedEvent);
  const { ciphertext } = await encrypt(pubkey, plaintext);

  return ciphertext;
}

/**
 * Create encrypted draft content for NIP-37 (article)
 * Contains the unsigned article event data
 */
async function encryptArticleDraftContent(draft: ArticleDraft, pubkey: string): Promise<string> {
  const { normalizeArticleContent } = await import('$lib/sidecar/readBridge');

  // Create the unsigned event content that would be published as kind 30023
  const unsignedEvent = {
    kind: 30023, // Same kind as recipes, but distinguished by tags
    // Already Markdown, sent as it is. Only a draft from the old HTML editor
    // that hasn't been opened since is converted.
    content: normalizeArticleContent(draft.content || '', draft.format),
    tags: [...buildArticleTags(draft), [FORMAT_TAG, 'markdown']],
    created_at: Math.floor(draft.updatedAt / 1000)
  };

  const plaintext = JSON.stringify(unsignedEvent);
  const { ciphertext } = await askToUpload(pubkey, () => encrypt(pubkey, plaintext));

  return ciphertext;
}

/**
 * Decrypt draft content from NIP-37 event
 */
async function decryptDraftContent(
  content: string,
  pubkey: string,
  draftType: 'recipe' | 'article' = 'recipe'
): Promise<{
  draft: RecipeDraft | ArticleDraft;
  plaintext: string;
  source: DecryptSource;
  innerKind: number | null;
} | null> {
  try {
    const method = detectEncryptionMethod(content);
    const { plaintext, source } = await decryptWithSource(pubkey, content, method, {
      legacy: 'prompt'
    });
    const eventData = JSON.parse(plaintext);
    const innerKind = typeof eventData?.kind === 'number' ? eventData.kind : null;

    // Parse based on draft type
    const draft =
      draftType === 'article'
        ? await parseArticleToDraft(eventData)
        : parseRecipeToDraft(eventData);
    return { draft, plaintext, source, innerKind };
  } catch (e) {
    console.error('[NIP-37] Failed to decrypt draft:', e);
    return null;
  }
}

const EXACT_TAG = 'zapcooking-exact';
/** Inside an article draft: its text is Markdown, even if it starts with an HTML tag. */
const FORMAT_TAG = 'zapcooking-format';
const ADDITIONAL_HEADING = '## Additional Resources';

/**
 * Build recipe markdown from draft
 */
function buildRecipeMarkdown(draft: RecipeDraft): string {
  const parts: string[] = [];

  // Summary
  if (draft.summary) {
    parts.push(draft.summary);
    parts.push('');
  }

  // Chef's notes
  if (draft.chefsnotes) {
    parts.push("## Chef's Notes");
    // A heading the cook typed here must not look like the start of a list.
    parts.push(draft.chefsnotes.replace(/^([ \t]*)## /gm, '$1### '));
    parts.push('');
  }

  // Ingredients
  if (draft.ingredients.length > 0) {
    parts.push('## Ingredients');
    for (const ingredient of draft.ingredients) {
      if (ingredient.trim()) {
        parts.push(`- ${ingredient}`);
      }
    }
    parts.push('');
  }

  // Directions
  if (draft.directions.length > 0) {
    parts.push('## Directions');
    for (let i = 0; i < draft.directions.length; i++) {
      if (draft.directions[i].trim()) {
        parts.push(`${i + 1}. ${draft.directions[i]}`);
      }
    }
    parts.push('');
  }

  // Additional markdown
  if (draft.additionalMarkdown) {
    parts.push(ADDITIONAL_HEADING);
    parts.push(draft.additionalMarkdown);
  }

  return parts.join('\n');
}

const textHash = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));

const isText = (value: unknown): value is string => typeof value === 'string';
const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isText);

/**
 * The parts buildRecipeTags kept exactly. Empty for a draft from another app or an older
 * one. If another app has changed the text since, the text is what to use. The other
 * sections were never in it, so they can't be out of date.
 */
function exactParts(tags: string[][], content: string): Partial<RecipeDraft> {
  const [, json = '{}', hash] = tags.find((t) => t[0] === EXACT_TAG) ?? [];
  const exact: Partial<RecipeDraft> = {};
  try {
    const kept = JSON.parse(json);
    if (hash === textHash(content)) {
      if (isText(kept?.chefsnotes)) exact.chefsnotes = kept.chefsnotes;
      if (isTextList(kept?.ingredients)) exact.ingredients = kept.ingredients;
      if (isTextList(kept?.directions)) exact.directions = kept.directions;
      if (isText(kept?.additionalMarkdown)) exact.additionalMarkdown = kept.additionalMarkdown;
    }
    if (Array.isArray(kept?.otherSections)) {
      exact.otherSections = kept.otherSections.filter(
        (s: Partial<OtherSection> | null) => isText(s?.after) && isText(s.text)
      );
    }
    const basis = parseRecipeBasis(kept?.basis);
    if (basis) exact.basis = basis;
  } catch {
    // Not readable: the text has the rest.
  }
  return exact;
}

/**
 * Build recipe tags from draft
 */
function buildRecipeTags(draft: RecipeDraft, content: string): string[][] {
  const tags: string[][] = [];
  const source = normalizeSourceUrl(draft.sourceUrl || '');
  if (source) tags.push(['r', source]);
  if (draft.publishedAt) tags.push(['published_at', String(draft.publishedAt)]);
  const address = parseCoordinate(draft.address);
  if (address) tags.push(['d', address.identifier]);

  // Title
  if (draft.title) {
    tags.push(['title', draft.title]);
  }

  // Images
  for (const image of draft.images) {
    if (image) {
      tags.push(['image', image]);
    }
  }

  // Recipe tags
  for (const tag of draft.tags) {
    tags.push(['t', `zapcooking-${tag.title.toLowerCase()}`]);
  }

  // Time and servings
  if (draft.preptime) {
    tags.push(['preptime', draft.preptime]);
  }
  if (draft.cooktime) {
    tags.push(['cooktime', draft.cooktime]);
  }
  if (draft.servings) {
    tags.push(['servings', draft.servings]);
  }

  // The text is for other apps. It can't say where every part belongs, loses blank lines,
  // and has the cook's own headings in the notes one size smaller. So web also keeps the parts
  // exactly. Encrypted like the rest.
  const { chefsnotes, ingredients, directions, additionalMarkdown, otherSections, basis } = draft;
  const exact = { chefsnotes, ingredients, directions, additionalMarkdown, otherSections, basis };
  tags.push([EXACT_TAG, JSON.stringify(exact), textHash(content)]);

  return tags;
}

/**
 * Build article tags from draft
 */
function buildArticleTags(draft: ArticleDraft): string[][] {
  const tags: string[][] = [];

  // Custom URL slug (NIP-23 d-tag)
  if (draft.customSlug?.trim()) {
    tags.push(['d', draft.customSlug.trim()]);
  }

  // Title
  if (draft.title) {
    tags.push(['title', draft.title]);
  }

  // Subtitle/Summary
  if (draft.subtitle) {
    tags.push(['summary', draft.subtitle]);
  }

  // Cover image
  if (draft.coverImage) {
    tags.push(['image', draft.coverImage]);
  }

  // Article tag (zapreads)
  tags.push(['t', 'zapreads']);

  // User-defined tags
  for (const tag of draft.tags) {
    if (tag.trim()) {
      tags.push(['t', tag.toLowerCase().trim()]);
    }
  }

  return tags;
}

/**
 * Parse article event data back to draft format
 */
async function parseArticleToDraft(eventData: { kind: number; content: string; tags: string[][]; created_at?: number }, draftId?: string): Promise<ArticleDraft> {
  const tags = eventData.tags || [];
  const content = eventData.content || '';

  // Extract from tags
  const customSlug = tags.find(t => t[0] === 'd')?.[1]?.trim() || '';
  const title = tags.find(t => t[0] === 'title')?.[1] || '';
  const subtitle = tags.find(t => t[0] === 'summary')?.[1] || '';
  const coverImage = tags.find(t => t[0] === 'image')?.[1] || '';

  // Extract user-defined tags (exclude zapreads)
  const userTags = tags
    .filter(t => t[0] === 't' && t[1] !== 'zapreads')
    .map(t => t[1] || '');

  const timestamp = (eventData.created_at || Math.floor(Date.now() / 1000)) * 1000;

  return {
    id: draftId || `draft_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
    title,
    subtitle,
    content,
    coverImage,
    tags: userTags,
    ...(customSlug ? { customSlug } : {}),
    ...(tags.some(t => t[0] === FORMAT_TAG && t[1] === 'markdown') ? { format: 'markdown' as const } : {}),
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

/**
 * Parse recipe event data back to draft format
 */
export function parseRecipeToDraft(eventData: { kind: number; pubkey?: string; content: string; tags: string[][]; created_at?: number }, draftId?: string): RecipeDraft {
  const tags = eventData.tags || [];
  const content = eventData.content || '';

  // Extract from tags
  const title = tags.find(t => t[0] === 'title')?.[1] || '';
  const images = tags.filter(t => t[0] === 'image').map(t => t[1]);
  const preptime = tags.find(t => t[0] === 'preptime')?.[1] || '';
  const cooktime = tags.find(t => t[0] === 'cooktime')?.[1] || '';
  const servings = tags.find(t => t[0] === 'servings')?.[1] || '';
  const identifier = tags.find(t => t[0] === 'd')?.[1];
  const address = `30023:${eventData.pubkey}:${identifier}`;

  // Extract recipe tags
  const recipeTags = tags
    .filter(t => t[0] === 't' && (t[1]?.startsWith('zapcooking-') || t[1]?.startsWith('nostrcooking-')))
    .map(t => {
      const tagName = t[1].replace(/^(zapcooking|nostrcooking)-/, '');
      return { title: tagName.charAt(0).toUpperCase() + tagName.slice(1) };
    });

  // Parse content sections
  const sections = parseRecipeContent(content);

  const timestamp = (eventData.created_at || Math.floor(Date.now() / 1000)) * 1000;

  return {
    id: draftId || `draft_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
    title,
    images,
    tags: recipeTags,
    summary: sections.summary,
    chefsnotes: sections.chefsnotes,
    preptime,
    cooktime,
    servings,
    ingredients: sections.ingredients,
    directions: sections.directions,
    additionalMarkdown: sections.additionalMarkdown,
    ...exactParts(tags, content),
    sourceUrl: normalizeSourceUrl(tags.find(t => t[0] === 'r')?.[1] || '') || undefined,
    publishedAt: recipePublishedAt(tags),
    address: identifier && parseCoordinate(address) ? address : undefined,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

/**
 * Parse recipe markdown content into sections
 */
function parseRecipeContent(content: string): {
  summary: string;
  chefsnotes: string;
  ingredients: string[];
  directions: string[];
  additionalMarkdown: string;
} {
  const result = {
    summary: '',
    chefsnotes: '',
    ingredients: [] as string[],
    directions: [] as string[],
    additionalMarkdown: ''
  };

  if (!content) return result;

  const lines = content.split('\n');
  let currentSection = 'summary';
  let additionalStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lowerLine = line.toLowerCase().trim();

    // Detect section headers
    if (line === ADDITIONAL_HEADING) {
      additionalStart = i + 1;
      break;
    } else if (lowerLine.startsWith("## chef's notes") || lowerLine.startsWith('## chefs notes')) {
      currentSection = 'chefsnotes';
      continue;
    } else if (lowerLine.startsWith('## ingredients')) {
      currentSection = 'ingredients';
      continue;
    } else if (lowerLine.startsWith('## directions') || lowerLine.startsWith('## instructions') || lowerLine.startsWith('## steps')) {
      currentSection = 'directions';
      continue;
    } else if (lowerLine.startsWith('## ') && currentSection === 'directions') {
      // Drafts from before that heading: any other ## header after directions
      additionalStart = i;
      break;
    }

    // Add content to current section
    switch (currentSection) {
      case 'summary':
        if (line.trim()) {
          result.summary += (result.summary ? '\n' : '') + line;
        }
        break;
      case 'chefsnotes':
        if (line.trim()) {
          result.chefsnotes += (result.chefsnotes ? '\n' : '') + line;
        }
        break;
      case 'ingredients':
        if (line.trim().startsWith('- ')) {
          result.ingredients.push(line.trim().substring(2));
        } else if (line.trim().startsWith('* ')) {
          result.ingredients.push(line.trim().substring(2));
        }
        break;
      case 'directions':
        // Match numbered lines like "1. " or "1) "
        const match = line.trim().match(/^\d+[.)]\s*(.+)/);
        if (match) {
          result.directions.push(match[1]);
        }
        break;
    }
  }

  // Capture additional markdown
  if (additionalStart >= 0) {
    result.additionalMarkdown = lines.slice(additionalStart).join('\n');
  }

  return result;
}

// ═══════════════════════════════════════════════════════════════
// FETCH REMOTE DRAFTS
// ═══════════════════════════════════════════════════════════════

/**
 * Fetch all drafts from remote relays
 * Uses deduplication and returns the newest version of each draft
 */
/**
 * Is this wrap a draft of something other than a recipe or an article?
 * Kind 31234 is shared: other clients keep their own drafts under it (Sidecar
 * keeps notes, k=1, and comments, k=1111). Zap Cooking writes k=30023 on
 * every wrap, so a k naming any other kind is another app's draft. A wrap
 * with no k is judged by the event inside once it is decrypted.
 */
export function isForeignDraftKind(kTag: string | undefined, innerKind: number | null): boolean {
  if (kTag !== undefined) return kTag.trim() !== String(KIND_RECIPE);
  return innerKind !== null && innerKind !== KIND_RECIPE;
}

/** The drafts this app can open, and the d-tags of the ones it cannot. */
export interface RemoteDraftSet {
  drafts: RemoteDraft[];
  /** d-tags of other apps' drafts (see isForeignDraftKind). Never parse,
   * republish or tombstone these: they are not ours to touch. */
  foreignIds: string[];
  /** False when the read failed or timed out: what's missing is then not known to be gone. */
  complete: boolean;
}

export async function fetchRemoteDrafts(): Promise<RemoteDraft[]> {
  return (await fetchRemoteDraftSet()).drafts;
}

export async function fetchRemoteDraftSet(): Promise<RemoteDraftSet> {
  const none: RemoteDraftSet = { drafts: [], foreignIds: [], complete: false };
  if (!browser) return none;

  const pubkey = get(userPublickey);
  if (!pubkey) {
    console.log('[NIP-37] Cannot fetch drafts: not logged in');
    return none;
  }

  if (!hasEncryptionSupport()) {
    console.log('[NIP-37] Cannot fetch drafts: encryption not supported');
    return none;
  }

  // Dedupe in-flight fetches
  if (fetchInProgress?.pubkey === pubkey) {
    return fetchInProgress.drafts;
  }

  const mine = { pubkey, drafts: Promise.resolve<RemoteDraftSet>(none) };
  fetchInProgress = mine;
  mine.drafts = (async (): Promise<RemoteDraftSet> => {
    const fetchedAt = Date.now();
    try {
      await ndkReady;
      const ndkInstance = getNdkInstance();

      // Get private relays
      const relays = await getPrivateRelays(pubkey);

      console.log('[NIP-37] Fetching drafts from relays:', relays);

      // Create relay set
      const relaySet = NDKRelaySet.fromRelayUrls(relays, ndkInstance);

      // Fetch kind 31234 events for both recipe and article drafts
      const filter: NDKFilter = {
        kinds: [KIND_DRAFT_WRAP],
        authors: [pubkey]
        // Don't filter by #k - fetch all drafts and filter by #draft-type tag
      };

      const events = await Promise.race([
        ndkInstance.fetchEvents(filter, {}, relaySet),
        new Promise<Set<NDKEvent>>((_, reject) =>
          setTimeout(() => reject(new Error('Timeout')), NETWORK_TIMEOUT_MS)
        )
      ]);

      console.log(`[NIP-37] Fetched ${events.size} draft events`);

      // Process and deduplicate drafts
      const draftsMap = new Map<string, RemoteDraft>();
      const foreignIds = new Set<string>();
      const legacyByEventId = new Map<string, { event: NDKEvent; plaintext: string; source: DecryptSource }>();
      const now = Date.now();
      let skippedExpired = 0;
      let skippedDeleted = 0;

      for (const event of events) {
        // Get d-tag (draft identifier)
        const dTag = event.tags.find(t => t[0] === 'd')?.[1];
        if (!dTag) continue;

        // Another app's draft: noted, never parsed (a Sidecar note read as a
        // recipe was an "Untitled Draft" card under the note's own d-tag).
        // Checked before the blank and expiry checks, so a deleted one is
        // still known as not ours and a stale local copy of it is dropped.
        const kTag = event.tags.find(t => t[0] === 'k')?.[1];
        if (isForeignDraftKind(kTag, null)) {
          foreignIds.add(dTag);
          continue;
        }

        // Check expiration
        const expirationTag = event.tags.find(t => t[0] === 'expiration');
        const expiresAt = expirationTag ? parseInt(expirationTag[1]) * 1000 : null;

        if (expiresAt && expiresAt < now) {
          skippedExpired++;
          continue;
        }

        // Check if content is empty (deletion marker)
        if (!event.content || event.content.trim() === '') {
          skippedDeleted++;
          continue;
        }

        // Determine draft type from tags
        const draftTypeTag = event.tags.find(t => t[0] === 'draft-type');
        const draftType: 'recipe' | 'article' = draftTypeTag?.[1] === 'article' ? 'article' : 'recipe';

        // Decrypt content
        const decrypted = await decryptDraftContent(event.content, pubkey, draftType);
        if (!decrypted) continue;
        if (isForeignDraftKind(kTag, decrypted.innerKind)) {
          foreignIds.add(dTag);
          continue;
        }
        const { draft } = decrypted;
        if (decrypted.source !== 'session') {
          legacyByEventId.set(event.id, { event, ...decrypted });
        }

        // Use d-tag as draft ID
        draft.id = dTag;

        const eventCreatedAt = (event.created_at || 0) * 1000;

        // Keep newest version
        const existing = draftsMap.get(dTag);
        if (!existing || eventCreatedAt > existing.createdAt) {
          draftsMap.set(dTag, {
            id: dTag,
            eventId: event.id,
            draft,
            draftType,
            createdAt: eventCreatedAt,
            expiresAt
          });
        }
      }

      // A d-tag is ours or not as a whole: one foreign copy keeps every copy
      // of it out of the recipe and article stores.
      for (const id of foreignIds) draftsMap.delete(id);
      const drafts = [...draftsMap.values()];

      // Newest versions encrypted under a legacy key (#897): republish them
      // under the session key. Background; the fetch result doesn't wait.
      const legacy = drafts.flatMap((d) => legacyByEventId.get(d.eventId) ?? []);
      if (legacy.length > 0) void migrateLegacyDraftWraps(pubkey, legacy, fetchedAt);

      if (skippedDeleted > 0 || skippedExpired > 0) {
        console.log(`[NIP-37] Skipped ${skippedDeleted} deleted, ${skippedExpired} expired drafts`);
      }
      if (foreignIds.size > 0) {
        console.log(`[NIP-37] Left ${foreignIds.size} other app draft(s) alone`);
      }
      console.log(`[NIP-37] Processed ${drafts.length} unique drafts`);

      return { drafts, foreignIds: [...foreignIds], complete: true };
    } catch (e) {
      console.error('[NIP-37] Failed to fetch drafts:', e);
      return none;
    } finally {
      if (fetchInProgress === mine) fetchInProgress = null;
    }
  })();

  return mine.drafts;
}

/**
 * The newest copy of each of these drafts on the author's draft relays, also a
 * deleted one (its content is blank). Each relay is asked by itself, because a
 * read of all of them can end before the slower ones have answered. Null when
 * fewer than half of them answered: a draft that isn't here may still be there.
 */
export async function findDraftCopies(
  pubkey: string,
  ids: string[]
): Promise<Map<string, { createdAt: number; foreign: boolean; deleted?: boolean }> | null> {
  try {
    await ndkReady;
    const ndkInstance = getNdkInstance();
    const relays = await getPrivateRelays(pubkey);
    const copies = new Map<string, { createdAt: number; foreign: boolean; deleted?: boolean }>();
    const ask = (url: string) =>
      new Promise<boolean>((resolve) => {
        const sub = ndkInstance.subscribe(
          { kinds: [KIND_DRAFT_WRAP], authors: [pubkey], '#d': ids },
          {
            closeOnEose: true,
            groupable: false,
            cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY
          },
          NDKRelaySet.fromRelayUrls([url], ndkInstance)
        );
        const finish = (answered: boolean) => {
          clearTimeout(timer);
          resolve(answered);
          sub.stop();
        };
        const timer = setTimeout(() => finish(false), NETWORK_TIMEOUT_MS);
        sub.on('event', (event: NDKEvent) => {
          const tag = (name: string) => event.tags.find((t) => t[0] === name)?.[1];
          const id = tag('d') ?? '';
          const createdAt = (event.created_at ?? 0) * 1000;
          if (createdAt <= (copies.get(id)?.createdAt ?? -1)) return;
          copies.set(id, {
            createdAt,
            foreign: isForeignDraftKind(tag('k'), null),
            deleted: !event.content.trim()
          });
        });
        sub.on('eose', () => finish(true));
      });
    const answered = (await Promise.all(relays.map(ask))).filter(Boolean).length;
    return answered > 0 && answered * 2 >= relays.length ? copies : null;
  } catch (e) {
    console.error('[NIP-37] Failed to look for drafts by id:', e);
    return null;
  }
}

/**
 * Which drafts relays have for `pubkey`, and from when. Nothing is decrypted, so
 * the signer isn't asked for anything. Relays that didn't answer are left out.
 */
export async function findRemoteDrafts(
  pubkey: string
): Promise<Pick<RemoteDraft, 'id' | 'draftType' | 'createdAt' | 'expiresAt'>[]> {
  try {
    await ndkReady;
    const ndkInstance = getNdkInstance();
    const relaySet = NDKRelaySet.fromRelayUrls(await getPrivateRelays(pubkey), ndkInstance);
    const events = await Promise.race([
      ndkInstance.fetchEvents({ kinds: [KIND_DRAFT_WRAP], authors: [pubkey] }, {}, relaySet),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timeout')), NETWORK_TIMEOUT_MS)
      )
    ]);
    const tag = (event: NDKEvent, name: string) => event.tags.find((t) => t[0] === name)?.[1];
    return [...events]
      .filter((event) => event.content.trim())
      .map((event) => ({
        id: tag(event, 'd') ?? '',
        draftType: tag(event, 'draft-type') === 'article' ? 'article' : 'recipe',
        createdAt: (event.created_at ?? 0) * 1000,
        expiresAt: Number(tag(event, 'expiration')) * 1000 || null
      }));
  } catch (e) {
    console.error('[NIP-37] Failed to look for drafts:', e);
    return [];
  }
}

/**
 * Re-encrypt legacy-decrypted draft wraps (#897) under the session key and
 * republish them. The original plaintext and tags (d, k, draft-type,
 * expiration) are kept exactly — rebuilding through publishDraft would
 * round-trip the draft through the parser and reset its expiration. Same
 * guards and relays as publishDraft.
 *
 * Never supersedes a newer version: the replacement is dated one second
 * after the copy it was decrypted from, so any later edit or deletion
 * (whatever order the publishes land in) still wins on the relays, and a
 * draft with a local edit pending or written since the fetch is skipped.
 */
async function migrateLegacyDraftWraps(
  pubkey: string,
  wraps: Array<{ event: NDKEvent; plaintext: string; source: DecryptSource }>,
  fetchedAt: number
): Promise<void> {
  if (get(userPublickey) !== pubkey || !hasEncryptionSupport()) return;
  try {
    const ndkInstance = getNdkInstance();
    const relays = await getPrivateRelays(pubkey);
    for (const { event, plaintext, source } of wraps) {
      const dTag = event.tags.find((t) => t[0] === 'd')?.[1] ?? '';
      const superseded = () =>
        publishDebounceTimers.has(dTag) || (lastDraftWriteAt.get(dTag) ?? 0) >= fetchedAt;
      if (superseded()) continue;

      const { ciphertext } = await askToUpload(pubkey, () => encrypt(pubkey, plaintext));
      const wrap = new NDKEvent(ndkInstance);
      wrap.kind = KIND_DRAFT_WRAP;
      wrap.content = ciphertext;
      wrap.tags = event.tags.map((t) => [...t]);
      wrap.created_at = (event.created_at ?? 0) + 1;
      await askToUpload(pubkey, () => signAs(wrap, pubkey));
      if (superseded()) continue;
      await wrap.publish(NDKRelaySet.fromRelayUrls(relays, ndkInstance));
      noteLegacyMigration('draft', source);
    }
  } catch (e) {
    console.warn('[NIP-37] Legacy-encrypted draft not migrated:', (e as Error)?.message);
  }
}

// ═══════════════════════════════════════════════════════════════
// PUBLISH DRAFT
// ═══════════════════════════════════════════════════════════════

/**
 * Publish a draft to remote relays (with debouncing)
 * @param onDone - Told how it went, once it has been tried.
 */
export function publishDraftDebounced(
  draft: RecipeDraft,
  author: string,
  onDone: (success: boolean) => void = () => {}
): void {
  if (!browser || !author || get(userPublickey) !== author || !hasEncryptionSupport()) return;

  // Clear existing timer for this draft
  const existingTimer = publishDebounceTimers.get(draft.id);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  // Set new debounce timer
  const timer = setTimeout(() => {
    publishDebounceTimers.delete(draft.id);
    publishDraft(draft, author)
      .catch((e) => {
        console.error('[NIP-37] Debounced publish failed:', e);
        return false;
      })
      .then(onDone);
  }, PUBLISH_DEBOUNCE_MS);

  publishDebounceTimers.set(draft.id, timer);
}

/**
 * Immediately publish a draft to remote relays
 * @param changedAt - When it was last changed (ms). Dated then, and not when the
 * signer got to it, an older copy can't replace a newer one there.
 */
export async function publishDraft(
  draft: RecipeDraft,
  author: string,
  changedAt: number = Math.min(draft.updatedAt, Date.now())
): Promise<boolean> {
  if (!browser) return false;

  const pubkey = author;
  if (!pubkey || get(userPublickey) !== pubkey) {
    console.error('[NIP-37] Cannot publish draft: its author is not logged in');
    return false;
  }

  if (!hasEncryptionSupport()) {
    console.error('[NIP-37] Cannot publish draft: encryption not supported');
    return false;
  }

  // Last line of defence: a content-less draft never becomes a relay write
  if (!hasRecipeDraftContent(draft)) {
    console.log(`[NIP-37] Skipping publish of empty draft ${draft.id}`);
    return false;
  }
  lastDraftWriteAt.set(draft.id, Date.now());
  wanted.set(draft.id, 'uploaded');

  try {
    await ndkReady;
    const ndkInstance = getNdkInstance();

    // Encrypt draft content
    const encryptedContent = await askToUpload(pubkey, () => encryptDraftContent(draft, pubkey));

    // Create kind 31234 event
    const event = new NDKEvent(ndkInstance);
    event.kind = KIND_DRAFT_WRAP;
    event.content = encryptedContent;

    // Calculate expiration (90 days from now)
    const expirationTime = Math.floor(Date.now() / 1000) + (DEFAULT_EXPIRATION_DAYS * 24 * 60 * 60);

    event.tags = [
      ['d', draft.id],                           // Addressable identifier
      ['k', String(KIND_RECIPE)],                // Draft kind
      ['draft-type', 'recipe'],                  // Draft type
      ['expiration', String(expirationTime)]     // NIP-40 expiration
    ];

    // Sign the event
    await askToUpload(pubkey, () =>
      signAs(event, pubkey, { id: draft.id, want: 'uploaded', changedAt })
    );

    // Get private relays
    const relays = await getPrivateRelays(pubkey);

    console.log('[NIP-37] Publishing draft to relays:', relays);

    // Publish to private relays
    const relaySet = NDKRelaySet.fromRelayUrls(relays, ndkInstance);
    await event.publish(relaySet);

    console.log(`[NIP-37] Draft published: ${draft.id}`);
    return true;
  } catch (e) {
    console.error('[NIP-37] Failed to publish draft:', e);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════
// DELETE DRAFT
// ═══════════════════════════════════════════════════════════════

/**
 * Publish an article draft to remote relays (with debouncing)
 * @param changedAt - As for publishDraft
 * @param onDone - As for publishDraftDebounced
 */
export function publishArticleDraftDebounced(
  draft: ArticleDraft,
  author: string,
  changedAt?: number,
  onDone: (success: boolean) => void = () => {}
): void {
  if (!browser || !author || get(userPublickey) !== author || !hasEncryptionSupport()) return;

  // Clear existing timer for this draft
  const existingTimer = publishDebounceTimers.get(draft.id);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  // Set new debounce timer
  const timer = setTimeout(() => {
    publishDebounceTimers.delete(draft.id);
    publishArticleDraft(draft, author, changedAt)
      .catch((e) => {
        console.error('[NIP-37] Debounced article publish failed:', e);
        return false;
      })
      .then(onDone);
  }, PUBLISH_DEBOUNCE_MS);

  publishDebounceTimers.set(draft.id, timer);
}

/**
 * Immediately publish an article draft to remote relays
 * @param changedAt - As for publishDraft
 */
export async function publishArticleDraft(
  draft: ArticleDraft,
  author: string,
  changedAt: number = Math.min(draft.updatedAt, Date.now())
): Promise<boolean> {
  if (!browser) return false;

  const pubkey = author;
  if (!pubkey || get(userPublickey) !== pubkey) {
    console.error('[NIP-37] Cannot publish article draft: its author is not logged in');
    return false;
  }

  if (!hasEncryptionSupport()) {
    console.error('[NIP-37] Cannot publish article draft: encryption not supported');
    return false;
  }

  if (!hasArticleDraftContent(draft)) {
    console.log(`[NIP-37] Skipping publish of empty article draft ${draft.id}`);
    return false;
  }
  lastDraftWriteAt.set(draft.id, Date.now());
  wanted.set(draft.id, 'uploaded');

  try {
    await ndkReady;
    const ndkInstance = getNdkInstance();

    // Encrypt draft content
    const encryptedContent = await encryptArticleDraftContent(draft, pubkey);

    // Create kind 31234 event
    const event = new NDKEvent(ndkInstance);
    event.kind = KIND_DRAFT_WRAP;
    event.content = encryptedContent;

    // Calculate expiration (90 days from now)
    const expirationTime = Math.floor(Date.now() / 1000) + (DEFAULT_EXPIRATION_DAYS * 24 * 60 * 60);

    event.tags = [
      ['d', draft.id],                           // Addressable identifier
      ['k', String(30023)],                      // Draft kind (same as recipes)
      ['draft-type', 'article'],                 // Draft type to distinguish from recipes
      ['expiration', String(expirationTime)]     // NIP-40 expiration
    ];

    // Sign the event
    await askToUpload(pubkey, () =>
      signAs(event, pubkey, { id: draft.id, want: 'uploaded', changedAt })
    );

    // Get private relays
    const relays = await getPrivateRelays(pubkey);

    console.log('[NIP-37] Publishing article draft to relays:', relays);

    // Publish to private relays
    const relaySet = NDKRelaySet.fromRelayUrls(relays, ndkInstance);
    await event.publish(relaySet);

    console.log(`[NIP-37] Article draft published: ${draft.id}`);
    return true;
  } catch (e) {
    console.error('[NIP-37] Failed to publish article draft:', e);
    return false;
  }
}

/**
 * Delete a draft from remote relays
 * Per NIP-37, this is done by publishing an event with empty content
 * @param remoteAt - The date (ms) of the copy there, if known: the deletion has to be newer
 * @returns The deletion's date (ms) once a relay has taken it, or false
 */
export async function deleteDraftRemote(
  draftId: string,
  draftType: 'recipe' | 'article',
  author: string,
  remoteAt: number = 0
): Promise<number | false> {
  if (!browser) return false;

  const pubkey = author;
  if (!pubkey || get(userPublickey) !== pubkey) {
    console.error('[NIP-37] Cannot delete draft: its author is not logged in');
    return false;
  }
  lastDraftWriteAt.set(draftId, Date.now());
  wanted.set(draftId, 'deleted');

  try {
    await ndkReady;
    const ndkInstance = getNdkInstance();

    // Create kind 31234 event with empty content (deletion marker)
    const event = new NDKEvent(ndkInstance);
    event.kind = KIND_DRAFT_WRAP;
    event.content = '';  // Empty content = deletion
    event.tags = [
      ['d', draftId],
      ['k', String(30023)],
      ['draft-type', draftType]
    ];

    // Sign the event
    await signAs(event, pubkey, {
      id: draftId,
      want: 'deleted',
      after: Math.floor(remoteAt / 1000)
    });

    // Get private relays
    const relays = await getPrivateRelays(pubkey);

    // Publish to private relays
    const relaySet = NDKRelaySet.fromRelayUrls(relays, ndkInstance);
    await event.publish(relaySet);

    console.log(`[NIP-37] Draft deleted: ${draftId}`);
    return (event.created_at ?? 0) * 1000;
  } catch (e) {
    console.error('[NIP-37] Failed to delete draft:', e);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════
// UTILITIES
// ═══════════════════════════════════════════════════════════════

/**
 * Check if NIP-37 draft sync is available
 */
export function isDraftSyncAvailable(): boolean {
  if (!browser) return false;

  const pubkey = get(userPublickey);
  return !!pubkey && hasEncryptionSupport();
}

/**
 * Cancel pending publish for a draft
 */
export function cancelPendingPublish(draftId: string): void {
  const timer = publishDebounceTimers.get(draftId);
  if (timer) {
    clearTimeout(timer);
    publishDebounceTimers.delete(draftId);
  }
}

/**
 * Flush all pending publishes immediately
 */
export async function flushPendingPublishes(): Promise<void> {
  // This would need draft data stored somewhere - for now just clear timers
  for (const [draftId, timer] of publishDebounceTimers) {
    clearTimeout(timer);
    publishDebounceTimers.delete(draftId);
  }
}

/**
 * Clear cached private relay list
 */
export function clearPrivateRelayCache(): void {
  cachedPrivateRelays = null;
}
