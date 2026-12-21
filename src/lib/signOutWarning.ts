/**
 * Signing out deletes what hasn't been sent yet, so every sign-out button asks
 * here first. Nothing unsent: no question. Unsaved My Kitchen changes can be saved
 * from the question. Drawn by SignOutWarning.svelte.
 */
import { get, writable } from 'svelte/store';
import { readKept } from '$lib/keptChanges';
import { parseKeptWeek } from '$lib/mealplan/keptWeek';
import { userPublickey } from '$lib/nostr';
import { publishQueue } from '$lib/publishQueue';
import type { SignOutState, SignOutStep } from '$lib/signOutCopy';

export interface SignOutQuestion extends SignOutState {
  answer: (signOut: boolean) => void;
  /** Save the changes, then sign out if nothing unsent is left. */
  save: () => void;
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

/** Not part of every page, so it's only loaded here. Null when it can't be. */
const loadPlanner = () =>
  import('$lib/stores/plannerStore').then(
    (module) => module.plannerStore,
    (error) => {
      console.warn('[SignOut] Could not load the planner:', error);
      return null;
    }
  );

/** What an account would lose from the planner. Shows, saves and sends nothing. */
export async function plannerLeft(
  pubkey = get(userPublickey)
): Promise<{ unsaved: boolean; unopened: number }> {
  try {
    const planner = pubkey === get(userPublickey) ? await loadPlanner() : null;
    if (planner) return await planner.unsent();
    // It never loaded, or it's another account's, so this page has no changes of its own.
    const kept = await readKept(pubkey, 'planner', parseKeptWeek);
    return { unsaved: kept.copies.length > 0, unopened: kept.unopened };
  } catch (error) {
    // There may be some, so this asks first.
    console.warn('[SignOut] Could not look for unsaved changes:', error);
    return { unsaved: false, unopened: 1 };
  }
}

export async function okToSignOut(): Promise<boolean> {
  const [posts, left] = await Promise.all([countPosts(), plannerLeft()]);
  if (!posts && !left.unsaved && !left.unopened) return true;
  const planner = left.unsaved ? await loadPlanner() : null;
  const account = get(userPublickey);

  return new Promise((resolve) => {
    let open = true;
    const stops: (() => void)[] = [];

    function answer(signOut: boolean): void {
      open = false;
      stops.forEach((stop) => stop());
      signOutWarning.set(null);
      // Deleting: no new saves or signer requests, even before the sign-out is done.
      if (signOut) planner?.clear(true);
      resolve(signOut);
    }

    function show(step: SignOutStep, posts: number, unopened: boolean): void {
      const unsaved = step === 'ask' || step === 'failed' ? (['planner'] as const) : [];
      signOutWarning.set({ step, posts, unsaved, unopened, answer, save });
    }

    async function save(): Promise<void> {
      const now = get(signOutWarning);
      if (!open || !now || now.step === 'saving') return;
      show('saving', now.posts, now.unopened);
      try {
        await (planner ?? (await loadPlanner()))?.saveEverything();
      } catch (error) {
        console.warn('[SignOut] Could not save changes:', error);
      }
      // Staying signed in closes the question. The save carries on, and changes nothing here.
      const [posts, left] = await Promise.all([countPosts(), plannerLeft()]);
      if (!open) return;
      if (left.unsaved) show('failed', posts, left.unopened > 0);
      else if (left.unopened) show('unopened', posts, true);
      else if (posts) show('saved', posts, false);
      else answer(true);
    }

    /** Every change here finished saving before the cook picked a button. */
    async function savedByItself(): Promise<void> {
      const [posts, left] = await Promise.all([countPosts(), plannerLeft()]);
      const step = get(signOutWarning)?.step;
      // Some changes are left: the question stands as it is.
      if (!open || left.unsaved || (step !== 'ask' && step !== 'failed')) return;
      show(left.unopened ? 'unopened' : 'saved', posts, left.unopened > 0);
    }

    if (left.unsaved) show('ask', posts, left.unopened > 0);
    else show(left.unopened ? 'unopened' : 'posts', posts, left.unopened > 0);

    // The account changed behind the question: it's no longer about this one.
    stops.push(userPublickey.subscribe((pubkey) => void (pubkey !== account && answer(false))));
    if (!planner) return;
    // A save that was already under way, or tried again by itself, may finish first.
    let wasUnsaved = false;
    stops.push(
      planner.saveStatus.subscribe(({ saving, failed }) => {
        const isUnsaved = saving.length + failed.length > 0;
        const finished = wasUnsaved && !isUnsaved;
        wasUnsaved = isUnsaved;
        const step = get(signOutWarning)?.step;
        if (!finished || (step !== 'ask' && step !== 'failed')) return;
        void savedByItself();
      })
    );
  });
}
