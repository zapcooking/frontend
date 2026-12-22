import { writable, get } from 'svelte/store';
import { browser } from '$app/environment';
import { ndk, userPublickey, ensureNdkConnected } from '$lib/nostr';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { OwnListError, editOwnList, rememberOwnList, type OwnList } from '$lib/ownListEdit';
import { addClientTagToEvent } from '$lib/nip89';
import { showToast } from '$lib/toast';

/**
 * Note bookmarks — the note action bar's bookmark button.
 *
 * Writes the same list the iOS client reads: NIP-51 kind 30003 "bookmark
 * set" with d-tag `bookmarks` (iOS derives the d-tag by slugifying the
 * list name, so a web list named "Bookmarks" IS an iOS list named
 * "Bookmarks") and one public `e` tag per saved note id. iOS's
 * `listsContaining(noteId:)` matches any 30003 list, so a note saved here
 * shows bookmarked there, and vice versa.
 *
 * Optimistic toggle: the icon flips immediately, then the one change goes
 * onto the list as the relays have it ($lib/ownListEdit). A change that
 * wasn't saved flips back and toasts.
 */

const LIST: OwnList = { kind: 30003, dTag: 'bookmarks', name: 'saved notes' };
// Only used when creating a brand-new list — an existing event keeps its
// own title.
const LIST_TITLE = 'Bookmarks';

/** The saved note ids in a list. */
const idsIn = (tags: string[][]) =>
  new Set(tags.filter((t) => t[0] === 'e' && t[1]).map((t) => t[1].toLowerCase()));

interface NoteBookmarksState {
  /** Lowercased note ids currently saved. */
  ids: Set<string>;
  loaded: boolean;
  loading: boolean;
  /** Pubkey the current state was loaded for (resets on account switch). */
  pubkey: string | null;
}

function createNoteBookmarksStore() {
  const { subscribe, set, update } = writable<NoteBookmarksState>({
    ids: new Set(),
    loaded: false,
    loading: false,
    pubkey: null
  });

  let inflight: Promise<void> | null = null;
  // Account the in-flight load is for: a sign-in can switch accounts while a
  // load started from the stored pubkey (e.g. a locked passkey session) is
  // still running, and its result must never answer for the new account.
  let inflightPubkey: string | null = null;
  /** What the list held when last read or saved. */
  let confirmed = new Set<string>();
  /** Taps still being saved: note id → what the tap asked for. */
  let pending = new Map<string, { saved: boolean }>();

  /** Show the list with the taps still being saved on top. */
  function show(pubkey: string) {
    const ids = new Set(confirmed);
    for (const [id, tap] of pending) {
      if (tap.saved) ids.add(id);
      else ids.delete(id);
    }
    set({ ids, loaded: true, loading: false, pubkey });
  }

  /**
   * The user's bookmark-set event, or null when they have none yet.
   *
   * Collects through EOSE plus a short grace period and keeps the newest
   * copy by created_at: a fast relay answering with an older replaceable
   * event must not win over a slower relay holding the newer one.
   * For what the screen shows: an edit reads the list again.
   */
  async function fetchListEvent(pubkey: string): Promise<NDKEvent | null> {
    const ndkInstance = get(ndk);
    if (!ndkInstance) return null;
    await ensureNdkConnected();
    return new Promise<NDKEvent | null>((resolve) => {
      let newest: NDKEvent | null = null;
      let settled = false;
      const sub = ndkInstance.subscribe(
        { kinds: [LIST.kind], authors: [pubkey], '#d': [LIST.dTag!], limit: 1 },
        { closeOnEose: true }
      );
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        try {
          sub.stop();
        } catch {
          /* already closed via closeOnEose */
        }
        resolve(newest);
      };
      // Hard cap; the normal exit is EOSE + grace for late relays.
      const hardTimer = setTimeout(finish, 6000);
      sub.on('event', (event: NDKEvent) => {
        if (!newest || (event.created_at ?? 0) > (newest.created_at ?? 0)) newest = event;
      });
      sub.on('eose', () => setTimeout(finish, 800));
    });
  }

  async function load(): Promise<void> {
    const pubkey = get(userPublickey);
    if (!browser || !pubkey) {
      confirmed = new Set();
      pending = new Map();
      set({ ids: new Set(), loaded: false, loading: false, pubkey: null });
      return;
    }
    if (inflight) {
      if (inflightPubkey === pubkey) return inflight;
      // Another account's load is still running: let it finish (its result
      // is discarded below), then load this one.
      await inflight.catch(() => {});
      return load();
    }

    const current = get({ subscribe });
    if (current.loaded && current.pubkey === pubkey) return;

    inflightPubkey = pubkey;
    inflight = (async () => {
      update((s) => ({ ...s, loading: true }));
      try {
        const event = await fetchListEvent(pubkey);
        // Signed in as someone else meanwhile: drop it, keep nothing.
        if (get(userPublickey) !== pubkey) return;
        rememberOwnList(pubkey, LIST, event);
        confirmed = idsIn(event?.tags ?? []);
        pending = new Map();
        show(pubkey);
      } catch (error) {
        console.warn('[NoteBookmarks] load failed:', error);
        if (get(userPublickey) === pubkey) {
          confirmed = new Set();
          pending = new Map();
          show(pubkey);
        }
      } finally {
        inflight = null;
        inflightPubkey = null;
      }
    })();
    return inflight;
  }

  /** Save or unsave one note. True when the list is now as asked. */
  async function setSaved(pubkey: string, id: string, saved: boolean): Promise<boolean> {
    const tap = { saved };
    pending.set(id, tap);
    show(pubkey);
    const done = () => {
      // A later tap on the same note, or another account's list, is not ours to end.
      if (pending.get(id) === tap) pending.delete(id);
    };
    try {
      const { list } = await editOwnList(get(ndk), pubkey, LIST, (base) => {
        const content = base?.content ?? '';
        const isNote = (t: string[]) => t[0] === 'e' && t[1]?.toLowerCase() === id;
        if (!base) {
          if (!saved) return null;
          const first = {
            tags: [
              ['d', LIST.dTag!],
              ['title', LIST_TITLE],
              ['e', id]
            ]
          };
          addClientTagToEvent(first as NDKEvent);
          return { ...first, content };
        }
        if (base.tags.some(isNote) === saved) return null;
        return {
          tags: saved ? [...base.tags, ['e', id]] : base.tags.filter((t) => !isNote(t)),
          content
        };
      });
      done();
      if (get(userPublickey) === pubkey && get({ subscribe }).pubkey === pubkey) {
        confirmed = idsIn(list?.tags ?? []);
        show(pubkey);
      }
      return true;
    } catch (error) {
      console.warn('[NoteBookmarks] not saved:', error);
      done();
      if (get(userPublickey) === pubkey && get({ subscribe }).pubkey === pubkey) show(pubkey);
      showToast(
        'error',
        error instanceof OwnListError ? error.message : "Couldn't save bookmark — please try again."
      );
      return false;
    }
  }

  return {
    subscribe,

    /** Load the member's bookmark set once per session/account. */
    load,

    /**
     * Toggle a note's bookmark. Optimistic: the state flips first, and
     * flips back when the change wasn't saved. Resolves with whether the
     * note is saved now.
     */
    async toggle(noteId: string): Promise<boolean> {
      const pubkey = get(userPublickey);
      if (!browser || !pubkey) {
        showToast('info', 'Log in to save notes');
        return false;
      }

      await load();
      const state = get({ subscribe });
      // The state must be this account's: never flip (and republish) a
      // set that was loaded for someone else.
      if (state.pubkey !== pubkey || get(userPublickey) !== pubkey) return false;
      const id = noteId.toLowerCase();
      const saved = !state.ids.has(id);
      return (await setSaved(pubkey, id, saved)) ? saved : !saved;
    },

    /**
     * Save a note unless this account already has it — the resume path
     * after a fresh sign-in, which must never unsave (the account may have
     * saved it from another device). True when the note ends up saved.
     */
    async ensureSaved(noteId: string): Promise<boolean> {
      const pubkey = get(userPublickey);
      if (!browser || !pubkey) return false;
      await load();
      const state = get({ subscribe });
      if (state.pubkey !== pubkey || get(userPublickey) !== pubkey) return false;
      const id = noteId.toLowerCase();
      return state.ids.has(id) || setSaved(pubkey, id, true);
    }
  };
}

export const noteBookmarksStore = createNoteBookmarksStore();
