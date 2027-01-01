/**
 * Signing out deletes what hasn't been sent yet, so every sign-out button asks
 * here first. Nothing unsent: no question. Unsaved My Kitchen changes can be saved
 * from the question. Last, and whatever the answer so far: a Spark wallet without a
 * backup, whose recovery phrase goes too. Drawn by SignOutWarning.svelte.
 */
import { get, writable, type Readable } from 'svelte/store';
import { readKept, type Copies } from '$lib/keptChanges';
import { KITCHEN_KINDS, type KitchenKind } from '$lib/kitchenSaveStatus';
import { userPublickey } from '$lib/nostr';
import { publishQueue } from '$lib/publishQueue';
import { hasSavedPhrase, isPhraseBackedUp } from '$lib/savedPhrase';
import type { SignOutState, SignOutStep } from '$lib/signOutCopy';
import type { SaveStatus } from '$lib/stores/unsentChanges';
import { openWallet } from '$lib/wallet/walletModalStore';

export interface SignOutQuestion extends SignOutState {
  answer: (signOut: boolean) => void;
  /** Save the changes, then sign out if nothing unsent is left. */
  save: () => void;
  /** Stay signed in, and open the wallet. */
  backUp: () => void;
}

export const signOutWarning = writable<SignOutQuestion | null>(null);

async function countPosts(): Promise<number> {
  try {
    return await publishQueue.countUnsent();
  } catch (error) {
    // Being unable to read the queue must not keep anyone signed in.
    console.warn('[SignOut] Could not count unsent items:', error);
    return 0;
  }
}

/** What each store has for this. */
interface KitchenStore {
  unsent(): Promise<{ unsaved: boolean; unopened: number }>;
  saveEverything(): Promise<void>;
  clear(deleting: boolean): void;
  saveStatus: Readable<SaveStatus>;
}
/** Not part of every page, so these are only loaded here. */
const KITCHEN: Record<
  KitchenKind,
  {
    load: () => Promise<KitchenStore>;
    /** What's kept for an account that isn't the one this page shows. */
    kept: (pubkey: string) => Promise<Copies<unknown>>;
  }
> = {
  planner: {
    load: async () => (await import('$lib/stores/plannerStore')).plannerStore,
    kept: async (pubkey) =>
      readKept(pubkey, 'planner', (await import('$lib/mealplan/keptWeek')).parseKeptWeek)
  },
  grocery: {
    load: async () => (await import('$lib/stores/groceryStore')).groceryStore,
    kept: async (pubkey) =>
      readKept(pubkey, 'grocery', (await import('$lib/grocery/keptList')).parseKeptList)
  },
  pantry: {
    load: async () => (await import('$lib/stores/pantryStore')).pantryStore,
    kept: async (pubkey) =>
      readKept(pubkey, 'pantry', (await import('$lib/pantry/keptPantry')).parseKeptPantry)
  }
};
/** Null when it can't be loaded. */
const loadStore = (kind: KitchenKind): Promise<KitchenStore | null> =>
  KITCHEN[kind].load().catch((error) => {
    console.warn(`[SignOut] Could not load ${kind}:`, error);
    return null;
  });

/** What an account would lose from My Kitchen. */
export interface KitchenLeft {
  unsaved: KitchenKind[];
  /** Kept copies that can't be opened. */
  unopened: number;
}

/** Shows, saves and sends nothing. */
export async function kitchenLeft(pubkey = get(userPublickey)): Promise<KitchenLeft> {
  const look = async (kind: KitchenKind) => {
    try {
      const store = pubkey === get(userPublickey) ? await loadStore(kind) : null;
      if (store) return await store.unsent();
      // It never loaded, or it's another account's, so this page has no changes of its own.
      const kept = await KITCHEN[kind].kept(pubkey);
      return { unsaved: kept.copies.length > 0, unopened: kept.unopened };
    } catch (error) {
      // There may be some, so this asks first.
      console.warn('[SignOut] Could not look for unsaved changes:', error);
      return { unsaved: false, unopened: 1 };
    }
  };
  const found = await Promise.all(KITCHEN_KINDS.map(look));
  return {
    unsaved: KITCHEN_KINDS.filter((_, i) => found[i].unsaved),
    unopened: found.reduce((sum, left) => sum + left.unopened, 0)
  };
}

/** Whose phrase signing out deletes: a session that never came back is still theirs. */
const phraseOwner = () =>
  get(userPublickey) || localStorage.getItem('nostrcooking_loggedInPublicKey') || '';

export async function okToSignOut(): Promise<boolean> {
  const owner = phraseOwner();
  // Looked up each time: one may be saved while a question is open, also in another tab.
  const hasPhrase = () => !!owner && hasSavedPhrase(owner);
  const [posts, left] = await Promise.all([countPosts(), kitchenLeft()]);
  const nothingUnsent = !posts && !left.unsaved.length && !left.unopened;
  if (nothingUnsent && !hasPhrase()) return true;
  const loaded = left.unsaved.length ? await Promise.all(KITCHEN_KINDS.map(loadStore)) : [];
  const stores = loaded.flatMap((store) => store ?? []);
  const account = get(userPublickey);

  return new Promise((resolve) => {
    let open = true;
    const stops: (() => void)[] = [];

    function answer(signOut: boolean): void {
      if (signOut && get(signOutWarning)?.step !== 'wallet' && hasPhrase()) void askAboutWallet();
      else close(signOut);
    }

    /** Every way to sign out comes through here first. */
    async function askAboutWallet(): Promise<void> {
      const none = { unsaved: [], unopened: 0 };
      show('checking', 0, none);
      const backedUp = await isPhraseBackedUp(owner);
      if (!open) return;
      if (backedUp) close(true);
      else show('wallet', 0, none);
    }

    function backUp(): void {
      close(false);
      openWallet();
    }

    function close(signOut: boolean): void {
      open = false;
      stops.forEach((stop) => stop());
      signOutWarning.set(null);
      // Deleting: no new saves or signer requests, even before the sign-out is done.
      if (signOut) stores.forEach((store) => store.clear(true));
      resolve(signOut);
    }

    function show(step: SignOutStep, posts: number, { unsaved, unopened }: KitchenLeft): void {
      signOutWarning.set({ step, posts, unsaved, unopened: unopened > 0, answer, save, backUp });
    }

    async function save(): Promise<void> {
      const now = get(signOutWarning);
      if (!open || !now || now.step === 'saving') return;
      signOutWarning.set({ ...now, step: 'saving' });
      await Promise.all(
        stores.map((store) =>
          store
            .saveEverything()
            .catch((error) => console.warn('[SignOut] Could not save changes:', error))
        )
      );
      // Staying signed in closes the question. The save carries on, and changes nothing here.
      const [posts, left] = await Promise.all([countPosts(), kitchenLeft()]);
      // Nor does it when the question has moved on to the wallet.
      if (!open || get(signOutWarning)?.step !== 'saving') return;
      if (left.unsaved.length) show('failed', posts, left);
      else if (left.unopened) show('unopened', posts, left);
      else if (posts) show('saved', posts, left);
      else answer(true);
    }

    /** The changes of one store finished saving before the cook picked a button. */
    async function savedByItself(): Promise<void> {
      const [posts, left] = await Promise.all([countPosts(), kitchenLeft()]);
      const step = get(signOutWarning)?.step;
      if (!open || (step !== 'ask' && step !== 'failed')) return;
      // Some changes are left: the question stands, and names only those.
      if (left.unsaved.length) show(step, posts, left);
      else show(left.unopened ? 'unopened' : 'saved', posts, left);
    }

    if (nothingUnsent) void askAboutWallet();
    else if (left.unsaved.length) show('ask', posts, left);
    else show(left.unopened ? 'unopened' : 'posts', posts, left);

    // The account changed behind the question: it's no longer about this one.
    stops.push(userPublickey.subscribe((pubkey) => void (pubkey !== account && close(false))));
    // A save that was already under way, or tried again by itself, may finish first.
    for (const store of stores) {
      let wasUnsaved = false;
      stops.push(
        store.saveStatus.subscribe(({ saving, failed }) => {
          const isUnsaved = saving.length + failed.length > 0;
          const finished = wasUnsaved && !isUnsaved;
          wasUnsaved = isUnsaved;
          const step = get(signOutWarning)?.step;
          if (!finished || (step !== 'ask' && step !== 'failed')) return;
          void savedByItself();
        })
      );
    }
  });
}
