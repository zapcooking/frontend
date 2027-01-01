/**
 * Cheffy messenger — global, session-persistent chat state + engine.
 *
 * Lives in a store (not a component) so the conversation, draft text,
 * and open/closed UI survive the messenger being minimized during a
 * session. The /cheffy full page keeps its own independent state; this
 * store powers the persistent floating messenger only.
 *
 * Multi-turn is session-only: the live thread is re-sent on each request
 * and never persisted to disk or Nostr.
 */
import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { ndk, userPublickey } from '$lib/nostr';
import { signNip98AuthHeader } from '$lib/nip98';
import { sessionReadyFor, type SessionCheck } from '$lib/auth/sessionReady';
import { holdUnsentCheffyMessage, takeHeldCheffyMessage } from '$lib/cheffyHeldMessage';
import { CHEFFY_TRIAL_LIMIT } from '$lib/cheffyTrial';
import { loadCheffyTrial } from '$lib/cheffyTrialClient';
import {
  cheffyProfileForRequest,
  kitchenProfileFlag,
  rememberFromCheffyMessage,
  type AutoMemoryChange
} from '$lib/stores/kitchenProfile';
import { parseKetoDinnerRequest, type KetoDinnerAsk } from '$lib/mealplan/ketoDraft/request';
import {
  pickLine,
  looksLikeStructuredRecipe,
  trimCheffyHistory,
  THINKING_LINES,
  COOKING_LINES,
  ERROR_LINES,
  type CheffyExpression
} from '$lib/cheffy';
import {
  doesUrlMatchRecipeCoordinate,
  parseCheffyRecipeContext,
  shouldLockDownCheffyAnswer,
  stripHiddenRecipeText,
  validateRecipeCoordinate,
  type CheffyRecipeContextInput,
  type SanitizedCheffyRecipeContext
} from '$lib/cheffyRecipeContext';
import { lockedVaultPubkey } from '$lib/auth/lockedVault';
import { earlierRequests } from '$lib/kitchenProfile/cheffy';
import { askAboutPhoto, fileToBase64, isPhotoAskRetryable } from '$lib/photoAsk';

export type ChatRole = 'user' | 'cheffy';
export type ChatKind = 'text' | 'recipe' | 'pending' | 'error' | 'plan-draft' | 'recipe-divider';

export type CheffyRecipeSurface = 'recipe' | 'cook';

export interface CheffyAttachedRecipe {
  /** Public kind-30023 recipe coordinate (`30023:<pubkey>:<d-tag>`). */
  a: string;
  /** Visible recipe title (plain-text sanitized). */
  title: string;
  /** Surface currently driving the attached recipe ('recipe' or 'cook'). */
  surface: CheffyRecipeSurface;
  /** Sanitized context when within 12,000 chars; null when `tooLong` is true. */
  context: SanitizedCheffyRecipeContext | null;
  /** True when the recipe exceeds the 12,000-char (or 24,000-raw-char) cap. */
  tooLong: boolean;
  /** 1-based current step on the cooking page; omitted on recipe page and Prep view. */
  activeStep?: number;
  /** Total directions count (for "Step X of Y"). */
  totalSteps: number;
  /** Servings shown on screen; omitted when the recipe has no single fixed serving count. */
  servings?: number;
  /** True when the cook has approved meal-plan swaps on /souschef/cook. */
  hasSwaps: boolean;
  /** Normalized lowercase account pubkey that owns this attachment. Never empty. */
  ownerAccount: string;
  /** False until the cook sends their first message while this recipe is attached. */
  hasAskedAboutThisRecipe: boolean;
}

export interface PendingRecipeSignIn {
  input: CheffyRecipeContextInput;
  surface: CheffyRecipeSurface;
  hasSwaps: boolean;
  /** Normalized coordinate (`30023:<pubkey>:<d-tag>`). */
  a: string;
  title: string;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string; // for 'error', the technical detail
  kind: ChatKind;
  expression?: CheffyExpression;
  statusLine?: string; // pending loading line / friendly error line
  /**
   * Object URL for a photo the member attached to this turn — DISPLAY
   * ONLY, and the whole safety of the photo-ask design rests on that.
   *
   * `buildHistory` below projects exactly `role` + `content`, so a
   * field that isn't `content` is structurally incapable of reaching
   * /api/zappy. The image is sent once, to /api/zappy/ask-photo, and
   * never enters conversation history. Do not read this in
   * buildHistory, and do not move image data into `content`: that is
   * Option B, and it needs the history sanitiser rewritten first
   * (api/zappy/+server.ts caps content at 4000 chars, which would
   * silently truncate a base64 image into a corrupt fragment).
   */
  imagePreview?: string;
  /**
   * Cooking preferences beta: a "keto-friendly dinners this week" ask that
   * was handled on the device (kind 'plan-draft' reply). Both bubbles are
   * `localOnly`, so `buildHistory` never sends them to /api/zappy.
   */
  ask?: KetoDinnerAsk;
  localOnly?: boolean;
  /**
   * Permanently true for any Cheffy answer produced while a recipe was
   * attached OR while any message in the history sent with that turn was
   * already stamped `fromRecipeContext` (Sous correction #4). Answers with
   * this flag render without clickable links, images, embeds, or mentions
   * even after removing the recipe or reopening Cheffy later.
   */
  fromRecipeContext?: boolean;
  /** For `kind: 'recipe-divider'`, the coordinate of the recipe named in `content`. */
  recipeCoordinate?: string;
  /**
   * For an 'error' bubble: may the member press "Try again"?
   *
   * Undefined means yes — the chat error path never sets it, so its
   * behaviour is unchanged. A photo turn sets it false for the failures
   * where re-sending the same request cannot succeed
   * (`isPhotoAskRetryable`), because an enabled button guaranteed to
   * fail is a claim with nothing behind it.
   */
  retryable?: boolean;
}

// ── UI state ────────────────────────────────────────────────────
/** Is the messenger surface visible? */
export const cheffyOpen = writable(false);
/** True once the first message of a session has been sent (mobile sheet
 *  may expand to full height after this). */
export const cheffyStarted = writable(false);
/** Unsent composer text — preserved across minimize/restore. */
export const cheffyDraft = writable('');
/** sr-only live-region status string. */
export const cheffyAnnounce = writable('');
/** What automatic memory saved from the cook's latest message (for the notice and Undo). */
export const cheffyMemoryChange = writable<AutoMemoryChange | null>(null);
/**
 * Currently attached public recipe (signed-in / locked-vault account only;
 * `ownerAccount` is NEVER empty). Cleared on ✕, leaving the recipe, sign-out,
 * account switch, Start over, or opening Cheffy from the menu.
 */
export const cheffyAttachedRecipe = writable<CheffyAttachedRecipe | null>(null);
/**
 * Pending recipe captured when a signed-out visitor taps "Ask Cheffy".
 * Kept separate from `cheffyAttachedRecipe` so an empty owner can never send
 * or attach a recipe; promoted to `cheffyAttachedRecipe` only after sign-in
 * succeeds with a real account pubkey.
 */
export const cheffyPendingSignInRecipe = writable<PendingRecipeSignIn | null>(null);
/**
 * True while Cheffy is open from a recipe or cooking step (attached or awaiting
 * same-page sign-in), used by the recipe and cooking pages to reserve right
 * clearance at ≥1280px only.
 */
export const cheffyRecipeDocked = derived(
  [cheffyOpen, cheffyAttachedRecipe, cheffyPendingSignInRecipe],
  ([$open, $recipe, $pending]) => $open && ($recipe !== null || $pending !== null)
);

function normPubkey(pk: string | null | undefined): string {
  return String(pk || '')
    .trim()
    .toLowerCase();
}
// Bumped whenever the conversation is cleared (Start over, account change):
// work started for an earlier conversation must not land in it.
let conversationEpoch = 0;
// The message waiting for the session to settle (#1066), if any.
let waitingFor: { account: string; text: string } | null = null;

// #1066: the messenger is usable while the stored session is still being
// restored. Nothing is signed, and nothing is remembered for the account,
// until the restore has settled on this same account.
function sessionProblem(check: SessionCheck): string | null {
  if (check === 'ready') return null;
  return check === 'signed-out'
    ? 'Sign in to send this message.'
    : 'You’re signed in as a different account now. Send it again from this one.';
}

async function rememberWhenSignedIn(text: string, account: string, epoch: number) {
  if ((await sessionReadyFor(account)) !== 'ready') return;
  if (account !== get(userPublickey) || epoch !== conversationEpoch) return;
  cheffyMemoryChange.set(rememberFromCheffyMessage(text, account));
}

const HINT_KEY = 'zapcooking:cheffy-hint-seen';
/** First-time launcher hint ("Need dinner help?"). Persisted once seen. */
export const cheffyHintSeen = writable<boolean>(
  browser ? localStorage.getItem(HINT_KEY) === '1' : true
);

export function dismissCheffyHint() {
  cheffyHintSeen.set(true);
  if (browser) {
    try {
      localStorage.setItem(HINT_KEY, '1');
    } catch {
      // storage blocked — the hint simply shows again next session
    }
  }
}

// Account trial state is a server result, never a device entitlement.
export const EXPERIENCE_MAX_TURNS = CHEFFY_TRIAL_LIMIT;
export const cheffyExperienceCount = writable(0);
export const cheffyExperienceUsed = derived(
  cheffyExperienceCount,
  (count) => count >= CHEFFY_TRIAL_LIMIT
);
export const cheffyExperienceMode = writable(false);
export const cheffyTrialStatus = writable<'idle' | 'loading' | 'ready' | 'error'>('idle');
export type CheffyConversion = null | 'response' | 'used';
export const cheffyConversion = writable<CheffyConversion>(null);
let trialAccount = '';

export async function refreshCheffyTrial() {
  const account = get(userPublickey);
  if (!account) return;
  trialAccount = account;
  cheffyTrialStatus.set('loading');
  try {
    const remaining = await loadCheffyTrial(get(ndk), account);
    if (account !== get(userPublickey)) return;
    cheffyExperienceCount.set(CHEFFY_TRIAL_LIMIT - remaining);
    cheffyTrialStatus.set('ready');
    if (remaining === 0) cheffyConversion.set('used');
  } catch {
    if (account === get(userPublickey)) cheffyTrialStatus.set('error');
  }
}
function markExperienceExhausted() {
  cheffyExperienceCount.set(CHEFFY_TRIAL_LIMIT);
}

// ── Conversation state ──────────────────────────────────────────
export const cheffyThread = writable<ChatMessage[]>([]);
export const cheffyLoading = writable(false);

let msgSeq = 0;
const nextId = () => `c${++msgSeq}`;
let lastStatusLine = '';
/**
 * The turn `retryCheffy()` would re-issue.
 *
 * The error bubble renders "Try again" unconditionally, gated only on
 * `loading` — nothing in the component can see this variable. So it must
 * be non-null whenever an error bubble can exist, or that button is
 * enabled and does nothing.
 *
 * A photo turn cannot be replayed as a text turn: it goes to a different
 * endpoint, and re-sending the question alone through /api/zappy would
 * silently ask a different question about a picture Cheffy never saw. So
 * it is a separate variant that carries its own file rather than a null.
 */
type RetryRecipeTarget = { a: string; activeStep?: number } | null;

type LastTurn =
  | {
      kind: 'text';
      prompt: string;
      mode: 'chat' | 'hungry';
      trialRequestId: string;
      /**
       * Recipe coordinate + step snapshot for this turn (`null` when no recipe
       * was attached). Captured when the turn starts and refreshed once
       * `sessionReadyFor` settles, so even an early failure during the session
       * wait keeps its original recipe/step and a general turn never picks up
       * a recipe attached later (Sous correction #6).
       */
      retryRecipe: RetryRecipeTarget;
    }
  | { kind: 'photo'; file: File; question: string };
let lastTurn: LastTurn | null = null;

// ── Open / close ────────────────────────────────────────────────
export function openCheffy() {
  cheffyAttachedRecipe.set(null);
  cheffyPendingSignInRecipe.set(null);
  cheffyOpen.set(true);
  dismissCheffyHint();
}

export function closeCheffy() {
  cheffyOpen.set(false);
  cheffyPendingSignInRecipe.set(null);
}

export function toggleCheffy() {
  if (get(cheffyOpen)) closeCheffy();
  else openCheffy();
}

// ── Attached recipe lifecycle ───────────────────────────────────

function buildAttachedRecipeState(
  input: CheffyRecipeContextInput,
  opts: {
    surface: CheffyRecipeSurface;
    hasSwaps: boolean;
    ownerAccount: string;
    hasAskedAboutThisRecipe: boolean;
  }
): CheffyAttachedRecipe | null {
  const parsed = parseCheffyRecipeContext(input);
  if (parsed.ok) {
    return {
      a: parsed.context.a,
      title: parsed.context.title,
      surface: opts.surface,
      context: parsed.context,
      tooLong: false,
      ...(parsed.context.activeStep !== undefined ? { activeStep: parsed.context.activeStep } : {}),
      totalSteps: parsed.context.directions.length,
      ...(parsed.context.servings !== undefined ? { servings: parsed.context.servings } : {}),
      hasSwaps: opts.hasSwaps,
      ownerAccount: opts.ownerAccount,
      hasAskedAboutThisRecipe: opts.hasAskedAboutThisRecipe
    };
  }
  if (parsed.reason === 'too-long') {
    const a = validateRecipeCoordinate(input.a);
    if (!a) return null;
    const title =
      stripHiddenRecipeText(typeof input.title === 'string' ? input.title : '', { markdown: false })
        .replace(/\n+/g, ' ')
        .trim() || 'Recipe';
    return {
      a,
      title,
      surface: opts.surface,
      context: null,
      tooLong: true,
      ...(typeof input.activeStep === 'number' && Number.isInteger(input.activeStep)
        ? { activeStep: input.activeStep }
        : {}),
      totalSteps: Array.isArray(input.directions) ? input.directions.length : 0,
      ...(typeof input.servings === 'number' && Number.isFinite(input.servings) && input.servings > 0
        ? { servings: Math.round(input.servings * 100) / 100 }
        : {}),
      hasSwaps: opts.hasSwaps,
      ownerAccount: opts.ownerAccount,
      hasAskedAboutThisRecipe: opts.hasAskedAboutThisRecipe
    };
  }
  return null;
}

/**
 * Attach a public recipe to Cheffy and open the messenger (or stage it for
 * same-page sign-in when signed out, never attaching with an empty owner).
 */
export function attachCheffyRecipe(
  input: CheffyRecipeContextInput,
  opts: {
    surface: CheffyRecipeSurface;
    hasSwaps?: boolean;
    open?: boolean;
    forceOwner?: string;
  }
): boolean {
  const a = validateRecipeCoordinate(input.a);
  if (!a) return false;
  const hasSwaps = Boolean(opts.hasSwaps);
  const owner = normPubkey(opts.forceOwner || get(userPublickey) || get(lockedVaultPubkey) || '');

  if (!owner) {
    // Signed out with no locked vault: NEVER attach with an empty owner.
    const title =
      stripHiddenRecipeText(typeof input.title === 'string' ? input.title : '', { markdown: false })
        .replace(/\n+/g, ' ')
        .trim() || 'Recipe';
    cheffyAttachedRecipe.set(null);
    cheffyPendingSignInRecipe.set({
      input: { ...input, a },
      surface: opts.surface,
      hasSwaps,
      a,
      title
    });
    if (opts.open !== false) {
      cheffyOpen.set(true);
      dismissCheffyHint();
    }
    return true;
  }

  const prev = get(cheffyAttachedRecipe);
  const sameRecipe = prev !== null && prev.a === a && prev.ownerAccount === owner;
  const next = buildAttachedRecipeState(
    { ...input, a },
    {
      surface: opts.surface,
      hasSwaps,
      ownerAccount: owner,
      hasAskedAboutThisRecipe: sameRecipe ? prev.hasAskedAboutThisRecipe : false
    }
  );
  if (!next) return false;

  if (!sameRecipe) {
    // Check 16: after an earlier chat, keep the chat and add a quiet line
    // showing only the recipe's name (localOnly so buildHistory skips it).
    const thread = get(cheffyThread);
    const hasPriorChat = thread.some((m) => m.kind !== 'recipe-divider');
    const lastMsg = thread[thread.length - 1];
    const alreadyDividedForThisRecipe =
      lastMsg?.kind === 'recipe-divider' && lastMsg.recipeCoordinate === a;
    if (hasPriorChat && !alreadyDividedForThisRecipe) {
      cheffyThread.update((t) => [
        ...t,
        {
          id: nextId(),
          role: 'cheffy',
          content: next.title,
          kind: 'recipe-divider',
          localOnly: true,
          recipeCoordinate: a
        }
      ]);
    }
  }

  cheffyPendingSignInRecipe.set(null);
  cheffyAttachedRecipe.set(next);
  if (opts.open !== false) {
    cheffyOpen.set(true);
    dismissCheffyHint();
  }
  return true;
}

/**
 * Live-sync the attached (or pending sign-in) recipe when the cook presses
 * Next/Back, switches Cook/Prep, or changes servings on the page.
 * If another recipe is currently attached, drops it so a second recipe never
 * sends the first one's text (Check 5).
 */
export function syncCheffyRecipe(
  input: CheffyRecipeContextInput,
  opts: { surface: CheffyRecipeSurface; hasSwaps?: boolean }
): void {
  const a = validateRecipeCoordinate(input.a);
  if (!a) return;
  const hasSwaps = Boolean(opts.hasSwaps);

  const pending = get(cheffyPendingSignInRecipe);
  if (pending) {
    if (pending.a === a) {
      const title =
        stripHiddenRecipeText(typeof input.title === 'string' ? input.title : '', {
          markdown: false
        })
          .replace(/\n+/g, ' ')
          .trim() || pending.title;
      cheffyPendingSignInRecipe.set({
        input: { ...input, a },
        surface: opts.surface,
        hasSwaps,
        a,
        title
      });
    } else {
      cheffyPendingSignInRecipe.set(null);
    }
  }

  const current = get(cheffyAttachedRecipe);
  if (!current) return;
  if (current.a !== a) {
    cheffyAttachedRecipe.set(null);
    return;
  }

  const updated = buildAttachedRecipeState(
    { ...input, a },
    {
      surface: opts.surface,
      hasSwaps,
      ownerAccount: current.ownerAccount,
      hasAskedAboutThisRecipe: current.hasAskedAboutThisRecipe
    }
  );
  cheffyAttachedRecipe.set(updated);
}

/** Detach the recipe (✕ on the chip, Pantry-only revocation, etc.). */
export function detachCheffyRecipe(opts: { announce?: boolean } = {}): void {
  const prev = get(cheffyAttachedRecipe);
  cheffyAttachedRecipe.set(null);
  cheffyPendingSignInRecipe.set(null);
  if (opts.announce && prev?.title) {
    cheffyAnnounce.set(
      `Removed ${prev.title} from Cheffy. Later messages won't include this recipe.`
    );
  }
}

/**
 * Promote a pending signed-out recipe attachment to the newly signed-in
 * account (same-page `requireAuth`). Never attaches with an empty owner.
 */
export function completePendingRecipeSignIn(accountPubkey: string): boolean {
  const owner = normPubkey(accountPubkey);
  if (!owner) return false;
  const pending = get(cheffyPendingSignInRecipe);
  if (!pending) return false;
  return attachCheffyRecipe(pending.input, {
    surface: pending.surface,
    hasSwaps: pending.hasSwaps,
    open: true,
    forceOwner: owner
  });
}

/**
 * Keep the attached recipe while the visitor stays on this recipe or moves
 * between it and its own cooking page; drop it as soon as they leave.
 */
export function syncCheffyRecipeRoute(url: URL): void {
  const attached = get(cheffyAttachedRecipe);
  if (attached && !doesUrlMatchRecipeCoordinate(url, attached.a)) {
    cheffyAttachedRecipe.set(null);
  }
  const pending = get(cheffyPendingSignInRecipe);
  if (pending && !doesUrlMatchRecipeCoordinate(url, pending.a)) {
    cheffyPendingSignInRecipe.set(null);
  }
}

/**
 * Sous correction #1: account binding runs on EVERY account or locked-vault
 * change, outside the `trialAccount` clearing guard. Keep the recipe ONLY if:
 *  - `ownerAccount` is non-empty AND equals the active account, OR
 *  - the active account is empty (e.g. cancelled passkey unlock) AND the
 *    locked vault belongs to `ownerAccount`.
 * Otherwise clear immediately so another account can never inherit it.
 */
function reconcileAttachedRecipeOwner(): void {
  const current = get(cheffyAttachedRecipe);
  if (!current) return;
  const active = normPubkey(get(userPublickey));
  const locked = normPubkey(get(lockedVaultPubkey));
  const keep =
    current.ownerAccount !== '' &&
    (active === current.ownerAccount || (active === '' && locked === current.ownerAccount));
  if (!keep) {
    cheffyAttachedRecipe.set(null);
  }
}

// ── Engine ──────────────────────────────────────────────────────
interface HistoryEntry {
  role: 'user' | 'assistant';
  content: string;
  fromRecipeContext?: boolean;
}

// Map the visible thread to the API's history shape. Excludes
// pending/error/divider placeholders; optionally drops the trailing user turn
// (retry re-sends it as the fresh prompt).
function buildHistory(excludeTrailingUser = false): HistoryEntry[] {
  const api: HistoryEntry[] = get(cheffyThread)
    .filter((m) => (m.kind === 'text' || m.kind === 'recipe') && !m.localOnly && m.content.trim())
    .map((m) => ({
      role: m.role === 'cheffy' ? ('assistant' as const) : ('user' as const),
      content: m.content,
      ...(m.fromRecipeContext ? { fromRecipeContext: true } : {})
    }));
  if (excludeTrailingUser && api.length && api[api.length - 1].role === 'user') {
    api.pop();
  }
  return api;
}

// Cosmetic only — picks the pending bubble's expression/line. The
// "I have:" prefix is matched separately because the trailing colon
// defeats a \b word boundary.
function looksLikeRecipeRequest(text: string): boolean {
  return (
    /\b(recipe|cook|dinner|lunch|breakfast|dessert|make me)\b/i.test(text) ||
    /\bi have:?\s/i.test(text)
  );
}

function resolveRecipeContextForRequest(
  account: string,
  mode: 'chat' | 'hungry',
  retryRecipe?: RetryRecipeTarget
): CheffyRecipeContextInput | undefined {
  if (mode !== 'chat') return undefined;
  // Explicit null means this is a retry of a turn that had no recipe attached:
  // never pick up a recipe attached after the failure.
  if (retryRecipe === null) return undefined;
  const attached = get(cheffyAttachedRecipe);
  const normalizedAccount = normPubkey(account);
  if (!attached || attached.tooLong || !attached.context) return undefined;
  // Sous correction #1: re-verify owner when building the request body.
  if (!normalizedAccount || attached.ownerAccount !== normalizedAccount) return undefined;

  if (retryRecipe !== undefined) {
    // Sous correction #6: Try again never sends a recipe the cook removed or
    // switched away from; when the same recipe is still attached, keep the
    // original step while using the current servings on the chip now.
    if (attached.a !== retryRecipe.a) return undefined;
    const ctx = attached.context;
    const keepStep =
      retryRecipe.activeStep !== undefined &&
      retryRecipe.activeStep >= 1 &&
      retryRecipe.activeStep <= ctx.directions.length
        ? retryRecipe.activeStep
        : undefined;
    return {
      a: ctx.a,
      title: ctx.title,
      ...(ctx.servings !== undefined ? { servings: ctx.servings } : {}),
      ingredients: ctx.ingredients,
      directions: ctx.directions,
      ...(ctx.notes ? { notes: ctx.notes } : {}),
      ...(keepStep !== undefined ? { activeStep: keepStep } : {})
    };
  }

  const ctx = attached.context;
  return {
    a: ctx.a,
    title: ctx.title,
    ...(ctx.servings !== undefined ? { servings: ctx.servings } : {}),
    ingredients: ctx.ingredients,
    directions: ctx.directions,
    ...(ctx.notes ? { notes: ctx.notes } : {}),
    ...(ctx.activeStep !== undefined ? { activeStep: ctx.activeStep } : {})
  };
}

async function dispatchTurn(
  promptForApi: string,
  mode: 'chat' | 'hungry',
  apiHistory: HistoryEntry[],
  earlier: string[],
  expectRecipe: boolean,
  trialRequestId: string,
  retryRecipe?: RetryRecipeTarget
) {
  cheffyLoading.set(true);
  const account = get(userPublickey);
  let retryable = true;
  // Capture the trial mode before signing this turn's exact request body.
  const isExperience = get(cheffyExperienceMode);
  const statusLine = pickLine(expectRecipe ? COOKING_LINES : THINKING_LINES, lastStatusLine);
  lastStatusLine = statusLine;
  const pendingId = nextId();
  cheffyThread.update((t) => [
    ...t,
    {
      id: pendingId,
      role: 'cheffy',
      content: '',
      kind: 'pending',
      expression: expectRecipe ? 'cooking' : 'thinking',
      statusLine
    }
  ]);

  try {
    if (promptForApi.trim()) waitingFor = { account, text: promptForApi };
    const problem = sessionProblem(await sessionReadyFor(account));
    if (account !== get(userPublickey)) return;
    waitingFor = null;
    if (problem) throw new Error(problem);

    // Sous correction #6: read the attached recipe AFTER sessionReadyFor
    // settles, so tapping ✕ during the wait excludes the recipe cleanly.
    const recipeContext = resolveRecipeContextForRequest(account, mode, retryRecipe);
    if (retryRecipe === undefined && lastTurn && lastTurn.kind === 'text') {
      lastTurn = {
        ...lastTurn,
        retryRecipe: recipeContext
          ? {
              a: recipeContext.a,
              ...(recipeContext.activeStep !== undefined
                ? { activeStep: recipeContext.activeStep }
                : {})
            }
          : null
      };
    }

    // Sous correction #4: lock down this answer whenever a recipe is attached
    // OR any message inside the trimmed history window sent with this turn
    // was itself produced with a recipe.
    const maxHistory = isExperience ? 6 : 12;
    const historyWindow = apiHistory.slice(-maxHistory);
    const historyHasRecipeAnswer = historyWindow.some((m) => Boolean(m.fromRecipeContext));
    const lockDownAnswer = shouldLockDownCheffyAnswer(
      Boolean(recipeContext),
      historyHasRecipeAnswer
    );

    // Every message proves account ownership; trial retries retain their request id.
    // Cooking preferences beta: only applicable fields, only when the cook
    // turned it on; the key is absent otherwise (flag off → unchanged body).
    // While the attached recipe carries servings on screen, those servings
    // win so saved householdServings are neither sent nor listed (Check 15).
    const kitchenProfile = cheffyProfileForRequest(promptForApi, mode, earlier, {
      hasRecipeServings: recipeContext?.servings !== undefined
    });
    const bodyString = JSON.stringify({
      prompt: promptForApi,
      mode,
      messages: trimCheffyHistory(apiHistory, { isExperience }),
      ...(isExperience ? { experience: true, trialRequestId } : {}),
      ...(kitchenProfile ? { kitchenProfile } : {}),
      ...(recipeContext ? { recipeContext } : {})
    });
    if (!get(userPublickey)) throw new Error('Sign in to use your free Cheffy messages.');
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: await signNip98AuthHeader(get(ndk), {
        method: 'POST',
        url: new URL('/api/zappy', window.location.origin).toString(),
        bodyString
      })
    };

    if (account !== get(userPublickey)) return;
    const resp = await fetch('/api/zappy', {
      method: 'POST',
      headers,
      body: bodyString
    });
    const data = await resp.json();
    if (account !== get(userPublickey)) return;

    // Experience already spent — swap the pending bubble for the friendly
    // conversion card rather than surfacing a technical error.
    if (data?.code === 'CHEFFY_EXPERIENCE_USED') {
      markExperienceExhausted();
      cheffyThread.update((t) => t.filter((m) => m.id !== pendingId));
      cheffyConversion.set('used');
      cheffyAnnounce.set('Cheffy already helped you get started.');
      return;
    }

    if (data?.code === 'TRIAL_REQUEST_COMPLETED') {
      retryable = false;
      lastTurn = null;
      cheffyDraft.set(promptForApi);
      await refreshCheffyTrial();
    }
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || 'Cheffy could not respond.');
    }
    const isRecipe = looksLikeStructuredRecipe(data.output);
    cheffyThread.update((t) =>
      t.map((m) =>
        m.id === pendingId
          ? {
              ...m,
              kind: isRecipe ? 'recipe' : 'text',
              content: data.output,
              expression: isRecipe ? 'happy' : 'neutral',
              ...(lockDownAnswer ? { fromRecipeContext: true } : {})
            }
          : m
      )
    );
    cheffyAnnounce.set(isRecipe ? 'Cheffy shared a recipe.' : 'Cheffy replied.');

    // The server returns the durable remaining allowance after this reply.
    if (isExperience) {
      if (Number.isInteger(data.trial?.remaining)) {
        cheffyExperienceCount.set(CHEFFY_TRIAL_LIMIT - data.trial.remaining);
      }
      if (get(cheffyExperienceCount) >= EXPERIENCE_MAX_TURNS) {
        cheffyConversion.set('response');
      }
    }
  } catch (err) {
    if (account !== get(userPublickey)) return;
    const detail = err instanceof Error ? err.message : 'Cheffy could not respond.';
    cheffyThread.update((t) =>
      t.map((m) =>
        m.id === pendingId
          ? {
              ...m,
              kind: 'error',
              content: detail,
              expression: 'concerned',
              statusLine: pickLine(ERROR_LINES, m.statusLine),
              retryable
            }
          : m
      )
    );
    cheffyAnnounce.set('Cheffy hit a snag.');
  } finally {
    if (account === get(userPublickey)) cheffyLoading.set(false);
  }
}

export async function sendCheffy(
  content: string,
  mode: 'chat' | 'hungry' = 'chat',
  opts: { skipPlanDraft?: boolean } = {}
) {
  if (get(cheffyLoading) || !get(userPublickey)) return;
  if (
    get(cheffyExperienceMode) &&
    (get(cheffyTrialStatus) !== 'ready' || get(cheffyExperienceUsed))
  )
    return;
  const text = content.trim();
  if (mode !== 'hungry' && !text) return;

  // Automatic memory: only the cook's own typed message, on this device.
  // A plan-draft message re-sent as chat was already read the first time.
  if (mode === 'chat' && !opts.skipPlanDraft) {
    cheffyMemoryChange.set(null);
    void rememberWhenSignedIn(text, get(userPublickey), conversationEpoch);
  }

  // Cooking preferences beta: "keto-friendly dinners this week" is answered
  // on the device with a planner draft. No API call, no trial message used.
  const ask =
    mode === 'chat' && !opts.skipPlanDraft && get(kitchenProfileFlag)
      ? parseKetoDinnerRequest(text)
      : null;
  if (ask) {
    cheffyThread.update((t) => [
      ...t,
      { id: nextId(), role: 'user', content: text, kind: 'text', localOnly: true },
      { id: nextId(), role: 'cheffy', content: '', kind: 'plan-draft', ask, localOnly: true, expression: 'happy' }
    ]);
    cheffyStarted.set(true);
    cheffyDraft.set('');
    return;
  }

  const apiHistory = buildHistory();
  const earlier = earlierRequests(get(cheffyThread));
  const display = mode === 'hungry' ? 'Surprise me 🎲' : text;
  cheffyThread.update((t) => [
    ...t,
    { id: nextId(), role: 'user', content: display, kind: 'text' }
  ]);
  cheffyStarted.set(true);
  // Check 16: once the cook sends a message about this attached recipe,
  // hide the recipe starter chips.
  const currentAttached = get(cheffyAttachedRecipe);
  if (mode === 'chat' && currentAttached && !currentAttached.tooLong && !currentAttached.hasAskedAboutThisRecipe) {
    cheffyAttachedRecipe.set({ ...currentAttached, hasAskedAboutThisRecipe: true });
  }
  const activeOwner = normPubkey(get(userPublickey));
  const initialRetryRecipe: RetryRecipeTarget =
    mode === 'chat' &&
    currentAttached &&
    !currentAttached.tooLong &&
    currentAttached.context &&
    activeOwner &&
    currentAttached.ownerAccount === activeOwner
      ? {
          a: currentAttached.a,
          ...(currentAttached.activeStep !== undefined
            ? { activeStep: currentAttached.activeStep }
            : {})
        }
      : null;
  lastTurn = {
    kind: 'text',
    prompt: mode === 'hungry' ? '' : text,
    mode,
    trialRequestId: crypto.randomUUID(),
    retryRecipe: initialRetryRecipe
  };
  if (mode !== 'hungry') cheffyDraft.set('');

  await dispatchTurn(
    mode === 'hungry' ? '' : text,
    mode,
    apiHistory,
    earlier,
    mode === 'hungry' || looksLikeRecipeRequest(text),
    lastTurn.trialRequestId
  );
}

/**
 * "Ask Cheffy in chat instead" on a plan-draft reply: drop the local
 * exchange and send the cook's message as a normal chat turn.
 */
export async function chatInsteadOfPlanDraft(draftMessageId: string) {
  const thread = get(cheffyThread);
  const i = thread.findIndex((m) => m.id === draftMessageId && m.kind === 'plan-draft');
  if (i < 0) return;
  const userMsg = i > 0 && thread[i - 1].role === 'user' && thread[i - 1].localOnly ? thread[i - 1] : null;
  if (!userMsg) return;
  cheffyThread.set(thread.filter((m) => m.id !== draftMessageId && m.id !== userMsg.id));
  await sendCheffy(userMsg.content, 'chat', { skipPlanDraft: true });
}

// ── Ask about a photo ───────────────────────────────────────────
// Object URLs minted for attached-photo thumbnails. Tracked so a thread
// reset can hand them back rather than leaking them for the session.
let photoPreviewUrls: string[] = [];

function releasePhotoPreviews() {
  if (!browser) return;
  for (const url of photoPreviewUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // already revoked / not an object URL — nothing to do
    }
  }
  photoPreviewUrls = [];
}

/**
 * Attach a photo, ask a question about it, get an answer in the thread.
 *
 * One vision call, to /api/zappy/ask-photo — NOT through /api/zappy.
 * The question goes into the turn's `content` (so follow-up text turns
 * keep their context); the image goes onto `imagePreview`, which
 * `buildHistory` cannot see. An empty question is allowed: the server
 * supplies the default ask.
 */
export async function askCheffyAboutPhoto(file: File, question: string) {
  if (get(cheffyLoading)) return;

  const text = question.trim();
  const preview = browser ? URL.createObjectURL(file) : undefined;
  if (preview) photoPreviewUrls.push(preview);

  cheffyThread.update((t) => [
    ...t,
    { id: nextId(), role: 'user', content: text, kind: 'text', imagePreview: preview }
  ]);
  cheffyStarted.set(true);
  cheffyDraft.set('');
  // Recorded as a PHOTO turn, holding the file, so the error bubble's
  // Try again re-issues it against /api/zappy/ask-photo. Recording
  // nothing would leave that button enabled and dead; recording it as
  // text would ask a different question. The file is already reachable
  // for the session via the preview object URL above, so keeping this
  // reference stores nothing new.
  lastTurn = { kind: 'photo', file, question: text };

  await dispatchPhotoTurn(file, text);
}

/**
 * Issue one photo request into a fresh pending bubble and settle it.
 *
 * Split out of askCheffyAboutPhoto so a retry re-runs exactly this and
 * nothing else — the member's own bubble, with their photo on it, is
 * already in the thread from the first attempt and must not be appended
 * twice.
 */
async function dispatchPhotoTurn(file: File, text: string) {
  cheffyLoading.set(true);
  const expectRecipe = looksLikeRecipeRequest(text);
  const statusLine = pickLine(expectRecipe ? COOKING_LINES : THINKING_LINES, lastStatusLine);
  lastStatusLine = statusLine;
  const pendingId = nextId();
  cheffyThread.update((t) => [
    ...t,
    {
      id: pendingId,
      role: 'cheffy',
      content: '',
      kind: 'pending',
      expression: expectRecipe ? 'cooking' : 'thinking',
      statusLine
    }
  ]);

  const settle = (patch: Partial<ChatMessage>) => {
    cheffyThread.update((t) => t.map((m) => (m.id === pendingId ? { ...m, ...patch } : m)));
  };

  /**
   * A flavour line stands in for an explanation we don't have. When the
   * server named the cause, putting one above the real reason is a
   * second narrator inventing a different one — so a typed failure
   * speaks for itself and untyped 500s keep the pool. Photo turns only;
   * the chat error path is unchanged.
   */
  const settleError = (detail: string, code?: string) => {
    settle({
      kind: 'error',
      content: detail,
      expression: 'concerned',
      statusLine: code ? '' : pickLine(ERROR_LINES, statusLine),
      retryable: isPhotoAskRetryable(code)
    });
    cheffyAnnounce.set('Cheffy hit a snag.');
  };

  const account = get(userPublickey);
  try {
    const problem = sessionProblem(await sessionReadyFor(account));
    if (account !== get(userPublickey)) return;
    if (problem) {
      settleError(problem, 'SIGN_IN');
      return;
    }
    const imageBase64 = await fileToBase64(file);
    const result = await askAboutPhoto({ ndk: get(ndk), imageBase64, question: text });

    if (result.ok) {
      const isRecipe = looksLikeStructuredRecipe(result.output);
      settle({
        kind: isRecipe ? 'recipe' : 'text',
        content: result.output,
        expression: isRecipe ? 'happy' : 'neutral'
      });
      cheffyAnnounce.set(isRecipe ? 'Cheffy shared a recipe.' : 'Cheffy replied.');
      return;
    }

    // NOT_FOOD is a refusal, not a failure: the member uploaded the file
    // themselves, so there is no dead-link ambiguity here (the hedging
    // the note-review client does exists because THAT path takes a URL
    // and can get a CDN fallback image). Land Cheffy's playful line in
    // the thread as an ordinary answer rather than an error bubble.
    if (result.code === 'NOT_FOOD' && result.error) {
      settle({ kind: 'text', content: result.error, expression: 'neutral' });
      cheffyAnnounce.set('Cheffy replied.');
      return;
    }

    settleError(result.error || 'Cheffy could not respond.', result.code);
  } catch (err) {
    // Only unexpected exceptions land here (fileToBase64) — askAboutPhoto
    // never throws. No typed code, so the flavour pool applies.
    console.warn('[Photo Ask] turn failed:', err);
    settleError('Cheffy could not respond.');
  } finally {
    cheffyLoading.set(false);
  }
}

/**
 * Open a signed-in account's free sample and check its durable allowance
 * before sending the first prompt. Guests receive the sign-in invitation.
 */
export async function startCheffyExperience(content: string, mode: 'chat' | 'hungry' = 'chat') {
  openCheffy();
  if (!get(userPublickey)) return;
  cheffyExperienceMode.set(true);
  cheffyConversion.set(null);
  await refreshCheffyTrial();
  if (get(cheffyTrialStatus) === 'ready' && !get(cheffyExperienceUsed))
    await sendCheffy(content, mode);
}

export async function retryCheffy() {
  if (get(cheffyLoading) || !lastTurn) return;
  const turn = lastTurn;
  cheffyThread.update((t) => t.filter((m) => m.kind !== 'error'));

  if (turn.kind === 'photo') {
    // Re-issue the photo request only. The member's bubble, and the
    // photo on it, are still in the thread from the first attempt.
    await dispatchPhotoTurn(turn.file, turn.question);
    return;
  }

  const apiHistory = buildHistory(true);
  const earlier = earlierRequests(get(cheffyThread), true);
  await dispatchTurn(
    turn.prompt,
    turn.mode,
    apiHistory,
    earlier,
    turn.mode === 'hungry' || looksLikeRecipeRequest(turn.prompt),
    turn.trialRequestId,
    turn.retryRecipe
  );
}

export function startOverCheffy() {
  if (get(cheffyLoading)) return;
  releasePhotoPreviews();
  cheffyMemoryChange.set(null);
  cheffyAttachedRecipe.set(null);
  cheffyPendingSignInRecipe.set(null);
  conversationEpoch++;
  cheffyThread.set([]);
  cheffyDraft.set('');
  cheffyStarted.set(false);
  cheffyConversion.set(null);
  // Drop preview tagging on reset; the messenger re-asserts it for a
  // non-member still in the preview, but a member who started one and
  // then upgraded gets clean multi-turn history again.
  cheffyExperienceMode.set(false);
  lastTurn = null;
  cheffyAnnounce.set('Conversation cleared.');
}

// Account changes cannot inherit another account's usage hint or conversation.
userPublickey.subscribe((account) => {
  if (trialAccount && trialAccount !== account) {
    // The restore signed this account out before its message was sent:
    // hold the text instead of losing it with the thread.
    if (waitingFor && waitingFor.account === trialAccount) {
      holdUnsentCheffyMessage(waitingFor.account, waitingFor.text, 'messenger');
    }
    waitingFor = null;
    cheffyExperienceCount.set(0);
    cheffyTrialStatus.set('idle');
    cheffyExperienceMode.set(false);
    cheffyConversion.set(null);
    cheffyThread.set([]);
    cheffyDraft.set('');
    cheffyLoading.set(false);
    cheffyMemoryChange.set(null);
    conversationEpoch++;
    lastTurn = null;
  }
  // Back as the account that typed it: put the unsent message back.
  const held = account ? takeHeldCheffyMessage(account, 'messenger') : null;
  if (held) cheffyDraft.set(held);
  trialAccount = account;
  // Sous correction #1: reconcile recipe owner on EVERY account change,
  // independent of `trialAccount` (so `A -> '' (cancelled unlock) -> B`
  // always clears A's recipe before B can see or send it).
  reconcileAttachedRecipeOwner();
  // If the visitor opened Cheffy's signed-out recipe gate and then signed in
  // via the page's own Sign in button (not just Cheffy's button), promote the
  // staged recipe to this account automatically while Cheffy stays open.
  if (account && get(cheffyOpen) && get(cheffyPendingSignInRecipe) && !get(cheffyAttachedRecipe)) {
    completePendingRecipeSignIn(account);
  }
});

let prevLockedVault = normPubkey(get(lockedVaultPubkey));
lockedVaultPubkey.subscribe((value) => {
  const nextLocked = normPubkey(value);
  const wasLocked = prevLockedVault;
  prevLockedVault = nextLocked;
  const current = get(cheffyAttachedRecipe);
  if (
    current &&
    nextLocked === '' &&
    wasLocked === current.ownerAccount &&
    normPubkey(get(userPublickey)) === ''
  ) {
    // Passkey unlock may clear lockedVaultPubkey right before setting
    // userPublickey in the same tick; wait one microtask so the same account
    // keeps its recipe, while an account switch clears synchronously in
    // userPublickey.subscribe and a genuine forget/sign-out clears before paint.
    queueMicrotask(reconcileAttachedRecipeOwner);
    return;
  }
  reconcileAttachedRecipeOwner();
});
