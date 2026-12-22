<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { ndk, userPublickey } from '$lib/nostr';
  import { CHEFFY_TRIAL_LIMIT, CHEFFY_TRIAL_PROMPT_CHARS } from '$lib/cheffyTrial';
  import { loadCheffyTrial } from '$lib/cheffyTrialClient';
  import { lockedVaultPubkey } from '$lib/auth/lockedVault';
  import ContinueAsChip from '../../components/ContinueAsChip.svelte';
  import {
    activeKitchenProfile,
    cheffyProfileForRequest,
    kitchenProfileFlag,
    rememberFromCheffyMessage,
    type AutoMemoryChange
  } from '$lib/stores/kitchenProfile';
  import { parseKetoDinnerRequest, type KetoDinnerAsk } from '$lib/mealplan/ketoDraft/request';
  import KetoDraftHandoffCard from '../../components/kitchenProfile/KetoDraftHandoffCard.svelte';
  import KeeperResults from '../../components/keepers/KeeperResults.svelte';
  import { asksForKeepers, parseKeeperRequest, type KeeperRequest } from '$lib/keepers/request';
  import { keepersFlag } from '$lib/stores/keepers';
  import type { RecipeEvent } from '$lib/keepers/find';
  import { groceryStore } from '$lib/stores/groceryStore';
  import { tasteTestFlag } from '$lib/tasteTest/state';
  import { cheffyRecipeItems, type TypedRecipe } from '$lib/tasteTest/cheffyRecipe';
  import { ADD_TO_GROCERIES, FIND, messagesLeft, USED } from '$lib/tasteTest/copy';
  import AddToListModal from '../../components/grocery/AddToListModal.svelte';
  import RecipeFinder from '../../components/tasteTest/RecipeFinder.svelte';
  import SavedList from '../../components/tasteTest/SavedList.svelte';
  import CheffyProfileControl from '../../components/kitchenProfile/CheffyProfileControl.svelte';
  import CheffyRememberCard from '../../components/kitchenProfile/CheffyRememberCard.svelte';
  import CheffyMemoryNotice from '../../components/kitchenProfile/CheffyMemoryNotice.svelte';
  import { signNip98AuthHeader } from '$lib/nip98';
  import { sessionReadyFor, type SessionCheck } from '$lib/auth/sessionReady';
  import {
    hasHeldCheffyMessage,
    holdUnsentCheffyMessage,
    takeHeldCheffyMessage
  } from '$lib/cheffyHeldMessage';
  import {
    askAboutPhoto,
    fileToBase64,
    preparePhoto,
    isPhotoAskRetryable
  } from '$lib/photoAsk';
  import { scanFridgePhoto } from '$lib/photoScan';
  import {
    membershipStatusMap,
    queueMembershipLookup,
    type MembershipStatus
  } from '$lib/stores/membershipStatus';
  import { activeWallet, getWalletKindName } from '$lib/wallet';
  import { sendPayment } from '$lib/wallet/walletManager';
  import { lightningService } from '$lib/lightningService';
  import Button from '../../components/Button.svelte';
  import Modal from '../../components/Modal.svelte';
  import CheffyIcon, { type CheffyExpression } from '../../components/icons/CheffyIcon.svelte';
  import CheffyAvatar from '../../components/CheffyAvatar.svelte';
  import { parseMarkdown, parseMarkdownForEditing } from '$lib/parser';
  import { saveDraft } from '$lib/draftStore';
  import {
    PROMPT_PLACEHOLDERS,
    THINKING_LINES,
    COOKING_LINES,
    ZAP_THANKS_TITLES,
    ZAP_THANKS_SUBTITLES,
    ZAP_TOAST_LINES,
    ERROR_LINES,
    SCAN_ERROR_LINE,
    pickLine,
    looksLikeStructuredRecipe,
    consumeCheffyPrompt
  } from '$lib/cheffy';
  import ShareIcon from 'phosphor-svelte/lib/Share';
  import FloppyDiskIcon from 'phosphor-svelte/lib/FloppyDisk';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import CheckIcon from 'phosphor-svelte/lib/Check';
  import ShoppingCartIcon from 'phosphor-svelte/lib/ShoppingCart';
  import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
  import HeartIcon from 'phosphor-svelte/lib/Heart';
  import Checkmark from 'phosphor-svelte/lib/CheckFat';
  import CameraIcon from 'phosphor-svelte/lib/Camera';
  import ImageIcon from 'phosphor-svelte/lib/Image';
  import ForkKnifeIcon from 'phosphor-svelte/lib/ForkKnife';
  import ShuffleIcon from 'phosphor-svelte/lib/Shuffle';
  import PaperPlaneIcon from 'phosphor-svelte/lib/PaperPlaneTilt';
  import XIcon from 'phosphor-svelte/lib/X';
  import PlusIcon from 'phosphor-svelte/lib/Plus';
  import TrashIcon from 'phosphor-svelte/lib/ArrowCounterClockwise';

  // Cheffy's lightning address — UNCHANGED recipient. A branding pass
  // must never move where the sats go.
  const CHEFFY_LIGHTNING_ADDRESS = 'ZapCooking@getalby.com';

  // ── Membership gate ──────────────────────────────────────────
  let membershipMap: Record<string, MembershipStatus> = {};
  const unsubMembership = membershipStatusMap.subscribe((v) => {
    membershipMap = v;
  });
  $: if ($userPublickey) queueMembershipLookup($userPublickey);
  $: normalizedPk = String($userPublickey || '')
    .trim()
    .toLowerCase();
  $: hasMembership = Boolean(membershipMap[normalizedPk]?.active);

  let isLoading = true;
  let trialRemaining: number | null = null;
  let trialError = '';
  let trialAccount = '';
  async function refreshTrial() {
    const account = normalizedPk;
    if (!account) return;
    trialAccount = account;
    trialError = '';
    try {
      const remaining = await loadCheffyTrial($ndk, account);
      if (account === normalizedPk) trialRemaining = remaining;
    } catch {
      if (account === normalizedPk)
        trialError = 'Your free messages could not be checked. Please try again.';
    }
  }
  $: if (browser && !isLoading && normalizedPk && !hasMembership && trialAccount !== normalizedPk) {
    trialRemaining = null;
    void refreshTrial();
  }

  // ── Conversation state ───────────────────────────────────────
  type ChatRole = 'user' | 'cheffy';
  type ChatKind = 'text' | 'recipe' | 'pending' | 'error' | 'plan-draft' | 'keepers' | 'finder';
  interface ChatMessage {
    id: string;
    role: ChatRole;
    content: string; // for 'error' this is the technical detail
    kind: ChatKind;
    expression?: CheffyExpression;
    statusLine?: string; // pending loading line / friendly error line
    /**
     * Object URL for a photo the member attached — DISPLAY ONLY.
     * `buildHistory` projects `role` + `content` only, so this field is
     * structurally incapable of reaching /api/zappy. The image is sent
     * once, to /api/zappy/ask-photo, and never enters history. Same
     * contract as ChatMessage.imagePreview in stores/cheffyChat.ts.
     */
    imagePreview?: string;
    /**
     * For an 'error' bubble: may the member press "Try again"? Undefined
     * means yes, so the chat error path is unchanged. Same contract as
     * ChatMessage.retryable in stores/cheffyChat.ts.
     */
    retryable?: boolean;
    /**
     * Cooking preferences beta: a "keto-friendly dinners this week" ask
     * handled on the device (kind 'plan-draft'). Both bubbles are
     * `localOnly`, so buildHistory never sends them. Same contract as
     * ChatMessage.ask / localOnly in stores/cheffyChat.ts.
     */
    ask?: KetoDinnerAsk;
    localOnly?: boolean;
    /** Find a dinner, or a typed question about past favorites (kind 'keepers'). Also `localOnly`. */
    keeperRequest?: KeeperRequest;
    /** Taste Test's Find a recipe (kind 'finder'): what the cook wrote, newest first. Also `localOnly`. */
    findFor?: string[];
    /** Everything the cook had written by then: an allergy counts wherever it was. */
    alsoSaid?: string[];
  }

  let thread: ChatMessage[] = [];
  let threadEl: HTMLDivElement;
  let loading = false; // a request is in flight
  let announce = ''; // sr-only live-region status
  // The turn retryLast() would re-issue. The error bubble renders "Try
  // again" unconditionally, so this must be non-null whenever an error
  // bubble can exist — otherwise the button is enabled and does nothing.
  // A photo turn goes to a different endpoint and cannot be replayed as
  // text, so it is its own variant carrying the file rather than a null.
  type LastTurn =
    | { kind: 'text'; prompt: string; mode: 'chat' | 'hungry'; trialRequestId: string }
    | { kind: 'photo'; file: File; question: string };
  let lastTurn: LastTurn | null = null;
  let lastStatusLine = '';

  let msgSeq = 0;
  const nextId = () => `m${++msgSeq}`;

  // ── Composer state ───────────────────────────────────────────
  let input = '';
  let conversationAccount = '';
  // What automatic memory saved from the cook's latest message (notice + Undo).
  let memoryChange: AutoMemoryChange | null = null;
  // Bumped whenever the conversation is cleared (Start over, account
  // change): work started for an earlier conversation must not land in it.
  let conversationEpoch = 0;
  // The message waiting for the session to settle (#1066), if any.
  let waitingFor: { account: string; text: string } | null = null;

  // #1066: the composer is usable while the stored session is still being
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
    if (account !== normalizedPk || epoch !== conversationEpoch) return;
    memoryChange = rememberFromCheffyMessage(text, account);
  }
  $: if (normalizedPk !== conversationAccount) {
    // The restore signed this account out before its message was sent:
    // hold the text instead of losing it with the thread.
    if (waitingFor && waitingFor.account === conversationAccount) {
      holdUnsentCheffyMessage(waitingFor.account, waitingFor.text, 'page');
    }
    waitingFor = null;
    conversationAccount = normalizedPk;
    thread = [];
    input = '';
    lastTurn = null;
    loading = false;
    trialRemaining = null;
    trialAccount = '';
    memoryChange = null;
    conversationEpoch++;
    groceriesOpen = false;
    groceries = null;
    savedListId = '';
    offering = false;
    findInput = '';
    // Back as the account that typed it: put the unsent message back.
    const held = takeHeldCheffyMessage(normalizedPk, 'page');
    if (held) input = held;
  }
  let promptEl: HTMLTextAreaElement;

  async function autoSizePrompt() {
    await tick();
    if (!promptEl) return;
    promptEl.style.height = 'auto';
    promptEl.style.height = `${Math.min(promptEl.scrollHeight, 224)}px`;
  }
  $: if (browser) {
    input;
    autoSizePrompt();
  }

  // Rotating placeholder examples
  let currentPlaceholderIndex = 0;
  let placeholderInterval: ReturnType<typeof setInterval>;
  $: currentPlaceholder = PROMPT_PLACEHOLDERS[currentPlaceholderIndex];

  // ── Scan ("show Cheffy your fridge") state ───────────────────
  let fileInput: HTMLInputElement;
  let isScanning = false;
  let scanError = '';
  let detectedIngredients: string[] = [];
  let newIngredient = '';
  let showIngredientInput = false;

  // ── Ask about a photo state ──────────────────────────────────
  // Distinct from the scanner: the photo is held until the member sends
  // so their question travels with it. Scanning and asking are mutually
  // exclusive — starting one clears the other, so the composer is never
  // showing an ingredient list and a held photo at the same time.
  let photoInput: HTMLInputElement;
  let attachedPhoto: File | null = null;
  // The cook's own latest text message: the only input "Remember this" reads.
  $: lastUserMessage =
    [...thread].reverse().find((m) => m.role === 'user' && m.kind === 'text')?.content ?? '';
  // The cook's earlier messages in this chat: a one-time request there keeps
  // winning over saved preferences until Start over.
  $: earlierUserMessages = thread
    // A Find a dinner request never reaches Cheffy, so it doesn't override anything there.
    .filter(
      (m, i) =>
        m.role === 'user' &&
        m.kind === 'text' &&
        m.content.trim() &&
        thread[i + 1]?.kind !== 'keepers' &&
        thread[i + 1]?.kind !== 'finder'
    )
    .map((m) => m.content);
  let attachedPhotoUrl = '';
  // Preview URLs handed to thread bubbles; released on Start over.
  let photoPreviewUrls: string[] = [];

  // ── Save / Share state ───────────────────────────────────────
  let isSaving = false;
  let copiedId: string | null = null;
  let copyTimeout: ReturnType<typeof setTimeout>;

  // ── Zap state ────────────────────────────────────────────────
  let zapModalOpen = false;
  let zapAmount = 21;
  let zapMessage = '';
  type ZapStatus = 'idle' | 'paying' | 'success' | 'error';
  let zapStatus: ZapStatus = 'idle';
  let zapError = '';
  let showZapSuccess = false;
  let zapSuccessTimeout: ReturnType<typeof setTimeout>;
  let zapThanksTitle = ZAP_THANKS_TITLES[0];
  let zapThanksSubtitle = ZAP_THANKS_SUBTITLES[0];
  let zapToastLine = ZAP_TOAST_LINES[0];

  const zapAmounts = [
    { amount: 21, emoji: '🧑‍🍳', label: '21' },
    { amount: 100, emoji: '⚡', label: '100' },
    { amount: 500, emoji: '🍳', label: '500' },
    { amount: 1000, emoji: '🔥', label: '1K' },
    { amount: 2100, emoji: '🍽️', label: '2.1K' },
    { amount: 10000, emoji: '🚀', label: '10K' }
  ];

  $: hasInAppWallet = $activeWallet && ($activeWallet.kind === 3 || $activeWallet.kind === 4);

  $: canSend =
    (input.trim().length > 0 || detectedIngredients.length > 0 || attachedPhoto !== null) &&
    !loading;

  let unsubMembershipReady: (() => void) | null = null;

  onMount(() => {
    if (!$userPublickey) {
      isLoading = false;
      return;
    }

    // Wait for membershipStatusMap to resolve this pubkey to avoid briefly showing
    // the upsell UI for active members.
    const pk = normalizedPk;
    if (!/^[a-f0-9]{64}$/.test(pk) || membershipMap[pk] !== undefined) {
      isLoading = false;
    } else {
      isLoading = true;
      unsubMembershipReady = membershipStatusMap.subscribe((v) => {
        if (v[pk] !== undefined) {
          isLoading = false;
          unsubMembershipReady?.();
          unsubMembershipReady = null;
        }
      });
    }

    // Pull a prompt handed off from Explore (single-use, session-only).
    const handoff = consumeCheffyPrompt();
    if (handoff) {
      input = handoff;
      tick().then(() => promptEl?.focus());
    }

    placeholderInterval = setInterval(() => {
      currentPlaceholderIndex = (currentPlaceholderIndex + 1) % PROMPT_PLACEHOLDERS.length;
    }, 4000);
  });

  onDestroy(() => {
    unsubMembershipReady?.();
    unsubMembership();
    if (placeholderInterval) clearInterval(placeholderInterval);
    if (copyTimeout) clearTimeout(copyTimeout);
    if (zapSuccessTimeout) clearTimeout(zapSuccessTimeout);
    releasePhotoPreviews();
    clearAttachedPhoto();
  });

  // ── Conversation engine ──────────────────────────────────────
  // Map the visible thread to the API's history shape. Excludes
  // pending/error placeholders; optionally drops the trailing user turn
  // (used by retry, which re-sends that turn as the fresh prompt).
  function buildHistory(excludeTrailingUser = false) {
    const api = thread
      .filter((m) => (m.kind === 'text' || m.kind === 'recipe') && !m.localOnly && m.content.trim())
      .map((m) => ({
        role: m.role === 'cheffy' ? ('assistant' as const) : ('user' as const),
        content: m.content
      }));
    if (excludeTrailingUser && api.length && api[api.length - 1].role === 'user') {
      api.pop();
    }
    return api;
  }

  async function scrollAfterTurn() {
    await tick();
    if (!browser || !threadEl) return;
    threadEl.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // Cosmetic only: decides whether the pending bubble shows the
  // "cooking" or "thinking" expression/line.
  function looksLikeRecipeRequest(text: string): boolean {
    return (
      /\b(recipe|cook|dinner|lunch|breakfast|dessert|make me)\b/i.test(text) ||
      /\bi have:?\s/i.test(text)
    );
  }

  async function dispatchTurn(
    promptForApi: string,
    mode: 'chat' | 'hungry',
    apiHistory: { role: 'user' | 'assistant'; content: string }[],
    expectRecipe: boolean,
    trialRequestId: string
  ) {
    loading = true;
    const account = normalizedPk;
    let retryable = true;
    const statusLine = pickLine(expectRecipe ? COOKING_LINES : THINKING_LINES, lastStatusLine);
    lastStatusLine = statusLine;
    const pending: ChatMessage = {
      id: nextId(),
      role: 'cheffy',
      content: '',
      kind: 'pending',
      expression: expectRecipe ? 'cooking' : 'thinking',
      statusLine
    };
    thread = [...thread, pending];
    await scrollAfterTurn();

    try {
      if (promptForApi.trim()) waitingFor = { account, text: promptForApi };
      const problem = sessionProblem(await sessionReadyFor(account));
      if (account !== normalizedPk) return;
      waitingFor = null;
      if (problem) throw new Error(problem);
      // Account ownership is required for paid chat and the durable free sample.
      // Cooking preferences beta: only applicable fields, only when the cook
      // turned it on; the key is absent otherwise (flag off → unchanged body).
      // A one-time request earlier in this chat ("for 6 tonight") keeps winning
      // over the saved value until the chat is cleared.
      const kitchenProfile = cheffyProfileForRequest(
        promptForApi,
        mode,
        apiHistory.filter((m) => m.role === 'user').map((m) => m.content)
      );
      const bodyString = JSON.stringify({
        prompt: promptForApi,
        mode,
        messages: apiHistory,
        ...(!hasMembership ? { experience: true, trialRequestId } : {}),
        ...(kitchenProfile ? { kitchenProfile } : {})
      });
      if (!$userPublickey) throw new Error('Sign in to use your free Cheffy messages.');
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: await signNip98AuthHeader($ndk, {
          method: 'POST',
          url: new URL('/api/zappy', window.location.origin).toString(),
          bodyString
        })
      };

      if (account !== normalizedPk) return;
      const resp = await fetch('/api/zappy', {
        method: 'POST',
        headers,
        body: bodyString
      });
      const data = await resp.json();
      if (account !== normalizedPk) return;
      if (data?.code === 'CHEFFY_EXPERIENCE_USED') {
        trialRemaining = 0;
        thread = thread.filter((m) => m.id !== pending.id);
        announce = $tasteTestFlag
          ? USED.text
          : 'Your free messages are used. Join Cook+ to keep cooking with Cheffy.';
        return;
      }
      if (data?.code === 'TRIAL_REQUEST_COMPLETED') {
        retryable = false;
        lastTurn = null;
        input = promptForApi;
        await refreshTrial();
      }
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || 'Cheffy could not respond.');
      }
      if (Number.isInteger(data.trial?.remaining)) trialRemaining = data.trial.remaining;
      const isRecipe = looksLikeStructuredRecipe(data.output);
      thread = thread.map((m) =>
        m.id === pending.id
          ? {
              ...m,
              kind: isRecipe ? 'recipe' : 'text',
              content: data.output,
              expression: isRecipe ? 'happy' : 'neutral'
            }
          : m
      );
      announce = isRecipe ? 'Cheffy shared a recipe.' : 'Cheffy replied.';
    } catch (err) {
      if (account !== normalizedPk) return;
      const detail = err instanceof Error ? err.message : 'Cheffy could not respond.';
      thread = thread.map((m) =>
        m.id === pending.id
          ? {
              ...m,
              kind: 'error',
              content: detail,
              expression: 'concerned',
              statusLine: pickLine(ERROR_LINES, m.statusLine),
              retryable
            }
          : m
      );
      announce = 'Cheffy hit a snag.';
    } finally {
      if (account === normalizedPk) loading = false;
      await scrollAfterTurn();
    }
  }

  async function send(
    content: string,
    mode: 'chat' | 'hungry' = 'chat',
    opts: { skipPlanDraft?: boolean; skipKeepers?: boolean } = {}
  ) {
    if (loading || !$userPublickey || (!hasMembership && (trialRemaining ?? 0) <= 0)) return;
    let text = content.trim();
    if (mode !== 'hungry' && !text && detectedIngredients.length > 0) {
      text = `I have: ${detectedIngredients.join(', ')}`;
    }
    if (mode !== 'hungry' && !text) return;
    scanError = '';

    // Keepers: "a quick dinner we liked" is answered on the device.
    if (mode === 'chat' && !opts.skipKeepers && $keepersFlag && asksForKeepers(content)) {
      await answerFromKeepers(content.trim(), {});
      return;
    }

    // Automatic memory: only what the cook typed (not a scanned ingredient
    // list), on this device, once the session is confirmed as this account.
    // A plan-draft message re-sent as chat was already read the first time.
    if (mode === 'chat' && !opts.skipPlanDraft) {
      memoryChange = null;
      void rememberWhenSignedIn(content.trim(), normalizedPk, conversationEpoch);
    }

    // Cooking preferences beta: "keto-friendly dinners this week" is
    // answered on the device with a planner draft. No API call, no trial
    // message used; "Ask Cheffy in chat instead" sends it normally.
    const ask =
      mode === 'chat' && !opts.skipPlanDraft && $kitchenProfileFlag
        ? parseKetoDinnerRequest(text)
        : null;
    if (ask) {
      thread = [
        ...thread,
        { id: nextId(), role: 'user', content: text, kind: 'text', localOnly: true },
        {
          id: nextId(),
          role: 'cheffy',
          content: '',
          kind: 'plan-draft',
          ask,
          localOnly: true,
          expression: 'happy'
        }
      ];
      input = '';
      detectedIngredients = [];
      showIngredientInput = false;
      announce = 'Cheffy offered a keto dinner draft for your Meal Planner.';
      await scrollAfterTurn();
      return;
    }

    const apiHistory = buildHistory();
    const display = mode === 'hungry' ? SURPRISE : text;
    thread = [...thread, { id: nextId(), role: 'user', content: display, kind: 'text' }];
    lastTurn = {
      kind: 'text',
      prompt: mode === 'hungry' ? '' : text,
      mode,
      trialRequestId: crypto.randomUUID()
    };

    if (mode !== 'hungry') {
      input = '';
      detectedIngredients = [];
      showIngredientInput = false;
    }
    await scrollAfterTurn();
    await dispatchTurn(
      mode === 'hungry' ? '' : text,
      mode,
      apiHistory,
      mode === 'hungry' || looksLikeRecipeRequest(text),
      lastTurn.trialRequestId
    );
  }

  /**
   * Keepers: answered on the device. No API call, no trial message, and
   * nothing in the request is remembered; both bubbles are `localOnly`.
   */
  async function answerFromKeepers(text: string, opts: { dinnerByDefault?: boolean }) {
    thread = [
      ...thread,
      {
        id: nextId(),
        role: 'user',
        content: text || 'Find a dinner',
        kind: 'text',
        localOnly: true
      },
      {
        id: nextId(),
        role: 'cheffy',
        content: '',
        kind: 'keepers',
        keeperRequest: parseKeeperRequest(text, $activeKitchenProfile, opts),
        localOnly: true,
        expression: 'happy'
      }
    ];
    input = '';
    memoryChange = null;
    announce = 'Cheffy is looking for recipes.';
    await scrollAfterTurn();
  }

  async function findDinner() {
    if (loading || !$userPublickey) return;
    await answerFromKeepers(input.trim(), { dinnerByDefault: true });
  }

  async function chatInsteadOfKeepers(replyId: string) {
    const i = thread.findIndex((m) => m.id === replyId && m.kind === 'keepers');
    const userMsg = i > 0 && thread[i - 1].localOnly ? thread[i - 1] : null;
    if (loading || !userMsg) return;
    thread = thread.filter((m) => m.id !== replyId && m.id !== userMsg.id);
    await send(userMsg.content, 'chat', { skipKeepers: true });
  }

  // ── Taste Test: a recipe, then a grocery list (docs/taste-test.md) ──
  const SURPRISE = 'Surprise me 🎲';
  let findInput = '';
  let groceriesOpen = false;
  let groceries: { event?: RecipeEvent; typed?: TypedRecipe } | null = null;
  /** The list a recipe was added to last. */
  let savedListId = '';
  let offering = false;
  // Under the latest answer only, so there's one button at a time.
  $: lastReplyId =
    [...thread]
      .reverse()
      .find((m) => m.role === 'cheffy' && (m.kind === 'text' || m.kind === 'recipe'))?.id ?? '';
  // Only for an account we know isn't a member: "couldn't check" gets no offer.
  $: notAMember = membershipMap[normalizedPk]?.state === 'inactive';

  async function showFinder(findFor: string[], typed?: string) {
    const answer: ChatMessage = {
      id: nextId(),
      role: 'cheffy',
      content: '',
      kind: 'finder',
      findFor,
      alsoSaid: thread
        .filter((m) => m.role === 'user' && m.content !== SURPRISE)
        .map((m) => m.content),
      localOnly: true,
      expression: 'happy'
    };
    thread = [
      ...thread,
      ...(typed
        ? [
            {
              id: nextId(),
              role: 'user' as const,
              content: typed,
              kind: 'text' as const,
              localOnly: true
            }
          ]
        : []),
      answer
    ];
    announce = FIND.looking;
    await scrollAfterTurn();
  }

  /** Under a reply: looks for what the cook had written by then. */
  function findRecipeAfter(replyId: string) {
    if (loading) return;
    const before = thread.slice(
      0,
      thread.findIndex((m) => m.id === replyId)
    );
    const wrote = before
      .filter((m) => m.role === 'user' && m.kind === 'text' && !m.localOnly)
      .map((m) => m.content.trim())
      .filter((text) => text && text !== SURPRISE);
    void showFinder(wrote.reverse());
  }

  /** No free messages left: the cook types what they want here, and no AI is used. */
  function findTyped() {
    const text = findInput.trim();
    if (!text) return;
    findInput = '';
    void showFinder([text], text);
  }

  function addToGroceries(recipe: { event?: RecipeEvent; typed?: TypedRecipe }) {
    groceries = recipe;
    groceriesOpen = true;
  }

  async function onGroceriesAdded(listId: string) {
    savedListId = listId;
    // Now, not after the usual pause: the cook is waiting to hear that it's saved.
    void groceryStore.settle(listId);
    await tick();
    const heading = document.getElementById('saved-list-title');
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function chatInsteadOfPlanDraft(draftId: string) {
    const i = thread.findIndex((m) => m.id === draftId && m.kind === 'plan-draft');
    const userMsg = i > 0 && thread[i - 1].localOnly ? thread[i - 1] : null;
    if (!userMsg) return;
    thread = thread.filter((m) => m.id !== draftId && m.id !== userMsg.id);
    await send(userMsg.content, 'chat', { skipPlanDraft: true });
  }

  async function retryLast() {
    if (loading || !lastTurn) return;
    const turn = lastTurn;
    // Drop any error bubbles, then re-issue the same turn.
    thread = thread.filter((m) => m.kind !== 'error');

    if (turn.kind === 'photo') {
      // Re-issue the photo request only. The member's bubble, and the
      // photo on it, are still in the thread from the first attempt.
      await dispatchPhotoTurn(turn.file, turn.question);
      return;
    }

    const apiHistory = buildHistory(true);
    await dispatchTurn(
      turn.prompt,
      turn.mode,
      apiHistory,
      turn.mode === 'hungry' || looksLikeRecipeRequest(turn.prompt),
      turn.trialRequestId
    );
  }

  function startOver() {
    if (loading) return;
    releasePhotoPreviews();
    clearAttachedPhoto();
    thread = [];
    input = '';
    detectedIngredients = [];
    scanError = '';
    lastTurn = null;
    memoryChange = null;
    conversationEpoch++;
    savedListId = '';
    offering = false;
    announce = 'Conversation cleared.';
  }

  /** Hand back the object URLs minted for thread thumbnails. */
  function releasePhotoPreviews() {
    if (!browser) return;
    for (const url of photoPreviewUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // already revoked — nothing to do
      }
    }
    photoPreviewUrls = [];
  }

  function onComposerKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitComposer();
    }
  }

  // ── Recipe-card actions (operate on a specific recipe message) ──
  function extractRecipeTitle(md: string): string {
    const match = md.match(/^#{1,2}\s+(.+?)\s*$/m);
    return match ? match[1].trim() : 'Untitled';
  }

  async function saveAsRecipeDraft(content: string) {
    if (!content || isSaving) return;
    isSaving = true;
    try {
      const title = extractRecipeTitle(content);
      const parsed = parseMarkdownForEditing(content);
      const parseLooksGood = parsed.ingredients.length > 0 && parsed.directions.length > 0;

      let draftData: Parameters<typeof saveDraft>[0];
      if (parseLooksGood) {
        draftData = {
          title,
          images: [],
          tags: [],
          summary: '',
          chefsnotes: parsed.chefNotes || '',
          preptime: parsed.information?.prepTime || '',
          cooktime: parsed.information?.cookTime || '',
          servings: parsed.information?.servings || '',
          ingredients: parsed.ingredients,
          directions: parsed.directions,
          additionalMarkdown: parsed.additionalMarkdown || ''
        };
      } else {
        console.warn(
          '[Cheffy] Recipe parse produced empty ingredients/directions, salvaging raw text.',
          parsed
        );
        announce = "Couldn't parse that recipe cleanly — opening the editor with the raw text.";
        draftData = {
          title,
          images: [],
          tags: [],
          summary: '',
          chefsnotes: '',
          preptime: '',
          cooktime: '',
          servings: '',
          ingredients: [],
          directions: [],
          additionalMarkdown: content
        };
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      const { draftId } = saveDraft(draftData, undefined, false);
      await goto(`/create?draft=${draftId}`);
    } catch (e) {
      console.error('[Cheffy] Save-as-draft failed:', e);
      announce = 'Cheffy could not save that draft. Please try again.';
    } finally {
      isSaving = false;
    }
  }

  async function shareRecipe(content: string, id: string) {
    if (!content || !browser) return;
    const shareTitle = `${extractRecipeTitle(content)} — a Cheffy recipe`;
    const url = 'https://zap.cooking';

    if (navigator.share) {
      try {
        await navigator.share({ title: shareTitle, text: content, url });
        return;
      } catch (e) {
        if ((e as DOMException)?.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(`${shareTitle}\n\n${content}\n\n${url}`);
      copiedId = id;
      if (copyTimeout) clearTimeout(copyTimeout);
      copyTimeout = setTimeout(() => {
        copiedId = null;
      }, 2000);
    } catch (err) {
      console.error('[Cheffy] Share clipboard fallback failed:', err);
    }
  }

  // ── Zap (recipient + wallet logic UNCHANGED — copy only) ──────
  function openZapModal() {
    zapModalOpen = true;
    zapStatus = 'idle';
    zapError = '';
  }

  async function zapCheffy() {
    if (zapStatus === 'paying') return;
    zapStatus = 'paying';
    zapError = '';
    try {
      if (hasInAppWallet) {
        const result = await sendPayment(CHEFFY_LIGHTNING_ADDRESS, {
          amount: zapAmount,
          description: zapMessage || `Zap to Cheffy from ${$userPublickey?.substring(0, 8)}...`,
          comment: zapMessage
        });
        if (!result.success) throw new Error(result.error || 'Payment failed');
        zapStatus = 'success';
        triggerZapSuccess();
      } else {
        const invoice = await fetchLightningAddressInvoice(
          CHEFFY_LIGHTNING_ADDRESS,
          zapAmount * 1000,
          zapMessage
        );
        zapModalOpen = false;
        await lightningService.launchPayment({
          invoice,
          onPaid: () => {
            zapStatus = 'success';
            triggerZapSuccess();
          },
          onCancelled: () => {
            zapStatus = 'idle';
            zapModalOpen = true;
          }
        });
      }
    } catch (err) {
      console.error('Zap failed:', err);
      zapError = err instanceof Error ? err.message : 'Payment failed';
      zapStatus = 'error';
    }
  }

  async function fetchLightningAddressInvoice(
    address: string,
    amountMsats: number,
    comment?: string
  ): Promise<string> {
    const [username, domain] = address.split('@');
    const lnurlEndpoint = `https://${domain}/.well-known/lnurlp/${username}`;
    const lnurlResponse = await fetch(lnurlEndpoint);
    if (!lnurlResponse.ok) throw new Error('Failed to resolve lightning address');
    const lnurlData = await lnurlResponse.json();
    if (lnurlData.status === 'ERROR')
      throw new Error(lnurlData.reason || 'Lightning address error');
    const callbackUrl = new URL(lnurlData.callback);
    callbackUrl.searchParams.set('amount', amountMsats.toString());
    if (comment && lnurlData.commentAllowed) {
      callbackUrl.searchParams.set('comment', comment.substring(0, lnurlData.commentAllowed));
    }
    const invoiceResponse = await fetch(callbackUrl.toString());
    if (!invoiceResponse.ok) throw new Error('Failed to get invoice');
    const invoiceData = await invoiceResponse.json();
    if (invoiceData.status === 'ERROR')
      throw new Error(invoiceData.reason || 'Failed to get invoice');
    if (!invoiceData.pr) throw new Error('No invoice returned');
    return invoiceData.pr;
  }

  function triggerZapSuccess() {
    // Fresh, non-repeating Cheffy lines each time.
    zapThanksTitle = pickLine(ZAP_THANKS_TITLES, zapThanksTitle);
    zapThanksSubtitle = pickLine(ZAP_THANKS_SUBTITLES, zapThanksSubtitle);
    zapToastLine = pickLine(ZAP_TOAST_LINES, zapToastLine);
    showZapSuccess = true;
    if (zapSuccessTimeout) clearTimeout(zapSuccessTimeout);
    zapSuccessTimeout = setTimeout(() => {
      showZapSuccess = false;
      zapModalOpen = false;
      zapStatus = 'idle';
    }, 3000);
  }

  $: if (!zapModalOpen && zapStatus !== 'success') {
    zapStatus = 'idle';
    zapError = '';
  }

  // ── Scan ─────────────────────────────────────────────────────
  function triggerScan() {
    fileInput?.click();
  }

  async function handleFileSelect(event: Event) {
    const inputEl = event.target as HTMLInputElement;
    const picked = inputEl.files?.[0];
    if (!picked) return;
    let file: File;
    try {
      file = await preparePhoto(picked);
    } catch (err) {
      scanError = (err as Error).message;
      return;
    }
    isScanning = true;
    scanError = '';
    // Scanning takes the composer over with an ingredient list, so a
    // held photo would be stranded — drop it (see handlePhotoSelect).
    clearAttachedPhoto();
    try {
      const base64 = await fileToBase64(file);
      const result = await scanFridgePhoto({ ndk: $ndk, imageBase64: base64 });
      if (!result.ok) {
        throw new Error(result.error || SCAN_ERROR_LINE);
      }
      detectedIngredients = result.ingredients;
      if (detectedIngredients.length > 0) {
        input = `I have: ${detectedIngredients.join(', ')}`;
      } else {
        scanError = SCAN_ERROR_LINE;
        holdScanPhoto(file);
        await tick();
        promptEl?.focus();
      }
    } catch (err) {
      scanError = err instanceof Error ? err.message : SCAN_ERROR_LINE;
      holdScanPhoto(file);
    } finally {
      isScanning = false;
      if (inputEl) inputEl.value = '';
    }
  }

  // ── Ask about a photo ────────────────────────────────────────
  function triggerPhotoAttach() {
    photoInput?.click();
  }

  function clearAttachedPhoto() {
    if (attachedPhotoUrl) {
      URL.revokeObjectURL(attachedPhotoUrl);
      attachedPhotoUrl = '';
    }
    attachedPhoto = null;
  }

  // Hand a scanned file to the composer as an attached photo. Every
  // non-success exit of handleFileSelect does this, which is what makes
  // SCAN_ERROR_LINE's "the photo's still here" true: the member who
  // scanned a plated dish is one Send away from asking about it, instead
  // of re-picking the file we threw away.
  function holdScanPhoto(file: File) {
    clearAttachedPhoto();
    detectedIngredients = [];
    showIngredientInput = false;
    attachedPhoto = file;
    attachedPhotoUrl = URL.createObjectURL(file);
  }

  async function handlePhotoSelect(event: Event) {
    const inputEl = event.target as HTMLInputElement;
    const picked = inputEl.files?.[0];
    // Reset immediately so re-picking the same file still fires change.
    if (inputEl) inputEl.value = '';
    if (!picked) return;
    let file: File;
    try {
      file = await preparePhoto(picked);
    } catch (err) {
      scanError = (err as Error).message;
      return;
    }
    scanError = '';
    clearAttachedPhoto();
    // A held photo and a scanned ingredient list would both claim the
    // composer; the photo wins because the member just chose it.
    detectedIngredients = [];
    showIngredientInput = false;
    input = '';
    attachedPhoto = file;
    attachedPhotoUrl = URL.createObjectURL(file);
    await tick();
    promptEl?.focus();
  }

  /**
   * One vision call to /api/zappy/ask-photo, rendered into the same
   * thread as any other turn. Deliberately parallel to dispatchTurn
   * rather than folded into it: that path posts chat history to
   * /api/zappy, and this one must never do that.
   */
  async function askPhotoTurn(file: File, question: string) {
    if (loading) return;
    const text = question.trim();
    const preview = browser ? URL.createObjectURL(file) : undefined;
    if (preview) photoPreviewUrls = [...photoPreviewUrls, preview];

    thread = [
      ...thread,
      { id: nextId(), role: 'user', content: text, kind: 'text', imagePreview: preview }
    ];
    input = '';
    scanError = '';
    // Recorded as a PHOTO turn, holding the file, so the error bubble's
    // Try again re-issues it against /api/zappy/ask-photo instead of
    // asking a different question as text — or doing nothing at all. The
    // file is already reachable for the session via the preview object
    // URL above, so this reference stores nothing new.
    lastTurn = { kind: 'photo', file, question: text };
    await scrollAfterTurn();

    await dispatchPhotoTurn(file, text);
  }

  /**
   * Issue one photo request into a fresh pending bubble and settle it.
   * Split out of askPhotoTurn so a retry re-runs exactly this — the
   * member's own bubble, with their photo on it, is already in the
   * thread and must not be appended twice.
   */
  async function dispatchPhotoTurn(file: File, text: string) {
    loading = true;
    const expectRecipe = looksLikeRecipeRequest(text);
    const statusLine = pickLine(expectRecipe ? COOKING_LINES : THINKING_LINES, lastStatusLine);
    lastStatusLine = statusLine;
    const pending: ChatMessage = {
      id: nextId(),
      role: 'cheffy',
      content: '',
      kind: 'pending',
      expression: expectRecipe ? 'cooking' : 'thinking',
      statusLine
    };
    thread = [...thread, pending];
    await scrollAfterTurn();

    const settle = (patch: Partial<ChatMessage>) => {
      thread = thread.map((m) => (m.id === pending.id ? { ...m, ...patch } : m));
    };

    // A flavour line stands in for an explanation we don't have. When the
    // server named the cause, one above the real reason is a second
    // narrator inventing a different one — so a typed failure speaks for
    // itself and untyped 500s keep the pool. Photo turns only; the chat
    // error path in dispatchTurn is unchanged.
    const settleError = (detail: string, code?: string) => {
      settle({
        kind: 'error',
        content: detail,
        expression: 'concerned',
        statusLine: code ? '' : pickLine(ERROR_LINES, statusLine),
        retryable: isPhotoAskRetryable(code)
      });
      announce = 'Cheffy hit a snag.';
    };

    const account = normalizedPk;
    try {
      const problem = sessionProblem(await sessionReadyFor(account));
      if (account !== normalizedPk) return;
      if (problem) {
        settleError(problem, 'SIGN_IN');
        return;
      }
      const imageBase64 = await fileToBase64(file);
      const result = await askAboutPhoto({ ndk: $ndk, imageBase64, question: text });

      if (result.ok) {
        const isRecipe = looksLikeStructuredRecipe(result.output);
        settle({
          kind: isRecipe ? 'recipe' : 'text',
          content: result.output,
          expression: isRecipe ? 'happy' : 'neutral'
        });
        announce = isRecipe ? 'Cheffy shared a recipe.' : 'Cheffy replied.';
        return;
      }

      // NOT_FOOD is a refusal, not a failure — the member picked the
      // file themselves, so Cheffy's playful line is the answer here.
      if (result.code === 'NOT_FOOD' && result.error) {
        settle({ kind: 'text', content: result.error, expression: 'neutral' });
        announce = 'Cheffy replied.';
        return;
      }

      settleError(result.error || 'Cheffy could not respond.', result.code);
    } catch (err) {
      // Only unexpected exceptions land here (fileToBase64) —
      // askAboutPhoto never throws. No typed code, so the pool applies.
      console.warn('[Photo Ask] turn failed:', err);
      settleError('Cheffy could not respond.');
    } finally {
      loading = false;
      await scrollAfterTurn();
    }
  }

  // Single send entry point for the Ask Cheffy button and Enter: a held
  // photo makes this a photo turn. An empty question is fine — the
  // server supplies the default ask.
  function submitComposer() {
    if (!canSend) return;
    if (attachedPhoto) {
      const file = attachedPhoto;
      const question = input;
      clearAttachedPhoto();
      void askPhotoTurn(file, question);
      return;
    }
    void send(input);
  }

  function removeIngredient(ingredient: string) {
    detectedIngredients = detectedIngredients.filter((i) => i !== ingredient);
    input = detectedIngredients.length > 0 ? `I have: ${detectedIngredients.join(', ')}` : '';
  }

  function addIngredient() {
    const trimmed = newIngredient.trim();
    if (trimmed && !detectedIngredients.includes(trimmed)) {
      detectedIngredients = [...detectedIngredients, trimmed];
      input = `I have: ${detectedIngredients.join(', ')}`;
    }
    newIngredient = '';
    showIngredientInput = false;
  }

  function clearIngredients() {
    detectedIngredients = [];
    input = '';
  }
</script>

<svelte:head>
  <title>Cheffy - Zap Cooking</title>
  <meta
    name="description"
    content="Cheffy is your Zap Cooking kitchen companion. Ask cooking questions, use what you have, fix a mistake, or turn an idea into dinner."
  />
</svelte:head>

<!-- sr-only status region for screen readers -->
<div class="sr-only" aria-live="polite" aria-atomic="true">{announce}</div>

<div class="flex flex-col max-w-[760px] mx-auto gap-6 pb-8">
  <!-- Header -->
  <div class="flex items-center gap-3 flex-wrap">
    <CheffyAvatar size={46} expression="happy" />
    <div class="flex flex-col min-w-0">
      <div class="flex items-center gap-2 flex-wrap">
        <h1>Cheffy</h1>
        <span class="pro-chip">{hasMembership ? 'Cook+' : 'Free sample'}</span>
      </div>
      <p class="text-caption">Your kitchen companion</p>
    </div>
  </div>

  {#if isLoading}
    <div class="flex flex-col items-center justify-center py-16 gap-4">
      <ArrowsClockwiseIcon size={40} class="animate-spin text-primary" />
      <p class="text-caption">Warming up the kitchen…</p>
    </div>
  {:else if $lockedVaultPubkey && !hasMembership}
    <!-- A cancelled unlock empties $userPublickey, so this comes before the sign-in card. -->
    <div class="flex flex-col items-center justify-center py-12 gap-5 text-center">
      <CheffyAvatar size={84} expression="happy" variant="character" />
      <p>Unlock with your passkey to cook with Cheffy.</p>
      {#if $hasHeldCheffyMessage}
        <p class="text-sm" role="status">Your message wasn’t sent. Unlock to send it.</p>
      {/if}
      <ContinueAsChip pubkey={$lockedVaultPubkey} />
    </div>
  {:else if !$userPublickey}
    <div class="flex flex-col items-center justify-center py-12 gap-5 text-center">
      <CheffyAvatar size={84} expression="happy" variant="character" />
      <h2>Try {CHEFFY_TRIAL_LIMIT} free messages with Cheffy</h2>
      <p class="text-caption">
        Ask a cooking question, use what you have, or get help with dinner. Your free messages stay
        with your account.
      </p>
      {#if $hasHeldCheffyMessage}
        <p class="text-sm" role="status" data-testid="cheffy-held-message">
          Your message wasn’t sent. Sign in to send it.
        </p>
      {/if}
      <Button on:click={() => goto('/login?redirect=/cheffy')}>Sign in to try Cheffy</Button>
      <a href="/login?join=1&redirect=/cheffy" class="underline">Create a free account</a>
    </div>
  {:else if !hasMembership && trialRemaining === null}
    <div class="flex flex-col items-center justify-center py-12 gap-5" role="status">
      {#if trialError}<p>{trialError}</p>
        <Button on:click={refreshTrial}>Try again</Button>
      {:else}<p>Checking your free messages…</p>{/if}
    </div>
  {:else}
    <!-- Signed-in conversation; account sample is text-only. -->
    {#if !hasMembership}<p class="text-caption" role="status">
        {#if $tasteTestFlag}{messagesLeft(trialRemaining ?? 0)}{:else}{trialRemaining} of {CHEFFY_TRIAL_LIMIT}
          free messages left. Cook+ keeps the conversation going.{/if}
      </p>{/if}

    {#if thread.length > 0}
      <div class="thread" bind:this={threadEl}>
        {#each thread as m (m.id)}
          {#if m.role === 'user'}
            <div class="msg msg-user">
              <div class="bubble-user">
                {#if m.imagePreview}
                  <!-- Display only. Never reaches /api/zappy — see the
                       imagePreview docs on ChatMessage above. -->
                  <img
                    class="bubble-photo"
                    src={m.imagePreview}
                    alt="What you asked Cheffy about"
                  />
                {/if}
                {#if m.content}<span class="bubble-text">{m.content}</span>{/if}
              </div>
            </div>
          {:else}
            <div class="msg msg-cheffy">
              <CheffyAvatar
                size={32}
                expression={m.expression ?? 'neutral'}
                animate={m.kind === 'pending'}
              />
              <div class="cheffy-side">
                {#if m.kind === 'pending'}
                  <div class="pending-bubble">
                    <span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>
                    <span class="status-line">{m.statusLine}</span>
                  </div>
                {:else if m.kind === 'error'}
                  <div class="error-bubble">
                    <!-- A photo turn that failed with a typed server code
                         carries no flavour line: the detail below already
                         names the cause. -->
                    {#if m.statusLine}<p class="error-line">{m.statusLine}</p>{/if}
                    <p class="error-detail">{m.content}</p>
                    <!-- No button where re-sending the same request is
                         guaranteed to fail (isPhotoAskRetryable). -->
                    {#if m.retryable !== false}
                      <button
                        type="button"
                        class="retry-btn"
                        on:click={retryLast}
                        disabled={loading}
                      >
                        <ArrowsClockwiseIcon size={14} />
                        Try again
                      </button>
                    {/if}
                  </div>
                {:else if m.kind === 'plan-draft' && m.ask}
                  <div class="cheffy-text">
                    <KetoDraftHandoffCard
                      ask={m.ask}
                      disabled={loading}
                      on:chat={() => chatInsteadOfPlanDraft(m.id)}
                    />
                  </div>
                {:else if m.kind === 'keepers' && m.keeperRequest}
                  <div class="cheffy-text">
                    <KeeperResults
                      request={m.keeperRequest}
                      disabled={loading}
                      on:settled={(e) => (announce = e.detail)}
                      on:chat={() => chatInsteadOfKeepers(m.id)}
                      on:groceries={(e) => addToGroceries({ event: e.detail })}
                    />
                  </div>
                {:else if m.kind === 'finder' && m.findFor}
                  <div class="cheffy-text">
                    <RecipeFinder
                      messages={m.findFor}
                      alsoSaid={m.alsoSaid}
                      disabled={loading}
                      on:settled={(e) => (announce = e.detail)}
                      on:groceries={(e) => addToGroceries({ event: e.detail })}
                    />
                  </div>
                {:else if m.kind === 'recipe'}
                  <article class="recipe-card">
                    <div class="recipe-card-body prose dark:prose-invert max-w-none">
                      <!-- parseMarkdown runs the output through sanitizeHTML; same
                           trusted pipeline the recipe pages use. -->
                      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                      {@html parseMarkdown(m.content)}
                    </div>
                    <footer class="recipe-card-actions" class:wraps={$tasteTestFlag}>
                      {#if $tasteTestFlag}
                        <Button
                          variant="outline"
                          class="flex-1 py-2 text-sm"
                          on:click={() => addToGroceries({ typed: cheffyRecipeItems(m.content) })}
                        >
                          <ShoppingCartIcon size={16} weight="fill" />
                          {ADD_TO_GROCERIES}
                        </Button>
                      {/if}
                      <Button
                        variant="primary"
                        class="flex-1 py-2 text-sm"
                        disabled={isSaving}
                        on:click={() => saveAsRecipeDraft(m.content)}
                      >
                        <FloppyDiskIcon size={16} weight="bold" />
                        {isSaving ? 'Saving…' : 'Save'}
                      </Button>
                      <Button
                        variant="outline"
                        class="flex-1 py-2 text-sm"
                        title="Zap Cheffy"
                        aria-label="Zap Cheffy"
                        on:click={openZapModal}
                      >
                        <LightningIcon size={16} weight="fill" />
                        Zap
                      </Button>
                      <Button
                        variant="outline"
                        class="flex-1 py-2 text-sm"
                        on:click={() => shareRecipe(m.content, m.id)}
                      >
                        {#if copiedId === m.id}
                          <CheckIcon size={16} weight="bold" />
                          Copied
                        {:else}
                          <ShareIcon size={16} weight="fill" />
                          Share
                        {/if}
                      </Button>
                    </footer>
                  </article>
                {:else}
                  <div class="cheffy-text prose dark:prose-invert max-w-none">
                    <!-- Sanitized via parseMarkdown → sanitizeHTML. -->
                    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                    {@html parseMarkdown(m.content)}
                  </div>
                {/if}
                {#if $tasteTestFlag && m.id === lastReplyId}
                  <div class="mt-2">
                    <Button
                      variant="outline"
                      class="text-sm"
                      disabled={loading}
                      on:click={() => findRecipeAfter(m.id)}
                    >
                      <ForkKnifeIcon size={16} weight="fill" />
                      {FIND.button}
                    </Button>
                  </div>
                {/if}
              </div>
            </div>
          {/if}
        {/each}
      </div>
    {/if}

    {#if $tasteTestFlag && savedListId}
      <SavedList
        listId={savedListId}
        mayOffer={notAMember}
        bind:offering
        on:offerClosed={() => document.getElementById('saved-list-title')?.focus()}
      />
    {/if}

    <!-- Composer -->
    {#if hasMembership || (trialRemaining ?? 0) > 0}
      <div class="composer">
        <!-- Detected ingredients -->
        {#if detectedIngredients.length > 0}
          <div class="flex flex-col gap-3 p-4 rounded-xl bg-teal-500/10 border border-teal-500/20">
            <div class="flex items-center justify-between">
              <span class="text-sm font-medium" style="color: var(--color-text-primary)">
                🥬 Cheffy spotted {detectedIngredients.length}
                {detectedIngredients.length === 1 ? 'item' : 'items'}
              </span>
              <div class="flex items-center gap-2">
                <button
                  type="button"
                  class="text-xs text-teal-600 hover:text-teal-700 font-medium"
                  on:click={triggerScan}
                >
                  Rescan
                </button>
                <button
                  type="button"
                  class="text-xs text-caption hover:text-[var(--color-danger)]"
                  on:click={clearIngredients}
                >
                  Clear
                </button>
              </div>
            </div>
            <div class="flex flex-wrap gap-2">
              {#each detectedIngredients as ingredient}
                <span
                  class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-medium bg-[color-mix(in_srgb,var(--color-light-bg-primary,#fff)_80%,transparent)] dark:bg-[var(--color-bg-secondary)]/80 border border-[var(--color-input-border)] dark:border-[var(--color-input-border)]"
                  style="color: var(--color-text-primary)"
                >
                  {ingredient}
                  <button
                    type="button"
                    class="text-[var(--color-caption)] hover:text-[var(--color-danger)] transition-colors"
                    aria-label={`Remove ${ingredient}`}
                    on:click={() => removeIngredient(ingredient)}
                  >
                    <XIcon size={14} weight="bold" />
                  </button>
                </span>
              {/each}
              {#if showIngredientInput}
                <form
                  class="inline-flex items-center gap-1"
                  on:submit|preventDefault={addIngredient}
                >
                  <input
                    type="text"
                    bind:value={newIngredient}
                    placeholder="Add item…"
                    class="w-24 px-2 py-1 text-sm rounded-full border border-[var(--color-input-border)] dark:border-[var(--color-input-border)] bg-[var(--color-light-bg-primary,#fff)] dark:bg-[var(--color-bg-secondary)] focus:outline-none focus:ring-2 focus:ring-primary"
                    on:blur={() => {
                      if (!newIngredient.trim()) showIngredientInput = false;
                    }}
                    on:keydown={(e) => {
                      if (e.key === 'Escape') {
                        showIngredientInput = false;
                        newIngredient = '';
                      }
                    }}
                  />
                  <button
                    type="submit"
                    class="text-teal-600 hover:text-teal-700"
                    aria-label="Add ingredient"
                  >
                    <CheckIcon size={16} weight="bold" />
                  </button>
                </form>
              {:else}
                <button
                  type="button"
                  class="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-sm font-medium border border-dashed border-teal-400 text-teal-600 hover:bg-teal-50 dark:hover:bg-teal-900/20 transition-colors"
                  on:click={() => (showIngredientInput = true)}
                >
                  <PlusIcon size={14} weight="bold" />
                  Add
                </button>
              {/if}
            </div>
          </div>
        {/if}

        {#if scanError}
          <div class="flex items-start gap-3 p-3 rounded-xl bg-red-500/10 border border-red-500/20">
            <WarningIcon size={18} class="text-[var(--color-danger)] flex-shrink-0 mt-0.5" />
            <p class="text-sm text-[var(--color-danger)]">{scanError}</p>
          </div>
        {/if}

        {#if attachedPhoto}
          <!-- Held photo: the question and the picture travel together on
             send, so the member gets to say what they're asking. -->
          <div class="photo-chip">
            <img class="photo-chip-thumb" src={attachedPhotoUrl} alt="" />
            <span class="photo-chip-name">{attachedPhoto.name}</span>
            <button
              type="button"
              class="photo-chip-remove"
              aria-label="Remove photo"
              on:click={clearAttachedPhoto}
            >
              <XIcon size={14} weight="bold" />
            </button>
          </div>
        {/if}

        <!-- Cooking preferences beta (renders nothing while the flag is off). -->
        <CheffyMemoryNotice change={memoryChange} />
        <CheffyRememberCard
          message={lastUserMessage}
          skipFields={memoryChange?.entries.map((e) => e.field) ?? []}
        />
        <!-- Input -->
        <div class="relative">
          <label for="cheffy-input" class="sr-only">Message Cheffy</label>
          <textarea
            id="cheffy-input"
            bind:this={promptEl}
            maxlength={hasMembership ? undefined : CHEFFY_TRIAL_PROMPT_CHARS}
            bind:value={input}
            placeholder={attachedPhoto ? 'Ask about this photo…' : currentPlaceholder}
            rows="2"
            class="input auto-grow resize-none text-base w-full pb-12"
            disabled={loading}
            on:keydown={onComposerKeydown}
          ></textarea>
          {#if hasMembership}<div class="composer-pills">
              <button
                type="button"
                class="scan-pill"
                on:click={triggerPhotoAttach}
                disabled={isScanning || loading}
                title="Ask about a photo"
                aria-label="Ask about a photo"
              >
                <ImageIcon size={14} weight="fill" />
                <span>Ask about a photo</span>
              </button>
              <button
                type="button"
                class="scan-pill"
                on:click={triggerScan}
                disabled={isScanning || loading}
                title="Scan a fridge or pantry for ingredients"
                aria-label="Scan a fridge or pantry for ingredients"
              >
                {#if isScanning}
                  <ArrowsClockwiseIcon size={14} class="animate-spin" />
                  <span>Scanning</span>
                {:else}
                  <CameraIcon size={14} weight="fill" />
                  <!-- The pill is a control, not the choice: the full label
                   lives in title/aria-label, and the sheet in the
                   messenger is where the two photo paths are told apart. -->
                  <span>Scan for ingredients</span>
                {/if}
              </button>
            </div>{/if}
        </div>

        <!-- `accept` is deliberately WIDE. It is a hint to a picker we do not
           ship, so it cannot gate anything: a narrow value greys out rows in
           someone else's file dialog and still admits whatever arrives by
           another route. The format check that does bind is
           preparePhoto() in the change handlers, which reads the file's
           own bytes. Widening this costs nothing and avoids hiding a
           member's camera roll on a platform we have not tested. -->
        <input
          bind:this={fileInput}
          type="file"
          accept="image/*"
          capture="environment"
          class="hidden"
          on:change={handleFileSelect}
        />
        <input
          bind:this={photoInput}
          type="file"
          accept="image/*"
          class="hidden"
          on:change={handlePhotoSelect}
        />

        <!-- Actions -->
        <div class="flex flex-wrap items-center justify-end gap-2">
          <Button variant="outline" disabled={loading} on:click={() => send('', 'hungry')}>
            <ShuffleIcon size={18} weight="fill" />
            Surprise me
          </Button>
          {#if $keepersFlag}
            <Button variant="outline" disabled={loading} on:click={findDinner}>
              <ForkKnifeIcon size={18} weight="fill" />
              Find a dinner
            </Button>
          {/if}
          <Button variant="primary" disabled={!canSend} on:click={submitComposer}>
            {#if loading}
              <ArrowsClockwiseIcon size={18} class="animate-spin" />
              Cooking…
            {:else}
              <PaperPlaneIcon size={18} weight="fill" />
              Ask Cheffy
            {/if}
          </Button>
        </div>

        {#if !attachedPhoto}
          <CheffyProfileControl
            prompt={input.trim() ||
              (detectedIngredients.length ? `I have: ${detectedIngredients.join(', ')}` : '')}
            mode="chat"
            surpriseMe
            earlierMessages={earlierUserMessages}
            answeredOnDevice={$keepersFlag && asksForKeepers(input)}
          />
        {/if}

        <div class="flex items-center justify-end">
          {#if thread.length > 0}
            <button type="button" class="start-over-btn" on:click={startOver} disabled={loading}>
              <TrashIcon size={13} />
              Start over
            </button>
          {/if}
        </div>
      </div>
    {:else if $tasteTestFlag}
      <p data-testid="messages-used">{USED.text}</p>
      <form class="flex flex-col gap-2" on:submit|preventDefault={findTyped}>
        <label for="find-recipe-input" class="font-medium">{USED.ask}</label>
        <input
          id="find-recipe-input"
          type="text"
          class="input text-base w-full"
          maxlength={CHEFFY_TRIAL_PROMPT_CHARS}
          bind:value={findInput}
        />
        <div class="flex justify-end">
          <Button type="submit" disabled={!findInput.trim()}>
            <ForkKnifeIcon size={18} weight="fill" />
            {FIND.button}
          </Button>
        </div>
      </form>
      {#if !offering}
        <div
          class="rounded-xl border border-input px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-sm"
          data-testid="cook-plus-small"
        >
          <span class="text-caption">Cook+ includes Cheffy, Sous Chef, and Nourish.</span>
          <a href="/membership" class="underline font-medium">See Cook+</a>
        </div>
      {/if}
    {:else}
      <div class="rounded-xl border border-input p-6 flex flex-col gap-3" role="status">
        <h2>Keep cooking with Cheffy</h2>
        <p class="text-caption">
          You have used your {CHEFFY_TRIAL_LIMIT} free messages. Cook+ includes Cheffy, Sous Chef, and
          Nourish.
        </p>
        <Button on:click={() => goto('/membership')}>See Cook+</Button>
      </div>
    {/if}
  {/if}
</div>

{#if $tasteTestFlag && groceries}
  <AddToListModal
    bind:open={groceriesOpen}
    recipeEvent={groceries.event ?? null}
    typedRecipe={groceries.typed ?? null}
    closeWhenAdded
    on:added={(e) => onGroceriesAdded(e.detail.listId)}
  />
{/if}

<!-- Zap Cheffy Modal -->
<Modal bind:open={zapModalOpen}>
  <h1 slot="title" class="flex items-center gap-2">
    <CheffyIcon size={24} expression="excited" />
    Zap Cheffy
  </h1>

  <div class="flex flex-col gap-4">
    {#if zapStatus === 'success'}
      <div class="flex flex-col items-center justify-center py-6 gap-4">
        <div class="relative">
          <CheffyAvatar size={72} expression="excited" animate variant="character" />
          <div class="absolute -top-2 -right-2 animate-bounce">
            <HeartIcon size={30} class="text-[var(--color-danger)]" weight="fill" />
          </div>
        </div>
        <Checkmark color="#90EE90" weight="fill" class="w-16 h-16" />
        <div class="text-center">
          <p class="text-xl font-semibold" style="color: var(--color-text-primary)">
            {zapThanksTitle}
          </p>
          <p class="text-caption mt-1">{zapThanksSubtitle}</p>
        </div>
      </div>
    {:else if zapStatus === 'error'}
      <div class="flex flex-col items-center justify-center py-4 gap-3">
        <WarningIcon size={48} class="text-[var(--color-danger)]" />
        <p class="text-center text-[var(--color-danger)]">{zapError}</p>
        <Button on:click={() => (zapStatus = 'idle')}>Try Again</Button>
      </div>
    {:else}
      <div class="flex flex-col gap-4">
        <p class="text-caption text-center">
          Cheffy runs on zaps. A little fuel keeps the burners lit. ⚡
        </p>
        <div class="grid grid-cols-3 gap-2">
          {#each zapAmounts as option}
            <button
              type="button"
              on:click={() => (zapAmount = option.amount)}
              class="flex flex-col items-center justify-center py-3 px-2 rounded-xl transition-all duration-200 cursor-pointer
                {zapAmount === option.amount
                ? 'bg-action text-on-action shadow-md scale-105'
                : 'bg-input hover:bg-accent-gray'}"
              style={zapAmount !== option.amount ? 'color: var(--color-text-primary)' : ''}
            >
              <span class="text-xl">{option.emoji}</span>
              <span class="text-sm font-semibold">{option.label}</span>
            </button>
          {/each}
        </div>
        <input
          type="number"
          class="input text-center"
          bind:value={zapAmount}
          min="1"
          placeholder="Custom amount"
        />
        <input
          type="text"
          class="input"
          bind:value={zapMessage}
          placeholder="Message for Cheffy (optional)"
          maxlength="140"
        />
        <div class="p-3 bg-input rounded-xl">
          {#if hasInAppWallet && $activeWallet}
            <div class="flex items-center gap-2">
              <span class="text-sm text-caption">Paying with:</span>
              <span class="font-semibold" style="color: var(--color-text-primary)"
                >{$activeWallet.name}</span
              >
              <span class="text-xs text-caption">({getWalletKindName($activeWallet.kind)})</span>
            </div>
          {:else}
            <div class="flex items-center gap-2">
              <span class="text-sm text-caption">Payment:</span>
              <span class="font-semibold" style="color: var(--color-text-primary)"
                >External Wallet</span
              >
            </div>
            <p class="text-xs text-caption mt-1">Scan QR code or connect wallet</p>
          {/if}
        </div>
        <Button
          class="w-full py-3 text-lg"
          on:click={zapCheffy}
          disabled={zapStatus === 'paying' || zapAmount < 1}
        >
          {#if zapStatus === 'paying'}
            <ArrowsClockwiseIcon size={18} class="animate-spin" />
            Sending to Cheffy…
          {:else}
            ⚡ Send {zapAmount.toLocaleString()} sats to Cheffy
          {/if}
        </Button>
      </div>
    {/if}
  </div>
</Modal>

<!-- Floating success toast -->
{#if showZapSuccess && !zapModalOpen}
  <div class="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 toast-pop">
    <div
      class="flex items-center gap-2 px-4 py-3 rounded-full bg-action text-on-action font-semibold shadow-lg"
    >
      <CheffyIcon size={20} expression="excited" />
      <span>{zapToastLine}</span>
      <HeartIcon size={18} weight="fill" class="text-red-300" />
    </div>
  </div>
{/if}

<style>
  /* Pro Kitchen — intentionally secondary to the Cheffy wordmark. */
  .pro-chip {
    display: inline-flex;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.03em;
    color: var(--color-caption);
    background-color: color-mix(in srgb, var(--color-primary) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-primary) 18%, transparent);
  }

  /* ── Conversation thread ─────────────────────────────────── */
  .thread {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .msg {
    display: flex;
  }
  .msg-user {
    justify-content: flex-end;
  }
  .bubble-user {
    max-width: 85%;
    padding: 10px 14px;
    border-radius: 16px 16px 4px 16px;
    background-color: var(--color-action);
    color: var(--color-on-action);
    font-size: 0.95rem;
    line-height: 1.4;
    white-space: pre-wrap;
    word-break: break-word;
  }
  /* Attached photo inside the member's own bubble. Capped so a portrait
     shot can't push the answer off-screen. */
  .bubble-photo {
    display: block;
    max-width: 100%;
    max-height: 240px;
    border-radius: 10px;
    object-fit: cover;
  }
  .bubble-photo + .bubble-text {
    display: block;
    margin-top: 8px;
  }
  /* Held-photo chip above the composer. */
  .photo-chip {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 8px;
    border: 1px solid var(--color-input-border);
    border-radius: 12px;
  }
  .photo-chip-thumb {
    width: 42px;
    height: 42px;
    flex-shrink: 0;
    border-radius: 8px;
    object-fit: cover;
  }
  .photo-chip-name {
    flex: 1;
    min-width: 0;
    font-size: 0.85rem;
    color: var(--color-text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .photo-chip-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    flex-shrink: 0;
    border-radius: 999px;
    color: var(--color-text-secondary);
  }
  .photo-chip-remove:hover {
    background-color: var(--color-light-input-bg, var(--color-hover, rgba(127, 127, 127, 0.12)));
  }
  .msg-cheffy {
    gap: 10px;
    align-items: flex-start;
  }
  .cheffy-side {
    min-width: 0;
    flex: 1;
  }

  .pending-bubble {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 10px 14px;
    border-radius: 16px 16px 16px 4px;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    color: var(--color-text-secondary);
    font-size: 0.9rem;
  }
  .typing-dots {
    display: inline-flex;
    gap: 3px;
  }
  .typing-dots i {
    width: 5px;
    height: 5px;
    border-radius: 999px;
    background-color: var(--color-primary);
    animation: typing 1.2s ease-in-out infinite;
  }
  .typing-dots i:nth-child(2) {
    animation-delay: 0.2s;
  }
  .typing-dots i:nth-child(3) {
    animation-delay: 0.4s;
  }
  @keyframes typing {
    0%,
    60%,
    100% {
      opacity: 0.3;
      transform: translateY(0);
    }
    30% {
      opacity: 1;
      transform: translateY(-3px);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .typing-dots i {
      animation: none;
      opacity: 0.6;
    }
  }

  .cheffy-text {
    padding: 10px 14px;
    border-radius: 16px 16px 16px 4px;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
    font-size: 0.95rem;
    line-height: 1.55;
  }
  .cheffy-text :global(p) {
    margin: 0.35rem 0;
  }
  .cheffy-text :global(p:first-child) {
    margin-top: 0;
  }
  .cheffy-text :global(p:last-child) {
    margin-bottom: 0;
  }
  .cheffy-text :global(ul),
  .cheffy-text :global(ol) {
    margin: 0.35rem 0;
    padding-left: 1.25rem;
  }
  .cheffy-text :global(li) {
    margin: 0.15rem 0;
  }

  .error-bubble {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
    border-radius: 16px 16px 16px 4px;
    background-color: color-mix(in srgb, #ef4444 8%, var(--color-bg-secondary));
    border: 1px solid color-mix(in srgb, #ef4444 30%, transparent);
  }
  .error-line {
    font-size: 0.95rem;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .error-detail {
    font-size: 0.8rem;
    color: var(--color-text-secondary);
    word-break: break-word;
  }
  .retry-btn {
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 2px;
    padding: 5px 12px;
    border-radius: 999px;
    border: 1px solid var(--color-input-border);
    background: transparent;
    color: var(--color-primary);
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }
  .retry-btn:hover:not(:disabled) {
    background-color: color-mix(in srgb, var(--color-primary) 10%, transparent);
  }
  .retry-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* ── Composer ────────────────────────────────────────────── */
  .composer {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .input.auto-grow {
    min-height: 6.5rem;
    max-height: 14rem;
    overflow-y: auto;
  }

  /* Two pills now share the composer's bottom-right corner, so the
     absolute positioning moved from the pill to this row. They wrap on
     narrow screens rather than overflowing the textarea. */
  .composer-pills {
    position: absolute;
    bottom: 0.5rem;
    right: 0.5rem;
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 6px;
    max-width: calc(100% - 1rem);
  }
  .scan-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 10px 0 8px;
    border-radius: 999px;
    background-color: color-mix(in srgb, var(--color-primary) 12%, transparent);
    color: var(--color-primary);
    border: 0;
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    line-height: 1;
    max-width: calc(100% - 1rem);
    transition:
      background-color 140ms ease,
      transform 140ms ease;
  }
  .scan-pill span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .scan-pill:hover:not(:disabled) {
    background-color: color-mix(in srgb, var(--color-primary) 22%, transparent);
  }
  .scan-pill:active:not(:disabled) {
    transform: scale(0.96);
  }
  .scan-pill:focus-visible {
    outline: none;
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-primary) 55%, transparent);
  }
  .scan-pill:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .start-over-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    border-radius: 999px;
    background: transparent;
    border: 0;
    color: var(--color-caption);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition:
      color 120ms ease,
      background-color 120ms ease;
  }
  .start-over-btn:hover:not(:disabled) {
    color: var(--color-primary);
    background-color: color-mix(in srgb, var(--color-primary) 8%, transparent);
  }
  .start-over-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* ── Recipe card (within a Cheffy message) ───────────────── */
  .recipe-card {
    display: flex;
    flex-direction: column;
    border-radius: 14px;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    border-left: 3px solid var(--color-primary);
    overflow: hidden;
  }
  .recipe-card-body {
    padding: 16px 20px;
    color: var(--color-text-primary);
    font-size: 0.95rem;
    line-height: 1.55;
  }
  .recipe-card-body :global(h1) {
    font-size: 1.35rem;
    margin: 0 0 0.5rem;
  }
  .recipe-card-body :global(h2) {
    font-size: 1rem;
    font-weight: 700;
    margin: 1rem 0 0.4rem;
    color: var(--color-primary);
  }
  .recipe-card-body :global(ul),
  .recipe-card-body :global(ol) {
    margin: 0.25rem 0 0.75rem;
    padding-left: 1.25rem;
  }
  .recipe-card-body :global(li) {
    margin: 0.2rem 0;
  }
  .recipe-card-body :global(p) {
    margin: 0.4rem 0;
  }
  .recipe-card-actions {
    display: flex;
    gap: 8px;
    padding: 12px 16px;
    border-top: 1px solid var(--color-input-border);
    background-color: color-mix(in srgb, var(--color-primary) 4%, transparent);
  }
  .recipe-card-actions.wraps {
    flex-wrap: wrap;
  }
  @media (max-width: 480px) {
    .recipe-card-actions {
      flex-wrap: wrap;
    }
  }

  .toast-pop {
    animation: toast-in 240ms ease-out;
  }
  @keyframes toast-in {
    from {
      opacity: 0;
      transform: translate(-50%, 10px);
    }
    to {
      opacity: 1;
      transform: translate(-50%, 0);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .toast-pop {
      animation: none;
    }
  }
</style>
