/**
 * Where unfinished posts, recipes and articles are kept in this browser: one
 * place per account, so nobody else who signs in here sees, saves over or
 * uploads them. Signing out leaves them for their author to come back to.
 *
 * Two kinds have no author on them:
 * - Drafts from before this, all in one place. They go to the account that was
 *   last signed in. If that isn't known they are kept, but shown to nobody.
 * - Drafts written while signed out. They go to whoever signs in next.
 * Either could be someone else's, so `localOnly` recipes and articles aren't
 * uploaded until the cook saves them.
 */
import { browser } from '$app/environment';

export const RECIPE_DRAFTS = 'zapcooking_recipe_drafts';
export const ARTICLE_DRAFTS = 'zapcooking_article_drafts';
export const NOTE_DRAFT = 'zapcooking_note_draft';
export const MONO_LEGACY_DRAFT = 'zapcooking_mono_draft';
export const MONO_LEGACY_RECIPE_DRAFT = 'zapcooking_mono_recipe_draft';
export const MONO_LEGACY_ARTICLE_DRAFT = 'zapcooking_mono_article_draft';
const OLD_DRAFTS_OWNER = 'zapcooking_old_drafts_owner';

/** How long relays keep an uploaded draft (DEFAULT_EXPIRATION_DAYS in nip37DraftService). */
export const RELAYS_KEEP_MS = 90 * 24 * 60 * 60 * 1000;

/** Where `owner`'s drafts are; '' is nobody signed in. */
export const draftKey = (base: string, owner: string) => `${base}:${owner || 'signed-out'}`;

const read = (key: string) => (browser ? localStorage.getItem(key) : null);

/** Save, and check that it was. */
function write(key: string, value: string): boolean {
  if (!browser) return false;
  try {
    localStorage.setItem(key, value);
    return localStorage.getItem(key) === value;
  } catch (error) {
    console.error('[Drafts] Not saved:', error);
    return false;
  }
}

/**
 * Note whose the old drafts are. Runs as the app loads, because the record of
 * the last account is replaced as soon as someone signs in.
 */
export function rememberOldDraftsOwner(): void {
  if (!browser) return;
  try {
    const left = [
      RECIPE_DRAFTS,
      ARTICLE_DRAFTS,
      NOTE_DRAFT,
      MONO_LEGACY_DRAFT,
      MONO_LEGACY_RECIPE_DRAFT,
      MONO_LEGACY_ARTICLE_DRAFT
    ].some((key) => read(key) !== null);
    if (!left) localStorage.removeItem(OLD_DRAFTS_OWNER);
    else if (!read(OLD_DRAFTS_OWNER)) {
      const last =
        read('nostrcooking_lastUserPubkey') || read('nostrcooking_loggedInPublicKey') || 'unknown';
      write(OLD_DRAFTS_OWNER, last);
    }
  } catch {
    // No storage: no drafts either.
  }
}
rememberOldDraftsOwner();

/** Whether `owner` is the recorded author of unscoped legacy drafts in this browser. */
export function isOldDraftsOwner(owner: string): boolean {
  if (!browser || !owner) return false;
  try {
    return read(OLD_DRAFTS_OWNER) === owner;
  } catch {
    return false;
  }
}

/** The places to take drafts in from when `owner` is signed in. */
function unclaimed(base: string, owner: string): string[] {
  if (!owner) return [];
  return [draftKey(base, ''), ...(read(OLD_DRAFTS_OWNER) === owner ? [base] : [])];
}

// ── Recipes and articles: a list ────────────────────────────────────

export interface StoredDraft {
  id: string;
  updatedAt: number;
  /** Its author isn't certain: not uploaded until the cook saves it. */
  localOnly?: boolean;
}

function parseList<T>(raw: string | null): T[] {
  const parsed = raw ? JSON.parse(raw) : [];
  return Array.isArray(parsed) ? parsed : [];
}

/** `owner`'s list, just as it's saved. */
export function readDraftList<T>(base: string, owner: string): T[] {
  try {
    return parseList<T>(read(draftKey(base, owner)));
  } catch (error) {
    console.error('[Drafts] Could not read drafts:', error);
    return [];
  }
}

/** `owner`'s drafts, taking in any that go to them. */
export function loadDraftList<T extends StoredDraft>(base: string, owner: string): T[] {
  if (!browser) return [];
  let list = readDraftList<T>(base, owner);
  for (const from of unclaimed(base, owner)) {
    try {
      const raw = read(from);
      if (raw === null) continue;
      const both = new Map(list.map((d) => [d.id, d]));
      for (const draft of parseList<T>(raw)) {
        const mine = both.get(draft.id);
        if (!mine || draft.updatedAt > mine.updatedAt)
          both.set(draft.id, { ...draft, localOnly: true });
      }
      list = [...both.values()];
      // Only let go of them once they're safely in their new place.
      if (saveDraftList(base, owner, list)) localStorage.removeItem(from);
    } catch (error) {
      console.error('[Drafts] Could not take in drafts:', error);
    }
  }
  return list;
}

export function saveDraftList<T>(base: string, owner: string, list: T[]): boolean {
  return write(draftKey(base, owner), JSON.stringify(list));
}

// ── The composer's post: one at a time ──────────────────────────────

/** Posts that had to make way for another. Each comes back once there's room. */
const waitingKey = (owner: string) => `${draftKey(NOTE_DRAFT, owner)}:waiting`;

const isUsable = (raw: string | null): raw is string => {
  try {
    const draft = raw && JSON.parse(raw);
    // One marked as a reschedule is a copy of a post that is still scheduled.
    return !!draft && typeof draft === 'object' && !draft.rescheduling;
  } catch {
    return false;
  }
};

/** `owner`'s unfinished post, as the composer stored it. */
export function readNoteDraft(owner: string): string | null {
  if (!browser) return null;
  try {
    const key = draftKey(NOTE_DRAFT, owner);
    const waiting = parseList<string>(read(waitingKey(owner)));
    const wait = (raw: string) => write(waitingKey(owner), JSON.stringify([...waiting, raw]));
    const [signedOut, old] = unclaimed(NOTE_DRAFT, owner);
    for (const from of [signedOut, old]) {
      const raw = from ? read(from) : null;
      if (!from || raw === null) continue;
      if (isUsable(raw)) {
        const mine = read(key);
        // Just written while signed out: that's the one to go on with.
        const makeWay = mine !== null && (from === signedOut ? mine : raw);
        if (makeWay) {
          if (!wait(makeWay)) continue;
          waiting.push(makeWay);
        }
        if (makeWay !== raw && !write(key, raw)) continue;
      }
      localStorage.removeItem(from);
    }
    if (read(key) === null && waiting.length && write(key, waiting[0])) {
      write(waitingKey(owner), JSON.stringify(waiting.slice(1)));
    }
    return read(key);
  } catch {
    return null;
  }
}
