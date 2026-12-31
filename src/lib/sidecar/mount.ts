/**
 * The Zap Cooking monocomposer: one composer, four tabs — Notes, Polls,
 * Recipes, Reads — Sidecar's composer structure, this app's order,
 * palette and icons (the phosphor set the old PostComposer used, single
 * color, never emoji). The kind tabs and the Write / Preview row are
 * button tabs — Sidecar's segmented switch — and under them the note editor with
 * the segment row (camera, GIF, emoji, proof of work, and this app's
 * relay toggle and schedule), the poll block with its options and runs-
 * for, the recipe form with cover, times, ingredients, directions,
 * categories and Review, and the article form with title, cover,
 * summary, topics and a markdown toolbar.
 *
 * Sidecar's composer core (vendor/sidecar/composer-core.js) is mounted
 * in a plain element, with sidecar-styles.css (7.5k lines written for a
 * page of its own: :root, *, element rules) fenced to it by CSS @scope —
 * see scopeCss.ts. It is not a shadow root: Chrome hides a shadow root's
 * caret from window.getSelection(), which the core reads for mentions,
 * emoji and pill navigation. zapcooking-theme.css maps the app's palette
 * onto Sidecar's var names, which is how the palette stays Zap Cooking's.
 *
 * Spike v1: Notes and Polls publish (countdown → sign → the chosen
 * relays, dry-run on ?dry=1). Recipes and Reads are laid out with their
 * forms and drafts; their publish lands with the longform port.
 */
import styles from '$lib/vendor/sidecar/sidecar-styles.css?raw';
import theme from '$lib/vendor/sidecar/zapcooking-theme.css?raw';
import memeFonts from '$lib/vendor/sidecar/meme-fonts.css?raw';
import { NDKEvent, NDKRelaySet, type NDKSigner } from '@nostr-dev-kit/ndk';
import { getCurrentRelays, ndk, PANTRY_RELAY_URL } from '$lib/nostr';
import { RELAY_SETS } from '$lib/relays/relaySets';
import { isRecipeEdit, newestDate, openedUnchecked, withSent, type RecipeBasis } from '$lib/recipeBasis';
import { beforePublishing, type FoundVersion } from '$lib/recipeVersions';
import { signerAsks } from '$lib/services/pantryService';
import { getOutboxRelays, getOutboxRelaysMany, relayListCache } from '$lib/relayListCache';
import { resolveAuthorRelayHint } from '$lib/nip65Routing';
import { observedEventRelays } from '$lib/relayHints';
import { buildHashtagTags, MAX_HASHTAGS } from '$lib/hashtags';
import {
  SUGGESTED_HASHTAGS,
  atHashtagCap,
  isHashtagSelected,
  overHashtagCap,
  suggestedTagCount,
  toggleHashtag
} from '$lib/hashtagPills';
import { SENSITIVE_LABEL, eventForCard, isCardCovered, revealedPosts } from '$lib/contentWarning';
import { publishQueue, unsentItems } from '$lib/publishQueue';
import { QUEUED_COPY, SCHEDULED_PATH } from '$lib/unsentItems';
import { eventIdPath, eventRef } from '$lib/utils/eventUrl';
import { getThreadRootId } from '$lib/thread/replyParent';
import { uploadImage } from '$lib/mediaUpload';
import { stripAttachmentUrlLines, type MediaAttachment } from '$lib/composerMedia';
import { draftKey, NOTE_DRAFT, readNoteDraft } from '$lib/draftStorage';
import { beforeDraftOwnerChanges, draftOwner } from '$lib/draftOwner';
import { parseMarkdown, mentionNamesVersion } from '$lib/parser';
import {
  type ArticleDraft,
  createEmptyDraft as createEmptyArticleDraft,
  getReadingTime,
  getWordCount
} from '$lib/articleEditor';
import {
  articleRelayState,
  articlesChecked,
  checkUploadedArticles,
  createNewDraft as createNewArticleDraft,
  currentDraft as articleCurrentDraft,
  currentDraftId as articleCurrentDraftId,
  deleteDraft as deleteArticleDraft,
  drafts as articleDraftsStore,
  loadDrafts as loadArticleDrafts,
  saveDraft as saveArticleDraft,
  syncDraftsFromRemote as syncArticleDrafts,
  saveDraftToRelays as saveArticleToRelays,
  uploadedArticles
} from '../../components/reads/articleDraftStore';
import { resumeDraftUploads } from '$lib/nip37DraftService';
import { inTime } from '$lib/draftUploads';
import { nip19 } from 'nostr-tools';
import { get } from 'svelte/store';
import { articleTagsToPublish, isRecipeOnlyTag } from '$lib/articleTags';
import { timerSettings, loadTimerSettings, saveTimerSettings, type TimerSettings } from '$lib/timerSettings';
import {
  formatScheduleTime,
  fromLocalInputValue,
  originalIsSettled,
  parseReschedulingTarget,
  pickerBounds,
  pickedTimeProblem,
  postNowRefusedCopy,
  reschedulingNotice,
  scheduleComposedNote,
  submitTimeProblem,
  toLocalInputValue,
  type ReschedulingTarget
} from '$lib/composerSchedule';
import {
  scheduleErrorCopy,
  scheduleEvent,
  signForSchedule,
  type ScheduleRelayMode
} from '$lib/scheduleClient';
import type { ComposerRestore } from '$lib/scheduledList';
// Host services first (they set window.SidecarI18n and window.NostrTools),
// then the core — the same order compose.html loads them in. The core is a
// dynamic, client-only import: it reads window at its top level, and the
// route never renders on the server.
import {
  applyAvatar,
  buildSidecarDeps,
  composerPool,
  dryRunRequested,
  routeGifSearchThroughApp
} from './host';
import { isScrollbarStyling, scopeStylesheet } from './scopeCss';
import { goto } from '$app/navigation';
import { fetchRemoteImageForMemeify, isRemoteMemeableSlot } from './remoteImage';
import { cleanComposerMediaFile, wrapComposerWithMediaCleaner } from './cleanComposerMedia';
import { generateAiAltText } from './aiAlt';
import { parseLegacyNoteDraft } from './legacyNoteDraftMigration';
import {
  buildMonoPollEventData,
  pollConfigFromDraft,
  pollDraftFromRestore,
  pollDraftIsValid
} from './pollBridge';
import { attachTextareaMentions } from './textareaMentions';
import { isVideoUrl } from '$lib/imageUrls';
import {
  beginArticleUpload,
  dropDeadPlaceholders,
  finishArticleUpload,
  hasArticleUpload,
  patchArticle,
  patchRecipe,
  registerOpenForms,
  setTextKeepingCaret
} from './draftUploads';
import {
  addRelayHintsToMentions,
  buildArticleEventTags,
  checkArticleSlugCollision,
  generateArticleIdentifier,
  htmlToArticleMarkdown,
  isLegacyHtmlContent,
  isMarkdownSource,
  normalizeArticleContent,
  sanitizeArticleSlug,
  sanitizeArticleTag,
  stripArticleUploadingPlaceholders
} from './readBridge';
import {
  MAX_RECIPE_IMAGES,
  buildRecipeEventTags,
  buildRecipeMarkdown,
  createEmptyRecipeState,
  filterRecipeTagSuggestions,
  normalizeRecipeTag,
  recipeDraftInputFromState,
  recipeStateFromDraft,
  recipeStateHasContent,
  splitPastedLines,
  type RecipeEditorState
} from './recipeBridge';
import {
  convertedNotesStore,
  deleteDraft as deleteRecipeDraft,
  deletePublishedDraft as deletePublishedRecipeDraft,
  draftsStore as recipeDraftsStore,
  draftSyncState as recipeDraftSyncState,
  canSaveDraftToRelays,
  draftRelayState,
  getDraftWithSyncState as getRecipeDraftWithSyncState,
  saveDraftToRelays as saveRecipeToRelays,
  initializeDraftStore as initializeRecipeDraftStore,
  saveDraft as saveRecipeDraft,
  syncDrafts as syncRecipeDrafts,
  type RecipeDraft
} from '$lib/draftStore';
import { convertedNotes, deleteConvertedNotes, turnIntoNotes } from '$lib/convertedNotes';
import { getMissingFields } from '$lib/recipeValidation';
import { draftPreviewPath } from '$lib/recipeDraftPreview';
import { validateMarkdownTemplate } from '$lib/recipeValidator';
import { recipeAddress } from '$lib/recipeAddress';
import { formatCoordinate } from '$lib/coordinate';
import { findSourceDuplicate } from '$lib/recipeSource';
import { sourceUrl as normalizeSourceUrl } from '$lib/anonImport';
import {
  MONO_ARTICLE_DRAFT_BASE,
  MONO_DRAFTS_LIST_KEY,
  MONO_LEGACY_DRAFT_KEY,
  MONO_RECIPE_DRAFT_BASE,
  monoArticleDraftKey,
  monoRecipeDraftKey,
  type MonoReplyContext,
  type MonoSwitch,
  type MonoSchedulePreset
} from '$lib/monoComposerStore';
import { isOldDraftsOwner } from '$lib/draftStorage';
import { postComment, PostCommentError } from '$lib/comments/postComment';
import { signerAnswer, SignerSilentError } from '$lib/signerWait';
import { startMinedReply } from '$lib/comments/minedReply';
import {
  anyReplyDraft,
  beginReplyPublish,
  combineDraftsForMediaSweep,
  deleteReplyDraft,
  endReplyPublish,
  getReplyDraft,
  replyDraftResumeTarget,
  replyDraftRevision,
  replyDraftsStore,
  replyPublishingStore,
  saveReplyDraft,
  type ReplyDraftRecord
} from '$lib/replyDraftStore';
import {
  audienceKey,
  mergeSend,
  sendKey,
  wordsSum,
  draftHasContent,
  needsPush,
  noteRelayState,
  listDrafts,
  loadAllScopedDrafts,
  loadBlanks,
  loadDrafts,
  patchUploadedMediaInDraft,
  removeDraft,
  storeDrafts,
  adoptAnonDrafts,
  useDraftScope,
  writeDraft,
  type ComposerDraft,
  type CoreHelpers,
  type SyncReport,
  type DraftFields,
  type DraftKind,
  type DraftMedia,
  type PollDraft,
  type SendChoices,
  type UploadedMediaPatch,
  unopenedText,
  hasUnopenedRemote,
  loadSeen,
  restoredSince,
  stillWithoutMedia,
  withRestored
} from '$lib/composerDrafts';
import { composerDraftSync } from '$lib/composerDraftsIO';
import { showToast } from '$lib/toast';
import { CLIENT_TAG_IDENTIFIER } from '$lib/consts';
import { addClientTagToEvent, ZAP_COOKING_HANDLER_ADDRESS } from '$lib/nip89';
import { emojiImage, emojifyElement, type CustomEmoji } from '$lib/customEmoji';
import { allCustomEmoji, customEmojiTags, emojiPacks, loadCustomEmoji } from '$lib/customEmojiStore';
import type { ComponentType, SvelteComponent } from 'svelte';
import PencilSimpleIcon from 'phosphor-svelte/lib/PencilSimple';
import ChartBarHorizontalIcon from 'phosphor-svelte/lib/ChartBarHorizontal';
import ForkKnifeIcon from 'phosphor-svelte/lib/ForkKnife';
import NewspaperIcon from 'phosphor-svelte/lib/Newspaper';
import ImageIcon from 'phosphor-svelte/lib/Image';
import GifIcon from 'phosphor-svelte/lib/Gif';
import SmileyIcon from 'phosphor-svelte/lib/Smiley';
import GlobeIcon from 'phosphor-svelte/lib/Globe';
import StorefrontIcon from 'phosphor-svelte/lib/Storefront';
import SparkleIcon from 'phosphor-svelte/lib/Sparkle';
import ZapIcon from '../../components/icons/ZapIcon.svelte';
import ClockIcon from 'phosphor-svelte/lib/Clock';
import CalendarBlankIcon from 'phosphor-svelte/lib/CalendarBlank';
import FolderSimpleIcon from 'phosphor-svelte/lib/FolderSimple';
import CloudCheckIcon from 'phosphor-svelte/lib/CloudCheck';
import CloudArrowUpIcon from 'phosphor-svelte/lib/CloudArrowUp';
import DeviceMobileIcon from 'phosphor-svelte/lib/DeviceMobile';
import RefreshIcon from '../../components/icons/RefreshIcon.svelte';
import TrashIcon from 'phosphor-svelte/lib/Trash';
import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
import ArrowRightIcon from 'phosphor-svelte/lib/ArrowRight';
import ArrowUpIcon from 'phosphor-svelte/lib/ArrowUp';
import ArrowDownIcon from 'phosphor-svelte/lib/ArrowDown';
import XCircleIcon from 'phosphor-svelte/lib/XCircle';
import ArrowsInIcon from 'phosphor-svelte/lib/ArrowsIn';
import ArrowsOutIcon from 'phosphor-svelte/lib/ArrowsOut';
import CheckIcon from 'phosphor-svelte/lib/Check';
import XIcon from 'phosphor-svelte/lib/X';
import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
import CaretRightIcon from 'phosphor-svelte/lib/CaretRight';
import DotsThreeIcon from 'phosphor-svelte/lib/DotsThree';
import EyeSlashIcon from 'phosphor-svelte/lib/EyeSlash';
import RecipeEditDialog from '../../components/RecipeEditDialog.svelte';
import PickaxeIcon from '../../components/icons/PickaxeIcon.svelte';
import PlusIcon from 'phosphor-svelte/lib/Plus';
import TextBIcon from 'phosphor-svelte/lib/TextB';
import TextItalicIcon from 'phosphor-svelte/lib/TextItalic';
import TextHTwoIcon from 'phosphor-svelte/lib/TextHTwo';
import QuotesIcon from 'phosphor-svelte/lib/Quotes';
import ListBulletsIcon from 'phosphor-svelte/lib/ListBullets';
import ListNumbersIcon from 'phosphor-svelte/lib/ListNumbers';
import CodeIcon from 'phosphor-svelte/lib/Code';
import LinkIcon from 'phosphor-svelte/lib/Link';
import { POW_LEVELS, isPowBits, powLevelFor } from '$lib/pow';
import { minePow, powCancel, isPowCanceled } from '$lib/powMiner';
import {
  miningOp,
  startMiningOp,
  reportMiningBest,
  markMiningFound,
  endMiningOp
} from '$lib/stores/miningOp';
import { addPendingOp, removePendingOp } from '$lib/stores/pendingOps';
import { setBottomDockClaim } from '$lib/stores/bottomDock';

export const MONO_TABS = [
  { id: 'notes', label: 'Notes', icon: PencilSimpleIcon },
  { id: 'polls', label: 'Polls', icon: ChartBarHorizontalIcon },
  { id: 'recipes', label: 'Recipes', icon: ForkKnifeIcon },
  { id: 'reads', label: 'Reads', icon: NewspaperIcon }
] as const;

export type MonoTab = (typeof MONO_TABS)[number]['id'];
type MoreView = 'main' | 'schedule' | 'countdown';

type SidecarEvent = Record<string, unknown>;
type PublishReport = { accepted: string[]; failed: { url: string }[]; total: number };

type EditableDraft = { media: DraftMedia[]; poll: PollDraft | null };
/** The notes and polls editor of each mounted composer, for uploads that finish
 *  after theirs was closed and the same draft opened in another. */
interface OpenEditor {
  owner: string;
  holds(from: object, key: string | null): boolean;
  change(edit: (draft: EditableDraft) => void): void;
  /** An upload into this draft started or ended, here or in another composer. */
  uploadsChanged(): void;
}
const openEditors = new Set<OpenEditor>();
/** Uploads on their way, and the draft each is for. They outlive their composer. */
const draftUploadsNow = new Set<{ owner: string; key(): string | null }>();

interface EditorApi {
  wrap: HTMLElement;
  editor: HTMLElement;
  sync(): void;
  setText(t: string): void;
  focus(): void;
  getText(): string;
  insertText(t: string): void;
  holdForHttp(action: string): boolean;
}

interface ComposerController {
  createMentionEditor(o: Record<string, unknown>): EditorApi;
  serializeEditor(el: HTMLElement): string;
  prepareMedia(file: File, opts?: { downscale?: boolean; pasted?: boolean }): Promise<File>;
  uploadMedia(file: File, pubkey: string, opts?: { pasted?: boolean; info?: Record<string, unknown> }): Promise<string>;
  stageMedia(file: File, pubkey: string, opts?: { pasted?: boolean }): Promise<DraftMedia>;
  finalizeMedia(media: DraftMedia[], pubkey: string): Promise<void>;
  uploadStagedNow(m: DraftMedia, pubkey: string): Promise<void>;
  checkPastedQuote(q: unknown, revert: () => void): void;
  buildQuoteBlock(
    ref: string,
    ctl: {
      canUp?: boolean;
      canDown?: boolean;
      onUp?: () => void;
      onDown?: () => void;
      onRemove?: () => void;
      /** The quoted post, when it is already here. */
      post?: SwitchablePost | null;
      /** Offers "Reply instead", once the post is here. */
      onReply?: (post: SwitchablePost) => void;
    }
  ): HTMLElement;
  showPostCountdown(o: Record<string, unknown>): { stop(): void };
  renderNotePreview(el: HTMLElement, content: string): void;
  renderQuotedText(el: HTMLElement, text: string, cap: number, painted?: () => void): void;
  buildPollEditor(o: Record<string, unknown>): { wrap: HTMLElement; addBtn: HTMLButtonElement; paint(): void };
  buildEmojiPicker(o: Record<string, unknown>): { wrap: HTMLElement; addBtn: HTMLElement; close(): void };
  buildGifPicker(o: Record<string, unknown>): { wrap: HTMLElement; addBtn: HTMLElement };
  newPollDraft(): unknown;
  pollDraftIsPostable(p: unknown): boolean;
  buildPollTags(p: unknown, nowSecs: number, relays: string[]): unknown[];
  POLL_KIND: number;
}

/** A post as relays give it, or the app's own event for it. */
type SwitchablePost = NDKEvent | { id: string; pubkey: string; kind: number; tags: string[][]; content: string; created_at: number };

interface SidecarMemeifyApi {
  open(opts: Record<string, unknown>): Promise<unknown>;
  close?: () => void;
}

/** What closing the composer saved: a draft in a tab, or a reply to a note. */
export interface SavedDraft {
  tab: MonoTab;
  id?: string | null;
  reply?: MonoReplyContext;
}

export interface MountOptions {
  tab?: MonoTab;
  live?: boolean;
  /** Inside a modal: the modal is the sheet, so the composer drops its own
   * card (border, background, padding) and leaves the top-right corner to
   * the modal's close button. */
  inModal?: boolean;
  /** Draw a close button at the end of the head row (the modal's own X is
   * off, so there is one close button and it sits in the content column). */
  onClose?: () => void;
  /** Whether it opens expanded. Only with onExpandedChange. */
  expanded?: boolean;
  /** Draw an expand button beside Close (wider than a phone); the host resizes its dialog. */
  onExpandedChange?: (expanded: boolean) => void;
  /** A post is going out (true) or done (false): the host must not close meanwhile. */
  onPostingChange?: (posting: boolean) => void;
  /** Pause/resume the parent modal's Escape & Tab trap while a stacked overlay
   * (Memeify) is open above it. */
  onModalSuspend?: (suspended: boolean) => void;
  /** Open again what closing the composer just saved (the toast's Reopen). */
  onReopen?: (saved: SavedDraft) => void;
  onTabChange?: (tab: MonoTab) => void;
  /** Cancel an in-flight async mount before DOM/listeners are attached. */
  signal?: AbortSignal;
  /** Dev-only optional reply-to field for kind-1 notes (matching Sidecar's test composer). */
  devReplyTo?: boolean;
  /** Quote repost payload handed in on open (e.g. from NoteRepost / Memories). */
  initialQuote?: { nevent: string; event: NDKEvent } | null;
  /** Prefill text handed in on open (e.g. "Share on Nostr" for a live stream). */
  initialText?: string | null;
  /** Scheduled/unsent post on its way back into the composer (My Kitchen › Scheduled). */
  initialRestore?: ComposerRestore | null;
  /** Publish time preset from the Scheduled calendar. */
  initialSchedulePreset?: MonoSchedulePreset | null;
  /** Initial relay mode override ('all' | 'pantry'). */
  initialRelayMode?: ScheduleRelayMode | null;
  /** Reply / comment / Plate It context when replying through Monocomposer. */
  replyContext?: MonoReplyContext | null;
  /** How the post was to be sent, when a switch had no draft to keep that with. */
  initialSend?: SendChoices;
  /** Proof of work chosen for the post alone, before a switch. */
  initialPow?: number | null;
  /** The reply that was made the quote handed in: "Reply instead" goes back to it. */
  quoteWasReply?: MonoReplyContext | null;
  /** Mount again on what a reply or a quote became. Left out, neither can be switched. */
  onSwitch?: (to: MonoSwitch) => void;
  /** Specific recipe draft id to load on boot (`'__new__'` forces a blank recipe). */
  initialRecipeDraftId?: string | null;
  /** Specific note or poll draft id to load on boot (e.g. from /drafts). */
  initialComposerDraftId?: string | null;
  /** Pre-loaded recipe state from `/fork/[slug]` (edit or fork of an existing event). */
  initialRecipeState?: RecipeEditorState | null;
  /** Hide the top kind tabs and lock the composer to a single tab (e.g. `/fork/[slug]`). */
  lockedTab?: MonoTab | null;
  /** Called whenever the active recipe draft ID changes (so `/create` can sync `?draft=`). */
  onRecipeDraftChange?: (draftId: string | null) => void;
  /** Called after a recipe publishes or queues for retry. */
  onRecipePublished?: (info: { naddr: string; title: string; queued: boolean }) => void;
  /** Called when a signed-out visitor presses Post so the modal can step aside for sign-in. */
  onRequestSignIn?: () => void;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const err = new Error('Composer mount aborted');
  err.name = 'AbortError';
  throw err;
}

const RECIPE_POPULAR_CATEGORIES = ['Dinner', 'Breakfast', 'Dessert', 'Pasta', 'Chicken', 'Soup', 'Baking', 'Vegetarian'];


export async function mountMonoComposer(container: HTMLElement, opts: MountOptions = {}) {
  throwIfAborted(opts.signal);
  const live = !!opts.live;
  // The core reads window at its own top level, so it loads here, in the
  // browser, after its globals shim has run.
  // The Emoji button's table (self.SidecarEmoji) first: the core reads it
  // when the picker is built, and without it the picker never opens.
  await import('$lib/vendor/sidecar/emoji-data.js');
  throwIfAborted(opts.signal);
  await import('$lib/vendor/sidecar/composer-core.js');
  throwIfAborted(opts.signal);
  await import('$lib/vendor/sidecar/memeify.js');
  throwIfAborted(opts.signal);
  // Every icon is a phosphor component rendered into the composer, so the
  // composer wears the same single-color set as the rest of the app. Kept for
  // destroy().
  const mountedIcons: SvelteComponent[] = [];
  function ph(Icon: ComponentType, size = 18, weight?: 'regular' | 'fill' | 'bold'): HTMLElement {
    const span = document.createElement('span');
    span.className = 'mono-ico';
    mountedIcons.push(new Icon({ target: span, props: weight ? { size, weight } : { size } }));
    return span;
  }
  function iconButton(Icon: ComponentType, title: string, cls = 'tool-btn mono-icon-btn'): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.appendChild(ph(Icon));
    return b;
  }
  let currentTab: MonoTab = opts.replyContext ? 'notes' : opts.tab || 'notes';
  let posting = false;
  let sendCount = 0;
  /** While something is going out, the composer takes no input: no edits, no other
   *  draft or tab, no closing. What comes back is about what was sent. */
  function setPosting(on: boolean) {
    posting = on;
    if (on) sendCount++;
    page.inert = on;
    opts.onPostingChange?.(on);
  }
  const allRelays = getCurrentRelays();
  const chosenRelays = new Set<string>(allRelays);
  let relayMode: ScheduleRelayMode = opts.initialRelayMode ?? 'all';

  const deps = buildSidecarDeps(live);
  const SidecarCore = (window as unknown as {
    SidecarCore: {
      installComposer: (d: Record<string, unknown>) => ComposerController & Record<string, unknown>;
      icon: (name: string) => SVGElement;
      removeUrlFromEditor: (el: HTMLElement, url: string) => void;
      urlIsVideo: (url: string) => boolean;
      quoteEntriesFromPaste: (plain: string, media: unknown[]) => unknown[];
      takeTrailingQuote: (text: string, media: unknown[]) => { head: string; quotes: DraftMedia[] };
      linkBareRefs(text: string, NT: unknown): string;
      proseWithQuotes(prose: string, media: unknown[]): string;
      noteBodyTags(prose: string, NT: unknown, threadTags: unknown[]): { p: string[][]; q: string[][]; t: string[][] };
      parseEventRef(text: string, NT: unknown): {
        id?: string;
        author?: string;
        relays?: string[];
        address?: { kind: number; pubkey: string; identifier: string };
      } | null;
      fetchEventRef(
        ref: unknown,
        via: {
          ownRelays: () => string[];
          outboxOf: (pk: string) => Promise<string[]>;
          get: (relays: string[], filter: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
        }
      ): Promise<{
        id: string;
        pubkey: string;
        kind: number;
        tags: string[][];
        content: string;
        created_at: number;
      } | null>;
      replyTags(
        target: Record<string, unknown>,
        selfPubkey: string,
        hints?: Record<string, string>
      ): { kind: number; tags: string[][] };
      replyHintAuthors(target: Record<string, unknown>): string[];
      makeMediaExpandable(box: HTMLElement, body: HTMLElement): void;
      switchablePost(post: unknown): boolean;
      buildModeSwitch(offer: string, onPick: () => void): HTMLButtonElement;
      composeNoteContent: (text: string, media: unknown[]) => string;
      previewNoteContent: (text: string, media: unknown[]) => string;
      // On the core itself, not the installed controller: it takes its pool
      // as an argument rather than reading deps.
      publishToRelays(o: Record<string, unknown>): Promise<PublishReport>;
      buildPollEditor(o: Record<string, unknown>): { wrap: HTMLElement; addBtn: HTMLButtonElement; paint(): void };
      buildEmojiPicker(o: Record<string, unknown>): {
        wrap: HTMLElement;
        addBtn: HTMLButtonElement;
        close(): void;
        isOpen(): boolean;
      };
      buildGifPicker(o: Record<string, unknown>): { wrap: HTMLElement; addBtn: HTMLButtonElement };
      newPollDraft(): unknown;
      pollDraftIsPostable(p: unknown): boolean;
      buildPollTags(p: unknown, nowSecs: number, relays: string[]): unknown[];
      POLL_KIND: number;
      // The strip and its ALT editor, the same builders the core seats under thumbnails.
      buildAltEditorRow(o: {
        url?: string; localId?: string; isVideo?: boolean; alt?: string; count?: number;
        onChange?: (v: string) => void; onSave?: (v: string) => void;
      }): HTMLElement & { flushPending?: () => void };
      buildMediaDrawer(
        getMedia: () => DraftMedia[],
        opts?: {
          getText?: () => string;
          onUploadNow?: (m: DraftMedia) => Promise<void>;
          onMemeify?: (m: DraftMedia) => void;
          onMoveQuote?: () => void;
        }
      ): { wrap: HTMLElement; drawer: HTMLElement; sync(): void };
      imetaTagsForMedia(media: unknown[]): string[][];
      capAltText(s: string): string;
      normalizeAltBreaks(s: string): string;
      movePicture(media: unknown[], from: number, to: number): DraftMedia[];
      moveQuoteEntry(media: unknown[], index: number, dir: number): DraftMedia[];
      buildAttachmentsLabel(
        count: number,
        ctl: {
          urls?: string[];
          items?: DraftMedia[];
          canUp?: boolean;
          canDown?: boolean;
          onUp?: () => void;
          onDown?: () => void;
          onUploadNow?: (m: DraftMedia) => Promise<void>;
          onMemeify?: (m: DraftMedia) => void;
        }
      ): { label: HTMLElement; list: HTMLElement };
      canMovePicture(media: unknown[], i: number, dir: number): boolean;
      pictureCount(media: unknown[]): number;
      replaceMedia(media: unknown[], next: unknown[]): void;
      addMedia(media: unknown[], entry: unknown): void;
      isStagedSlot(m: unknown): boolean;
      isMemeableSlot(m: unknown): boolean;
      isStagedUploading(localId?: string): boolean;
      hasStaged(media: unknown[]): boolean;
      missingStagedMedia(media: unknown[]): Promise<unknown[]>;
      fillStagedThumb(el: HTMLImageElement, cell: HTMLElement | null, m: unknown): boolean;
      markStagedMissing(cell: HTMLElement | null): void;
      discardStaged(media: unknown[]): Promise<void>;
      sweepStagedOnce(readDrafts: () => unknown): Promise<number>;
      readStagedMeme(m: unknown): Promise<Record<string, unknown> | null>;
      saveStagedMeme(m: unknown, rendered: unknown): Promise<void>;
      stageRemoteMeme(m: DraftMedia, prepared: File, rendered: unknown, forPubkey?: string): Promise<DraftMedia>;
      clearStagedMeme(m: unknown): Promise<void>;
      videoThumbCover(url: string): HTMLElement;
      primeVideoThumb(el: HTMLVideoElement, cell: HTMLElement): void;
      readVideoMeta(file: File): Promise<{ mime?: string; dim?: string }>;
      uploadErrorParts(e: unknown): (Node | string)[];
      postFingerprint(pubkey: string, draft: Record<string, unknown>, replyTo: unknown): Promise<string>;
      freshRecentPosts(all: Record<string, number>, now: number): Record<string, number>;
      relTime(ts: number): string;
    };
  }).SidecarCore;
  const SidecarMemeify = (window as unknown as { SidecarMemeify?: SidecarMemeifyApi }).SidecarMemeify;
  const composer = wrapComposerWithMediaCleaner(
    SidecarCore.installComposer(deps) as ComposerController
  );
  // GIF search goes through the app's proxy and key, as the old picker's did.
  const releaseGifRoute = routeGifSearchThroughApp();

  // ── skeleton ─────────────────────────────────────────────────
  const styleEl = document.createElement('style');
  // The mono layer styles only what this shell adds on top of Sidecar's
  // own classes: the segment row, the Write/Preview subtabs, the drafts
  // pane chrome and the footer toggle.
  const monoStyles = `
    .tool-btn {
      background: var(--bg-2, #191a1c); color: var(--text, #fff);
      border: 1px solid var(--border, #333); border-radius: 10px;
      padding: 7px 12px; font: inherit; font-size: 13px; cursor: pointer;
    }
    .tool-btn:disabled { opacity: 0.45; cursor: default; }
    .tool-btn:not(:disabled):hover { border-color: var(--border-strong, var(--orange, #ec4700)); }
    .mono-ico { display: inline-flex; align-items: center; justify-content: center; line-height: 0; }
    .mono-icon-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; color: var(--muted); }
    .mono-icon-btn:not(:disabled):hover, .mono-icon-btn.on { color: var(--orange); }
    .compose-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .mono-seg { flex: 0 0 42px; width: 42px; height: 38px; padding: 0; border-radius: 10px; }
    .mono-more-btn { position: relative; }
    .mono-more-dot {
      position: absolute; top: 6px; right: 6px; width: 6px; height: 6px;
      border-radius: 9999px; background: var(--orange); pointer-events: none;
    }
    .mono-more-dot[hidden] { display: none; }
    /* Suggested hashtags: one row that scrolls and never wraps; a pill cut by the
       edge is what says there are more. */
    .mono-tags { display: flex; flex-direction: column; gap: 6px; min-width: 0; margin: 4px 0 10px; }
    .mono-tags[hidden] { display: none; }
    .mono-tags-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0;
      font-size: 12px; color: var(--muted); }
    .mono-tags-hint { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mono-tags-count { flex: none; font-variant-numeric: tabular-nums; }
    .mono-tags-count.is-over { color: var(--red, #ef4444); }
    .mono-tags-row { display: flex; gap: 6px; min-width: 0; overflow-x: auto; overflow-y: hidden; padding: 2px;
      scrollbar-width: none; overscroll-behavior-x: contain; }
    .mono-tags-row::-webkit-scrollbar { display: none; }
    .mono-tag { appearance: none; flex: none; min-height: 32px; padding: 0 12px; border-radius: 9999px;
      border: 1px solid var(--border); background: transparent; color: var(--muted); font: inherit; font-size: 13px;
      white-space: nowrap; cursor: pointer; transition: background-color 0.14s, border-color 0.14s, color 0.14s; }
    .mono-tag:hover:not(:disabled) { color: var(--text); border-color: var(--gold-soft); }
    .mono-tag[aria-pressed="true"] { color: var(--accent-ink); border-color: var(--orange);
      background: color-mix(in srgb, var(--orange) 12%, transparent); }
    .mono-tag:disabled { opacity: 0.4; cursor: default; }
    /* The options in use, at the far end of the tools' row, as in Sidecar. */
    .mono-opt-chips {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px;
      min-width: 0; margin-inline-start: auto;
    }
    .mono-opt-chips:empty, .mono-opt-chips[hidden] { display: none; }
    .mono-opt-chip {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 3px 6px 3px 9px; border-radius: 9999px;
      border: 1px solid color-mix(in srgb, var(--orange) 42%, var(--border));
      background: color-mix(in srgb, var(--orange) 11%, transparent);
      color: var(--text); font-size: 11.5px; font-weight: 600; line-height: 1.2;
    }
    .mono-opt-chip-open {
      appearance: none; border: none; background: transparent; color: inherit;
      font: inherit; padding: 0; display: inline-flex; align-items: center; gap: 5px;
      cursor: pointer;
    }
    .mono-opt-chip-open .mono-ico { color: var(--orange); }
    .mono-opt-chip-x {
      appearance: none; border: none; background: transparent; color: var(--muted);
      width: 18px; height: 18px; padding: 0; border-radius: 9999px;
      display: inline-flex; align-items: center; justify-content: center;
      cursor: pointer; transition: background-color 0.15s, color 0.15s;
    }
    .mono-opt-chip-x:hover { background: var(--hover-soft, rgba(255,255,255,0.1)); color: var(--text); }
    /* More options menu: anchored popover on desktop, iOS-style bottom sheet on mobile. */
    .mono-more-layer[hidden] { display: none; }
    .mono-more-layer {
      position: absolute; inset: 0; pointer-events: none; z-index: 40;
    }
    .mono-more-sheet {
      pointer-events: auto;
      position: absolute; left: var(--mono-sheet-pad-x, 24px); bottom: 120px;
      width: min(352px, calc(100% - 24px));
      background: var(--bg-2, #191a1c);
      border: 1px solid var(--border-strong, var(--border, #333));
      border-radius: 16px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
      color: var(--text); box-sizing: border-box; overflow: hidden;
    }
    @media (min-width: 641px) { .mono-more-sheet.is-countdown { width: min(320px, calc(100% - 24px)); } }
    .mono-more-grabber { display: none; }
    .mono-more-head {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 13px 16px 11px;
    }
    .mono-more-head-left { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
    .mono-more-title { font-size: 15px; font-weight: 700; color: var(--text); margin: 0; }
    .mono-more-icon-btn {
      appearance: none; width: 28px; height: 28px; padding: 0; border: none; border-radius: 9999px;
      background: transparent; color: var(--muted, #999);
      display: inline-flex; align-items: center; justify-content: center;
      cursor: pointer; transition: background-color 0.15s, color 0.15s;
    }
    .mono-more-icon-btn:hover { background: var(--hover-soft, rgba(255,255,255,0.08)); color: var(--text); }
    .mono-more-list { display: flex; flex-direction: column; }
    .mono-more-row {
      display: flex; flex-direction: column;
      border-top: 1px solid var(--border);
    }
    .mono-more-row-main {
      appearance: none; width: 100%; border: none; background: transparent;
      display: flex; align-items: center; gap: 13px;
      padding: 13px 16px; color: var(--text); font: inherit; text-align: left;
      cursor: pointer; transition: background-color 0.14s;
    }
    .mono-more-row-main:hover:not(:disabled) { background: var(--hover-soft, rgba(255,255,255,0.04)); }
    .mono-more-row-main:disabled { opacity: 0.48; cursor: not-allowed; }
    .mono-more-row-ico {
      flex: 0 0 22px; display: inline-flex; align-items: center; justify-content: center;
      color: var(--muted, #999);
    }
    .mono-more-row.is-on .mono-more-row-ico { color: var(--orange); }
    .mono-more-row-copy { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .mono-more-row-label { font-size: 14.5px; font-weight: 500; color: var(--text); line-height: 1.25; }
    .mono-more-row-sub { font-size: 12px; color: var(--muted, #999); line-height: 1.3; }
    .mono-more-row-sub.is-accent { color: var(--orange); font-weight: 600; }
    .mono-more-row-end {
      flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center;
      color: var(--muted, #999);
    }
    /* iOS-style pill toggle switch */
    .mono-switch {
      position: relative; width: 46px; height: 26px; border-radius: 9999px;
      background: color-mix(in srgb, var(--muted, #888) 38%, transparent);
      transition: background-color 0.18s ease; flex-shrink: 0;
    }
    .mono-switch::after {
      content: ''; position: absolute; top: 2px; left: 2px;
      width: 22px; height: 22px; border-radius: 9999px;
      background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
      transition: transform 0.18s ease;
    }
    .mono-switch.is-on { background: var(--color-action, #d43f00); }
    .mono-switch.is-on::after { transform: translateX(20px); background: var(--color-on-action, #fff); }
    .mono-more-subrow {
      display: flex; align-items: center; gap: 6px;
      padding: 0 16px 12px 51px;
    }
    .mono-more-pill {
      flex: 1; appearance: none; border: 1px solid var(--border);
      background: var(--velvet-2, rgba(255,255,255,0.04));
      color: var(--muted, #999); border-radius: 8px;
      padding: 5px 8px; font: inherit; font-size: 12px; font-weight: 600;
      cursor: pointer; transition: border-color 0.14s, color 0.14s, background-color 0.14s;
    }
    .mono-more-pill:hover { color: var(--text); border-color: var(--border-strong, var(--border)); }
    .mono-more-pill.on {
      border-color: var(--orange); color: var(--accent-ink);
      background: color-mix(in srgb, var(--orange) 12%, transparent);
    }
    /* Schedule sub-view inside the More options sheet */
    .mono-sched-body {
      border-top: 1px solid var(--border);
      padding: 14px 16px 16px; display: flex; flex-direction: column; gap: 10px;
    }
    .mono-sched-label { font-size: 12px; font-weight: 600; color: var(--muted, #999); }
    .mono-sched-input {
      width: 100%; box-sizing: border-box; height: 40px; padding: 0 12px;
      border-radius: 10px; border: 1px solid var(--border);
      background: var(--bg, var(--velvet-1)); color: var(--text);
      font: inherit; font-size: 14px;
    }
    .mono-sched-input:focus { outline: none; border-color: var(--orange); }
    .mono-sched-presets { display: flex; gap: 6px; }
    .mono-sched-hint { margin: 0; font-size: 12px; color: var(--muted, #999); line-height: 1.35; }
    .mono-sched-hint.is-err { color: var(--red, #ef4444); }
    .mono-sched-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 2px; }
    .mono-sched-clear {
      appearance: none; border: 1px solid var(--border); background: transparent;
      color: var(--muted, #999); border-radius: 9999px; padding: 7px 14px;
      font: inherit; font-size: 13px; font-weight: 600; cursor: pointer;
    }
    .mono-sched-clear:hover { color: var(--text); border-color: var(--border-strong, var(--border)); }
    .mono-sched-done {
      appearance: none; border: none; background: var(--color-action, #d43f00); color: var(--color-on-action, #fff);
      border-radius: 9999px; padding: 7px 18px;
      font: inherit; font-size: 13px; font-weight: 600; cursor: pointer;
    }
    .mono-sched-done:hover { opacity: 0.92; }
    @media (max-width: 640px) {
      .mono-more-layer {
        position: fixed; inset: 0; z-index: 80; pointer-events: auto;
        background: rgba(0, 0, 0, 0.56);
        display: flex; align-items: flex-end; justify-content: center;
      }
      .mono-more-sheet {
        position: relative; right: auto !important; left: auto !important; bottom: auto !important;
        width: 100%; max-width: 540px;
        border-radius: 22px 22px 0 0; border-bottom: none;
        padding-bottom: calc(14px + env(safe-area-inset-bottom, 0px));
        box-shadow: 0 -12px 36px rgba(0, 0, 0, 0.5);
        animation: mono-sheet-up 0.18s cubic-bezier(0.2, 0.9, 0.3, 1);
      }
      .mono-more-grabber {
        display: block; width: 38px; height: 4px; border-radius: 9999px;
        background: color-mix(in srgb, var(--muted, #888) 45%, transparent);
        margin: 9px auto 2px;
      }
      @keyframes mono-sheet-up {
        from { transform: translateY(28px); opacity: 0.7; }
        to { transform: none; opacity: 1; }
      }
    }
    /* The name of one whose picture is gone fits its place. */
    .mono-own-emoji, .mono-own-tab { overflow: hidden; font-size: 10px; line-height: 1.1; overflow-wrap: anywhere; color: var(--muted, #999); }
    .mono-own-emoji img { width: 26px; height: 26px; object-fit: contain; }
    .emoji-tabs.mono-has-own { overflow-x: auto; }
    .emoji-tabs.mono-has-own .emoji-tab { flex: 1 0 34px; }
    .mono-own-tab { order: -1; opacity: 0.8; }
    .mono-own-tab img { width: 20px; height: 20px; object-fit: contain; vertical-align: middle; pointer-events: none; }
    .gif-picker, .emoji-picker { scroll-margin-bottom: calc(96px + var(--mono-pad-b, 2rem)); }
    /* The poll's "some clients cannot show polls" line: a footnote, not a
       warning box. */
    .poll-editor .kind-warn {
      margin-top: 6px; padding: 0; background: none; border: 0;
      color: var(--muted); opacity: 0.8; font-size: 11.5px;
    }
    /* No "Remove poll": a poll is its own tab and its own draft here, and
       leaving the tab is how one stops writing it. */
    .poll-editor .poll-remove { display: none; }
    /* Checkboxes as Sidecar draws them: the platform's own box in the
       accent. A wider input rule set appearance: none and padded them into
       an empty field, so checked and unchecked looked the same. */
    input[type="checkbox"] {
      appearance: auto; -webkit-appearance: checkbox;
      width: 17px; height: 17px; min-height: 0; padding: 0; margin: 0;
      border: 0; background: none; box-shadow: none;
      accent-color: var(--orange); cursor: pointer; flex-shrink: 0;
    }
    .mono-pow-bits { font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums; }
    .mono-seg.hidden { display: none; }
    /* An upload in progress stripes the Media button (Sidecar's
       .compose-add.is-uploading); each file holds its place in the strip
       as its own picture, grayed, with the word over it. */
    .mono-seg.is-uploading, .mono-lf-drop.is-uploading, .mono-lf-tool.is-uploading, .mono-thumb-uploading { position: relative; overflow: hidden; cursor: progress; }
    .mono-seg.is-uploading:disabled, .mono-lf-drop.is-uploading:disabled, .mono-lf-tool.is-uploading:disabled { opacity: 1; }
    .mono-seg.is-uploading::after, .mono-lf-drop.is-uploading::after, .mono-lf-tool.is-uploading::after {
      content: ''; position: absolute; inset: 0; pointer-events: none;
      background: repeating-linear-gradient(-45deg, rgba(var(--accent-rgb), 0.24) 0 8px, transparent 8px 16px);
      background-size: 22.63px 22.63px;
      animation: upload-stripes 0.9s linear infinite;
    }
    .mono-thumb-uploading { background: var(--bg-2, #191a1c); }
    .mono-thumb-uploading img { opacity: 0.4; filter: grayscale(1); }
    .mono-thumb-uploading-label {
      position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
      font-size: 11px; font-weight: 600; color: var(--text); text-shadow: 0 1px 2px rgba(0, 0, 0, 0.6);
    }
    .compose-thumb-alt { gap: 3px; }
    .compose-thumb-meme.is-loading, .compose-media-meme.is-loading { opacity: 0.65; cursor: progress; }
    .compose-sheet.mono-previewing [data-mono="thumbs"],
    .compose-sheet.mono-previewing .mono-tags { display: none; }
    /* A note's Post button stays in reach however long the note grows: the
       footer sticks to the bottom of the dialog, which is what scrolls. It
       hangs down over the dialog's bottom padding (--mono-pad-b) and fills
       it, so text scrolling under it never shows below the button. */
    /* And on a phone, where the dialog is the whole screen, the note takes
       the height there is: the chain from the dialog down to the editor
       stretches, the editor grows into the spare room, and the footer
       lands on the bottom edge instead of floating mid-screen. Phones
       only (Modal's full-screen breakpoint): wider, the dialog sizes to
       its content and Sidecar's editor height stands. */
    @media (max-width: 767.98px) {
      :scope.mono-in-modal:has(.compose-sheet[data-tab="notes"]) { flex: 1 1 auto; display: flex; flex-direction: column; }
      :scope.mono-in-modal:has(.compose-sheet[data-tab="notes"]) :is(.compose-page, .compose-body) {
        flex: 1 1 auto; display: flex; flex-direction: column;
      }
      :scope.mono-in-modal .compose-sheet[data-tab="notes"] { flex: 1 1 auto; }
      :scope.mono-in-modal .compose-sheet[data-tab="notes"] [data-mono="slot"]:has(> .compose-editor-wrap) {
        flex: 1 0 160px; display: flex; flex-direction: column;
      }
      /* Grown from its least height, not from the text: a long note scrolls
         inside the editor rather than stretching the dialog past the screen.
         Never less than that, or its text would lie over the pictures. */
      :scope.mono-in-modal .compose-sheet[data-tab="notes"] .compose-editor-wrap { flex: 1 1 0; min-height: 160px; display: flex; flex-direction: column; }
      :scope.mono-in-modal .compose-sheet[data-tab="notes"] .compose-editor { flex: 1 1 0; min-height: 160px; max-height: none; }
      :scope.mono-in-modal .compose-sheet.mono-reply[data-tab="notes"] :is(.compose-editor-wrap, .compose-editor) { min-height: 100px; }
      :scope.mono-in-modal .compose-sheet.mono-reply[data-tab="notes"] [data-mono="slot"]:has(> .compose-editor-wrap) { flex-basis: 100px; }
      /* Its preview takes the same room, so the footer is on the edge there too. */
      :scope.mono-in-modal .compose-sheet[data-tab="notes"] [data-mono="slot"]:has(> .compose-preview) {
        flex: 1 0 auto; display: flex; flex-direction: column;
      }
      :scope.mono-in-modal .compose-sheet[data-tab="notes"] .compose-preview { flex: 1 0 auto; }
    }
    /* Expanded, a note is as tall as its text: the dialog scrolls, not the
       editor, with the footer docked below. */
    @media (min-width: 768px) {
      :scope.mono-in-modal.mono-expanded .compose-sheet[data-tab="notes"] .compose-editor { max-height: none; }
    }
    /* The footer hangs this far below the sheet: scrolled to the sheet's end
       (the dock's arrow), the footer is in its own place. */
    :scope.mono-in-modal .compose-sheet:is([data-tab="notes"], .mono-reviewing) { scroll-margin-bottom: var(--mono-pad-b, 2rem); }
    :scope.mono-in-modal .compose-sheet:is([data-tab="notes"], .mono-reviewing) .mono-foot {
      position: sticky; bottom: calc(-1 * var(--mono-pad-b, 2rem)); z-index: 5;
      margin-bottom: calc(-1 * var(--mono-pad-b, 2rem));
      padding: 12px 0 var(--mono-pad-b, 2rem);
      background: var(--color-bg-secondary, #1f2937);
    }
    /* On /compose the page scrolls inside #app-scroll: keep the notes footer
       pinned along the bottom edge of the card too, clearing the mobile
       BottomNav below lg. */
    :scope:not(.mono-in-modal) .compose-sheet:is([data-tab="notes"], .mono-reviewing) .mono-foot {
      position: sticky; bottom: var(--bottom-nav-height, 0px); z-index: 5;
      margin: 0 calc(-1 * var(--mono-sheet-pad-x, 24px)) calc(-1 * var(--mono-sheet-pad-b, 24px));
      padding: 12px var(--mono-sheet-pad-x, 24px) var(--mono-sheet-pad-b, 24px);
      background: var(--velvet-1);
      border-radius: 0 0 var(--mono-card-r, 18px) var(--mono-card-r, 18px);
    }
    @media (min-width: 1024px) {
      :scope:not(.mono-in-modal) .compose-sheet:is([data-tab="notes"], .mono-reviewing) .mono-foot { bottom: 0; }
    }
    /* While its own place is below the fold, the footer is the card's bottom
       edge, as Sidecar's dock: edge to edge, with the card's top corners, and
       frosted, so the note reads as passing under it. It takes the same height
       as in place (what the padding loses, the margin gains): a footer that
       changed the length of what scrolls would flicker at the end of it. */
    :scope .compose-sheet:is([data-tab="notes"], .mono-reviewing) .mono-foot.is-docked {
      --dock-x: var(--mono-sheet-pad-x, 24px);
      --dock-pad-b: var(--mono-sheet-pad-b, 24px);
      --dock-b: max(14px, env(safe-area-inset-bottom, 0px));
      --dock-bg: var(--velvet-1);
      margin-inline: calc(-1 * var(--dock-x));
      margin-top: calc(var(--dock-pad-b) - var(--dock-b) - 1px);
      padding: 12px var(--dock-x) var(--dock-b);
      border: 1px solid var(--border-strong, var(--border)); border-width: 1px 0 0;
      border-radius: var(--mono-card-r, 18px) var(--mono-card-r, 18px) 0 0;
      background: transparent;
      box-shadow: 0 -12px 32px rgba(0, 0, 0, 0.3);
      -webkit-backdrop-filter: blur(14px) saturate(1.3);
      backdrop-filter: blur(14px) saturate(1.3);
    }
    :scope.mono-in-modal .compose-sheet:is([data-tab="notes"], .mono-reviewing) .mono-foot.is-docked {
      --dock-x: var(--mono-pad-x, 2rem);
      --dock-pad-b: var(--mono-pad-b, 2rem);
      --dock-bg: var(--color-bg-secondary, #1f2937);
    }
    .mono-foot.is-docked::before {
      content: ''; position: absolute; inset: 0; z-index: -1; pointer-events: none;
      border-radius: inherit; background: var(--dock-bg); opacity: 0.72;
    }
    /* Solid where nothing would be blurred behind it. */
    @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
      .mono-foot.is-docked::before { opacity: 1; }
    }
    @media (prefers-reduced-transparency: reduce) {
      :scope .compose-sheet:is([data-tab="notes"], .mono-reviewing) .mono-foot.is-docked { -webkit-backdrop-filter: none; backdrop-filter: none; }
      .mono-foot.is-docked::before { opacity: 1; }
    }
    /* The offer to attach a pasted media URL sticks to the top of the scroll
       container while the editor wrap is on screen, and leaves with it. The
       re-vendored core wraps .attach-row inside .attach-slot; sticking the
       slot keeps it anchored across the full height of .compose-editor-wrap,
       while background/border/shadow live on .attach-row so a hidden offer
       leaves zero visual footprint. */
    .compose-editor-wrap > .attach-slot {
      position: sticky; top: var(--header-h, 0px); z-index: 4;
    }
    :scope.mono-in-modal .compose-editor-wrap > .attach-slot { top: 0; }
    .compose-editor-wrap > .attach-slot > .attach-row {
      padding: 6px 8px; border-radius: 10px; border: 1px solid var(--border);
      background: var(--velvet-1); box-shadow: 0 8px 20px rgba(0, 0, 0, 0.28);
    }
    :scope.mono-in-modal .compose-editor-wrap > .attach-slot > .attach-row {
      background: var(--color-bg-secondary, var(--velvet-1));
    }
    .compose-editor.is-empty::before,
    input::placeholder, textarea::placeholder { color: var(--placeholder); opacity: 1; }
    /* iOS zooms the page into a focused field whose text is under 16px, and leaves
       it zoomed. Every field, Memeify's too; the title is already bigger. */
    @media (pointer: coarse) {
      input:not(.mono-lf-title), textarea, select, [contenteditable='true'] { font-size: 16px !important; }
    }
    .compose-thumb-alt.is-open { outline: 2px solid var(--lav); outline-offset: 1px; }
    @media (prefers-reduced-motion: reduce) {
      .mono-seg.is-uploading::after,
      .mono-lf-drop.is-uploading::after,
      .mono-lf-tool.is-uploading::after,
      .mono-dock-tile.is-new { animation: none; }
    }
    /* Button tabs: the kind row is Sidecar's segmented switch at full
       width, the Write / Preview row the same switch, compact. */
    .compose-modes.mono-kinds { display: flex; align-self: stretch; }
    .mono-kinds .compose-mode { flex: 1 1 0; justify-content: center; }
    .compose-mode .mono-ico { color: inherit; }
    /* Which kind is being written, at a glance, in one color: the others
       recede (the page's ink at --quiet-ink, since this app's muted ink is
       near-white in the dark themes), and the chosen one is full-strength
       ink on a raised neutral fill. */
    .mono-kinds .compose-mode { color: color-mix(in srgb, var(--text) var(--quiet-ink, 74%), transparent); transition: color 0.15s, background-color 0.15s; }
    .mono-kinds .compose-mode:hover:not(.active) { color: var(--text); background: rgba(255, 255, 255, 0.04); }
    .mono-subrow .compose-tab:not(.active) { color: color-mix(in srgb, var(--text) var(--quiet-ink, 74%), transparent); }
    .mono-subrow .compose-tab:not(.active):hover { color: var(--text); }
    /* Sidecar's own active tab (a raised fill sitting on a 1px ledge), in
       the page's ink rather than the accent. */
    .mono-kinds .compose-mode.active {
      color: var(--text);
      background: color-mix(in srgb, var(--text) 12%, transparent);
      box-shadow: 0 1px 0 var(--border-strong);
    }
    /* Write / Preview: underline tabs, Sidecar's own .compose-tabs. */
    .mono-subrow { display: flex; align-items: flex-end; gap: 10px; border-bottom: 1px solid var(--border); }
    .mono-subrow .compose-tabs { border-bottom: none; margin: 0 0 -1px; }
    .mono-relay-pop {
      position: absolute; z-index: 30;
      min-width: 220px; max-width: min(320px, calc(100% - 24px));
      background: var(--bg-2, #191a1c);
      border: 1px solid var(--border-strong, var(--border, #333));
      border-radius: 12px; padding: 10px 12px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.38);
      color: var(--text); box-sizing: border-box;
    }
    .mono-relay-pop[hidden] { display: none; }
    .mono-relay-pop::before,
    .mono-relay-pop::after {
      content: ''; position: absolute; left: var(--caret-x, 50%);
      transform: translateX(-50%); width: 0; height: 0; pointer-events: none;
    }
    .mono-relay-pop::before {
      bottom: -7px;
      border-left: 7px solid transparent; border-right: 7px solid transparent;
      border-top: 7px solid var(--border-strong, var(--border, #333));
    }
    .mono-relay-pop::after {
      bottom: -6px;
      border-left: 6px solid transparent; border-right: 6px solid transparent;
      border-top: 6px solid var(--bg-2, #191a1c);
    }
    .mono-relay-head {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      margin-bottom: 6px; padding-bottom: 6px; border-bottom: 1px solid var(--border);
    }
    .mono-relay-title { font-size: 12px; font-weight: 600; color: var(--muted, #999); }
    .mono-relay-close {
      width: 26px; height: 26px; padding: 0; border: none; border-radius: 9999px;
      background: transparent; color: var(--muted, #999);
      display: inline-flex; align-items: center; justify-content: center;
      cursor: pointer; transition: background-color 0.15s, color 0.15s;
    }
    .mono-relay-close:hover { background: var(--hover-soft, rgba(255, 255, 255, 0.08)); color: var(--text); }
    .mono-relay-list {
      display: flex; flex-direction: column; gap: 2px;
      max-height: 220px; overflow-y: auto;
    }
    .mono-relay-item {
      display: flex; gap: 8px; align-items: center;
      font-size: 12.5px; padding: 4px 2px; cursor: pointer; word-break: break-all;
    }
    .mono-relay-empty { font-size: 12px; color: var(--muted, #999); padding: 4px 2px; }
    /* The footer and the old composer's wide Post bar: Cancel sits beside Post;
       while the send countdown runs, the bar fills left to right and Cancel
       turns red to stop the send. */
    .mono-foot { display: flex; flex-direction: column; gap: 8px; }
    .mono-foot .error { margin: 0; }
    .mono-foot .error:empty { display: none; }
    .mono-action-row { display: flex; align-items: center; gap: 8px; }
    .mono-dock-strip { display: none; }
    .mono-foot.is-docked .mono-dock-strip:not(:empty) {
      display: flex; align-items: center; gap: 6px;
      flex: 1 1 0; min-width: 0; overflow: hidden;
    }
    .mono-dock-tile {
      position: relative; flex: 0 1 44px; min-width: 0; height: 44px;
      display: grid; place-items: center; overflow: hidden; cursor: pointer;
      border-radius: min(8px, var(--mono-card-r, 8px));
      border: 1px solid var(--border);
      background: var(--velvet-2); color: var(--muted); box-sizing: border-box;
    }
    .mono-dock-tile[hidden] { display: none; }
    /* The last one that fits counts the ones that don't. */
    .mono-dock-tile[data-more]::after {
      content: attr(data-more); position: absolute; inset: 0; display: grid; place-items: center;
      background: rgba(0, 0, 0, 0.6); color: #fff;
      font-family: inherit; font-size: 15px; font-weight: 600; line-height: 1;
    }
    .mono-dock-tile img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .mono-dock-tile .compose-thumb-vid svg { width: 16px; height: 16px; }
    .mono-dock-tile .compose-thumb-vid span { font-size: 8px; }
    /* The quote mark large, and centered by its ink rather than its line. A quote mark sits
       high: in Georgia its ink centers 0.263em above its line's middle. A zero-height line
       never outgrows the tile, and padding twice that offset brings the ink to its center. */
    .mono-dock-tile.is-quote { font-size: 64px; line-height: 0; font-family: Georgia, serif; padding-top: 0.526em; }
    .mono-dock-tile.is-quote[data-more] { color: transparent; } /* the count alone, not over the mark */
    .mono-dock-tile.is-new { animation: mono-dock-tile-in 0.32s cubic-bezier(0.2, 0.9, 0.3, 1.2); }
    @keyframes mono-dock-tile-in {
      from { transform: scale(0.6); opacity: 0; }
      to { transform: none; opacity: 1; }
    }
    .mono-dock-tools {
      display: none;
      flex: 0 0 44px; width: 44px; height: 44px; padding: 0; border-radius: 9999px;
      border: 1px solid var(--border);
      align-items: center; justify-content: center;
      background: var(--velvet-2, rgba(255, 255, 255, 0.06));
      color: var(--muted, var(--text)); font: inherit;
      cursor: pointer;
      transition: background-color 0.15s, border-color 0.15s, color 0.15s;
    }
    .mono-dock-tools:hover {
      border-color: var(--border-strong, var(--border));
      color: var(--text);
    }
    .mono-foot.is-docked .mono-dock-tools { display: inline-flex; }
    /* Post ends the row (Cancel beside it while it counts down), the same size docked or in place, so docking
       only adds the tools button and the pictures at its start. */
    .mono-cancel {
      margin-inline-start: auto;
      flex: 0 0 44px; width: 44px; height: 44px; padding: 0; border-radius: 9999px;
      border: 1px solid var(--border);
      display: inline-flex; align-items: center; justify-content: center;
      background: #e53935; border-color: #e53935; color: #fff; font: inherit;
      cursor: pointer;
      transition: background-color 0.15s, border-color 0.15s;
    }
    .mono-cancel:hover { background: #d32f2f; border-color: #d32f2f; }
    .mono-cancel[hidden] { display: none; }
    .mono-cancel[hidden] ~ .mono-post { margin-inline-start: auto; }
    /* A recipe or a Read is read through before it goes out: nothing here but the
       finished piece, Back and Publish. */
    .mono-review-head[hidden], .mono-review-back[hidden] { display: none; }
    .mono-review-title { margin: 0; font: inherit; font-size: 18px; font-weight: 600; line-height: 1.3; outline: none; }
    .mono-review-hint { margin: 2px 0 0; font-size: 13px; line-height: 1.4; color: var(--muted); }
    .mono-reviewing > .mono-kinds, .mono-reviewing > .mono-subrow, .mono-reviewing > [data-mono="need"],
    .mono-reviewing > [data-mono="actions"], .mono-reviewing > .compose-head > .mono-drafts,
    .mono-reviewing .mono-foot :is(.mono-dock-tools, .mono-dock-strip) { display: none !important; }
    .mono-review-back { flex: 0 1 auto; min-height: 44px; padding: 0 14px; border: none; border-radius: 9999px;
      background: none; color: var(--text); font: inherit; font-size: 15px; font-weight: 500; white-space: nowrap;
      cursor: pointer; transition: background-color 0.15s; }
    .mono-review-back:hover { background-color: var(--hover-soft); }
    /* The send countdown: how long Post will wait, and where that is set. Cancel
       takes its place while it runs.
       A saved setting, so it is quiet beside the orange chips of this one post. */
    .mono-wait { margin-inline-start: auto; flex: none; min-width: 44px; height: 44px; padding: 0 10px; border: none;
      border-radius: 9999px; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
      background: none; color: var(--muted); font: inherit; font-size: 13px; font-weight: 500;
      font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer; transition: background-color 0.15s, color 0.15s; }
    .mono-wait:hover, .mono-wait[aria-expanded="true"] { background-color: var(--hover-soft); color: var(--text); }
    .mono-wait[hidden] { display: none; }
    .mono-wait:not([hidden]) ~ .mono-post { margin-inline-start: 0; }
    .mono-post { flex: 0 0 50%; min-width: max-content; position: relative; overflow: hidden; border: none; border-radius: 9999px;
      display: inline-grid; place-items: center; min-height: 44px; padding: 0;
      font: inherit; font-size: 15px; font-weight: 600; color: var(--color-on-action, #fff); white-space: nowrap;
      background: var(--color-action, var(--orange)); cursor: pointer; transition: opacity 0.15s; }
    /* On the narrowest phones half would cut the docked thumbnail short. */
    @media (max-width: 374px) { .mono-post { flex-basis: 44%; } }
    .mono-post:not(:disabled):not(.mono-post--counting):hover { background: var(--color-action-hover, var(--orange)); }
    .mono-post:disabled { opacity: 0.5; cursor: not-allowed; }
    .mono-post-fill { position: absolute; inset: 0; width: 0; border-radius: 0; pointer-events: none;
      background: var(--color-action, var(--orange)); }
    /* While counting, the unfilled part is the action color at 25% and the fill
       is the full color, as on the iOS and Android compose bars. The base label
       uses page ink (clipped to the unfilled track) so light themes stay
       readable, and a second label in on-action ink is clipped to the fill. */
    .mono-post--counting {
      background: color-mix(in srgb, var(--color-action, var(--orange)) 25%, transparent);
      color: var(--color-text-primary, #fff);
    }
    .mono-post--counting .mono-post-fill { width: var(--fill, 0%); }
    .mono-post-label { position: relative; width: 100%; height: 100%; box-sizing: border-box;
      display: grid; place-items: center; padding: 0 20px; }
    .mono-post--counting .mono-post-label:not(.mono-post-label--fill) {
      clip-path: inset(0 0 0 var(--fill, 0%));
    }
    .mono-post-label--fill { display: none; }
    .mono-post--counting .mono-post-label--fill {
      position: absolute; inset: 0; display: grid; place-items: center; padding: 0 20px;
      color: var(--color-on-action, #fff); pointer-events: none;
      clip-path: inset(0 calc(100% - var(--fill, 0%)) 0 0);
    }
    .mono-need { font-size: 12px; color: var(--muted, #999); text-align: right; padding: 2px 4px; }
    /* The count sits at the right of the Write / Preview bar, on the tabs'
       baseline. */
    .mono-count { margin-inline-start: auto; padding-bottom: 7px; font-size: 12px; color: var(--muted, #999);
      font-variant-numeric: tabular-nums; white-space: nowrap; }
    .mono-saved { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; color: var(--muted); }
    .mono-saved-check { color: var(--success); }
    .mono-unsent { flex: none; font-size: 12px; white-space: nowrap; color: var(--color-warning); text-decoration: none; }
    .mono-unsent:hover { text-decoration: underline; }
    /* Saved drafts: Sidecar's list — a row is the draft (opens it), with a
       trash icon beside it; the time and the relay state on one line. */
    .mono-drafts-pane { display: flex; flex-direction: column; gap: 16px; }
    /* While the list is open it is the sheet: everything that belongs to
       writing (including the post type selector) steps aside, untouched, and
       the list's own header takes the top row, beside the close button. */
    .compose-sheet.mono-drafts-open > :not(.compose-head):not(.compose-drafts-pane),
    .mono-drafts-open > .compose-head > :not(.mono-drafts-head):not(.mono-expand):not(.mono-close) { display: none !important; }
    .mono-drafts-open > .compose-head { margin-bottom: 0; }
    .mono-drafts-head { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; }
    .mono-drafts-title { flex: 1; min-width: 0; margin: 0; font: inherit; font-size: 18px; font-weight: 600; line-height: 1.3;
      color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mono-drafts-back, .mono-drafts-sync { flex: none; height: 44px; border: none; background: none; border-radius: 9999px; color: var(--text); }
    .mono-drafts-back { width: 44px; padding: 0; margin-inline-start: -12px; }
    .mono-drafts-back:focus-visible { outline-offset: -4px; }
    .mono-drafts-sync { padding: 0 12px; gap: 8px; font-size: 13.5px; font-weight: 500; color: var(--text-2); white-space: nowrap; }
    .mono-drafts-back:hover, .mono-drafts-sync:not(:disabled):hover { background-color: rgba(255, 255, 255, 0.06); color: var(--text); }
    .mono-drafts-bar { display: flex; flex-direction: row-reverse; align-items: center; justify-content: space-between; gap: 12px; }
    .mono-drafts-new, .mono-drafts-new:not(:disabled):hover { flex: none; min-height: 40px; padding: 0 16px; gap: 8px; border-radius: 9999px;
      border-color: transparent; font-size: 14px; font-weight: 600; white-space: nowrap;
      color: var(--color-on-action, #fff); background: var(--color-action, var(--orange)); }
    .mono-drafts-new:not(:disabled):hover { background: var(--color-action-hover, var(--orange)); }
    .mono-drafts-status { margin: 0; font-size: 12px; color: var(--muted); min-height: 0; }
    .mono-drafts-status:empty { display: none; }
    .mono-drafts-empty { margin: 0; padding: 24px 0; font-size: 14px; line-height: 1.5; text-align: center; color: var(--muted); }
    .mono-drafts-none { display: flex; flex-direction: column; align-items: center; padding: 24px 0 40px; }
    .mono-drafts-filters { display: flex; flex-wrap: wrap; gap: 8px; }
    .mono-drafts-filter { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 0 14px;
      border-radius: 999px; border: 1px solid var(--border); background: none; color: var(--text-2);
      font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
    .mono-drafts-filter:hover { border-color: var(--gold-soft); color: var(--text); }
    .mono-drafts-filter[aria-pressed="true"] { border-color: var(--orange); color: var(--text);
      background: color-mix(in srgb, var(--orange) 14%, transparent); }
    .mono-drafts-filter-count { font-variant-numeric: tabular-nums; color: var(--muted); }
    .mono-drafts-filter[aria-pressed="true"] .mono-drafts-filter-count { color: inherit; }
    .kind-warn:not(.kind-note) { color: var(--text); }
    .mono-converted { display: flex; align-items: center; gap: 12px; padding-block: 10px; padding-inline: 16px 12px; font-size: 13px;
      line-height: 1.45; color: var(--text-2); border-radius: 10px; border: 1px solid var(--border);
      background: color-mix(in srgb, var(--orange) 8%, transparent); }
    .mono-converted > span { flex: 1; min-width: 0; }
    .mono-converted > .tool-btn { flex: none; }
    .mono-converted-about { margin: 0; font-size: 13px; line-height: 1.5; color: var(--text-2); }
    .mono-converted-all, .mono-converted-row { display: flex; gap: 10px; cursor: pointer; }
    .mono-converted-all { align-items: center; min-height: 32px; padding: 0 17px; font-size: 13px; color: var(--text-2); }
    .mono-converted-row { align-items: flex-start; padding: 14px 16px; }
    .mono-converted-row > span { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
    .mono-converted-row .mono-draft-meta { margin-inline-start: 0; }
    .mono-converted-row .mono-draft-snip { -webkit-line-clamp: 4; color: var(--text); white-space: pre-line; overflow-wrap: anywhere; }
    .mono-converted-all input, .mono-converted-row input { flex: none; width: 18px; height: 18px; margin: 0; accent-color: var(--orange); cursor: pointer; }
    .mono-converted-do { display: flex; flex-wrap: wrap; gap: 8px; position: sticky; z-index: 5; padding: 12px 0;
      bottom: var(--bottom-nav-height, 0px); background: var(--velvet-1); border-top: 1px solid var(--border); }
    :scope.mono-in-modal .mono-converted-do { bottom: calc(-1 * var(--mono-pad-b, 2rem)); margin-bottom: calc(-1 * var(--mono-pad-b, 2rem));
      padding-bottom: var(--mono-pad-b, 2rem); background: var(--color-bg-secondary, #1f2937); }
    @media (min-width: 1024px) { :scope:not(.mono-in-modal) .mono-converted-do { bottom: 0; } }
    .mono-converted-do .tool-btn { flex: 1 1 160px; justify-content: center; }
    .mono-converted-do .confirming { color: var(--red); border-color: var(--red); }
    .mono-drafts-list { display: flex; flex-direction: column; gap: 10px; }
    .mono-drafts-heading { margin: 14px 0 0; font-size: 13px; font-weight: 600; color: var(--muted); }
    .mono-drafts-heading:first-child { margin-top: 0; }
    .mono-draft { display: flex; align-items: stretch; min-width: 0; border-radius: 10px;
      background: var(--hover-soft); border: 1px solid var(--border); }
    .mono-draft:hover, .mono-draft.is-current { border-color: var(--gold-soft); }
    .mono-draft-open { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; text-align: start;
      padding: 14px 16px; background: none; border: none; cursor: pointer; color: var(--text); font: inherit; }
    .mono-draft-top { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .mono-draft-kind { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mono-draft-meta { margin-inline-start: auto; flex-shrink: 0; display: inline-flex; align-items: center; gap: 5px;
      font-size: 12px; color: var(--text-2); }
    .mono-draft-cloud { position: relative; display: inline-flex; }
    .mono-draft-cloud.is-synced { color: var(--success); }
    .mono-draft-cloud.is-stale { color: var(--warn, var(--orange)); }
    .mono-draft-cloud.is-stale::after {
      content: ''; position: absolute; top: -1px; right: -2px;
      width: 5px; height: 5px; border-radius: 50%; background: var(--warn, var(--orange));
    }
    .mono-draft-snip { font-size: 14px; color: var(--text-2); line-height: 1.45;
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .mono-draft-del { border: none; background: none; flex-shrink: 0; min-width: 44px; padding: 0 14px; }
    .mono-draft-save { display: inline-flex; align-items: center; gap: 5px; border: none; background: none; flex-shrink: 0;
      padding: 0 10px; font-size: 12.5px; white-space: nowrap; color: var(--text-2); }
    .mono-draft-save:hover { color: var(--text); }
    .mono-draft-save[aria-disabled="true"] { opacity: 0.6; cursor: default; }
    .mono-draft.confirming .mono-draft-save { display: none; }
    @media (max-width: 520px) { .mono-draft-save .mono-draft-save-more { display: none; } }
    .mono-draft-meta[hidden] { display: none; }
    .mono-draft.confirming, .mono-draft.confirming:hover { border-color: var(--red); }
    .mono-draft.confirming .mono-draft-kind, .mono-draft.confirming .mono-draft-del { color: var(--red); }
    @media (max-width: 639px) {
      .mono-drafts-bar { flex-direction: column; align-items: stretch; gap: 16px; }
      .mono-drafts-new, .mono-drafts-new:not(:disabled):hover { min-height: 44px; font-size: 15px; }
      .mono-drafts-filter { min-height: 40px; }
    }
    .mono-toolbar { display: flex; gap: 4px; border: 1px solid var(--border); border-radius: 10px; padding: 6px; margin-bottom: 6px; }
    .mono-toolbar .tool-btn { padding: 6px 9px; }
    /* On a phone the buttons share the row, so the last one stays inside it. */
    @media (max-width: 520px) {
      .mono-toolbar { flex-wrap: wrap; }
      .mono-toolbar .tool-btn { flex: 1 1 28px; min-width: 0; padding-inline: 0; justify-content: center; }
    }
    /* Sidecar's compose page owns a whole browser tab and centers the
       card in the viewport; here it is a block in the app's column, so
       it flows from the top. */
    .compose-page, .compose-body { min-height: 0; }
    .compose-body { padding: 0; }
    .compose-sheet { margin: 0; }
    /* Sidecar reserves the head's right edge for its full-size and close
       controls; neither exists here. */
    .compose-head { padding-inline-end: 0; }
    /* Saved drafts and close: one kind of object (44px, borderless, a 24px
       outline icon in the text color, the app modals' hover) — Sidecar's
       folder beside its close box — with the draft count in a capsule on
       the folder's corner. */
    .mono-drafts, .mono-expand, .mono-close { position: relative; flex: none; width: 44px; height: 44px; padding: 0;
      display: inline-flex; align-items: center; justify-content: center;
      background: transparent; border: none; border-radius: 9999px; color: var(--text); cursor: pointer;
      transition: background-color 0.15s ease-out; }
    .mono-drafts:hover, .mono-expand:hover, .mono-close:hover { background-color: rgba(255, 255, 255, 0.06); }
    .mono-drafts-count { position: absolute; top: 5px; inset-inline-end: 3px; min-width: 15px; height: 15px; padding: 0 4px;
      box-sizing: border-box; border-radius: 999px; font-size: 10px; font-weight: 700; line-height: 15px;
      text-align: center; color: var(--badge-ink); background: var(--badge-bg); }
    .mono-drafts-count:empty { display: none; }
    .mono-kinds .compose-mode { min-width: 0; }
    @media (max-width: 520px) {
      .compose-sheet { padding: 14px; border-radius: 14px; }
      .mono-kinds .compose-mode { padding: 7px 4px; gap: 5px; font-size: 12.5px; }
    }
    /* Sidecar's sheet asks for dark checkboxes, selects and date fields; here
       they follow the app's light or dark mode. */
    :scope { color-scheme: inherit; }
    html:not(.dark) :scope { --select-caret: var(--select-caret-on-light); }
    /* In the modal, the modal is the sheet. */
    /* :scope — inside @scope a selector is matched among the root's
       descendants unless it names the root itself. */
    :scope.mono-in-modal .compose-sheet { padding: 0; border: none; background: none; box-shadow: none; border-radius: 0; max-width: none; }
    /* The folder and, in the modal, the close button end the head row,
       inside the content column as in Sidecar: the close button's icon
       lines up with the content's right edge (the buttons are 44px around
       24px icons, so the row pulls 10px into the padding), the folder in
       the slot beside it. The row keeps the avatar's height: the 44px
       targets overhang it above and below. */
    .compose-head { margin-block: -9px; }
    .compose-head > .mono-drafts:last-child, .compose-head > .mono-close { margin-inline-end: -10px; }
    .mono-drafts + .mono-close, .mono-drafts + .mono-expand, .mono-expand + .mono-close { margin-inline-start: -6px; }
    /* A phone's composer is the whole screen already. */
    @media (max-width: 767.98px) { .mono-expand { display: none; } }
    /* Expanded, the bar along the top has the way out. */
    @media (min-width: 768px) {
      :scope.mono-expanded .mono-close { display: none; }
      :scope.mono-expanded .mono-expand { margin-inline-end: -10px; }
    }
    /* Who is posting: a small avatar and name in the top strip, no caption
       (Sidecar's "Writing as this account" is for its account switcher). */
    .compose-head { gap: 10px; }
    .compose-who { gap: 8px; }
    .compose-av { width: 26px; height: 26px; }
    .compose-name { font-size: 13.5px; }
    .compose-editor { min-height: 160px; }
    /* A reply is short, and shares the dialog with the note it answers. */
    .compose-sheet.mono-reply .compose-editor { min-height: 100px; }
    .compose-sheet:has(.poll-editor:not(.hidden)) .compose-editor { min-height: 120px; }
    .compose-sheet.mono-previewing .compose-media-note,
    .compose-sheet:not([data-tab="notes"]) .compose-media-note { display: none; }
    /* Memeify overlay mounts on document.body (outside the transformed modal
       dialog) and joins this @scope via .meme-overlay. Because @scope implicitly
       matches plain selectors like '.modal-overlay' only against descendants of
       the scope root, the root '.meme-overlay' itself must receive the fixed
       overlay layout via ':scope'. 'position: fixed' + 'z-index: 10000' with
       later DOM order stacks above Modal.svelte (10000) and below toasts (10001). */
    :scope.modal-overlay.meme-overlay {
      position: fixed;
      inset: 0;
      background: rgba(5, 0, 12, 0.66);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 12px;
      box-sizing: border-box;
      z-index: 10000;
      font-family: var(--font-ui);
      color: var(--text);
    }
    :scope.meme-overlay .modal.meme-modal {
      max-width: 600px;
      padding: 20px;
      gap: 12px;
    }
    :scope.meme-overlay .meme-modal .meme-foot {
      bottom: -20px;
      margin: 2px -20px -20px;
      padding: 10px 20px 20px;
    }
    :scope.meme-overlay .meme-box-x:hover { background: #d32f2f; }
    /* Keep Memeify's output size readout crisp and neutral instead of red/orange
       (in zapcooking-theme.css --amber maps to brand orange-red, which is low
       contrast on dark surfaces when .is-larger is active). */
    :scope.meme-overlay .meme-size-summary,
    :scope.meme-overlay .meme-size-summary.is-smaller,
    :scope.meme-overlay .meme-size-summary.is-larger {
      color: var(--text);
      border-color: var(--border);
    }
    :scope.meme-overlay .meme-adjust-tools {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    :scope.meme-overlay .meme-adjust-tools.hidden { display: none; }
    :scope.meme-overlay .meme-adjust-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px 16px;
    }
    :scope.meme-overlay .meme-adjust-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--text-2);
    }
    :scope.meme-overlay .meme-adjust-label {
      min-width: 68px;
      font-weight: 500;
      user-select: none;
      cursor: pointer;
    }
    :scope.meme-overlay .meme-adjust-slider {
      flex: 1 1 auto;
      min-width: 60px;
      margin: 0;
      accent-color: var(--lav);
      cursor: pointer;
    }
    :scope.meme-overlay .meme-adjust-slider:disabled { opacity: 0.4; cursor: not-allowed; }
    :scope.meme-overlay .meme-adjust-val {
      min-width: 34px;
      text-align: end;
      font-size: 12px;
      font-weight: 600;
      color: var(--text);
      font-variant-numeric: tabular-nums;
    }
    :scope.meme-overlay .meme-adjust-tools .meme-color-actions {
      padding-top: 10px;
      border-top: 1px solid var(--border);
      gap: 8px;
    }
    :scope.meme-overlay .meme-sepia-tray {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px 12px;
      border-radius: 10px;
      background: var(--velvet-2, rgba(255, 255, 255, 0.04));
      border: 1px solid var(--border);
    }
    :scope.meme-overlay .meme-sepia-tray.hidden { display: none; }
    :scope.meme-overlay .meme-sepia-tray .meme-tone-group {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 6px;
      width: 100%;
    }
    :scope.meme-overlay .meme-sepia-tray .meme-tone-btn {
      justify-content: center;
      height: 30px;
      padding: 0 8px;
      white-space: nowrap;
    }
    :scope.meme-overlay .meme-sepia-amt-row {
      width: 100%;
    }
    :scope.meme-overlay .meme-sepia-amt-label { min-width: 60px; }
    :scope.meme-overlay .meme-sepia-amt-val { min-width: 36px; }
    @media (max-width: 520px) {
      :scope.meme-overlay .meme-adjust-grid { grid-template-columns: 1fr; gap: 6px; }
    }
    @media (max-width: 420px) {
      :scope.meme-overlay .meme-sepia-tray .meme-tone-group {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }
    @media (max-width: 520px) {
      :scope.meme-overlay .modal.meme-modal { padding: 14px; gap: 10px; }
      :scope.meme-overlay .meme-modal .meme-foot {
        bottom: -14px;
        margin: 2px -14px -14px;
        padding: 10px 14px 14px;
      }
    }
    /* Dev-only optional reply-to field for kind-1 notes (matches Sidecar's test composer). */
    .mono-dev-reply {
      display: flex;
      flex-direction: column;
      margin: 0 0 10px;
      border-radius: 10px;
      background: var(--velvet-2, rgba(255, 255, 255, 0.03));
      border: 1px dashed var(--border);
      overflow: hidden;
    }
    .compose-sheet.mono-previewing .mono-dev-reply { display: none; }
    .mono-dev-reply-toggle {
      appearance: none;
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 10px;
      border: none;
      background: transparent;
      color: var(--ink-2, var(--muted));
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      text-align: left;
      transition: color 0.15s, background-color 0.15s;
    }
    .mono-dev-reply-toggle:hover {
      color: var(--ink);
      background: var(--hover-soft, rgba(255, 255, 255, 0.04));
    }
    .mono-dev-reply-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .mono-dev-reply-chev {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.16s ease;
      transform: rotate(-90deg);
    }
    .mono-dev-reply.is-open .mono-dev-reply-chev {
      transform: rotate(0deg);
    }
    .mono-dev-reply-body {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 0 10px 10px;
    }
    .mono-dev-reply-body[hidden] { display: none; }
    .mono-dev-pill {
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.03em;
      color: var(--accent);
      border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
      background: color-mix(in srgb, var(--accent) 10%, transparent);
      border-radius: 999px;
      padding: 1px 7px;
      white-space: nowrap;
    }
    .mono-dev-reply-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .mono-dev-reply-input {
      flex: 1 1 auto;
      min-width: 0;
      height: 34px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg, var(--velvet-1));
      color: var(--ink);
      font: inherit;
      font-size: 12.5px;
    }
    .mono-dev-reply-input:focus {
      outline: none;
      border-color: var(--accent);
    }
    .mono-dev-reply-btn {
      flex: none;
      height: 34px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--velvet-2, transparent);
      color: var(--ink);
      font: inherit;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .mono-dev-reply-btn:hover:not(:disabled) {
      border-color: var(--accent);
      color: var(--accent);
    }
    .mono-dev-reply-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .mono-dev-reply-hint {
      margin: 0;
      font-size: 11.5px;
      line-height: 1.4;
      color: var(--muted);
    }
    .mono-dev-reply-hint.is-err { color: var(--red, #ef4444); }
    /* A quoted note's link: the picture beside the words, so the card stays short. */
    .reply-target .link-card { display: flex; margin: 8px 0 0; }
    .reply-target .link-card-img { width: 112px; flex: none; max-height: none; min-height: 72px; }
    .reply-target .link-card-body { min-width: 0; align-self: center; }
    .reply-target .link-card-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .reply-target-body { overflow-wrap: anywhere; }
    .mono-reply-target {
      margin: 0 0 12px;
    }
    /* A reminder of what is being answered, not the whole of it: the photo is
       a strip (its button opens it in full) and long text waits behind More. */
    .mono-reply-target.is-open .reply-target-body { max-height: min(320px, 40vh); }
    .mono-no-switch .mode-switch-btn { display: none; }
    .mono-switching .mode-switch-btn { opacity: 0.6; pointer-events: none; }
    .compose-page .mono-reply-target .note-media-wrap .note-media { max-height: 110px; }
    .mono-reply-target .reply-target-label {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .mono-reply-clear {
      margin-inline-start: auto;
      appearance: none;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--muted);
      font: inherit;
      font-size: 11.5px;
      font-weight: 600;
      padding: 2px 9px;
      border-radius: 999px;
      cursor: pointer;
    }
    .mono-reply-clear:hover {
      color: var(--ink);
      border-color: var(--ink-2, var(--muted));
    }
    /* Recipes & Reads: boxed title input (smaller display font so the box outline reads clearly)
       and interactive cover photo/image media picker. */
    .mono-lf-title {
      width: 100%;
      box-sizing: border-box;
      background: var(--bg-2, #191a1c);
      border: 1px solid var(--border, #333);
      border-radius: 10px;
      color: var(--text, #fff);
      font-family: var(--font-display, Georgia, serif);
      font-size: 22px;
      font-weight: 700;
      line-height: 1.3;
      padding: 10px 14px;
      margin: 4px 0 12px;
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    .mono-lf-title::placeholder {
      color: var(--muted, #888);
      font-weight: 500;
    }
    .mono-lf-title:focus {
      border-color: var(--accent, var(--orange, #f97316));
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #f97316) 22%, transparent);
    }
    .mono-lf-cover-wrap {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin: 6px 0 14px;
    }
    .mono-lf-drop {
      appearance: none;
      display: flex;
      align-items: center;
      gap: 12px;
      width: 100%;
      box-sizing: border-box;
      text-align: start;
      padding: 14px 16px;
      border: 1.5px dashed var(--border-strong, var(--border, #444));
      border-radius: 12px;
      background: var(--bg-2, rgba(255, 255, 255, 0.02));
      color: var(--muted, #999);
      font: inherit;
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
    }
    .mono-lf-drop:hover,
    .mono-lf-drop.drop-target {
      border-color: var(--accent, var(--orange, #f97316));
      background: color-mix(in srgb, var(--accent, #f97316) 7%, var(--bg-2, transparent));
      color: var(--text);
    }
    .mono-lf-drop[hidden] { display: none; }
    .mono-lf-drop-ico {
      width: 38px;
      height: 38px;
      border-radius: 10px;
      background: color-mix(in srgb, var(--accent, #f97316) 14%, transparent);
      color: var(--accent-ink);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .mono-lf-drop-text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .mono-lf-drop-text strong {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--text);
    }
    .mono-lf-drop-text span {
      font-size: 12px;
      color: var(--muted);
      line-height: 1.35;
    }
    .mono-lf-cover {
      position: relative;
      width: 100%;
      aspect-ratio: 1.91 / 1;
      border-radius: 12px;
      overflow: hidden;
      border: 1px solid var(--border);
      background: var(--bg-2, #191a1c);
    }
    .mono-lf-cover[hidden] { display: none; }
    .mono-lf-cover.drop-target {
      outline: 2px dashed var(--accent, #f97316);
      outline-offset: -2px;
    }
    .mono-lf-cover > img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .mono-lf-cover-chip {
      position: absolute;
      bottom: 10px;
      inset-inline-start: 10px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(12, 10, 14, 0.76);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      color: #fff;
      font-size: 11.5px;
      font-weight: 600;
    }
    .mono-lf-cover-actions {
      position: absolute;
      top: 10px;
      inset-inline-end: 10px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .mono-lf-cover-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      height: 30px;
      padding: 0 10px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(12, 10, 14, 0.78);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      color: #fff;
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .mono-lf-cover-btn:hover { background: rgba(12, 10, 14, 0.92); }
    .mono-lf-cover-btn--icon { width: 30px; padding: 0; }
    .mono-lf-cover-btn.has-alt { border-color: color-mix(in srgb, var(--accent, #f97316) 75%, transparent); color: #ffd4b8; }
    .mono-cover-alt-box {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 10px 12px;
      border: 1px solid var(--border, #333);
      border-radius: 10px;
      background: var(--bg-2, #191a1c);
    }
    .mono-cover-alt-box[hidden] { display: none; }
    .mono-cover-alt-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      color: var(--muted, #999);
    }
    .mono-cover-alt-box input {
      width: 100%;
      box-sizing: border-box;
      background: var(--bg, #121315);
      border: 1px solid var(--border, #333);
      border-radius: 8px;
      padding: 8px 10px;
      color: var(--text, #fff);
      font: inherit;
      font-size: 13px;
    }
    .mono-topic-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 7px 10px;
      background: var(--bg-2, #191a1c);
      border: 1px solid var(--border, #333);
      border-radius: 10px;
    }
    .mono-topic-note { margin: 6px 0 0; font-size: 14px; color: var(--text); }
    .mono-topic-note:empty { display: none; }
    .mono-topic-bar:focus-within {
      border-color: var(--accent, var(--orange, #f97316));
    }
    .mono-topic-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 8px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--accent, #f97316) 15%, transparent);
      color: var(--text, #fff);
      font-size: 12.5px;
      font-weight: 500;
    }
    .mono-topic-chip button {
      appearance: none;
      border: none;
      background: none;
      color: var(--muted, #aaa);
      display: inline-flex;
      align-items: center;
      padding: 0;
      cursor: pointer;
    }
    .mono-topic-chip button:hover { color: var(--text, #fff); }
    .mono-topic-input {
      flex: 1 1 120px;
      min-width: 100px;
      border: none;
      background: transparent;
      color: var(--text, #fff);
      font: inherit;
      font-size: 13.5px;
      padding: 3px 2px;
      outline: none;
    }
    .mono-slug-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      margin: 4px 0 10px;
      font-size: 12px;
      color: var(--muted, #999);
    }
    .mono-slug-input {
      flex: 1 1 180px;
      min-width: 140px;
      background: var(--bg-2, #191a1c);
      border: 1px solid var(--border, #333);
      border-radius: 8px;
      padding: 5px 9px;
      color: var(--text, #fff);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
    }
    .mono-slug-warn {
      width: 100%;
      font-size: 12px;
      color: var(--warn-ink);
      margin-top: 2px;
    }
    .mono-read-preview {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 6px 2px 16px;
    }
    .mono-read-preview-cover {
      width: 100%;
      max-height: 300px;
      object-fit: cover;
      border-radius: 12px;
    }
    .mono-rcp-full-preview {
      align-self: flex-start;
    }
    .mono-read-preview-title {
      font-family: var(--font-display, Georgia, serif);
      font-size: 26px;
      font-weight: 700;
      line-height: 1.2;
      margin: 0;
      color: var(--text, #fff);
    }
    .mono-read-preview-sub {
      font-size: 15px;
      line-height: 1.45;
      color: var(--muted, #aaa);
      margin: 0;
    }
    .mono-read-preview-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: var(--muted, #999);
    }
    .mono-read-preview-body {
      font-size: 15.5px;
      line-height: 1.65;
      color: var(--text, #fff);
      word-break: break-word;
    }
    .mono-read-preview-body h1,
    .mono-read-preview-body h2,
    .mono-read-preview-body h3 {
      margin: 1.1em 0 0.45em;
      font-weight: 700;
      line-height: 1.3;
    }
    .mono-read-preview-body p { margin: 0.7em 0; }
    .mono-read-preview-body img { max-width: 100%; border-radius: 10px; margin: 0.75em 0; }
    .mono-read-preview-body blockquote {
      margin: 0.8em 0;
      padding: 0.35em 0.9em;
      border-left: 3px solid var(--accent, #f97316);
      color: var(--muted, #bbb);
    }
    .mono-read-preview-body pre {
      overflow-x: auto;
      padding: 10px 12px;
      border-radius: 8px;
      background: var(--bg-2, #191a1c);
      font-size: 13px;
    }
    .mono-read-preview-body ul,
    .mono-read-preview-body ol {
      padding-left: 1.4em;
      margin: 0.6em 0;
    }
    .mono-read-preview-body a { color: var(--accent, #f97316); text-decoration: underline; }
    .mono-lf-disclose {
      align-self: flex-start;
      appearance: none;
      background: none;
      border: none;
      padding: 2px 0;
      color: var(--muted);
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: underline;
      text-underline-offset: 2px;
    }
    .mono-lf-disclose:hover { color: var(--text); }
    .mono-lf-disclose[hidden] { display: none; }
    .mono-lf-url-row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .mono-lf-url-row[hidden] { display: none; }
    .mono-lf-url-row input {
      flex: 1 1 auto;
      min-width: 0;
      box-sizing: border-box;
      background: var(--bg-2, #191a1c);
      border: 1px solid var(--border, #333);
      border-radius: 10px;
      padding: 8px 11px;
      color: var(--text);
      font: inherit;
      font-size: 13px;
    }
    .mono-lf-url-add {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--bg-2);
      color: var(--text);
      border-radius: 10px;
      padding: 8px 12px;
      font: inherit;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .mono-lf-url-add:hover { border-color: var(--accent, #f97316); color: var(--accent, #f97316); }
    .mono-lf-err {
      font-size: 12px;
      color: var(--red, #ef4444);
      line-height: 1.35;
    }
    .mono-lf-err:empty { display: none; }
    @media (max-width: 520px) {
      .mono-lf-title {
        font-size: 20px;
        padding: 9px 12px;
      }
    }
    .mono-resched-banner {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      margin: 0 0 10px;
      padding: 9px 12px;
      border-radius: 10px;
      border: 1px solid color-mix(in srgb, var(--accent, #ec4700) 40%, var(--border, #333));
      background: color-mix(in srgb, var(--accent, #ec4700) 10%, var(--bg-2, #191a1c));
      color: var(--text, #fff);
      font-size: 13px;
      line-height: 1.4;
    }
    .mono-resched-banner[hidden] { display: none; }
    .mono-resched-banner .mono-ico {
      color: var(--accent, #ec4700);
      margin-top: 1px;
      flex: 0 0 auto;
    }
    .mono-alt-ai-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      margin: 8px 0 4px;
    }
    .mono-alt-ai-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 999px;
      border: 1px solid color-mix(in srgb, var(--accent, #ec4700) 45%, var(--border, #333));
      background: color-mix(in srgb, var(--accent, #ec4700) 12%, transparent);
      color: var(--accent-ink);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .mono-alt-ai-btn:hover:not(:disabled) {
      background: color-mix(in srgb, var(--accent, #ec4700) 20%, transparent);
    }
    .mono-alt-ai-btn:disabled {
      opacity: 0.6;
      cursor: progress;
    }
    .mono-alt-ai-err {
      margin: 0;
      font-size: 12px;
      color: var(--danger, #e55);
    }
    .mono-relay-modes {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      margin-bottom: 10px;
    }
    .mono-relay-mode {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 10px;
      border-radius: 10px;
      border: 1px solid var(--border, #333);
      background: var(--bg-2, #191a1c);
      color: var(--text, #fff);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .mono-relay-mode.on {
      border-color: var(--accent, #ec4700);
      background: color-mix(in srgb, var(--accent, #ec4700) 14%, var(--bg-2, #191a1c));
      color: var(--accent-ink);
    }
    .mono-relay-hint {
      margin: 0 0 8px;
      font-size: 12px;
      color: var(--muted, #999);
      line-height: 1.4;
    }
    .mono-zap-poll-card {
      margin: 0 0 10px;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--border, #333);
      background: var(--bg-2, #191a1c);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .mono-zap-poll-card.is-on {
      border-color: color-mix(in srgb, #f59e0b 55%, var(--border, #333));
      background: color-mix(in srgb, #f59e0b 8%, var(--bg-2, #191a1c));
    }
    .mono-zap-poll-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      cursor: pointer;
      font-size: 13px;
      font-weight: 600;
      color: var(--text, #fff);
    }
    .mono-zap-poll-label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .mono-zap-poll-label .mono-ico {
      color: #f59e0b;
    }
    .mono-zap-poll-sub {
      margin: 0;
      font-size: 12px;
      color: var(--muted, #999);
    }
    .mono-zap-poll-sats {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .mono-zap-poll-sats label {
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 11px;
      font-weight: 600;
      color: var(--muted, #999);
    }
    .mono-zap-poll-sats input {
      width: 100%;
      box-sizing: border-box;
      padding: 6px 8px;
      border-radius: 8px;
      border: 1px solid var(--border, #333);
      background: var(--bg, #111);
      color: var(--text, #fff);
      font: inherit;
      font-size: 13px;
    }
    .mono-poll-opt-img-btn {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 30px;
      height: 30px;
      border-radius: 8px;
      border: 1px solid var(--border, #333);
      background: transparent;
      color: var(--muted, #999);
      cursor: pointer;
    }
    .mono-poll-opt-img-btn:hover:not(:disabled) {
      color: var(--text, #fff);
      border-color: var(--muted, #888);
    }
    .mono-poll-opt-img-wrap {
      position: relative;
      flex: 0 0 auto;
      width: 32px;
      height: 32px;
      border-radius: 6px;
      overflow: hidden;
      border: 1px solid var(--border, #333);
    }
    .mono-poll-opt-img-wrap img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .mono-poll-opt-img-x {
      position: absolute;
      top: 1px;
      right: 1px;
      width: 15px;
      height: 15px;
      border-radius: 999px;
      border: 0;
      background: rgba(0, 0, 0, 0.72);
      color: #fff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      cursor: pointer;
    }

    /* ── Recipes multi-photo gallery, lists, categories & celebration ── */
    .mono-rcp-gallery {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
      gap: 10px;
      margin: 8px 0 6px;
    }
    .mono-rcp-photo {
      position: relative;
      border-radius: 10px;
      overflow: hidden;
      border: 1px solid var(--border, #333);
      background: var(--bg-soft, #181818);
      aspect-ratio: 4 / 3;
    }
    .mono-rcp-photo.is-cover {
      border-color: var(--accent, #ec4700);
      box-shadow: 0 0 0 1px var(--accent, #ec4700);
    }
    .mono-lf-body { position: relative; }
    .mono-mentions {
      position: absolute; z-index: 20; margin: 0; padding: 4px; list-style: none;
      width: min(280px, 100%); box-sizing: border-box;
      background: var(--bg-2, #191a1c); color: var(--text, #fff);
      border: 1px solid var(--border, #333); border-radius: 10px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
    }
    .mono-mentions li {
      display: flex; align-items: center; gap: 8px; padding: 7px 8px;
      border-radius: 7px; font-size: 13px; cursor: pointer;
    }
    .mono-mentions li[aria-selected='true'], .mono-mentions li:hover { background: var(--mention-bg); }
    .mono-mentions img { width: 22px; height: 22px; border-radius: 50%; object-fit: cover; flex: none; }
    .mono-mentions span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mono-mentions small { margin-left: auto; color: var(--muted, #999); max-width: 50%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mono-rcp-photo img, .mono-rcp-photo video {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .mono-rcp-photo-badge {
      position: absolute;
      top: 6px;
      left: 6px;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      background: var(--color-action, #d43f00);
      color: var(--color-on-action, #fff);
    }
    .mono-rcp-photo-bar {
      position: absolute;
      inset: auto 4px 4px 4px;
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
      align-items: center;
      justify-content: flex-end;
    }
    .mono-rcp-photo-btn {
      padding: 3px 6px;
      border-radius: 6px;
      border: 0;
      background: rgba(0, 0, 0, 0.76);
      color: #fff;
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 3px;
    }
    .mono-rcp-photo-btn:hover:not(:disabled) { background: rgba(0, 0, 0, 0.92); }
    .mono-rcp-photo-btn.has-alt { background: rgba(23, 130, 74, 0.9); }
    .mono-rcp-photo-rm {
      position: absolute;
      top: 5px;
      right: 5px;
      width: 22px;
      height: 22px;
      border-radius: 999px;
      border: 0;
      background: rgba(0, 0, 0, 0.76);
      color: #fff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
    }
    .mono-rcp-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-top: 8px;
    }
    .mono-rcp-item {
      display: flex;
      gap: 6px;
      align-items: center;
    }
    .mono-rcp-item-num {
      color: var(--muted, #999);
      font-size: 12px;
      min-width: 22px;
      text-align: right;
      flex-shrink: 0;
    }
    .mono-rcp-item-input {
      flex: 1;
      min-width: 0;
      padding: 6px 10px;
      border-radius: 8px;
      border: 1px solid var(--border, #333);
      background: var(--bg, #111);
      color: var(--text, #fff);
      font: inherit;
      font-size: 13px;
    }
    .mono-rcp-item-input:focus {
      outline: none;
      border-color: var(--accent, #ec4700);
    }
    .mono-rcp-cat-wrap {
      position: relative;
      margin: 10px 0;
    }
    .mono-rcp-cat-dropdown {
      margin-top: 4px;
      border: 1px solid var(--border, #333);
      border-radius: 10px;
      background: var(--bg-soft, #181818);
      max-height: 200px;
      overflow-y: auto;
      padding: 4px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .mono-rcp-cat-opt {
      display: flex;
      align-items: center;
      gap: 6px;
      width: 100%;
      text-align: left;
      padding: 6px 10px;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: var(--text, #fff);
      font: inherit;
      font-size: 13px;
      cursor: pointer;
    }
    .mono-rcp-cat-opt:hover {
      background: var(--hover, rgba(255, 255, 255, 0.08));
    }
    .mono-rcp-extra-toggle {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin-top: 8px;
      padding: 6px 10px;
      border-radius: 8px;
      border: 1px solid var(--border, #333);
      background: transparent;
      color: var(--muted, #999);
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .mono-rcp-extra-toggle:hover { color: var(--text, #fff); }
    .mono-rcp-dup {
      margin: 8px 0;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid rgba(234, 179, 8, 0.45);
      background: rgba(234, 179, 8, 0.1);
      font-size: 13px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .mono-rcp-dup a {
      color: var(--accent, #ec4700);
      font-weight: 600;
      text-decoration: underline;
    }
    .mono-rcp-published {
      padding: 28px 18px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }
    .mono-rcp-published h2 {
      margin: 0;
      font-size: 20px;
      font-weight: 700;
    }
    .mono-rcp-published p {
      margin: 0;
      font-size: 14px;
      color: var(--muted, #999);
    }
    .mono-rcp-published-actions {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      justify-content: center;
      margin-top: 6px;
    }
    .mono-rcp-published-primary {
      padding: 9px 18px;
      border-radius: 999px;
      border: 0;
      background: var(--color-action, #d43f00);
      color: var(--color-on-action, #fff);
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }
    .mono-rcp-published-secondary {
      padding: 9px 18px;
      border-radius: 999px;
      border: 1px solid var(--border, #333);
      background: transparent;
      color: var(--text, #fff);
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
  `;
  // Defaults (:root, now :scope) land on both .mono-root and .meme-overlay;
  // [data-theme="zapcooking"] on the page element and Memeify overlay
  // overrides them with this app's active palette. @font-face declarations
  // from meme-fonts.css are hoisted out of @scope automatically.
  styleEl.textContent = scopeStylesheet(
    memeFonts + '\n' + styles + '\n' + theme + '\n' + monoStyles,
    '.mono-root, .meme-overlay',
    isScrollbarStyling
  );
  const root = document.createElement('div');
  root.className = 'mono-root' + (opts.inModal ? ' mono-in-modal' : '');
  container.append(styleEl, root);

  const page = document.createElement('div');
  page.className = 'compose-page';
  page.setAttribute('data-theme', 'zapcooking');
  root.appendChild(page);

  page.innerHTML = `
    <div class="compose-body">
      <main class="compose-sheet">
        <header class="compose-head">
          <div class="compose-who">
            <span class="avatar compose-av" data-mono="avatar"></span>
            <span class="compose-who-text">
              <span class="compose-name" data-mono="name">Loading…</span>
            </span>
          </div>
          <span class="mono-saved compose-saved" role="status" aria-live="polite"></span>
          <a class="mono-unsent" data-mono="unsent" href="${SCHEDULED_PATH}" hidden></a>
          <button type="button" class="mono-drafts" data-mono="drafts" title="Saved drafts" aria-label="Saved drafts"></button>
          ${opts.onExpandedChange ? '<button type="button" class="mono-expand" data-mono="expand"></button>' : ''}
          <button type="button" class="mono-close" data-mono="close" title="${opts.onClose ? 'Close' : 'Save draft and clear'}" aria-label="${opts.onClose ? 'Close' : 'Save draft and clear'}"></button>
        </header>

        <div class="mono-review-head" data-mono="review-head" hidden>
          <h2 class="mono-review-title" data-mono="review-title" tabindex="-1"></h2>
          <p class="mono-review-hint">This is how it will read once published.</p>
        </div>

        <div class="compose-modes mono-kinds" role="tablist" data-mono="kinds"></div>

        <div class="mono-subrow">
          <div class="compose-tabs" role="tablist">
            <button type="button" class="compose-tab active" data-mono="subtab-write">Write</button>
            <button type="button" class="compose-tab" data-mono="subtab-preview">Preview</button>
          </div>
          <span class="mono-count" data-mono="count" aria-live="polite"></span>
        </div>

        <div class="mono-resched-banner" data-mono="resched-banner" role="status" hidden></div>
        <div class="mono-resched-banner" data-mono="recipe-unchecked" role="status" hidden>Couldn't check for a newer version of this recipe. You can still edit this copy. We'll check again before publishing.</div>
        <div data-mono="reply-slot"></div>
        <div data-mono="slot"></div>
        <div class="mono-tags" data-mono="tags" hidden></div>
        <div class="compose-thumbs" data-mono="thumbs"></div>

        <div class="compose-actions" data-mono="actions">
          <div class="mono-opt-chips" data-mono="opt-chips" role="group" aria-label="Post options" hidden></div>
        </div>
        <div class="mono-relay-pop" data-mono="relay-popover" role="dialog" aria-label="Post to relays" hidden></div>
        <div class="mono-more-layer" data-mono="more-layer" hidden>
          <div class="mono-more-sheet" data-mono="more-sheet" role="dialog" aria-label="More options"></div>
        </div>
        <div class="mono-need" data-mono="need" hidden></div>

        <footer class="mono-foot" data-mono="foot">
          <p class="error" data-mono="err"></p>
          <div class="mono-action-row">
            <button type="button" class="mono-dock-tools" data-mono="dock-tools" aria-label="Jump to tools and bottom" title="Jump to tools"></button>
            <div class="mono-dock-strip" data-mono="dock-strip" aria-hidden="true"></div>
            <button type="button" class="mono-wait" data-mono="wait" aria-haspopup="dialog" aria-expanded="false" hidden></button>
            <button type="button" class="mono-cancel" data-mono="cancel" aria-label="Cancel send" title="Cancel send" hidden></button>
            <button type="button" class="mono-review-back" data-mono="review-back" hidden>Back to editor</button>
            <button type="button" class="mono-post" data-mono="post" disabled>
              <span class="mono-post-fill" aria-hidden="true"></span>
              <span class="mono-post-label" data-mono="post-label">Post</span>
              <span class="mono-post-label mono-post-label--fill" data-mono="post-label-fill" aria-hidden="true"></span>
            </button>
          </div>
        </footer>
      </main>
    </div>`;

  const el = <T extends Element = HTMLElement>(name: string) =>
    page.querySelector(`[data-mono="${name}"]`) as T;
  const reschedBannerEl = el<HTMLElement>('resched-banner');
  const uncheckedEl = el<HTMLElement>('recipe-unchecked');
  const slotEl = el('slot');
  const errEl = el<HTMLParagraphElement>('err');
  const footEl = el<HTMLElement>('foot');
  const dockToolsBtn = el<HTMLButtonElement>('dock-tools');
  const dockStripEl = el<HTMLElement>('dock-strip');
  const postBtn = el<HTMLButtonElement>('post');
  const savedEl = page.querySelector('.compose-saved') as HTMLElement;
  const cancelBtn = el<HTMLButtonElement>('cancel');
  const reviewHead = el<HTMLElement>('review-head');
  const reviewTitle = el<HTMLElement>('review-title');
  const reviewBack = el<HTMLButtonElement>('review-back');
  dockToolsBtn.appendChild(ph(CaretDownIcon, 18, 'bold'));
  cancelBtn.appendChild(ph(XIcon, 18, 'bold'));
  const waitBtn = el<HTMLButtonElement>('wait');
  const postLabel = el('post-label');
  const postLabelFill = el('post-label-fill');
  const RECENT_POSTS_KEY = 'zapcooking_recent_posts';
  const REPEAT_HOLD_MS = 2000;
  let repeatAsked: string | null = null;
  let repeatHoldUntil = 0;
  let repeatHoldTimer: ReturnType<typeof setTimeout> | null = null;
  interface ReplyTargetEvent {
    id: string;
    pubkey: string;
    kind: number;
    tags: string[][];
    content: string;
    created_at?: number;
  }
  const replySlot = el<HTMLElement>('reply-slot');
  const replyContext = opts.replyContext ?? null;
  const isReplyMode = !!replyContext;
  const replyTargetEvent = replyContext ? (replyContext.replyTo ?? replyContext.parentEvent) : null;
  const replyDraftKey = replyTargetEvent?.id || '';
  let replyTo: ReplyTargetEvent | null = null;
  let devReplyInput: HTMLInputElement | null = null;
  let devReplyBtn: HTMLButtonElement | null = null;
  let devReplyHintEl: HTMLParagraphElement | null = null;
  let devReplyLoading = false;
  let devReplyExpanded = false;
  let isSensitive = false;
  let scheduledAt: number | null = null;
  let schedulePickerInitialAt: number | null = null;
  let rescheduling: ReschedulingTarget | null = null;
  let replacesUnsent: string | null = null;
  let pollConfiguredAt: number | undefined = undefined;
  let initialQuotedEvent: { nevent: string; event: NDKEvent } | null = opts.initialQuote ?? null;
  let moreView: MoreView = 'main';

  function paintReschedBanner() {
    uncheckedEl.hidden = currentTab !== 'recipes' || !recipeForm.unchecked || !!recipePublished;
    // The scheduled post is in the editor only, never in the drafts: what would
    // put another draft there steps aside until this is done or closed.
    if (!isReplyMode) draftsBtn.hidden = !!rescheduling;
    for (const b of kindsEl.querySelectorAll<HTMLElement>('.compose-mode')) {
      const tab = b.dataset.tab;
      b.hidden = !!rescheduling && (tab === 'notes' || tab === 'polls') && tab !== editorTab;
    }
    if (!rescheduling || (currentTab !== 'notes' && currentTab !== 'polls')) {
      reschedBannerEl.hidden = true;
      reschedBannerEl.replaceChildren();
      return;
    }
    reschedBannerEl.hidden = false;
    const notice = document.createElement('span');
    notice.textContent = `${reschedulingNotice(rescheduling, Math.floor(Date.now() / 1000))} Close to leave it as it is.`;
    reschedBannerEl.replaceChildren(ph(CalendarBlankIcon, 16), notice);
  }

  const postLabelText = () =>
    repeatAsked !== null
      ? 'Post it again?'
      : isReplyMode
        ? replyContext?.submitLabel || 'Reply'
        : currentTab === 'reads' || currentTab === 'recipes'
          ? reviewing
            ? 'Publish'
            : 'Review'
          : scheduledAt !== null
            ? rescheduling
              ? 'Reschedule'
              : 'Schedule'
            : currentTab === 'notes' && replyTo
              ? 'Reply'
              : 'Post';
  function clearRepeatAsked() {
    if (repeatAsked === null && !repeatHoldUntil) return;
    repeatAsked = null;
    repeatHoldUntil = 0;
    if (repeatHoldTimer) {
      clearTimeout(repeatHoldTimer);
      repeatHoldTimer = null;
    }
    if (!posting && countdownRaf === null) postLabel.textContent = postLabelText();
  }
  function recentlyPostedAt(fp: string): number {
    try {
      const raw = JSON.parse(sessionStorage.getItem(RECENT_POSTS_KEY) || '{}') as Record<string, number>;
      return SidecarCore.freshRecentPosts(raw, Date.now())[fp] || 0;
    } catch {
      return 0;
    }
  }
  function rememberPosted(fp: string) {
    if (!fp) return;
    try {
      const raw = JSON.parse(sessionStorage.getItem(RECENT_POSTS_KEY) || '{}') as Record<string, number>;
      const all = SidecarCore.freshRecentPosts(raw, Date.now());
      all[fp] = Date.now();
      sessionStorage.setItem(RECENT_POSTS_KEY, JSON.stringify(all));
    } catch {
      /* sessionStorage blocked: guard is best-effort */
    }
  }
  const thumbsEl = el('thumbs');
  const optChipsEl = el('opt-chips');
  const relayPopover = el('relay-popover');
  const moreLayer = el('more-layer');
  const moreSheet = el('more-sheet');
  const actionsEl = el('actions');
  const needEl = el('need');
  const countEl = el('count');
  const subtabPreview = el<HTMLButtonElement>('subtab-preview');
  const subtabWrite = el<HTMLButtonElement>('subtab-write');

  const kindsEl = el('kinds');
  const lockedTab = opts.lockedTab ?? null;
  if (lockedTab) currentTab = lockedTab;
  const visibleTabs = lockedTab
    ? []
    : isReplyMode
      ? []
      : MONO_TABS;
  if (visibleTabs.length === 0) {
    kindsEl.hidden = true;
  } else {
    for (const t of visibleTabs) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'compose-mode' + (t.id === currentTab ? ' active' : '');
      b.dataset.tab = t.id;
      b.setAttribute('role', 'tab');
      b.append(ph(t.icon, 16), document.createTextNode(t.label));
      kindsEl.appendChild(b);
    }
  }

  const draftsIcon = ph(FolderSimpleIcon, 24);
  const draftsCountEl = document.createElement('span');
  draftsCountEl.className = 'mono-drafts-count';
  draftsCountEl.setAttribute('aria-hidden', 'true');

  // ── state ────────────────────────────────────────────────────
  let pollDraft: unknown = null;
  let showPreview = false;
  /** A recipe or a Read, shown as it will be published. Only from here does Post send it. */
  let reviewing = false;
  /** The second half of a double-click on Review isn't Publish. */
  let reviewedAt = 0;
  const REVIEW_HOLD_MS = 600;
  let editorScroll = 0;
  /** While it's up, the page's floating buttons would cover Publish. */
  const reviewDock = `composer-review-${Math.random()}`;
  let draftTimer: ReturnType<typeof setTimeout> | null = null;
  // The attachments, in the order they are appended to the note. Shared with
  // the drafts and the strip; the core's movers return copies, so it is
  // rewritten in place (replaceMedia).
  const media: DraftMedia[] = [];
  let uploadsInFlight = 0; // files on their way up; Post waits for them
  let recipeForm: RecipeEditorState = createEmptyRecipeState();
  let recipeDuplicateHref: string | null = null;
  let recipePublished: { naddr: string; title: string } | null = null;
  // `draftId` is null for a published recipe sent again unchanged, which has no draft.
  let recipeQueued: { draftId: string | null; address: string; naddr: string; title: string } | null = null;
  let recipeExtrasOpen = false;
  /** A published recipe opened from /fork, with nothing changed: there is nothing to save. */
  const recipeUntouched = () =>
    currentTab === 'recipes' && !!recipeForm.isFork && !recipePublished;

  // What the saved copy of the recipe or article on screen held when it was opened
  // or last saved from here. A saved copy holding anything else was changed
  // somewhere else. Only what a relay's copy keeps is compared.
  let recipeBase = '';
  let articleBase = '';
  // Changed here since it was opened.
  let recipeEdited = false;
  let articleEdited = false;
  /** The article on screen, for its uploads: the id changes if it becomes a draft of its own. */
  let articleRef = { id: '' };
  const sumOf = (parts: unknown[]) =>
    JSON.stringify(parts, (_, v) => (typeof v === 'string' ? v.trim() : v));
  const recipeSum = (d: RecipeDraft) =>
    sumOf([
      d.title, d.images.filter(Boolean), d.tags.map((t) => t.title), d.summary, d.chefsnotes, d.preptime,
      d.cooktime, d.servings, d.ingredients.filter((i) => i.trim()), d.directions.filter((i) => i.trim()),
      d.additionalMarkdown, d.sourceUrl || ''
    ]);
  const articleSum = (d: ArticleDraft) =>
    sumOf([d.title, d.subtitle, d.content, d.coverImage, d.tags || [], d.customSlug || '']);

  /** The draft the page was told about, so that a reload opens it: only one that is stored. */
  let toldDraft: string | null = null;
  function tellRecipeDraft(id: string | null) {
    toldDraft = id;
    opts.onRecipeDraftChange?.(id);
  }

  function loadRecipeState(next: RecipeEditorState) {
    recipeForm = {
      ...next,
      images: [...next.images],
      imageAlts: { ...next.imageAlts },
      tags: next.tags.map((t) => ({ ...t })),
      ingredients: [...next.ingredients],
      directions: [...next.directions]
    };
    recipeDuplicateHref = null;
    recipePublished = null;
    recipeQueued = null;
    recipeExtrasOpen = Boolean(recipeForm.additionalMarkdown.trim() || recipeForm.sourceUrl.trim());
    const stored = recipeForm.draftId ? getRecipeDraftWithSyncState(recipeForm.draftId) : undefined;
    recipeBase = stored ? recipeSum(stored) : '';
    recipeEdited = false;
    tellRecipeDraft(recipeForm.draftId);
  }

  function loadRecipeDraftById(draftId: string | null): boolean {
    if (!draftId) {
      loadRecipeState(createEmptyRecipeState());
      return true;
    }
    const found = getRecipeDraftWithSyncState(draftId);
    if (!found) {
      loadRecipeState(createEmptyRecipeState());
      showToast('error', 'Draft not found. It may have been deleted.');
      return false;
    }
    loadRecipeState(recipeStateFromDraft(found, me()));
    return true;
  }

  const initialEmptyArticle = createEmptyArticleDraft();
  const articleForm: {
    id: string;
    title: string;
    cover: string;
    coverAlts: Record<string, string>;
    summary: string;
    topics: string[];
    body: string;
    customSlug: string;
    createdAt: number;
    localOnly?: boolean;
  } = {
    id: initialEmptyArticle.id,
    title: '',
    cover: '',
    coverAlts: {},
    summary: '',
    topics: [],
    body: '',
    customSlug: '',
    createdAt: initialEmptyArticle.createdAt
  };
  let articleSlugCollision = false;
  let articleSlugCheckTimer: ReturnType<typeof setTimeout> | null = null;
  let articleSlugCheckSeq = 0;

  function toArticleDraft(): ArticleDraft {
    const customSlug = articleForm.customSlug.trim();
    return {
      id: articleForm.id,
      title: articleForm.title,
      subtitle: articleForm.summary,
      content: dropDeadPlaceholders(articleForm.body),
      coverImage: articleForm.cover,
      coverAlts: Object.keys(articleForm.coverAlts).length ? { ...articleForm.coverAlts } : undefined,
      tags: [...articleForm.topics],
      format: 'markdown',
      ...(customSlug ? { customSlug } : {}),
      localOnly: articleForm.localOnly,
      createdAt: articleForm.createdAt || Date.now(),
      updatedAt: Date.now()
    };
  }

  function loadArticleDraftIntoForm(draft: ArticleDraft) {
    const normalizedBody = dropDeadPlaceholders(normalizeArticleContent(draft.content || '', draft.format));
    articleForm.id = draft.id;
    articleForm.title = draft.title || '';
    articleForm.cover = draft.coverImage || '';
    articleForm.coverAlts = { ...(draft.coverAlts || {}) };
    articleForm.summary = draft.subtitle || '';
    articleForm.topics = Array.isArray(draft.tags) ? [...draft.tags] : [];
    articleForm.body = normalizedBody;
    articleForm.customSlug = draft.customSlug || '';
    articleForm.createdAt = draft.createdAt || Date.now();
    articleForm.localOnly = draft.localOnly;
    articleRef = { id: draft.id };
    articleEdited = false;
    articleBase = articleSum(draft);
    articleSlugCollision = false;
    // One-time migration: persist Markdown back if the loaded draft was legacy Tiptap HTML.
    if (
      draft.format !== 'markdown' &&
      isLegacyHtmlContent(draft.content || '') &&
      normalizedBody !== draft.content &&
      get(draftOwner) === mountOwner
    ) {
      const migrated = toArticleDraft();
      articleBase = articleSum(migrated);
      saveArticleDraft(migrated, false);
    }
  }

  // The parts of the open pane that show what an upload brings back.
  let articleBodyEl: HTMLTextAreaElement | null = null;
  let repaintCover: (() => void) | null = null;
  let repaintGallery: (() => void) | null = null;

  /** The form on screen was changed by a finished upload: draw it, then save it. */
  function formChanged(tab: 'reads' | 'recipes') {
    if (tab === 'reads') articleEdited = true;
    else {
      recipeEdited = true;
      recipeForm.isFork = false;
    }
    if (currentTab !== tab) {
      if (tab === 'reads') saveArticleNow(false);
      else saveRecipeNow(false);
      return;
    }
    if (tab === 'reads') {
      if (articleBodyEl) setTextKeepingCaret(articleBodyEl, articleForm.body);
      repaintCover?.();
    } else {
      repaintGallery?.();
    }
    const preview = showPreview ? slotEl.querySelector<HTMLElement>('.compose-preview') : null;
    if (preview) (tab === 'reads' ? renderArticlePreview : renderRecipePreview)(preview);
    draftSaveSoon();
    paintNeed();
    paintCount();
    refreshPostState();
  }

  function resolvedArticleSlug(): string {
    const custom = sanitizeArticleSlug(articleForm.customSlug);
    return custom || generateArticleIdentifier(articleForm.title);
  }

  // ── drafts ───────────────────────────────────────────────────
  // Notes and polls: composerDrafts.ts — one id per draft for its whole
  // life, kept on the device as you type, pushed to the account's draft
  // relays when the composer closes (only what changed), caught up when it
  // opens, and on Sync now. Reads use articleDraftStore and Recipes use
  // $lib/draftStore (both localStorage + NIP-37 encrypted relay sync).
  const me = () => (deps.activePubkey() as string) || '';
  // Capture the account that mounted this composer so saves, deletes, and
  // migrations never cross accounts if the active pubkey changes before teardown.
  const mountOwner = me();
  const RECIPE_DRAFT_KEY = monoRecipeDraftKey(mountOwner);
  const ARTICLE_DRAFT_KEY = monoArticleDraftKey(mountOwner);
  const LEGACY_DRAFT_KEY = MONO_LEGACY_DRAFT_KEY;
  // The note or poll being written: its draft id, or null before it has
  // content. Kept while the editor is emptied, so typing again continues the
  // same draft rather than starting another.
  let activeId: string | null = null;
  // NOTES AND POLLS ARE SEPARATE DRAFTS. They share the editor, so it holds
  // one tab's draft at a time: editorTab says whose, and the other tab's
  // draft id waits in parked until its tab is opened again. Switching tabs
  // saves the one being left and brings back the other's own draft (or a
  // blank one); nothing written on one tab follows to the other.
  type EditorTab = 'notes' | 'polls';
  let editorTab: EditorTab = 'notes';
  const parked: Record<EditorTab, string | null> = { notes: null, polls: null };
  /** What was chosen in a tab left with no draft. */
  const parkedSend: Partial<Record<EditorTab, SendChoices>> = {};
  const kindOfTab = (tab: EditorTab): DraftKind => (tab === 'polls' ? 'poll' : 'note');
  useDraftScope(mountOwner);
  if (mountOwner) adoptAnonDrafts(mountOwner);
  const draftSync = composerDraftSync(SidecarCore as unknown as CoreHelpers, deps.NT);

  // An upload started in the editor goes to the draft it was started in. This is
  // that draft, whatever is in the editor later; its id comes with its first save.
  interface EditorSession {
    /** How it is to be sent, for a draft that an upload is the first to save. */
    send?: SendChoices;
    id: string | null;
    /** A scheduled post's temporary copy: never saved as a draft. */
    temporary?: boolean;
    /** A reply that is saved. Gone since, it was deleted. */
    savedReply?: boolean;
  }
  let session: EditorSession = { id: null };
  /** Those an upload was started in: their ids follow a draft that sync gave a new one. */
  const uploadSessions = new Set<EditorSession>();
  function startUploadHere(): EditorSession {
    if (rescheduling) session.temporary = true;
    if (isReplyMode) session.savedReply = replyIsSaved();
    session.send = sendChoices();
    uploadSessions.add(session);
    return session;
  }
  const replyIsSaved = () => !!getReplyDraft(replyDraftKey, mountOwner);
  /** The saved reply on screen, as it was loaded or last saved here. Another one there now
   *  isn't this one: a mined reply that was stopped puts its words back. */
  let replyRevision: number | null = null;
  const sessionKey = (of: EditorSession) =>
    isReplyMode ? `reply:${replyDraftKey}` : of.id && `draft:${of.id}`;
  const openEditor: OpenEditor = {
    owner: mountOwner,
    holds: (from, key) => session === from || (!!key && sessionKey(session) === key),
    change: (edit) => {
      edit({ media, poll: pollDraft as PollDraft | null });
      renderThumbs();
      if (pollDraft) pollEditor.paint();
      if (currentTab === editorTab) draftSaveSoon();
      else saveEditor();
      paintCount();
      refreshPostState();
    },
    uploadsChanged: () => paintSwitch()
  };
  openEditors.add(openEditor);

  /** An upload for this draft is on its way, until the returned function is called. */
  function uploadStarted(from: EditorSession): () => void {
    const upload = { owner: mountOwner, key: () => sessionKey(from) || null };
    const tell = () => {
      for (const editor of openEditors) editor.uploadsChanged();
    };
    draftUploadsNow.add(upload);
    tell();
    return () => {
      draftUploadsNow.delete(upload);
      tell();
    };
  }
  const uploadsGoingTo = (key: string | null | undefined) =>
    !!key && [...draftUploadsNow].some((u) => u.owner === mountOwner && u.key() === key);

  /** Change the draft an upload was started in, wherever it is now. False if it is gone. */
  function patchEditorDraft(from: EditorSession, edit: (draft: EditableDraft) => void): boolean {
    const key = sessionKey(from);
    let open = false;
    for (const editor of [...openEditors]) {
      if (editor.owner !== mountOwner || !editor.holds(from, key)) continue;
      editor.change(edit);
      open = true;
    }
    if (open) return true;
    if (from.temporary || me() !== mountOwner) return false;
    const nowSecs = Math.floor(Date.now() / 1000);
    if (isReplyMode) {
      if (!replyDraftKey || !mountOwner || closedByPost) return false;
      const rec = getReplyDraft(replyDraftKey, mountOwner);
      if (!rec && from.savedReply) return false;
      const draft = {
        media: fromReplyMediaAttachments(rec?.media || []),
        poll: rec ? replyPollDraft(rec, nowSecs) : null
      };
      edit(draft);
      saveReplyDraft(replyDraftKey, mountOwner, {
        text: rec?.text || '',
        media: toReplyMediaAttachments(draft.media),
        poll: pollConfigFromDraft(draft.poll, nowSecs),
        pollDraft: draft.poll,
        tab: rec?.tab,
        send: rec ? rec.send : from.send
      });
      from.savedReply = replyIsSaved();
      return true;
    }
    const all = loadDrafts(mountOwner);
    const stored = from.id ? all[from.id] : null;
    if (from.id && !stored) return false;
    const draft: EditableDraft = {
      media: (stored?.media || []).map((m) => ({ ...m })),
      poll: stored?.poll ? JSON.parse(JSON.stringify(stored.poll)) : null
    };
    edit(draft);
    const saved = writeDraft(
      all,
      loadBlanks(mountOwner),
      from.id,
      {
        kind: stored?.kind || (draft.poll ? 'poll' : 'note'),
        text: stored?.text || '',
        media: draft.media,
        poll: draft.poll,
        ...(stored ? {} : { send: from.send }),
        ...(stored?.replacesUnsent ? { replacesUnsent: stored.replacesUnsent } : {})
      },
      Date.now()
    );
    if (!storeDrafts(saved.all, saved.blanks, mountOwner)) return false;
    if (!saved.id || !saved.all[saved.id]) return false;
    from.id = saved.id;
    if (destroyed) {
      if (mountOwner) void draftSync.sync({ pull: false });
    } else {
      paintDraftsCount();
      if (page.querySelector('.compose-drafts-pane')) paintDraftsPane();
    }
    return true;
  }

  function noteFields(): DraftFields {
    return {
      kind: kindOfTab(editorTab),
      text: editorApi.getText(),
      // A poll carries no attachments, and a note no poll.
      media: editorTab === 'polls' ? [] : (media.slice() as DraftMedia[]),
      poll: editorTab === 'polls' ? (pollDraft as PollDraft | null) || null : null,
      ...(replacesUnsent ? { replacesUnsent } : {}),
      send: sendChoices()
    };
  }

  /** What was chosen for the post on screen, to be kept with its draft. */
  function sendChoices(): SendChoices | undefined {
    const send: SendChoices = {
      ...(relayMode === 'pantry' ? { pantryOnly: true } : {}),
      ...(pickedRelays
        ? { relays: pickedRelays }
        : chosenRelays.size < allRelays.length
          ? { relays: [...chosenRelays] }
          : {}),
      ...(isSensitive ? { sensitive: true } : {}),
      ...(audienceAt ? { audienceAt } : {}),
      ...(sensitiveAt ? { sensitiveAt } : {}),
      ...(scheduledAt !== null && !rescheduling ? { publishAt: scheduledAt } : {})
    };
    return Object.keys(send).length ? send : undefined;
  }

  /** The draft's relays as picked, maybe on another device with other relays in its
   *  list. Kept whole until they are picked again here. */
  let pickedRelays: string[] | null = null;
  /** None of them is in the list here: there is nowhere to send it until one is chosen. */
  const relaysMissing = () => relayMode === 'all' && !!pickedRelays && !chosenRelays.size;

  /** Only some relays. Never true for Pantry only. */
  const relaysPicked = () =>
    relayMode === 'all' && (!!pickedRelays || chosenRelays.size < allRelays.length);
  /** The scheduler sends to the account's own relays and two of its own, so it can't keep to a pick. */
  const pickCantBeScheduled = () => scheduledAt !== null && relaysPicked();

  /** Back to every relay, for real: a pick made before is dropped too. */
  function useAllRelays() {
    pickedRelays = null;
    for (const url of allRelays) chosenRelays.add(url);
    relayMode = 'all';
    sendChanged();
    paintOptionChips();
  }

  /** When who sees it, and the sensitive flag, on screen were chosen (ms); 0 is never. */
  let audienceAt = 0;
  let sensitiveAt = 0;
  /** What was on screen when those times were set. */
  let shown = { audience: '', sensitive: false };

  /** Choices made for this note elsewhere while it was going out, for when it didn't. */
  let heldSend: SendChoices | undefined;

  /** Choices saved under the editor (another device's, another tab's) show here too
   *  where they are the later ones. The words and the time to post are left alone.
   *  True when something on screen changed. */
  function takeSend(stored: SendChoices | undefined): boolean {
    const now = sendChoices();
    const send = mergeSend(mergeSend(now, stored), heldSend);
    heldSend = undefined;
    if (sendKey(send) === sendKey(now)) {
      audienceAt = send?.audienceAt || 0;
      sensitiveAt = send?.sensitiveAt || 0;
      return false;
    }
    const at = scheduledAt;
    applySend(send);
    scheduledAt = at;
    paintOptionChips();
    postLabel.textContent = postLabelText();
    return true;
  }

  /** From Post on, the note is the one Post was pressed on. */
  const isSending = () => posting || checkingPost || countdownRaf !== null;

  /** A draft's own choices, with the draft. */
  function applySend(send: SendChoices | undefined) {
    relayMode = send?.pantryOnly ? 'pantry' : send?.relays?.length || send?.audienceAt ? 'all' : (opts.initialRelayMode ?? 'all');
    pickedRelays = send?.relays?.length ? send.relays : null;
    const same = (url: string) => url.trim().toLowerCase().replace(/\/+$/, '');
    const picked = pickedRelays?.map(same);
    chosenRelays.clear();
    for (const url of allRelays) if (!picked || picked.includes(same(url))) chosenRelays.add(url);
    isSensitive = !!send?.sensitive;
    audienceAt = send?.audienceAt || 0;
    sensitiveAt = send?.sensitiveAt || 0;
    const kept = sendChoices();
    shown = { audience: audienceKey(kept), sensitive: isSensitive };
    // One that has passed stays too: Post then asks for a new time, never sends it now.
    scheduledAt = send?.publishAt || null;
    if (!relayPopover.hidden) closeRelayPopover();
    paintOptionChips();
    postLabel.textContent = postLabelText();
  }

  /** How the post is sent was changed: part of the draft, like its words. */
  function sendChanged() {
    stopSend('you changed how it is sent');
    blankSinceOpen = false;
    // Later than what it replaces, even one made where the clock runs ahead.
    const audience = audienceKey(sendChoices());
    if (audience !== shown.audience) audienceAt = Math.max(Date.now(), audienceAt + 1);
    if (isSensitive !== shown.sensitive) sensitiveAt = Math.max(Date.now(), sensitiveAt + 1);
    shown = { audience, sensitive: isSensitive };
    session.send = sendChoices();
    if (currentTab === editorTab && draftHasContent(noteFields())) draftSaveSoon();
    paintSwitch();
  }

  const recipeHasContent = () => recipeStateHasContent(recipeForm);
  const articleHasContent = () =>
    !!(
      articleForm.title.trim() ||
      articleForm.cover ||
      articleForm.body.trim() ||
      articleForm.summary.trim() ||
      articleForm.topics.length
    );
  const currentTabHasContent = () =>
    currentTab === 'recipes'
      ? recipeHasContent()
      : currentTab === 'reads'
        ? articleHasContent()
        : draftHasContent(noteFields());

  // Close-toast state: remember whether a close is the post/mine path, and
  // whether another tab's draft was edited and parked during this session.
  let closedByPost = false;
  let destroyed = false;
  /** The draft on screen went to the quote or reply it became: nothing here is left to save. */
  let switchedAway = false;
  let activeLoadedRelayAt = 0;
  let activeLoadedSum = '';
  let tabDirty = false;
  let savingForm = false;
  /** Articles changed here and left for another one or another tab: they go to relays at close. */
  const unsentArticles = new Set<string>();
  let parkedDirtyHasContent = false;
  let parkedSaveFailed = false;
  // Compact dock strip tracks which media objects have already been seen so
  // only newly attached items scale in.
  const dockSeen = new WeakSet<object>();

  function writeLocal(key: string, value: unknown): boolean {
    try {
      if (value) localStorage.setItem(key, JSON.stringify({ ...(value as object), at: Date.now() }));
      else localStorage.removeItem(key);
      return true;
    } catch (_) {
      /* storage blocked or full: the draft is still on screen */
      return false;
    }
  }
  function readLocal<T>(key: string): (T & { at: number }) | null {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null');
    } catch (_) {
      return null;
    }
  }

  function saveRecipeNow(syncToRelays = false): boolean {
    // Opening /fork/[slug] doesn't make a draft. The first change does.
    if (recipeForm.isFork || recipePublished) return true;
    if (!recipeHasContent() && !recipeForm.draftId) return true;
    if (get(draftOwner) !== mountOwner) return false;
    savingForm = true;
    try {
      const syncAvailable =
        Boolean(mountOwner) &&
        syncToRelays &&
        me() === mountOwner;
      const result = saveRecipeDraft(
        recipeDraftInputFromState(recipeForm),
        recipeForm.draftId || undefined,
        syncAvailable
      );
      if (!result.draftId) {
        if (result.deletedId) {
          recipeForm.draftId = null;
          recipeQueued = null;
          tellRecipeDraft(null);
        }
        return true;
      }
      const changedId = recipeForm.draftId !== result.draftId;
      recipeForm.draftId = result.draftId;
      recipeBase = recipeSum(result.draft);
      recipeForm.address = result.draft.address;
      if (changedId && recipeForm.unchecked) openedUnchecked.add(result.draftId);
      if (!result.stored) return false;
      if (toldDraft !== result.draftId) tellRecipeDraft(result.draftId);
      return true;
    } catch {
      return false;
    } finally {
      savingForm = false;
    }
  }

  function saveArticleNow(syncToRelays = false): boolean {
    if (get(draftOwner) !== mountOwner) return false;
    try {
      if (!articleHasContent() && !tabDirty) return true;
      const shouldSync = Boolean(mountOwner) && syncToRelays && me() === mountOwner;
      const draft = toArticleDraft();
      const sum = articleSum(draft);
      if (shouldSync) unsentArticles.delete(draft.id);
      else if (sum !== articleBase) unsentArticles.add(draft.id);
      articleBase = sum;
      saveArticleDraft(draft, shouldSync);
      if (shouldSync) articleForm.localOnly = undefined;
      return true;
    } catch {
      return false;
    }
  }

  /** Write what is on screen to the device, now. Returns whether storage wrote. */
  function saveNow(syncRemote = false): boolean {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    const ok =
      currentTab === 'recipes'
        ? saveRecipeNow(syncRemote)
        : currentTab === 'reads'
          ? saveArticleNow(syncRemote)
          : saveEditor();
    if (!destroyed) {
      if (ok && recipeUntouched()) {
        savedEl.textContent = '';
      } else if (ok) {
        // A green check, not the drafts folder: "saved" is a state, the folder
        // is the place drafts are kept.
        const check = ph(CheckIcon, 13);
        check.classList.add('mono-saved-check');
        savedEl.replaceChildren(check, document.createTextNode('Saved'));
      } else {
        savedEl.textContent = 'Could not save';
      }
      paintDraftsCount();
      if (page.querySelector('.compose-drafts-pane')) paintDraftsPane();
    }
    return ok;
  }

  function replyMissingImage(): boolean {
    return Boolean(replyContext?.requireImage && !media.some((m) => !m.isVideo && !m.quote));
  }

  function toReplyMediaAttachments(items: DraftMedia[]): MediaAttachment[] {
    return items
      .filter((m) => m && !m.quote && (m.url || m.localId))
      .map((m) => ({ ...m, url: m.url || '' }) as MediaAttachment);
  }

  function fromReplyMediaAttachments(items: MediaAttachment[]): DraftMedia[] {
    return (items || [])
      .filter((m) => m && (m.url || (m as unknown as DraftMedia).localId))
      .map((m) => ({ ...(m as unknown as DraftMedia) }));
  }

  /** The poll of a saved reply, as it was written: zap settings, "1 day" and all. */
  const replyPollDraft = (rec: ReplyDraftRecord, nowSecs: number): PollDraft | null =>
    rec.pollDraft
      ? (JSON.parse(JSON.stringify(rec.pollDraft)) as PollDraft)
      : pollDraftFromRestore(rec.poll, null, nowSecs);

  /** The words and pictures of a saved reply. */
  function replyDraftContent(rec: ReplyDraftRecord): { text: string; media: DraftMedia[] } {
    // Replies had polls once. What was written in one is kept, as text.
    const oldPoll = replyPollDraft(rec, Math.floor(Date.now() / 1000));
    const pollLines = (oldPoll?.options || []).map((o) => o.trim()).filter(Boolean);
    const media = fromReplyMediaAttachments(rec.media);
    // And its options' pictures, as the reply's own.
    for (const url of new Set((oldPoll as { optionImages?: string[] } | null)?.optionImages ?? [])) {
      if (url && !media.some((m) => m.url === url)) media.push({ url } as DraftMedia);
    }
    return {
      text: pollLines.length
        ? [rec.text, pollLines.join('\n')].filter((t) => t?.trim()).join('\n\n')
        : rec.text || '',
      media
    };
  }

  function replyDraftsForMe() {
    const pk = me();
    if (!pk) return [];
    return get(replyDraftsStore).filter((d) => d.pubkey === pk);
  }

  /**
   * Pictures a sync put back into this draft while it was open here: into the editor
   * too, or its next save would drop them for good. A countdown stops for them. A post
   * already on its way isn't changed: what is returned then stays with the stored draft.
   */
  function takeRestored(stored: ComposerDraft | undefined, sending = isSending()): DraftMedia[] {
    const back = restoredSince(stored, activeLoadedSum).filter((m) => !media.some((have) => have?.url === m.url));
    if (!stored || !back.length) return [];
    activeLoadedRelayAt = stored.relay?.at ?? activeLoadedRelayAt;
    if (countdownRaf !== null && !posting) {
      stopSend('pictures saved with this draft on your phone were just added');
      sending = false;
    }
    if (sending) return back;
    activeLoadedSum = wordsSum(stored);
    const all = withRestored(media, back.map((m) => ({ ...m })));
    // In the stored order, when it has the same ones.
    const order = stored.media.map((m) => all.find((have) => have && (have.url || have.quote) === (m?.url || m?.quote)));
    const same = order.length === all.length && order.every(Boolean) && new Set(order).size === all.length;
    media.splice(0, media.length, ...(same ? (order as typeof all) : all));
    renderThumbs();
    refreshPostState();
    return [];
  }

  /** The editor's draft (a note, poll, or reply) to the device. */
  function saveEditor(): boolean {
    // Rescheduling works on a temporary copy of an existing scheduled post:
    // closing abandons the copy without turning it into a second note draft.
    if (rescheduling) return true;
    if (isReplyMode) {
      if (!replyDraftKey || !mountOwner) return true;
      saveReplyDraft(replyDraftKey, mountOwner, {
        text: editorApi.getText(),
        media: toReplyMediaAttachments(media),
        poll: null,
        send: sendChoices()
      });
      session.savedReply = replyIsSaved();
      replyRevision = replyDraftRevision(replyDraftKey);
      return true;
    }
    const storedAll = loadDrafts(mountOwner);
    if (!isSending()) takeSend(activeId ? storedAll[activeId]?.send : undefined);
    const waiting = activeId ? takeRestored(storedAll[activeId]) : [];
    const fields = noteFields();
    fields.media = withRestored(fields.media, waiting);
    fields.send = mergeSend(fields.send, heldSend);
    if (activeId) {
      const stored = storedAll[activeId];
      if (!stored && loadBlanks(mountOwner)[activeId]) {
        // Deleted (or emptied), its relay copy waiting to be blanked: what is
        // written now is a new draft, or the deletion would be undone.
        activeId = null;
      } else if (
        stored?.relay &&
        stored.relay.at > activeLoadedRelayAt &&
        wordsSum(stored) !== activeLoadedSum &&
        wordsSum(stored) !== wordsSum(fields)
      ) {
        // A newer remote copy landed in storage while sync was still pushing
        // other drafts: detach our local edit onto a new draft id instead of
        // overwriting the newer remote draft.
        fields.send = mergeSend(fields.send, stored.send);
        if (isSending()) heldSend = mergeSend(heldSend, stored.send);
        activeId = null;
        activeLoadedRelayAt = 0;
        activeLoadedSum = '';
      }
    }
    const emptied = activeId ? storedAll[activeId] : undefined;
    const r = writeDraft(storedAll, loadBlanks(mountOwner), activeId, fields, Date.now());
    // Emptied before its pictures could be read: nobody chose to delete those.
    if (emptied && !r.all[emptied.id] && stillWithoutMedia(emptied, loadSeen(mountOwner))) delete r.blanks[emptied.id];
    activeId = r.id;
    session.id = r.id;
    activeLoadedRelayAt = activeId ? r.all[activeId]?.relay?.at ?? 0 : 0;
    const saved = activeId ? r.all[activeId] : undefined;
    const ok = storeDrafts(r.all, r.blanks, mountOwner);
    // Not stored: what is on screen is still not what was loaded.
    if (ok) activeLoadedSum = saved ? wordsSum({ ...saved, media: saved.media.filter((m) => !waiting.includes(m)) }) : '';
    return ok;
  }

  /** Record a dirty parked draft before leaving the current tab or draft. */
  function parkCurrentDraft(): boolean {
    if (!tabDirty && !draftTimer) return true;
    const hadContent = currentTabHasContent();
    const ok = saveNow();
    if (tabDirty && hadContent) {
      parkedDirtyHasContent = true;
      if (!ok) parkedSaveFailed = true;
    }
    tabDirty = false;
    return ok;
  }

  /** A stored draft's poll to edit; one another app saved may not say when it ends. */
  function editorPoll(poll: PollDraft | null | undefined): PollDraft | null {
    return poll ? { ends: { kind: 'none' }, ...JSON.parse(JSON.stringify(poll)) } : null;
  }

  /** Put a draft (or nothing) in the editor, as the one being written. How it
   *  is sent is the draft's own; `blankSend` is for when there is no draft. */
  function loadEditor(d: ComposerDraft | null, id: string | null = d ? d.id : null, blankSend?: SendChoices) {
    stopSend('the note changed');
    heldSend = undefined;
    applySend(d ? d.send : blankSend);
    closeAltEditor(false);
    blankSinceOpen = false;
    activeId = id;
    session = { id, send: sendChoices() };
    activeLoadedRelayAt = d?.relay?.at ?? 0;
    activeLoadedSum = d ? wordsSum(d) : '';
    editorApi.setText(d ? d.text : '');
    media.length = 0;
    if (d && d.kind === 'note') {
      media.push(...d.media.map((m) => ({ ...m })));
      for (const m of media) if (m) dockSeen.add(m);
    }
    pollDraft = editorPoll(d?.poll);
    replacesUnsent = d?.replacesUnsent || null;
    tabDirty = false;
    clearRepeatAsked();
    renderThumbs();
    pollEditor.paint();
    refreshPostState();
  }

  /** The editor opened with nothing to show, and nothing has been put in it since:
   *  a draft a sync brings in may be. Blank by choice (New note, a draft deleted
   *  or posted), it stays blank. */
  let blankSinceOpen = false;

  const latestOfKind = (kind: DraftKind) =>
    listDrafts(loadDrafts(mountOwner)).find((d) => d.kind === kind) || null;

  /** The note a quote or shared text opens on: a draft that already has it,
   *  else a blank one. The draft in progress is another note, and stays saved. */
  function draftForHandoff(): ComposerDraft | null {
    const quote = opts.initialQuote ? `nostr:${opts.initialQuote.nevent}` : null;
    const text = opts.initialText || null;
    return (
      listDrafts(loadDrafts(mountOwner)).find(
        (d) =>
          d.kind === 'note' &&
          (!quote || d.text.includes(quote) || d.media.some((m) => m.quote === quote)) &&
          (!text || d.text.includes(text))
      ) || null
    );
  }

  /** What to come back to in this tab: its draft, or what was chosen with none
   *  stored (nothing written, or emptied again). */
  function leaveTab() {
    parked[editorTab] = activeId;
    parkedSend[editorTab] = activeId && loadDrafts(mountOwner)[activeId] ? undefined : sendChoices();
  }

  /** The editor over to a tab's own draft: the one it was on, else that
   *  kind's most recent, else a blank one. */
  function swapEditorTo(tab: EditorTab) {
    if (tab === editorTab) return;
    if (isReplyMode) {
      // In reply mode, Notes and Polls share the same reply text for the
      // current target rather than swapping to unrelated note/poll drafts.
      editorTab = tab;
      saveEditor();
      return;
    }
    // A quote nothing was typed with yet has no draft to come back to.
    if (tabDirty || draftTimer || (!activeId && draftHasContent(noteFields()))) {
      const hadContent = draftHasContent(noteFields());
      const ok = saveEditor();
      if (tabDirty && hadContent) {
        parkedDirtyHasContent = true;
        if (!ok) parkedSaveFailed = true;
      }
      tabDirty = false;
    }
    const chosen = sendChoices();
    leaveTab();
    editorTab = tab;
    const id = parked[tab];
    // A tab with no draft yet has what was chosen for it, else what was on screen.
    loadEditor(
      id ? loadDrafts(mountOwner)[id] || null : latestOfKind(kindOfTab(tab)),
      id || undefined,
      parkedSend[tab] ?? chosen
    );
    // With something chosen for it, it is no longer blank: a sync puts no draft here.
    blankSinceOpen = !activeId && !audienceAt && !sensitiveAt && scheduledAt === null;
  }

  function draftSaveSoon() {
    if (destroyed) return;
    stopSend('you changed it');
    tabDirty = true;
    blankSinceOpen = false;
    if (currentTab === 'recipes') {
      recipeEdited = true;
      recipeForm.isFork = false;
    }
    if (currentTab === 'reads') articleEdited = true;
    clearRepeatAsked();
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(saveNow, 600);
  }

  /** Drafts pushed and pulled: blanks first, then what changed, then a read. */
  function syncDrafts(retry = false) {
    return draftSync.sync({ retry }).then(afterSync);
  }

  /** The editor and the list, brought up to date with what a sync did. */
  function afterSync<R extends SyncReport>(report: R): R {
    // Uploads outlive the composer.
    for (const from of uploadSessions) {
      if (from.id && report.forked?.[from.id]) from.id = report.forked[from.id];
    }
    if (destroyed || !root.isConnected) return report;
    if (report.unopened || (!report.failed && !('saved' in report))) unopenedDrafts = report.unopened ?? 0;
    if (report.forked) {
      if (activeId && report.forked[activeId]) {
        activeId = report.forked[activeId];
        session.id = activeId;
        activeLoadedRelayAt = 0;
        const forkedDraft = loadDrafts(mountOwner)[activeId];
        activeLoadedSum = forkedDraft ? wordsSum(forkedDraft) : '';
        if (forkedDraft && !isSending()) takeSend(forkedDraft.send);
      }
      for (const tab of ['notes', 'polls'] as const) {
        const pid = parked[tab];
        if (pid && report.forked[pid]) parked[tab] = report.forked[pid];
      }
    }
    // Keep an unedited note/poll editor in sync with what the pull brought in
    // (a remote edit, a remote deletion, or a newer draft when blank).
    if (!isReplyMode && (currentTab === 'notes' || currentTab === 'polls')) {
      const all = loadDrafts(mountOwner);
      const sending = isSending();
      if (!tabDirty && !draftTimer && !sending) {
        if (activeId) {
          const remote = all[activeId] || null;
          takeRestored(remote ?? undefined);
          if (!remote) {
            loadEditor(null);
          } else if (wordsSum(remote) !== activeLoadedSum && wordsSum(remote) !== wordsSum(noteFields())) {
            loadEditor(remote);
          } else {
            activeLoadedRelayAt = remote.relay?.at ?? activeLoadedRelayAt;
            activeLoadedSum = wordsSum(remote);
            takeSend(remote.send);
          }
        } else if (blankSinceOpen && !draftHasContent(noteFields())) {
          const latest = latestOfKind(kindOfTab(editorTab));
          if (latest) loadEditor(latest);
        }
      } else if (activeId) {
        // User typed during the 600ms debounce before pull finished, and a
        // newer remote copy landed under `activeId`: detach our unsaved edit
        // onto a fresh draft id so the upcoming saveNow() never overwrites
        // the newer remote copy.
        const remote = all[activeId];
        if (remote && !sending) takeSend(remote.send);
        takeRestored(remote);
        if (
          remote?.relay &&
          remote.relay.at > activeLoadedRelayAt &&
          wordsSum(remote) !== activeLoadedSum &&
          wordsSum(remote) !== wordsSum(noteFields())
        ) {
          activeId = null;
          session.id = null;
          activeLoadedRelayAt = 0;
          activeLoadedSum = '';
          if (sending) heldSend = mergeSend(heldSend, remote.send);
        }
      }
    }
    paintDraftsCount();
    if (page.querySelector('.compose-drafts-pane')) paintDraftsPane();
    return report;
  }

  function recipeDraftsForMe(): RecipeDraft[] {
    if (get(draftOwner) !== mountOwner) return [];
    return [...get(recipeDraftsStore)].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function articleDraftsForMe(): ArticleDraft[] {
    if (get(draftOwner) !== mountOwner) return [];
    return [...get(articleDraftsStore)].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function paintDraftsCount() {
    const count =
      listDrafts(loadDrafts(mountOwner)).length +
      recipeDraftsForMe().length +
      replyDraftsForMe().length +
      articleDraftsForMe().length;
    draftsCountEl.textContent = count ? String(count) : '';
  }

  /** Another draft is about to be in the editor: the time, and the post it would
   *  replace, belonged to the last one. The scheduled post stays as it was. */
  function leaveSchedule() {
    if (scheduledAt === null && !rescheduling) return;
    scheduledAt = null;
    schedulePickerInitialAt = null;
    rescheduling = null;
    paintReschedBanner();
    paintOptionChips();
    postLabel.textContent = postLabelText();
  }

  /** Put a saved note or poll in the editor, as the draft being written. */
  function openDraft(d: ComposerDraft) {
    parkCurrentDraft(); // the one on screen stays saved, as its own draft
    const tab: EditorTab = d.kind === 'poll' ? 'polls' : 'notes';
    if (tab !== editorTab) {
      saveEditor();
      leaveTab();
      editorTab = tab;
    }
    leaveSchedule();
    loadEditor(d);
    setPane(tab);
  }

  /** A fresh note, poll, recipe, or article: the one on screen is kept. */
  function startNewDraft() {
    if (currentTab === 'recipes') {
      if (recipeHasContent()) saveRecipeNow(true);
      loadRecipeState(createEmptyRecipeState());
      tabDirty = false;
      setPane('recipes');
      savedEl.replaceChildren();
      return;
    }
    if (currentTab === 'reads') {
      if (articleHasContent()) saveArticleNow(true);
      const fresh = createNewArticleDraft();
      loadArticleDraftIntoForm(fresh);
      tabDirty = false;
      setPane('reads');
      savedEl.replaceChildren();
      return;
    }
    parkCurrentDraft();
    const tab: EditorTab = currentTab === 'polls' ? 'polls' : 'notes';
    swapEditorTo(tab);
    saveEditor();
    leaveSchedule();
    loadEditor(null);
    setPane(tab);
    savedEl.replaceChildren();
  }

  function relTime(ms: number) {
    const s = Math.max(0, (Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return new Date(ms).toLocaleDateString();
  }

  // The list takes the writing area's place while it is open, as in
  // Sidecar: the folder toggles it, and opening a draft, New note or Back
  // to writing return to the editor.
  function closeDraftsPane() {
    page.querySelector('.compose-drafts-pane')?.remove();
    page.querySelector('.mono-drafts-head')?.remove();
    page.querySelector('.compose-sheet')?.classList.remove('mono-drafts-open');
    syncDockState();
  }

  function renderDraftsPane() {
    if (page.querySelector('.compose-drafts-pane')) {
      closeDraftsPane();
      return;
    }
    stopSend('you opened your drafts'); // the list covers its Cancel button
    draftsFilter = 'all'; // a filter left on would look like drafts gone missing
    reviewingConverted = false;
    pickedConverted.clear();
    paintDraftsPane();
    // The folder that opened the list is hidden now; its way back is here.
    page.querySelector<HTMLElement>('.mono-drafts-back')?.focus();
    // Which Reads are on relays is only asked, here: nothing is sent.
    const [known, checked] = [get(uploadedArticles), get(articlesChecked)];
    void checkUploadedArticles()
      .then(() => {
        if (destroyed || !page.querySelector('.compose-drafts-pane')) return;
        if (get(uploadedArticles) !== known || get(articlesChecked) !== checked) paintDraftsPane();
      })
      .catch(() => {});
  }

  /** The kinds of draft the list can be narrowed to, as on /drafts. */
  type DraftsFilter = 'all' | 'notes' | 'recipes' | 'reads' | 'replies';
  let draftsFilter: DraftsFilter = 'all';

  /** The rows whose draft is on its way to relays, because its button was pressed. */
  const savingRows = new Set<string>();

  /** Save the draft of one row to relays. Nothing is published. */
  async function saveRowToRelays(key: string, save: () => Promise<boolean>) {
    if (savingRows.has(key) || !mountOwner || me() !== mountOwner) return;
    const repaint = () => {
      if (!destroyed && page.querySelector('.compose-drafts-pane')) paintDraftsPane();
    };
    if (tabDirty || draftTimer) saveNow(); // what was just typed goes with it
    savingRows.add(key);
    repaint();
    resumeDraftUploads();
    const saved = await inTime(save()).catch(() => false);
    savingRows.delete(key);
    repaint();
    // Deleted meanwhile, there is nothing to say about it.
    const stillHere = key.startsWith('recipe:')
      ? getRecipeDraftWithSyncState(key.slice('recipe:'.length))
      : key.startsWith('article:')
        ? get(articleDraftsStore).find((d) => `article:${d.id}` === key)
        : loadDrafts(mountOwner)[key];
    if (me() !== mountOwner || !stillHere) return;
    if (saved) showToast('success', 'Saved to your relays.');
    else showToast('error', 'Could not save it to your relays. It is still in this browser.');
  }

  /** What the list shows of where recipes and Reads are: it is drawn again when that changes. */
  const relayStates = () =>
    [
      ...recipeDraftsForMe().map((r) => [r.id, draftRelayState(r.id), canSaveDraftToRelays(r.id)]),
      ...articleDraftsForMe().map((a) => [a.id, articleRelayState(a)])
    ].join();
  let paintedStates = '';
  function draftStatesChanged() {
    if (destroyed || reviewingConverted || !page.querySelector('.compose-drafts-pane')) return;
    if (relayStates() !== paintedStates) paintDraftsPane();
  }

  /** Drafts on relays the signer didn't open, as of the last read. */
  let unopenedDrafts = 0;

  /** All, and each kind with how many: zero too, so a kind doesn't look missing. Replies only
   *  when there are some: they are not read from relays, so none here says little. */
  function draftsFilterRow(counts: Record<Exclude<DraftsFilter, 'all'>, number>): HTMLElement {
    const kinds = (
      [['notes', 'Notes'], ['recipes', 'Recipes'], ['reads', 'Reads'], ['replies', 'Replies']] as const
    ).filter(([kind]) => kind !== 'replies' || counts[kind] > 0);
    if (draftsFilter === 'replies' && !counts.replies) draftsFilter = 'all';
    const filters = document.createElement('div');
    filters.className = 'mono-drafts-filters';
    filters.setAttribute('role', 'group');
    filters.setAttribute('aria-label', 'Filter drafts by type');
    const total = kinds.reduce((sum, [kind]) => sum + counts[kind], 0);
    for (const [kind, name, count] of [
      ['all', 'All', total] as const,
      ...kinds.map(([kind, name]) => [kind, name, counts[kind]] as const)
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'mono-drafts-filter';
      button.dataset.filter = kind;
      button.setAttribute('aria-pressed', String(draftsFilter === kind));
      const number = document.createElement('span');
      number.className = 'mono-drafts-filter-count';
      number.textContent = String(count);
      button.append(document.createTextNode(`${name} `), number);
      button.addEventListener('click', () => {
        draftsFilter = kind;
        paintDraftsPane();
      });
      filters.append(button);
    }
    return filters;
  }

  // Notes an earlier build saved as recipes: on their own screen, and never
  // changed, here or on relays, until their writer says what to do with them.
  let reviewingConverted = false;
  let convertedBusy = '';
  const pickedConverted = new Set<string>();

  function convertedNotice(count: number): HTMLElement {
    const notice = document.createElement('div');
    notice.className = 'mono-converted';
    const text = document.createElement('span');
    text.textContent =
      count === 1
        ? '1 note was saved as a recipe by mistake.'
        : `${count} notes were saved as recipes by mistake.`;
    const review = document.createElement('button');
    review.type = 'button';
    review.className = 'tool-btn';
    review.textContent = 'Review';
    review.addEventListener('click', () => {
      reviewingConverted = true;
      paintDraftsPane();
      page.querySelector<HTMLElement>('.mono-converted-all input')?.focus();
    });
    notice.append(text, review);
    return notice;
  }

  function paintConverted(pane: HTMLElement, notes: RecipeDraft[]) {
    for (const id of [...pickedConverted]) {
      if (!notes.some((n) => n.id === id)) pickedConverted.delete(id);
    }
    const back = backButton('Back to saved drafts', () => {
      reviewingConverted = false;
      paintDraftsPane();
    });
    draftsHead(back, 'Notes saved as recipes');
    const about = document.createElement('p');
    about.className = 'mono-converted-about';
    about.textContent =
      'An earlier version of zap.cooking saved note drafts, some from other apps, as recipes. ' +
      'Turn the ones you want back into notes, and delete the rest. Blank lines may be missing, ' +
      'and a reply comes back as a new note. Deleting one also deletes its copy on your relays.';
    const status = document.createElement('p');
    status.className = 'mono-drafts-status';
    status.setAttribute('role', 'status');
    status.textContent = convertedBusy;

    const all = document.createElement('label');
    all.className = 'mono-converted-all';
    const allBox = document.createElement('input');
    allBox.type = 'checkbox';
    all.append(allBox, document.createTextNode('Select all'));

    const list = document.createElement('div');
    list.className = 'mono-drafts-list';
    const boxes = notes.map((note) => {
      const item = document.createElement('label');
      item.className = 'mono-draft mono-converted-row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = pickedConverted.has(note.id);
      box.addEventListener('change', () => {
        if (box.checked) pickedConverted.add(note.id);
        else pickedConverted.delete(note.id);
        refresh();
      });
      const words = document.createElement('span');
      const text = document.createElement('span');
      text.className = 'mono-draft-snip';
      text.textContent = note.summary;
      const when = document.createElement('span');
      when.className = 'mono-draft-meta';
      when.textContent = relTime(note.updatedAt);
      words.append(text, when);
      item.append(box, words);
      list.append(item);
      return box;
    });
    allBox.addEventListener('change', () => {
      for (const note of notes) {
        if (allBox.checked) pickedConverted.add(note.id);
        else pickedConverted.delete(note.id);
      }
      boxes.forEach((box) => (box.checked = allBox.checked));
      refresh();
    });

    const actions = document.createElement('div');
    actions.className = 'mono-converted-do';
    const turn = document.createElement('button');
    turn.type = 'button';
    turn.className = 'tool-btn mono-icon-btn';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'tool-btn mono-icon-btn';
    let settle: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(settle);
      const n = pickedConverted.size;
      const what = n ? ` (${n})` : '';
      turn.replaceChildren(ph(PencilSimpleIcon, 16), document.createTextNode(`Turn into notes${what}`));
      del.replaceChildren(ph(TrashIcon, 16), document.createTextNode(`Delete${what}`));
      del.classList.remove('confirming');
      turn.disabled = del.disabled = !n || !!convertedBusy;
      allBox.checked = n === notes.length;
      allBox.indeterminate = n > 0 && n < notes.length;
      for (const box of [allBox, ...boxes]) box.disabled = !!convertedBusy;
    };
    turn.addEventListener('click', () => void settleConverted('turn'));
    del.addEventListener('click', () => {
      if (del.classList.contains('confirming')) return void settleConverted('delete');
      del.classList.add('confirming');
      del.lastChild!.textContent = `Tap again to delete ${pickedConverted.size}`;
      settle = setTimeout(refresh, 4000);
    });
    refresh();
    actions.append(turn, del);

    pane.append(about, status, all, list, actions);
  }

  async function settleConverted(how: 'turn' | 'delete') {
    const ids = [...pickedConverted];
    if (!ids.length || convertedBusy || me() !== mountOwner) return;
    const say = (text: string) => {
      convertedBusy = text;
      if (!destroyed && page.querySelector('.compose-drafts-pane')) paintDraftsPane();
    };
    try {
      say('Checking your relays…');
      // What relays hold under each one decides what may be written there.
      const read = await syncRecipeDrafts().catch(() => false);
      if (me() !== mountOwner) return;
      if (mountOwner && !read) {
        showToast('error', 'Could not read your relays, so nothing was changed. Try again.');
        return;
      }
      let done: number;
      if (how === 'turn') {
        done = turnIntoNotes(ids, mountOwner);
      } else {
        const progress = (n: number) => say(`Deleting ${Math.min(n + 1, ids.length)} of ${ids.length}…`);
        progress(0);
        done = await deleteConvertedNotes(ids, mountOwner, progress);
      }
      if (how === 'delete' && done < ids.length && me() === mountOwner) {
        showToast('error', `${done} of ${ids.length} deleted. Your signer or your relays did not take the next one.`);
      } else if (done) {
        const notes = done === 1 ? '1 note' : `${done} notes`;
        showToast('success', how === 'turn' ? `${notes} back in your drafts.` : `${notes} deleted.`);
      } else if (convertedNotes(mountOwner).some((n) => ids.includes(n.id))) {
        showToast('error', 'Could not change these drafts. Your browser may be out of space.');
      }
      if (mountOwner && me() === mountOwner) void syncDrafts();
    } finally {
      say('');
      if (!destroyed) paintDraftsCount();
    }
  }

  // The row asking "Delete this draft?", by key, and until when. Kept out
  // here because a sync landing between the two taps repaints the list,
  // and the second tap must still find the row asking.
  let armedDelete: { key: string; until: number } | null = null;

  function paintDraftsPane() {
    let pane = page.querySelector('.compose-drafts-pane') as HTMLElement | null;
    if (!pane) {
      pane = document.createElement('div');
      pane.className = 'compose-drafts-pane mono-drafts-pane';
      kindsEl.after(pane);
    }
    page.querySelector('.compose-sheet')?.classList.add('mono-drafts-open');
    const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.mono-drafts-filter');
    const focusedFilter = focused && pane.contains(focused) ? focused.dataset.filter : undefined;
    const focusedSave = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.mono-draft-save');
    const focusedRow = focusedSave && pane.contains(focusedSave) ? focusedSave.dataset.key : undefined;
    paintedStates = relayStates();
    pane.replaceChildren();

    const converted = convertedNotes(mountOwner);
    if (reviewingConverted && converted.length) {
      paintConverted(pane, converted);
      return;
    }
    reviewingConverted = false;

    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'tool-btn mono-icon-btn mono-drafts-new';
    newBtn.append(
      ph(PlusIcon, 16),
      document.createTextNode(
        currentTab === 'recipes'
          ? 'New recipe'
          : currentTab === 'reads'
            ? 'New article'
            : currentTab === 'polls'
              ? 'New poll'
              : 'New note'
      )
    );
    newBtn.addEventListener('click', () => {
      startNewDraft();
      closeDraftsPane();
    });
    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.className = 'tool-btn mono-icon-btn mono-drafts-sync';
    syncBtn.append(ph(RefreshIcon, 16), document.createTextNode('Sync now'));
    syncBtn.disabled = !mountOwner;
    syncBtn.title = mountOwner ? 'Send changed drafts to your relays and read theirs' : 'Sign in to sync drafts';
    syncBtn.addEventListener('click', async () => {
      if (tabDirty || draftTimer) {
        saveNow((currentTab === 'reads' || currentTab === 'recipes') && me() === mountOwner);
      }
      resumeDraftUploads();
      syncBtn.disabled = true;
      syncStatus.textContent = 'Syncing…';
      const [report] = await Promise.all([
        syncDrafts(true),
        syncRecipeDrafts().catch(() => {}),
        syncArticleDrafts().catch(() => {})
      ]);
      paintDraftsCount();
      if (page.querySelector('.compose-drafts-pane')) paintDraftsPane();
      // The list was drawn again meanwhile, and this line with it.
      const status = page.querySelector('.compose-drafts-pane .mono-drafts-status');
      if (status && (report.failed || !unopenedDrafts)) {
        status.textContent = report.failed
          ? 'Some drafts could not reach your relays.'
          : 'Up to date with your relays.';
      }
      syncBtn.disabled = false;
    });
    const back = backButton('Back to writing', () => {
      closeDraftsPane();
      editorApi.focus();
    });
    draftsHead(back, 'Saved drafts', syncBtn);
    const bar = document.createElement('div');
    bar.className = 'mono-drafts-bar';
    bar.append(newBtn);
    const syncStatus = document.createElement('p');
    syncStatus.className = 'mono-drafts-status';
    syncStatus.setAttribute('role', 'status');
    syncStatus.textContent = unopenedText(unopenedDrafts);
    pane.append(syncStatus);
    if (converted.length) pane.append(convertedNotice(converted.length));

    let notes = listDrafts(loadDrafts(mountOwner));
    let recipes = recipeDraftsForMe();
    let replies = replyDraftsForMe();
    let articles = articleDraftsForMe();
    if (!notes.length && !recipes.length && !replies.length && !articles.length) {
      const empty = document.createElement('p');
      empty.className = 'mono-drafts-empty';
      empty.textContent = 'No saved drafts yet. What you write is saved as you go.';
      const none = document.createElement('div');
      none.className = 'mono-drafts-none';
      none.append(empty, newBtn);
      pane.append(none);
      return;
    }

    bar.append(draftsFilterRow({
      notes: notes.length,
      recipes: recipes.length,
      reads: articles.length,
      replies: replies.length
    }));
    pane.append(bar);
    if (draftsFilter !== 'all') {
      if (draftsFilter !== 'notes') notes = [];
      if (draftsFilter !== 'recipes') recipes = [];
      if (draftsFilter !== 'reads') articles = [];
      if (draftsFilter !== 'replies') replies = [];
    }

    const list = document.createElement('div');
    list.className = 'mono-drafts-list';
    const addHeading = (text: string) => {
      const h = document.createElement('h3');
      h.className = 'mono-drafts-heading';
      h.textContent = text;
      list.appendChild(h);
    };
    let refocus: HTMLElement | null = null;
    const row = (
      label: string, snippet: string, at: number,
      state: 'synced' | 'stale' | 'pending' | 'sending' | 'device' | 'unknown',
      key: string, onOpen: () => void, onDelete: () => void, current: boolean, onRelays = false,
      save?: () => Promise<boolean>
    ) => {
      const item = document.createElement('div');
      item.className = 'mono-draft' + (current ? ' is-current' : '');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'mono-draft-open';
      const top = document.createElement('span');
      top.className = 'mono-draft-top';
      const kind = document.createElement('span');
      kind.className = 'mono-draft-kind';
      kind.textContent = current ? `${label} · writing now` : label;
      const meta = document.createElement('span');
      meta.className = 'mono-draft-meta';
      const cloud =
        // Clouds are drawn filled app-wide: the outline cloud's check is
        // too small to read at this size.
        state === 'synced'
          ? ph(CloudCheckIcon, 14, 'fill')
          : state === 'stale' || state === 'pending' || state === 'sending'
            ? ph(CloudArrowUpIcon, 14, 'fill')
            : ph(DeviceMobileIcon, 14);
      cloud.classList.add('mono-draft-cloud', `is-${state}`);
      cloud.title =
        state === 'synced'
          ? 'On your relays'
          : state === 'stale'
            ? 'Changed since you saved it to your relays'
            : state === 'pending'
              ? 'Goes to your relays when the composer closes'
              : state === 'sending'
                ? 'On its way to your relays'
                : state === 'unknown'
                  ? 'In this browser; not found on your relays yet'
                  : 'In this browser only';
      cloud.setAttribute('aria-label', cloud.title);
      meta.append(document.createTextNode(relTime(at)), cloud);
      top.append(kind, meta);
      const snip = document.createElement('span');
      snip.className = 'mono-draft-snip';
      snip.textContent = snippet.trim() || 'Pictures only';
      open.append(top, snip);
      const del = iconButton(TrashIcon, onRelays ? 'Delete from your relays' : 'Delete this draft');
      del.classList.add('mono-draft-del');
      // Two taps to delete, as Sidecar's list asks: the first turns the row
      // into the question, the second (on the trash or the row) deletes, and
      // it settles back on its own after a few seconds. One tap used to
      // delete outright, relay copy and all, a slip away from opening it.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        clearTimeout(timer);
        if (armedDelete?.key === key) armedDelete = null;
        item.classList.remove('confirming');
        kind.textContent = current ? `${label} · writing now` : label;
        meta.hidden = false;
        snip.textContent = snippet.trim() || 'Pictures only';
      };
      const ask = (ms: number) => {
        item.classList.add('confirming');
        kind.textContent = onRelays ? 'Delete it from your relays?' : 'Delete this draft?';
        meta.hidden = true;
        snip.textContent = 'Tap again to delete';
        timer = setTimeout(settle, ms);
      };
      const confirming = () => item.classList.contains('confirming');
      const remove = () => {
        clearTimeout(timer);
        armedDelete = null;
        onDelete();
      };
      del.addEventListener('click', () => {
        if (confirming()) return remove();
        armedDelete = { key, until: Date.now() + 4000 };
        ask(4000);
      });
      open.addEventListener('click', () => (confirming() ? remove() : onOpen()));
      if (armedDelete?.key === key && armedDelete.until > Date.now()) ask(armedDelete.until - Date.now());
      item.append(open);
      if (save) {
        const busy = savingRows.has(key);
        const up = iconButton(CloudArrowUpIcon, busy ? 'Saving to your relays…' : 'Save to relays');
        up.classList.add('mono-draft-save');
        up.dataset.key = key;
        up.setAttribute('aria-disabled', String(busy));
        const more = document.createElement('span');
        more.className = 'mono-draft-save-more';
        more.textContent = ' to relays';
        const text = document.createElement('span');
        text.append(busy ? 'Saving…' : 'Save', ...(busy ? [] : [more]));
        up.append(text);
        up.addEventListener('click', () => void saveRowToRelays(key, save));
        item.append(up);
        if (focusedRow === key) refocus = up;
      } else if (focusedRow === key) refocus = open;
      item.append(del);
      list.appendChild(item);
    };

    const signedIn = !!me();
    const browserNotes = notes.filter((d) => !signedIn || !d.relay);
    const relayNotes = signedIn ? notes.filter((d) => !!d.relay) : [];

    const addNoteRow = (d: ComposerDraft) => {
      const state = signedIn ? noteRelayState(d) : 'device';
      row(
        d.kind === 'poll' ? 'Poll' : 'Note',
        d.text || (d.poll ? d.poll.options.filter(Boolean).join(' / ') : ''),
        d.updatedAt,
        state,
        d.id,
        () => {
          openDraft(d);
          closeDraftsPane();
        },
        () => {
          void SidecarCore.discardStaged(d.media);
          const r = removeDraft(loadDrafts(mountOwner), loadBlanks(mountOwner), d.id);
          storeDrafts(r.all, r.blanks, mountOwner);
          if (parked.notes === d.id) parked.notes = null;
          if (parked.polls === d.id) parked.polls = null;
          if (activeId === d.id) {
            loadEditor(null);
            if (currentTab === 'polls') setPane('polls'); // a fresh poll, raised
          }
          paintDraftsCount();
          paintDraftsPane();
          if (mountOwner && me() === mountOwner) void syncDrafts(); // the relay copy goes now, not at close
        },
        d.id === activeId,
        signedIn && !!d.relay,
        signedIn && needsPush(d)
          ? () => draftSync.save(d.id).then((report) => afterSync(report).saved)
          : undefined
      );
    };

    const recipeOnRelays = (r: RecipeDraft) =>
      signedIn && ['synced', 'stale'].includes(draftRelayState(r.id));
    const addRecipeRow = (r: RecipeDraft) => {
      const state = signedIn ? draftRelayState(r.id) : 'device';
      const snippet =
        r.title.trim() ||
        r.summary.trim() ||
        r.ingredients[0] ||
        'Untitled recipe';
      row(
        'Recipe',
        snippet,
        r.updatedAt,
        state,
        `recipe:${r.id}`,
        () => {
          if (currentTab === 'recipes' && recipeForm.draftId !== r.id && recipeHasContent()) {
            saveRecipeNow(false);
          }
          loadRecipeState(recipeStateFromDraft(r, me()));
          tabDirty = false;
          setPane('recipes');
          closeDraftsPane();
        },
        () => {
          // Its draft going away is how a queued recipe says it was published.
          if (recipeQueued?.draftId === r.id) recipeQueued = null;
          deleteRecipeDraft(r.id);
          if (recipeForm.draftId === r.id) {
            loadRecipeState(createEmptyRecipeState());
            if (currentTab === 'recipes') setPane('recipes');
          }
          paintDraftsCount();
          if (page.querySelector('.compose-drafts-pane')) paintDraftsPane();
        },
        currentTab === 'recipes' && recipeForm.draftId === r.id,
        recipeOnRelays(r),
        signedIn && canSaveDraftToRelays(r.id) ? () => saveRecipeToRelays(r.id) : undefined
      );
    };

    const articleState = (a: ArticleDraft) => (signedIn ? articleRelayState(a) : 'device');
    const articleOnRelays = (a: ArticleDraft) => ['synced', 'stale'].includes(articleState(a));

    const addArticleRow = (a: ArticleDraft) => {
      const wc = getWordCount(a.content || '');
      const snippet =
        a.title.trim() ||
        a.subtitle.trim() ||
        (a.content || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) ||
        'Untitled article';
      const label = wc > 0 ? `Read · ${wc}w` : 'Read';
      const state = articleState(a);
      row(
        label,
        snippet,
        a.updatedAt,
        state,
        `article:${a.id}`,
        () => {
          if (currentTab === 'reads' && articleForm.id !== a.id && articleHasContent()) {
            saveArticleNow(false);
          }
          articleCurrentDraftId.set(a.id);
          loadArticleDraftIntoForm(a);
          tabDirty = false;
          setPane('reads');
          closeDraftsPane();
        },
        () => {
          // Nor is it saved again by an edit still waiting.
          if (currentTab === 'reads' && articleForm.id === a.id) {
            tabDirty = false;
            if (draftTimer) clearTimeout(draftTimer);
            draftTimer = null;
          }
          // Gone from here at once; its relay copy can wait on a signer for a while,
          // and writing in the form meanwhile must not be writing in it.
          void deleteArticleDraft(a.id).catch(() => {});
          if (articleForm.id === a.id) {
            loadArticleDraftIntoForm(createNewArticleDraft());
            if (currentTab === 'reads') setPane('reads');
          }
          paintDraftsCount();
          paintDraftsPane();
        },
        currentTab === 'reads' && articleForm.id === a.id,
        state === 'synced' || state === 'stale',
        signedIn && state !== 'synced'
          ? async () => {
              // Sent now, it isn't sent once more as the composer closes.
              const unsent = unsentArticles.delete(a.id);
              const saved = await saveArticleToRelays(a.id);
              if (!saved && unsent) unsentArticles.add(a.id);
              if (saved && articleForm.id === a.id) articleForm.localOnly = undefined;
              return saved;
            }
          : undefined
      );
    };

    const browserRecipes = recipes.filter((r) => !recipeOnRelays(r));
    const relayRecipes = recipes.filter(recipeOnRelays);
    const browserArticles = articles.filter((a) => !articleOnRelays(a));
    const relayArticles = articles.filter(articleOnRelays);

    if (browserNotes.length || browserRecipes.length || browserArticles.length || replies.length) {
      addHeading('In this browser');
      for (const d of browserNotes) addNoteRow(d);
      for (const r of browserRecipes) addRecipeRow(r);
      for (const a of browserArticles) addArticleRow(a);
      for (const r of replies) {
        row(
          'Reply',
          r.preview || r.text || '',
          r.savedAt,
          'device',
          `reply:${r.targetId}`,
          () => {
            if (isReplyMode && r.targetId === replyDraftKey) {
              closeDraftsPane();
              return;
            }
            replyDraftResumeTarget.set(r.targetId);
            closeDraftsPane();
            opts.onClose?.();
            void goto(eventIdPath(r.targetId));
          },
          () => {
            void SidecarCore.discardStaged(fromReplyMediaAttachments(r.media));
            deleteReplyDraft(r.targetId);
            paintDraftsCount();
            paintDraftsPane();
          },
          isReplyMode && r.targetId === replyDraftKey
        );
      }
    }
    if (relayNotes.length || relayRecipes.length || relayArticles.length) {
      addHeading('On your relays');
      for (const d of relayNotes) addNoteRow(d);
      for (const r of relayRecipes) addRecipeRow(r);
      for (const a of relayArticles) addArticleRow(a);
    }
    if (!list.childElementCount) {
      const none = document.createElement('p');
      none.className = 'mono-drafts-empty';
      none.textContent =
        draftsFilter === 'recipes'
          ? 'No recipe drafts.'
          : draftsFilter === 'reads'
            ? 'No article drafts.'
            : 'No note or poll drafts.';
      list.append(none);
    }
    pane.append(list);
    (refocus as HTMLElement | null)?.focus();
    if (focusedFilter) {
      pane.querySelector<HTMLElement>(`.mono-drafts-filter[data-filter="${focusedFilter}"]`)?.focus();
    }
  }

  function backButton(label: string, go: () => void) {
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'tool-btn mono-icon-btn mono-drafts-back';
    back.append(ph(ArrowLeftIcon, 20));
    back.title = label;
    back.setAttribute('aria-label', label);
    back.addEventListener('click', go);
    return back;
  }

  /** The list's header, in the composer's own top row while the list is open. */
  function draftsHead(back: HTMLElement, name: string, ...actions: HTMLElement[]) {
    const row = page.querySelector<HTMLElement>('.compose-head')!;
    const old = row.querySelector('.mono-drafts-head');
    const hadBack = !!old?.querySelector('.mono-drafts-back')?.matches(':focus');
    const head = document.createElement('div');
    head.className = 'mono-drafts-head';
    const title = document.createElement('h2');
    title.className = 'mono-drafts-title';
    title.textContent = name;
    head.append(back, title, ...actions);
    if (old) old.replaceWith(head);
    else row.prepend(head);
    if (hadBack) back.focus();
  }

  /** The note and poll draft from before drafts had ids, and unscoped recipe
   *  or article drafts from earlier builds, moved into this account's bucket
   *  only when the browser recorded this account as their author. */
  function migrateLegacyDraft() {
    if (!isOldDraftsOwner(mountOwner)) return;
    const legacyRecipe = readLocal<typeof recipeForm>(MONO_RECIPE_DRAFT_BASE);
    if (legacyRecipe) {
      if (!readLocal(RECIPE_DRAFT_KEY)) writeLocal(RECIPE_DRAFT_KEY, legacyRecipe);
      try {
        localStorage.removeItem(MONO_RECIPE_DRAFT_BASE);
      } catch (_) {}
    }
    const legacyArticle = readLocal<typeof articleForm>(MONO_ARTICLE_DRAFT_BASE);
    if (legacyArticle) {
      if (!readLocal(ARTICLE_DRAFT_KEY)) writeLocal(ARTICLE_DRAFT_KEY, legacyArticle);
      try {
        localStorage.removeItem(MONO_ARTICLE_DRAFT_BASE);
      } catch (_) {}
    }
    const old = readLocal<{ text?: string; media?: DraftMedia[]; poll?: PollDraft; recipe?: unknown; article?: unknown }>(
      LEGACY_DRAFT_KEY
    );
    if (!old) return;
    if (old.recipe) writeLocal(RECIPE_DRAFT_KEY, old.recipe);
    else if (old.article) writeLocal(ARTICLE_DRAFT_KEY, old.article);
    else {
      const r = writeDraft(
        loadDrafts(mountOwner),
        loadBlanks(mountOwner),
        null,
        {
          kind: old.poll ? 'poll' : 'note',
          text: old.text || '',
          media: old.media || [],
          poll: old.poll || null
        },
        old.at || Date.now()
      );
      storeDrafts(r.all, r.blanks, mountOwner);
    }
    try {
      localStorage.removeItem(LEGACY_DRAFT_KEY);
      localStorage.removeItem(MONO_DRAFTS_LIST_KEY);
    } catch (_) {}
  }

  /** On open: the most recent note or poll draft back in the editor, and
   *  the recipe and article drafts back in their forms. */
  function restoreSavedDraft() {
    if (isReplyMode) {
      editorTab = 'notes';
      activeId = null;
      session = { id: null };
      if (replyDraftKey && me() && !get(replyPublishingStore).has(replyDraftKey)) {
        const rec = getReplyDraft(replyDraftKey, me());
        if (rec) {
          applySend(rec.send);
          replyRevision = rec.savedAt;
          const content = replyDraftContent(rec);
          editorApi.setText(content.text);
          media.push(...content.media);
          for (const m of media) if (m) dockSeen.add(m);
        } else if (opts.initialSend) applySend(opts.initialSend);
      }
      renderThumbs();
      refreshPostState();
      return;
    }
    migrateLegacyDraft();
    initializeRecipeDraftStore();
    // One-time migration from prototype RECIPE_DRAFT_KEY into $lib/draftStore.
    const legacyRecipe = readLocal<{
      name?: string;
      cover?: string;
      summary?: string;
      prep?: string;
      cook?: string;
      servings?: string;
      ingredients?: string[];
      directions?: string[];
      notes?: string;
      categories?: string[];
      source?: string;
    }>(RECIPE_DRAFT_KEY);
    if (
      legacyRecipe &&
      (legacyRecipe.name ||
        legacyRecipe.cover ||
        legacyRecipe.summary ||
        legacyRecipe.ingredients?.length ||
        legacyRecipe.directions?.length)
    ) {
      if (get(draftOwner) === mountOwner) {
        saveRecipeDraft(
          {
            title: legacyRecipe.name || '',
            images: legacyRecipe.cover ? [legacyRecipe.cover] : [],
            imageAlts: {},
            tags: (legacyRecipe.categories || [])
              .map((t) => normalizeRecipeTag(t))
              .filter((t): t is { title: string; emoji?: string } => !!t),
            summary: legacyRecipe.summary || '',
            chefsnotes: legacyRecipe.notes || '',
            preptime: legacyRecipe.prep || '',
            cooktime: legacyRecipe.cook || '',
            servings: legacyRecipe.servings || '',
            ingredients: Array.isArray(legacyRecipe.ingredients) ? legacyRecipe.ingredients : [],
            directions: Array.isArray(legacyRecipe.directions) ? legacyRecipe.directions : [],
            additionalMarkdown: '',
            sourceUrl: legacyRecipe.source || undefined
          },
          undefined,
          false
        );
        writeLocal(RECIPE_DRAFT_KEY, null);
      }
    }
    if (opts.initialRecipeState) {
      loadRecipeState(opts.initialRecipeState);
    } else if (opts.initialRecipeDraftId === '__new__') {
      loadRecipeState(createEmptyRecipeState());
    } else if (opts.initialRecipeDraftId) {
      loadRecipeDraftById(opts.initialRecipeDraftId);
    } else {
      const latestRecipe = recipeDraftsForMe()[0];
      if (latestRecipe) loadRecipeState(recipeStateFromDraft(latestRecipe, me()));
      else loadRecipeState(createEmptyRecipeState());
    }
    // Hydrate existing article drafts before any legacy migration so we never
    // overwrite persisted drafts.
    loadArticleDrafts();
    // One-time migration from prototype ARTICLE_DRAFT_KEY into articleDraftStore.
    const legacyArticle = readLocal<{ title?: string; cover?: string; summary?: string; topics?: string[]; body?: string; at?: number }>(ARTICLE_DRAFT_KEY);
    if (
      get(draftOwner) === mountOwner &&
      legacyArticle &&
      (legacyArticle.title || legacyArticle.cover || legacyArticle.body || legacyArticle.summary)
    ) {
      const migrated = createEmptyArticleDraft();
      migrated.title = legacyArticle.title || '';
      migrated.coverImage = legacyArticle.cover || '';
      migrated.subtitle = legacyArticle.summary || '';
      migrated.tags = Array.isArray(legacyArticle.topics) ? legacyArticle.topics : [];
      migrated.content = legacyArticle.body || '';
      migrated.updatedAt = legacyArticle.at || Date.now();
      saveArticleDraft(migrated, false);
      writeLocal(ARTICLE_DRAFT_KEY, null);
    }
    const activeArticle = get(articleCurrentDraft);
    if (activeArticle) {
      loadArticleDraftIntoForm(activeArticle);
    } else {
      const fresh = createNewArticleDraft();
      loadArticleDraftIntoForm(fresh);
    }
    // One-time non-destructive migration of legacy PostComposer NOTE_DRAFT into
    // composerDrafts. Never delete unparseable, unrecognized, or rescheduling payloads.
    if (!opts.initialRestore) {
      const rawLegacyNote = readNoteDraft(mountOwner);
      if (rawLegacyNote) {
        const migrated = parseLegacyNoteDraft(rawLegacyNote);
        if (migrated) {
          const r = writeDraft(
            loadDrafts(mountOwner),
            loadBlanks(mountOwner),
            null,
            migrated.fields,
            migrated.updatedAt
          );
          if (storeDrafts(r.all, r.blanks, mountOwner)) {
            try {
              localStorage.removeItem(draftKey(NOTE_DRAFT, mountOwner));
            } catch (_) {}
          }
        }
      }
    }
    // Load an explicitly requested Note/Poll draft (e.g. from /drafts), or
    // otherwise the tab's own most recent draft: Post opens the latest note,
    // never a poll left on Polls.
    const requestedDraft = opts.initialComposerDraftId
      ? loadDrafts(mountOwner)[opts.initialComposerDraftId] || null
      : null;
    if (requestedDraft) {
      editorTab = requestedDraft.kind === 'poll' ? 'polls' : 'notes';
      currentTab = editorTab;
      activeId = requestedDraft.id;
      session = { id: activeId };
      activeLoadedRelayAt = requestedDraft.relay?.at ?? 0;
      activeLoadedSum = wordsSum(requestedDraft);
      applySend(requestedDraft.send);
      editorApi.setText(requestedDraft.text);
      if (requestedDraft.kind === 'note') media.push(...requestedDraft.media.map((m) => ({ ...m })));
      pollDraft = editorPoll(requestedDraft.poll);
      replacesUnsent = requestedDraft.replacesUnsent || null;
    } else {
      editorTab = currentTab === 'polls' ? 'polls' : 'notes';
      const latest =
        opts.initialQuote || opts.initialText ? draftForHandoff() : latestOfKind(kindOfTab(editorTab));
      activeId = latest ? latest.id : null;
      session = { id: activeId };
      activeLoadedRelayAt = latest?.relay?.at ?? 0;
      activeLoadedSum = latest ? wordsSum(latest) : '';
      blankSinceOpen = !latest;
      if (latest) {
        applySend(latest.send);
        editorApi.setText(latest.text);
        if (latest.kind === 'note') media.push(...latest.media.map((m) => ({ ...m })));
        pollDraft = editorPoll(latest.poll);
        replacesUnsent = latest.replacesUnsent || null;
      } else if (opts.initialSend) applySend(opts.initialSend);
    }
    renderThumbs();
    refreshPostState();
  }

  // ── media strip ───────────────────────────────────────────────
  // Sidecar's strip (compose.js renderThumbs), on this app's icons: each
  // thumb wears the ALT chip (top left), the Memeify pill (bottom left on
  // staged pictures), the remove disc (top right) and, with more than one
  // picture, steppers and drag to reorder. The order on the strip is the
  // order the URLs are appended to the note.
  let altRow: (HTMLElement & { flushPending?: () => void }) | null = null;
  let altIndex = -1; // the slot the open row edits, so its own chip shuts it

  /** Pictures that now have a link: written into the draft they are in, wherever it is. */
  function landUploaded(from: EditorSession, updates: UploadedMediaPatch[]) {
    if (!updates.length || closedByPost) return;
    patchEditorDraft(from, (draft) => {
      const { all, changed } = patchUploadedMediaInDraft({ it: { media: draft.media } as ComposerDraft }, 'it', updates);
      if (changed) draft.media.splice(0, draft.media.length, ...all.it.media);
    });
  }

  async function uploadPictureNow(m: DraftMedia) {
    if (destroyed) return;
    const from = startUploadHere();
    const stagedLocalId = m.localId || '';
    errEl.textContent = '';
    const uploadEnded = uploadStarted(from);
    try {
      await composer.uploadStagedNow(m, mountOwner || me());
      if (m.url) delete m.sourceUrl;
    } catch (e) {
      if (!destroyed && session === from) errEl.replaceChildren(...SidecarCore.uploadErrorParts(e));
      showToast('error', (e as Error)?.message || 'Could not upload the picture.');
      throw e;
    } finally {
      if (stagedLocalId && m.url) {
        landUploaded(from, [{ localId: stagedLocalId, media: m }]);
        // At once: the picture itself is no longer kept in this browser.
        const here = session === from && currentTab === editorTab;
        if (here && !destroyed && !closedByPost && (!mountOwner || me() === mountOwner)) saveNow();
      }
      uploadEnded();
    }
    if (destroyed) return;
    paintCount();
    renderThumbs();
    refreshPostState();
  }

  // Remote URL slots currently downloading bytes before opening Memeify.
  const fetchingRemoteMeme = new Set<DraftMedia>();

  async function openMemeifyFor(i: number) {
    const m = media[i];
    if (!m || !SidecarMemeify) return;
    const staged = SidecarCore.isMemeableSlot(m);
    const remote = !staged && isRemoteMemeableSlot(m);
    if (!staged && !remote) return;
    if (staged && SidecarCore.isStagedUploading(m.localId)) return;
    if (remote && fetchingRemoteMeme.has(m)) return;
    closeAltEditor();

    let openData: Record<string, unknown>;
    let fetchedRemote: Awaited<ReturnType<typeof fetchRemoteImageForMemeify>> | null = null;
    if (staged) {
      const data = await SidecarCore.readStagedMeme(m);
      if (!data) {
        showToast('error', 'This picture is no longer saved in this browser. Remove it, or add it again.');
        renderThumbs();
        return;
      }
      openData = data;
    } else {
      fetchingRemoteMeme.add(m);
      renderThumbs();
      try {
        fetchedRemote = await fetchRemoteImageForMemeify(m.url!);
      } catch (e) {
        showToast('error', (e as Error)?.message || 'Could not load this image for editing.');
        return;
      } finally {
        fetchingRemoteMeme.delete(m);
        renderThumbs();
      }
      // Guard against the slot being removed or swapped while downloading.
      if (media.indexOf(m) < 0) return;
      openData = {
        blob: fetchedRemote.blob,
        mime: fetchedRemote.mime,
        name: fetchedRemote.name,
        meme: null
      };
    }

    // Memeify appends div.modal-overlay.meme-overlay directly to document.body.
    // Stamp data-theme="zapcooking" before first paint so zapcooking-theme.css
    // tokens apply inside @scope (.mono-root, .meme-overlay), and suspend the
    // parent modal's Escape/Tab trap only once Memeify's dialog is mounted.
    let suspended = false;
    const stampOverlay = (node: Node) => {
      if (node instanceof HTMLElement && node.classList.contains('meme-overlay')) {
        node.setAttribute('data-theme', 'zapcooking');
        if (!suspended) {
          suspended = true;
          opts.onModalSuspend?.(true);
        }
      }
    };
    const observer = new MutationObserver((mutations) => {
      for (const mut of mutations) mut.addedNodes.forEach(stampOverlay);
    });
    observer.observe(document.body, { childList: true });
    try {
      await SidecarMemeify.open({
        ...openData,
        onApply: async (rendered: unknown) => {
          if (staged) {
            await SidecarCore.saveStagedMeme(m, rendered);
          } else if (fetchedRemote) {
            // Lazy rehost: prepare locally and hand to SidecarCore.stageRemoteMeme
            // so IndexedDB stores the original+edit, or if IndexedDB is unavailable,
            // only the rendered meme is uploaded (never the unedited original).
            if (media.indexOf(m) < 0) return;
            const prepared = await composer.prepareMedia(fetchedRemote.file, { downscale: true });
            const nextSlot = await SidecarCore.stageRemoteMeme(m, prepared, rendered, mountOwner);
            const liveIdx = media.indexOf(m);
            if (liveIdx < 0) {
              if (SidecarCore.isStagedSlot(nextSlot)) await SidecarCore.discardStaged([nextSlot]);
              return;
            }
            media[liveIdx] = nextSlot;
          }
          draftSaveSoon();
          paintCount();
          renderThumbs();
          refreshPostState();
        },
        onReset: async () => {
          if (!staged) return;
          if (m.sourceUrl) {
            // Reverting a rehosted remote image returns it to its original URL
            // and frees the local IndexedDB blob so nothing is needlessly re-uploaded.
            const idx = media.indexOf(m);
            await SidecarCore.discardStaged([m]);
            if (idx >= 0) {
              media[idx] = {
                url: m.sourceUrl,
                isVideo: false,
                ...(m.alt ? { alt: m.alt } : {})
              };
            }
          } else {
            await SidecarCore.clearStagedMeme(m);
          }
          draftSaveSoon();
          paintCount();
          renderThumbs();
          refreshPostState();
        }
      });
    } catch (e) {
      showToast('error', (e as Error)?.message || 'Could not decode the image.');
    } finally {
      observer.disconnect();
      if (suspended) opts.onModalSuspend?.(false);
    }
  }

  /** Open Memeify for a hosted image URL (used by Recipe gallery photos) and
   *  rehost the rendered image when the user applies edits. */
  async function openMemeifyForUrl(url: string, onReplaced: (newUrl: string) => void) {
    if (!url || !SidecarMemeify) return;
    const pubkey = me();
    if (!pubkey) {
      showToast('error', 'Sign in to edit images with Memeify.');
      return;
    }
    let fetchedRemote: Awaited<ReturnType<typeof fetchRemoteImageForMemeify>>;
    try {
      fetchedRemote = await fetchRemoteImageForMemeify(url);
    } catch (e) {
      showToast('error', (e as Error)?.message || 'Could not load this image for editing.');
      return;
    }

    const stampOverlay = (node: Node) => {
      if (node instanceof HTMLElement && node.classList.contains('meme-overlay')) {
        node.setAttribute('data-theme', 'zapcooking');
      }
    };
    const observer = new MutationObserver((mutations) => {
      for (const mut of mutations) mut.addedNodes.forEach(stampOverlay);
    });
    observer.observe(document.body, { childList: true });
    opts.onModalSuspend?.(true);
    try {
      await SidecarMemeify.open({
        blob: fetchedRemote.blob,
        mime: fetchedRemote.mime,
        name: fetchedRemote.name,
        meme: null,
        onApply: async (rendered: unknown) => {
          const r = rendered as { blob: Blob; mime?: string; name?: string };
          const renderedMime = r.mime || r.blob.type || fetchedRemote.mime;
          const renderedFile = new File([r.blob], r.name || fetchedRemote.name, {
            type: renderedMime
          });
          uploadsInFlight++;
          refreshPostState();
          try {
            const info: Record<string, unknown> = {};
            const uploadedUrl = await composer.uploadMedia(renderedFile, pubkey, { info });
            onReplaced(uploadedUrl);
          } finally {
            uploadsInFlight = Math.max(0, uploadsInFlight - 1);
            refreshPostState();
          }
        }
      });
    } catch (e) {
      showToast('error', (e as Error)?.message || 'Could not decode the image.');
    } finally {
      observer.disconnect();
      opts.onModalSuspend?.(false);
    }
  }

  function decorateRemoteMemeRows(container: HTMLElement | null) {
    if (!container || !SidecarMemeify) return;
    const rows = container.querySelectorAll<HTMLElement>('.compose-media-row:not(.is-staged)');
    for (const rowEl of rows) {
      const urlText = rowEl.querySelector('.compose-media-url')?.textContent || '';
      const slot = media.find((x) => x && x.url === urlText && isRemoteMemeableSlot(x));
      if (!slot) continue;
      const busy = fetchingRemoteMeme.has(slot);
      let btn = rowEl.querySelector<HTMLButtonElement>('.compose-media-meme');
      if (!btn) {
        const copyBtn = rowEl.querySelector('.compose-media-copy');
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'compose-media-meme';
        btn.title = 'Memeify';
        btn.setAttribute('aria-label', 'Memeify');
        btn.append(SidecarCore.icon('type'));
        btn.addEventListener('click', () => {
          if (btn!.disabled) return;
          const idx = media.findIndex((x) => x && x.url === urlText && isRemoteMemeableSlot(x));
          if (idx >= 0) void openMemeifyFor(idx);
        });
        if (copyBtn) copyBtn.before(btn);
        else rowEl.append(btn);
      }
      btn.classList.toggle('is-loading', busy);
      btn.disabled = busy;
      if (busy) btn.setAttribute('aria-busy', 'true');
      else btn.removeAttribute('aria-busy');
    }
  }

  const mediaDrawer = SidecarCore.buildMediaDrawer(() => media, {
    getText: () => editorApi.getText(),
    onUploadNow: uploadPictureNow,
    onMemeify: (slot) => {
      const idx = media.indexOf(slot);
      if (idx >= 0) void openMemeifyFor(idx);
    },
    onMoveQuote: () => {
      const { head, quotes } = SidecarCore.takeTrailingQuote(editorApi.getText(), media);
      if (!quotes.length) return;
      editorApi.setText(head);
      editorApi.sync();
      media.push(...quotes);
      draftSaveSoon();
      paintCount();
      renderThumbs();
      refreshPostState();
    }
  });
  const syncMediaDrawer = () => {
    mediaDrawer.sync();
    decorateRemoteMemeRows(mediaDrawer.drawer);
  };
  thumbsEl.after(mediaDrawer.wrap);

  function closeAltEditor(flush = true) {
    if (altRow) {
      // The tail of the description rides along, unless the slot is gone
      // or moved: flushing into a spliced array would write one image's
      // words onto another.
      if (flush && altRow.flushPending) altRow.flushPending();
      altRow.remove();
      altRow = null;
    }
    altIndex = -1;
  }

  function openAltEditor(i: number) {
    const m = media[i];
    if (!m || (!m.url && !SidecarCore.isStagedSlot(m))) return;
    if (altRow && altIndex === i) {
      closeAltEditor();
      return;
    }
    closeAltEditor();
    altIndex = i;
    const saveAltInto = (slot: number, value: string) => {
      const cur = media[slot];
      if (!cur) return;
      // Normalized here and again at publish (imetaTagsForMedia), since a
      // draft can publish without this row ever being opened.
      const cleaned = SidecarCore.capAltText(SidecarCore.normalizeAltBreaks(value));
      if (cleaned) cur.alt = cleaned;
      else delete cur.alt;
      draftSaveSoon();
      renderThumbs();
    };
    altRow = SidecarCore.buildAltEditorRow({
      url: m.url,
      localId: m.localId,
      isVideo: !!m.isVideo,
      alt: m.alt,
      count: 1, // the row edits one picture: "Save description"
      onChange: (value) => saveAltInto(i, value),
      onSave: (value) => {
        closeAltEditor();
        saveAltInto(i, value);
      }
    });
    if (!m.isVideo) {
      const textarea = altRow.querySelector<HTMLTextAreaElement>('textarea');
      const aiRow = document.createElement('div');
      aiRow.className = 'mono-alt-ai-row';
      const aiBtn = document.createElement('button');
      aiBtn.type = 'button';
      aiBtn.className = 'mono-alt-ai-btn';
      aiBtn.setAttribute('data-mono', 'alt-ai-btn');
      const setBtnLabel = (label: string) => {
        aiBtn.replaceChildren(ph(SparkleIcon, 14, 'fill'), document.createTextNode(label));
      };
      setBtnLabel('Describe with Cook+ AI');
      const aiErr = document.createElement('p');
      aiErr.className = 'mono-alt-ai-err';
      aiErr.hidden = true;
      aiBtn.addEventListener('click', async () => {
        if (aiBtn.disabled) return;
        aiErr.hidden = true;
        aiErr.textContent = '';
        aiBtn.disabled = true;
        setBtnLabel('Describing…');
        try {
          let src: { url?: string; blob?: Blob; mime?: string; name?: string } = { url: m.url };
          if (SidecarCore.isStagedSlot(m)) {
            const staged = (await SidecarCore.readStagedMeme(m)) as {
              blob?: Blob;
              mime?: string;
              name?: string;
            } | null;
            if (staged?.blob) {
              src = { blob: staged.blob, mime: staged.mime, name: staged.name };
            }
          }
          const res = await generateAiAltText(src);
          if (!altRow || !altRow.isConnected) return;
          if (res.ok) {
            if (textarea) {
              textarea.value = res.text;
              textarea.dispatchEvent(new Event('input', { bubbles: true }));
              textarea.focus();
            } else {
              saveAltInto(i, res.text);
            }
          } else {
            aiErr.textContent = res.error;
            aiErr.hidden = false;
          }
        } finally {
          if (aiBtn.isConnected) {
            aiBtn.disabled = false;
            setBtnLabel('Describe with Cook+ AI');
          }
        }
      });
      aiRow.append(aiBtn, aiErr);
      if (textarea) textarea.before(aiRow);
      else altRow.appendChild(aiRow);
    }
    mediaDrawer.wrap.after(altRow);
    (altRow.querySelector('textarea') as HTMLTextAreaElement | null)?.focus();
  }

  /** The strip's own little buttons, on phosphor glyphs. */
  function thumbButton(cls: string, title: string, Icon: ComponentType, onclick: () => void) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.append(ph(Icon, 13));
    b.addEventListener('click', onclick);
    return b;
  }

  function reorder(next: DraftMedia[]) {
    closeAltEditor(); // flush first: the row's slot is about to change places
    SidecarCore.replaceMedia(media, next);
    draftSaveSoon();
    renderThumbs();
  }

  function renderThumbs() {
    // A slot the open row was editing may be gone (a draft swapped in, a
    // post sent): close it without writing anywhere.
    if (altIndex >= 0 && !media[altIndex]?.url && !SidecarCore.isStagedSlot(media[altIndex])) {
      closeAltEditor(false);
    }
    thumbsEl.innerHTML = '';
    const pics = SidecarCore.pictureCount(media);
    let dragFrom = -1;
    // A PASTED QUOTE IS A BLOCK IN THE STRIP, shown as the note it quotes,
    // in the strip's order: it posts where it sits, above or below the
    // pictures. Beside one, the pictures are a block too, with a label and
    // an arrow of their own (Sidecar's strip, from the same builders).
    const qi = media.findIndex((m) => m && m.quote);
    const firstPicture = media.findIndex((m) => m && !m.quote);
    const lastPicture = media.findLastIndex((m) => m && !m.quote);
    const moveQuote = (at: number, dir: number) => {
      closeAltEditor(); // flush first: the row's slot is about to change places
      reorder(SidecarCore.moveQuoteEntry(media, at, dir));
    };
    const picturesGroup =
      qi >= 0 && pics > 0
        ? SidecarCore.buildAttachmentsLabel(pics, {
            items: media.filter((x) => x && !x.quote),
            onUploadNow: uploadPictureNow,
            onMemeify: (slot) => {
              const idx = media.indexOf(slot);
              if (idx >= 0) void openMemeifyFor(idx);
            },
            canUp: qi === 0,
            canDown: qi > 0,
            onUp: () => moveQuote(qi, 1),
            onDown: () => moveQuote(qi, -1)
          })
        : null;
    media.forEach((m, i) => {
      const ref = m && m.quote;
      if (ref) {
        thumbsEl.append(
          composer.buildQuoteBlock(ref, {
            canUp: i > 0,
            canDown: i < media.length - 1,
            onUp: () => moveQuote(i, -1),
            onDown: () => moveQuote(i, 1),
            ...(opts.onSwitch && !isReplyMode
              ? { post: quotedEvent(ref), onReply: (post: SwitchablePost) => void switchToReply(ref, post) }
              : {}),
            onRemove: () => {
              media.splice(i, 1);
              closeAltEditor(false);
              draftSaveSoon();
              renderThumbs();
              refreshPostState();
              paintCount();
            }
          })
        );
        return;
      }
      if (!m || (!m.url && !SidecarCore.isStagedSlot(m))) return;
      if (picturesGroup && i === firstPicture) thumbsEl.append(picturesGroup.label);
      const cell = document.createElement('div');
      cell.className = 'compose-thumb';
      const shown = document.createElement(m.isVideo ? 'video' : 'img') as HTMLImageElement | HTMLVideoElement;
      if (m.isVideo) {
        (shown as HTMLVideoElement).preload = 'metadata';
        (shown as HTMLVideoElement).muted = true;
      } else {
        // Media hosts that check the referrer answer some origins with 403.
        (shown as HTMLImageElement).referrerPolicy = 'no-referrer';
        (shown as HTMLImageElement).alt = m.alt || '';
      }
      if (!SidecarCore.fillStagedThumb(shown as HTMLImageElement, cell, m)) {
        shown.src = m.url!;
        shown.addEventListener('error', () => cell.classList.add('is-broken'));
      } else {
        shown.addEventListener('error', () => SidecarCore.markStagedMissing(cell));
      }
      shown.draggable = false;
      cell.append(shown);
      if (m.isVideo && m.url) {
        cell.append(SidecarCore.videoThumbCover(m.url));
        SidecarCore.primeVideoThumb(shown as HTMLVideoElement, cell);
      }

      cell.draggable = pics > 1;
      cell.addEventListener('dragstart', (e) => {
        dragFrom = i;
        cell.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', String(i)); } catch { /* some browsers refuse */ }
        }
      });
      cell.addEventListener('dragover', (e) => {
        if (dragFrom === -1 || dragFrom === i) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        cell.classList.add('drop-target');
      });
      cell.addEventListener('dragleave', () => cell.classList.remove('drop-target'));
      cell.addEventListener('drop', (e) => {
        e.preventDefault();
        cell.classList.remove('drop-target');
        if (dragFrom === -1 || dragFrom === i) return;
        const from = dragFrom;
        dragFrom = -1;
        reorder(SidecarCore.movePicture(media, from, i));
      });
      cell.addEventListener('dragend', () => {
        dragFrom = -1;
        cell.classList.remove('dragging');
        thumbsEl.querySelectorAll('.drop-target').forEach((t) => t.classList.remove('drop-target'));
      });

      // + ALT until described, a check and ALT once it is: the badge both
      // apps use, on this app's glyphs.
      const alt = document.createElement('button');
      alt.type = 'button';
      alt.className = 'compose-thumb-alt' + (m.alt ? ' has-alt' : '') + (altIndex === i ? ' is-open' : '');
      alt.title = m.alt
        ? m.isVideo ? 'Edit the video description' : 'Edit the image description'
        : 'Add a description';
      alt.append(ph(m.alt ? CheckIcon : PlusIcon, 10, 'bold'), document.createTextNode('ALT'));
      alt.addEventListener('click', () => openAltEditor(i));
      cell.append(alt);

      if ((SidecarCore.isMemeableSlot(m) || isRemoteMemeableSlot(m)) && SidecarMemeify) {
        const busy = fetchingRemoteMeme.has(m);
        const memeLabel = m.memed ? 'Edit meme text' : 'Memeify';
        const memeBtn = document.createElement('button');
        memeBtn.type = 'button';
        memeBtn.className =
          'compose-thumb-meme' + (m.memed ? ' has-meme' : '') + (busy ? ' is-loading' : '');
        memeBtn.title = busy ? 'Loading image…' : memeLabel;
        memeBtn.setAttribute('aria-label', memeLabel);
        if (busy) {
          memeBtn.disabled = true;
          memeBtn.setAttribute('aria-busy', 'true');
        }
        const sep = document.createElement('span');
        sep.className = 'compose-thumb-meme-sep';
        sep.setAttribute('aria-hidden', 'true');
        memeBtn.append(SidecarCore.icon('type'), sep, SidecarCore.icon('crop'));
        memeBtn.addEventListener('click', () => void openMemeifyFor(i));
        cell.append(memeBtn);
      }

      // Drag never fires on touch, and a keyboard has none: the steppers
      // are the reorder both can reach. The ends hide theirs.
      if (pics > 1) {
        if (SidecarCore.canMovePicture(media, i, -1))
          cell.append(thumbButton('compose-thumb-move left', 'Move earlier', ArrowLeftIcon, () =>
            reorder(SidecarCore.movePicture(media, i, i - 1))));
        if (SidecarCore.canMovePicture(media, i, 1))
          cell.append(thumbButton('compose-thumb-move right', 'Move later', ArrowRightIcon, () =>
            reorder(SidecarCore.movePicture(media, i, i + 1))));
      }
      cell.append(thumbButton('compose-thumb-x', 'Remove', TrashIcon, () => {
        const [gone] = media.splice(i, 1);
        if (gone) void SidecarCore.discardStaged([gone]);
        closeAltEditor(false); // the row edits a slot that no longer exists
        draftSaveSoon();
        renderThumbs();
        refreshPostState();
        paintCount();
      }));
      thumbsEl.appendChild(cell);
      if (picturesGroup && i === lastPicture) {
        decorateRemoteMemeRows(picturesGroup.list);
        thumbsEl.append(picturesGroup.list);
      }
    });
    syncMediaDrawer();
    // The open row follows the drawer it belongs under, but is only moved when
    // it is out of place: moving a node blurs it, and the autosave repaints the
    // strip mid-sentence.
    if (altRow && mediaDrawer.wrap.nextElementSibling !== altRow) mediaDrawer.wrap.after(altRow);
    paintDockStrip();
  }

  /** Compact 44px strip inside the footer while it is docked. */
  function paintDockStrip() {
    syncDockState();
    dockStripEl.replaceChildren();
    const stripShowing = footEl.classList.contains('is-docked');
    for (const m of media) {
      if (!m || (!m.quote && !m.url && !SidecarCore.isStagedSlot(m))) continue;
      const tile = document.createElement('span');
      tile.className = 'mono-dock-tile' + (m.quote ? ' is-quote' : '');
      if (m.quote) {
        tile.textContent = '\u201C';
      } else if (m.isVideo) {
        tile.append(SidecarCore.videoThumbCover(m.url || ''));
      } else {
        const img = document.createElement('img');
        img.referrerPolicy = 'no-referrer';
        img.alt = '';
        img.draggable = false;
        if (!SidecarCore.fillStagedThumb(img, null, m) && m.url) img.src = m.url;
        tile.append(img);
      }
      if (stripShowing && !dockSeen.has(m)) tile.classList.add('is-new');
      dockSeen.add(m);
      tile.addEventListener('click', () => {
        // The attachments themselves are on Write.
        if (showPreview) setPreview('write');
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        thumbsEl.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
      });
      dockStripEl.append(tile);
    }
    fitDockStrip();
  }

  /** Only whole thumbnails: the last that fits says how many more there are. */
  function fitDockStrip() {
    const room = dockStripEl.clientWidth;
    if (!room) return; // not docked, so not laid out
    const tiles = [...dockStripEl.children] as HTMLElement[];
    const fits = Math.max(1, Math.floor((room + 6) / (44 + 6))); // 44px each, 6px between
    tiles.forEach((tile, i) => {
      tile.hidden = i >= fits;
      if (i === fits - 1 && tiles.length > fits) tile.dataset.more = `+${tiles.length - fits}`;
      else delete tile.dataset.more;
    });
  }

  // The strip's placeholders while video files go up: one striped cell per
  // file, so the space the attachment will take is held from the first moment.
  function uploadingCell(file: File) {
    const cell = document.createElement('div');
    cell.className = 'compose-thumb mono-thumb-uploading';
    cell.setAttribute('aria-label', `Uploading ${file.name || 'a file'}`);
    if (file.type.startsWith('image/')) {
      const im = document.createElement('img');
      const objectUrl = URL.createObjectURL(file);
      im.src = objectUrl;
      im.alt = '';
      im.addEventListener('load', () => URL.revokeObjectURL(objectUrl), { once: true });
      im.addEventListener('error', () => URL.revokeObjectURL(objectUrl), { once: true });
      cell.append(im);
    }
    const label = document.createElement('span');
    label.className = 'mono-thumb-uploading-label';
    label.textContent = 'Uploading\u2026';
    cell.append(label);
    return cell;
  }

  let videoUploads = 0;

  async function uploadFiles(files: File[], { pasted = false } = {}) {
    if (destroyed || !files.length) return;
    if (countdownRaf !== null) stopCountdown();
    const pubkey = mountOwner || (deps.activePubkey() as string);
    const from = startUploadHere();
    errEl.textContent = '';
    const attach = (slot: DraftMedia) => {
      if (!patchEditorDraft(from, (draft) => void SidecarCore.addMedia(draft.media, slot)) && !from.temporary) {
        showToast('error', 'Your file is ready, but the draft it was for is gone.');
      }
    };
    uploadsInFlight++;
    const uploadEnded = uploadStarted(from);
    refreshPostState();
    try {
      for (const rawFile of files) {
        if (me() !== pubkey) return;
        // Clean private metadata / GPS location first (fails closed for both
        // photos and videos, and turns browser-decodable HEIC into JPEG).
        const file = await cleanComposerMediaFile(rawFile);

        // Pictures are prepared and kept in this browser until Post (stageMedia),
        // so one removed, edited in Memeify, or never posted leaves nothing on Blossom.
        if (file.type.startsWith('image/')) {
          attach((await composer.stageMedia(file, pubkey, { pasted })) as unknown as DraftMedia);
          continue;
        }
        // Videos still upload immediately with the striped Media button and placeholder.
        videoUploads++;
        segs.camera.classList.add('is-uploading');
        segs.camera.disabled = true;
        const placeholder = uploadingCell(file);
        if (session === from && !destroyed) thumbsEl.append(placeholder);
        try {
          const info: Record<string, unknown> = {};
          const [url, meta] = await Promise.all([
            composer.uploadMedia(file, pubkey, { pasted, info }),
            SidecarCore.readVideoMeta(file)
          ]);
          attach({ url, isVideo: file.type.startsWith('video/'), ...info, ...meta } as DraftMedia);
        } finally {
          placeholder.remove();
          videoUploads--;
          if (!videoUploads) {
            segs.camera.classList.remove('is-uploading');
            segs.camera.disabled = false;
          }
        }
      }
    } catch (e) {
      if (!destroyed && session === from) errEl.replaceChildren(...SidecarCore.uploadErrorParts(e));
      showToast('error', (e as Error)?.message || 'Could not attach that file.');
    } finally {
      uploadsInFlight--;
      uploadEnded();
      if (!destroyed) {
        renderThumbs();
        refreshPostState();
        paintCount();
      }
    }
  }

  // ── relays: the toggle in the bottom row ─────────────────────
  function positionRelayPopover() {
    if (relayPopover.hidden) return;
    const sheetRect = sheetEl.getBoundingClientRect();
    const btnRect = segs.relays.getBoundingClientRect();
    const popWidth = relayPopover.offsetWidth || 240;
    const bottom = Math.max(8, sheetRect.bottom - btnRect.top + 10);
    const btnCenterX = btnRect.left - sheetRect.left + btnRect.width / 2;
    const maxLeft = Math.max(12, sheetRect.width - popWidth - 12);
    const left = Math.min(Math.max(12, btnCenterX - popWidth / 2), maxLeft);
    const caretX = Math.min(Math.max(16, btnCenterX - left), Math.max(16, popWidth - 16));
    relayPopover.style.bottom = `${Math.round(bottom)}px`;
    relayPopover.style.left = `${Math.round(left)}px`;
    relayPopover.style.right = 'auto';
    relayPopover.style.setProperty('--caret-x', `${Math.round(caretX)}px`);
  }

  function closeRelayPopover(restoreFocus = false) {
    if (relayPopover.hidden) return;
    relayPopover.hidden = true;
    segs.relays.classList.toggle('on', relayMode === 'pantry');
    segs.relays.setAttribute('aria-expanded', 'false');
    if (restoreFocus) segs.relays.focus();
  }

  function renderRelayPopover() {
    closeMoreOptions();
    relayPopover.replaceChildren();
    relayPopover.hidden = false;

    const head = document.createElement('div');
    head.className = 'mono-relay-head';
    const title = document.createElement('span');
    title.className = 'mono-relay-title';
    title.textContent = 'Post to';
    const closeBtnEl = document.createElement('button');
    closeBtnEl.type = 'button';
    closeBtnEl.className = 'mono-relay-close';
    closeBtnEl.title = 'Close';
    closeBtnEl.setAttribute('aria-label', 'Close relay selector');
    closeBtnEl.append(ph(XIcon, 14, 'bold'));
    closeBtnEl.addEventListener('click', () => closeRelayPopover(true));
    head.append(title, closeBtnEl);
    relayPopover.appendChild(head);

    const modes = document.createElement('div');
    modes.className = 'mono-relay-modes';
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'mono-relay-mode';
    allBtn.setAttribute('data-mono', 'relay-mode-all');
    allBtn.append(ph(GlobeIcon, 14), document.createTextNode('All relays'));
    allBtn.addEventListener('click', () => {
      useAllRelays();
      renderRelayPopover();
    });
    const pantryBtn = document.createElement('button');
    pantryBtn.type = 'button';
    pantryBtn.className = 'mono-relay-mode' + (relayMode === 'pantry' ? ' on' : '');
    pantryBtn.setAttribute('data-mono', 'relay-mode-pantry');
    pantryBtn.append(ph(StorefrontIcon, 14), document.createTextNode('Pantry only'));
    pantryBtn.addEventListener('click', () => {
      relayMode = 'pantry';
      sendChanged();
      paintOptionChips();
      renderRelayPopover();
    });
    modes.append(allBtn, pantryBtn);
    relayPopover.appendChild(modes);

    const hint = document.createElement('p');
    hint.className = 'mono-relay-hint';
    const paintHint = () => {
      allBtn.classList.toggle('on', relayMode === 'all' && !relaysPicked());
      hint.textContent =
        relayMode === 'pantry'
          ? "If you're seeing this, you're early. Posts only to the Zap Cooking Pantry relay."
          : relaysMissing()
            ? RELAYS_MISSING
            : pickCantBeScheduled()
              ? pickNotScheduled()
              : relaysPicked()
                ? 'Only the relays ticked below.'
                : 'All connected relays, plus NIP-65 inbox routing for mentions.';
    };
    paintHint();
    relayPopover.appendChild(hint);

    if (relayMode === 'all') {
      const list = document.createElement('div');
      list.className = 'mono-relay-list';
      if (!allRelays.length) {
        const empty = document.createElement('div');
        empty.className = 'mono-relay-empty';
        empty.textContent = 'No relays configured.';
        list.appendChild(empty);
      } else {
        for (const url of allRelays) {
          const label = document.createElement('label');
          label.className = 'mono-relay-item';
          const box = document.createElement('input');
          box.type = 'checkbox';
          box.checked = chosenRelays.has(url);
          box.onchange = () => {
            const first = relaysMissing();
            if (box.checked) chosenRelays.add(url);
            else if (chosenRelays.size > 1) chosenRelays.delete(url);
            else {
              // None chosen used to mean all of them, which is not what it said.
              box.checked = true;
              showToast('info', 'A post needs at least one relay.');
              return;
            }
            // Still a pick, even of every relay in this list: another device's may be longer.
            if (pickedRelays) pickedRelays = [...chosenRelays];
            sendChanged();
            if (first) renderRelayPopover();
            else paintHint();
          };
          label.append(box, document.createTextNode(url));
          list.appendChild(label);
        }
      }
      relayPopover.appendChild(list);
    }

    segs.relays.classList.add('on');
    segs.relays.setAttribute('aria-expanded', 'true');
    positionRelayPopover();
    requestAnimationFrame(positionRelayPopover);
  }

  // ── publish: countdown bar → sign → relays ─────────────────────
  const signAuth = (template: Record<string, unknown>, expectedPubkey = mountOwner) =>
    deps.call({
      type: 'SIDECAR_OWNER_SIGN',
      event: template,
      expectedPubkey: expectedPubkey || deps.activePubkey()
    });

  const relaysToSend = (mode: ScheduleRelayMode) => (mode === 'pantry' ? [PANTRY_RELAY_URL] : [...chosenRelays]);

  function doPublish(
    signed: SidecarEvent,
    mode: ScheduleRelayMode = relayMode,
    expectedPubkey = mountOwner,
    dry = !live || dryRunRequested(),
    relays = relaysToSend(mode)
  ) {
    const NT = deps.NT as { utils: { normalizeURL: (u: string) => string } };
    if (!relays.length) throw new Error('No relays to post to.');
    return SidecarCore.publishToRelays({
      pool: composerPool(!dry),
      relays,
      signed,
      params: { onauth: (template: Record<string, unknown>) => signAuth(template, expectedPubkey) },
      normalize: (u: string) => NT.utils.normalizeURL(u)
    });
  }

  // The send countdown is the old composer's: the Post button becomes a
  // wide bar that fills as it counts ("Post now (Ns)" — press it to skip
  // the wait), a round Cancel button beside it. Its on/off and length are the same
  // timerSettings the old composer kept, so the choice carries over.
  // Nothing is signed until the count runs out: a canceled post never
  // reaches the signer.
  let countdownRaf: number | null = null;
  let checkingPost = false;
  let pendingFingerprint = '';

  function setDevReplyHint(msg: string, isErr = false) {
    if (!devReplyHintEl) return;
    devReplyHintEl.textContent = msg;
    devReplyHintEl.classList.toggle('is-err', isErr);
  }

  function clearReplyTarget() {
    replyTo = null;
    errEl.textContent = '';
    clearRepeatAsked();
    paintReplySlot();
    postLabel.textContent = postLabelText();
    refreshPostState();
  }

  function fetchPost(ref: unknown) {
    const poolQuery = deps.poolQuerySync as (
      relays: string[],
      filter: Record<string, unknown>
    ) => Promise<Record<string, unknown>[]>;
    return SidecarCore.fetchEventRef(ref, {
      ownRelays: () => getCurrentRelays(),
      outboxOf: (pk) => getOutboxRelays(pk).catch(() => []),
      get: async (relays, filter) => {
        const evs = await poolQuery(relays, filter);
        return evs[0] ?? null;
      }
    });
  }

  async function loadDevReply() {
    if (devReplyLoading || posting || !devReplyInput) return;
    const raw = devReplyInput.value.trim();
    if (!raw) {
      setDevReplyHint('Paste a kind 1 note ID.');
      return;
    }
    const ref = SidecarCore.parseEventRef(raw, deps.NT);
    if (!ref || ref.address || !ref.id) {
      setDevReplyHint('Use a note1…, nevent1… or 64-char hex ID.', true);
      return;
    }
    devReplyLoading = true;
    if (devReplyBtn) devReplyBtn.disabled = true;
    setDevReplyHint('Looking for the note…');
    try {
      const ev = await fetchPost(ref);
      if (!ev) {
        setDevReplyHint('Note not found on relays.', true);
        return;
      }
      if (ev.kind !== 1) {
        setDevReplyHint(`Kind ${ev.kind} not supported — kind 1 only.`, true);
        return;
      }
      replyTo = {
        id: ev.id,
        pubkey: ev.pubkey,
        kind: ev.kind,
        tags: Array.isArray(ev.tags) ? ev.tags : [],
        content: ev.content || '',
        created_at: ev.created_at
      };
      errEl.textContent = '';
      clearRepeatAsked();
      paintReplySlot();
      postLabel.textContent = postLabelText();
      refreshPostState();
      editorApi.focus();
    } catch (e) {
      setDevReplyHint(String((e as Error)?.message || 'Could not load that note.'), true);
    } finally {
      devReplyLoading = false;
      if (devReplyBtn) devReplyBtn.disabled = false;
    }
  }

  // ── a reply made a quote, and a quote a reply ─────────────────
  // The words, pictures and warning stay; what changes is where the post goes. The two
  // kinds of draft are kept in different places, so the draft moves first, and the host
  // then mounts the composer again on what it became.

  /** "Plate this recipe" and the like are written as replies, and can only be that. */
  const replyCanBeQuote =
    !!replyContext &&
    !!replyTargetEvent &&
    SidecarCore.switchablePost(replyTargetEvent) &&
    !replyContext.title &&
    !replyContext.prompt &&
    !replyContext.requireImage &&
    !replyContext.extraTags?.length;

  /** Whether the post on screen can be switched as it is now. */
  function canSwitch(): boolean {
    if (!opts.onSwitch || !mountOwner || me() !== mountOwner || currentTab !== 'notes') return false;
    if (isSending() || rescheduling || replacesUnsent) return false;
    if (uploadsInFlight > 0 || uploadsGoingTo(sessionKey(session))) return false;
    // A note has one quote block: the post answered would take the pasted one's place.
    if (isReplyMode) return replyCanBeQuote && !media.some((m) => m?.quote);
    // A reply goes to every relay, now. A note meant for fewer, or for later, stays a note.
    return relayMode === 'all' && !relaysPicked() && scheduledAt === null;
  }

  function paintSwitch() {
    page.classList.toggle('mono-no-switch', !canSwitch());
  }

  const quotedEvent = (ref: string): NDKEvent | null =>
    initialQuotedEvent && ref === `nostr:${initialQuotedEvent.nevent}` ? initialQuotedEvent.event : null;

  /** A saved reply to this post is still going out: its draft is that one's, until it has. */
  function replyStillSending(id: string): boolean {
    if (!get(replyPublishingStore).has(id)) return false;
    showToast('info', 'Your reply to this post is still being sent. Try again in a moment.');
    return true;
  }

  /** A new draft of a note. Its id, or null when it could not be saved. */
  function addNoteDraft(text: string, items: DraftMedia[], send: SendChoices | undefined, owner = mountOwner): string | null {
    const r = writeDraft(
      loadDrafts(owner),
      loadBlanks(owner),
      null,
      { kind: 'note', text, media: items, poll: null, send },
      Date.now()
    );
    return storeDrafts(r.all, r.blanks, owner) ? r.id : null;
  }

  function dropNoteDraft(id: string, owner = mountOwner): void {
    const r = removeDraft(loadDrafts(owner), loadBlanks(owner), id);
    storeDrafts(r.all, r.blanks, owner);
  }

  function leaveFor(to: MonoSwitch) {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    switchedAway = true;
    opts.onSwitch?.(to);
  }

  /** Proof of work chosen for this post alone, not the setting. */
  const ownPow = () => (powBits !== powSettingSeen ? powBits : undefined);

  /** The stored note isn't what is on screen: another tab or device changed it, or part of
   *  it couldn't be read yet. Moving what is on screen would lose that. */
  function noteChangedElsewhere(): boolean {
    const stored = activeId ? loadDrafts(mountOwner)[activeId] : undefined;
    if (!stored) return false;
    const seen = loadSeen(mountOwner);
    if (hasUnopenedRemote(stored, seen) || stillWithoutMedia(stored, seen)) {
      showToast('info', 'A newer copy of this draft has not been read yet. Sync your drafts, then try again.');
      return true;
    }
    const unsaved = !!draftTimer || wordsSum(noteFields()) !== activeLoadedSum;
    const changed =
      wordsSum(stored) !== activeLoadedSum || (stored.send?.publishAt ?? null) !== scheduledAt;
    if (unsaved) {
      // Two versions, both wanted: the stored one stays a draft, and the one on screen moves.
      if (changed) {
        takeSend(stored.send);
        activeId = null;
        session = { id: null, send: sendChoices() };
      }
      // Saved before it moves, which brings along who it is for.
      tabDirty = true;
      return false;
    }
    if (!changed && sendKey(stored.send) === sendKey(sendChoices())) return false;
    loadEditor(stored);
    showToast('info', 'This draft was changed on another device or tab. Check it, then try again.');
    return true;
  }

  const switchNotSaved = () => showToast('error', 'Could not save the draft, so nothing was changed.');

  function switchToQuote() {
    if (!canSwitch() || !replyTargetEvent || !replyContext || replyStillSending(replyDraftKey)) return;
    closeAltEditor();
    const nevent = eventRef(replyTargetEvent);
    const text = editorApi.getText();
    const kept = media.filter(Boolean);
    const send = sendChoices();
    let draftId: string | null = null;
    if (draftHasContent({ text, media: kept, poll: null })) {
      draftId = addNoteDraft(text, [...kept, { quote: `nostr:${nevent}` }], send);
      if (!draftId) return switchNotSaved();
    }
    if (replyRevision !== null && replyDraftRevision(replyDraftKey) === replyRevision) deleteReplyDraft(replyDraftKey);
    leaveFor({ quote: { nevent, event: replyTargetEvent }, draftId, from: replyContext, send, pow: ownPow() });
  }

  /** What a reply to this post needs: the post, and the start of its thread where the post
   *  doesn't mark which that is. Null when that could not be loaded. */
  async function replyContextFor(post: SwitchablePost): Promise<MonoReplyContext | null> {
    const was = opts.quoteWasReply;
    if (was && (was.replyTo ?? was.parentEvent).id === post.id) return was;
    const event = post instanceof NDKEvent ? post : new NDKEvent(get(ndk), post);
    // postComment reads a comment's root, and a marked one, from the post itself.
    const rootId = event.kind === 1 ? getThreadRootId(event) : null;
    const rootTag = event.tags.find((t) => t[0] === 'e' && t[1] === rootId);
    if (!rootId || rootId === event.id || rootTag?.[3] === 'root') return { parentEvent: event };
    const root = await fetchPost({ id: rootId, relays: rootTag?.[2]?.startsWith('wss://') ? [rootTag[2]] : [] });
    return root && { parentEvent: new NDKEvent(get(ndk), root), replyTo: event };
  }

  let findingThread = false;
  async function switchToReply(ref: string, post: SwitchablePost) {
    if (findingThread || !canSwitch() || replyStillSending(post.id)) return;
    findingThread = true;
    page.classList.add('mono-switching');
    const reply = await replyContextFor(post).catch(() => null);
    findingThread = false;
    page.classList.remove('mono-switching');
    const stillHere = () => !destroyed && canSwitch() && media.some((m) => m?.quote === ref);
    if (!stillHere()) return;
    if (!reply) {
      showToast('error', 'Could not load the start of this thread, so a reply would land in the wrong place. Try again in a moment.');
      return;
    }
    if (replyStillSending(post.id)) return;
    if (uploadsGoingTo(`reply:${post.id}`)) {
      showToast('info', 'A file in your saved reply to this post is still uploading. Try again in a moment.');
      return;
    }
    closeAltEditor();
    if (noteChangedElsewhere()) return;
    // Saved first: what another device chose or added comes along.
    if ((tabDirty || draftTimer) && !saveNow()) return switchNotSaved();
    if (!stillHere()) return;
    const others = media.flatMap((m) => (m?.quote && m.quote !== ref ? [m.quote] : []));
    const text = [editorApi.getText().trimEnd(), ...others].filter(Boolean).join('\n\n');
    const kept = media.filter((m) => m && !m.quote);
    const send = sendChoices();
    let shelved: string | null = null;
    // One saved reply to a post is kept, whichever account wrote it.
    const old = anyReplyDraft(post.id);
    if (draftHasContent({ text, media: kept, poll: null })) {
      if (old) {
        const was = replyDraftContent(old);
        shelved = addNoteDraft(was.text, [...was.media, { quote: ref }], old.send, old.pubkey);
        if (!shelved) return switchNotSaved();
      }
      if (!saveReplyDraft(post.id, mountOwner, { text, media: toReplyMediaAttachments(kept), poll: null, send })) {
        if (old) saveReplyDraft(post.id, old.pubkey, old);
        else deleteReplyDraft(post.id);
        if (shelved) dropNoteDraft(shelved, old?.pubkey);
        return switchNotSaved();
      }
    }
    if (activeId) dropNoteDraft(activeId);
    if (shelved && old?.pubkey === mountOwner) showToast('info', 'Your draft is in Saved drafts.');
    leaveFor({ reply, send, pow: ownPow() });
  }

  function paintReplySlot() {
    if (isReplyMode && replyTargetEvent) {
      replySlot.hidden = false;
      replySlot.replaceChildren();
      devReplyInput = null;
      devReplyBtn = null;
      devReplyHintEl = null;

      const target = replyTargetEvent;
      const targetPubkey = target.author?.hexpubkey || target.pubkey || '';
      const card = document.createElement('div');
      card.className = 'reply-target mono-reply-target';

      const labelRow = document.createElement('div');
      labelRow.className = 'reply-target-label';
      const labelText = document.createElement('span');
      labelText.textContent = replyContext?.title || 'Replying to';
      labelRow.append(labelText);

      const who = document.createElement('div');
      who.className = 'reply-target-who';
      const av = document.createElement('span');
      av.className = 'avatar reply-target-av';
      const nameEl = document.createElement('span');
      nameEl.className = 'reply-target-name';

      const cached = (deps.cachedProfile as (pk: string) => { name?: string; picture?: string } | null)(targetPubkey);
      const shortPk = targetPubkey ? `${targetPubkey.slice(0, 8)}…${targetPubkey.slice(-4)}` : 'Unknown';
      applyAvatar(av, cached || undefined);
      nameEl.textContent = cached?.name || shortPk;
      who.append(av, nameEl);

      if (target.created_at) {
        const when = document.createElement('span');
        when.className = 'reply-target-kind';
        when.textContent = SidecarCore.relTime(target.created_at * 1000);
        who.append(when);
      }

      const fetchProfile = deps.fetchPreviewProfile as (
        pk: string
      ) => Promise<{ name?: string; picture?: string } | null>;
      if (targetPubkey && fetchProfile) {
        void fetchProfile(targetPubkey)
          .then((profile) => {
            if (!who.isConnected || !profile) return;
            applyAvatar(av, profile);
            if (profile.name) nameEl.textContent = profile.name;
          })
          .catch(() => {});
      }

      let quotedText = '';
      const covered = isCardCovered(target, get(revealedPosts));
      const body = document.createElement('div');
      body.className = 'reply-target-body';
      const titleTag = Array.isArray(target.tags)
        ? target.tags.find((t) => t[0] === 'title' && t[1])?.[1]
        : undefined;
      if (target.kind === 30023 && titleTag) {
        const strong = document.createElement('strong');
        strong.textContent = covered ? SENSITIVE_LABEL : titleTag;
        body.append(strong);
        if (replyContext?.prompt) {
          const p = document.createElement('p');
          p.style.cssText = 'margin:4px 0 0;opacity:0.85';
          p.textContent = replyContext.prompt;
          body.append(p);
        }
      } else {
        quotedText = covered ? SENSITIVE_LABEL : target.content || '';
      }

      const foot = document.createElement('div');
      foot.className = 'reply-target-foot';
      card.append(labelRow, who, body, foot);
      if (opts.onSwitch && replyCanBeQuote) {
        foot.append(SidecarCore.buildModeSwitch('Quote instead', switchToQuote));
      }
      // More only when something is cut, which is known once it is laid out, and again
      // as its pictures load.
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'show-toggle';
      const measure = () => {
        if (!body.isConnected) return;
        const open = card.classList.contains('is-open');
        const clipped = open || body.scrollHeight > body.clientHeight + 1;
        card.classList.toggle('is-clipped', clipped && !open);
        more.textContent = open ? 'Less' : 'More';
        more.setAttribute('aria-expanded', String(open));
        if (!clipped) more.remove();
        else if (!more.isConnected) foot.prepend(more);
      };
      more.addEventListener('click', () => {
        if (!card.classList.toggle('is-open')) body.scrollTop = 0;
        measure();
      });
      body.addEventListener('load', measure, true);
      body.addEventListener('loadedmetadata', measure, true);
      if (quotedText) {
        composer.renderQuotedText(body, quotedText, Infinity, () => {
          SidecarCore.makeMediaExpandable(card, body);
          requestAnimationFrame(measure);
        });
      }
      requestAnimationFrame(measure);
      replySlot.appendChild(card);
      return;
    }

    if (!opts.devReplyTo || currentTab !== 'notes') {
      replySlot.hidden = true;
      replySlot.replaceChildren();
      devReplyInput = null;
      devReplyBtn = null;
      devReplyHintEl = null;
      return;
    }
    replySlot.hidden = false;
    replySlot.replaceChildren();
    devReplyInput = null;
    devReplyBtn = null;
    devReplyHintEl = null;

    if (replyTo) {
      const target = replyTo;
      const card = document.createElement('div');
      card.className = 'reply-target is-open mono-reply-target';

      const labelRow = document.createElement('div');
      labelRow.className = 'reply-target-label';
      const labelText = document.createElement('span');
      labelText.textContent = 'Replying to';
      const kindBadge = document.createElement('span');
      kindBadge.className = 'reply-target-kind';
      kindBadge.textContent = 'Kind 1';
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'mono-reply-clear';
      clearBtn.textContent = 'Clear';
      clearBtn.setAttribute('aria-label', 'Clear reply target');
      clearBtn.addEventListener('click', clearReplyTarget);
      labelRow.append(labelText, kindBadge, clearBtn);

      const who = document.createElement('div');
      who.className = 'reply-target-who';
      const av = document.createElement('span');
      av.className = 'avatar reply-target-av';
      const nameEl = document.createElement('span');
      nameEl.className = 'reply-target-name';

      const cached = (deps.cachedProfile as (pk: string) => { name?: string; picture?: string } | null)(target.pubkey);
      const shortPk = target.pubkey ? `${target.pubkey.slice(0, 8)}…${target.pubkey.slice(-4)}` : 'Unknown';
      applyAvatar(av, cached || undefined);
      nameEl.textContent = cached?.name || shortPk;
      who.append(av, nameEl);

      const fetchProfile = deps.fetchPreviewProfile as (
        pk: string
      ) => Promise<{ name?: string; picture?: string } | null>;
      if (target.pubkey && fetchProfile) {
        void fetchProfile(target.pubkey)
          .then((profile) => {
            if (!who.isConnected || !profile) return;
            applyAvatar(av, profile);
            if (profile.name) nameEl.textContent = profile.name;
          })
          .catch(() => {});
      }

      const body = document.createElement('div');
      body.className = 'reply-target-body';

      card.append(labelRow, who, body);
      composer.renderQuotedText(body, eventForCard(target, get(revealedPosts)).content, Infinity, () => SidecarCore.makeMediaExpandable(card, body));
      replySlot.appendChild(card);
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'mono-dev-reply' + (devReplyExpanded ? ' is-open' : '');

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'mono-dev-reply-toggle';
    toggleBtn.setAttribute('data-mono', 'dev-reply-toggle');
    toggleBtn.setAttribute('aria-expanded', String(devReplyExpanded));
    toggleBtn.setAttribute('aria-controls', 'mono-dev-reply-body');

    const titleSpan = document.createElement('span');
    titleSpan.className = 'mono-dev-reply-title';
    const chev = document.createElement('span');
    chev.className = 'mono-dev-reply-chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.appendChild(ph(CaretDownIcon, 13, 'bold'));
    const labelText = document.createElement('span');
    labelText.textContent = 'Reply to';
    titleSpan.append(chev, labelText);

    const pill = document.createElement('span');
    pill.className = 'mono-dev-pill';
    pill.textContent = 'Dev · Kind 1';
    toggleBtn.append(titleSpan, pill);

    const body = document.createElement('div');
    body.id = 'mono-dev-reply-body';
    body.className = 'mono-dev-reply-body';
    body.hidden = !devReplyExpanded;

    const row = document.createElement('div');
    row.className = 'mono-dev-reply-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'mono-dev-reply-input';
    input.className = 'mono-dev-reply-input';
    input.placeholder = 'note1…, nevent1… or hex';
    input.setAttribute('aria-label', 'Reply-to kind 1 note ID');
    input.autocomplete = 'off';
    input.spellcheck = false;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mono-dev-reply-btn';
    btn.textContent = 'Load';
    row.append(input, btn);

    const hint = document.createElement('p');
    hint.className = 'mono-dev-reply-hint';
    hint.textContent = 'Paste a kind 1 note ID.';

    devReplyInput = input;
    devReplyBtn = btn;
    devReplyHintEl = hint;

    toggleBtn.addEventListener('click', () => {
      devReplyExpanded = !devReplyExpanded;
      wrap.classList.toggle('is-open', devReplyExpanded);
      toggleBtn.setAttribute('aria-expanded', String(devReplyExpanded));
      body.hidden = !devReplyExpanded;
      if (devReplyExpanded) input.focus();
      syncDockState();
    });

    btn.addEventListener('click', () => void loadDevReply());
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void loadDevReply();
      }
    });
    input.addEventListener('paste', () => {
      setTimeout(() => {
        if (devReplyInput && SidecarCore.parseEventRef(devReplyInput.value, deps.NT)) {
          void loadDevReply();
        }
      }, 0);
    });
    input.addEventListener('input', () => {
      if (!input.value.trim()) {
        setDevReplyHint('Paste a kind 1 note ID.');
        errEl.textContent = '';
      }
    });

    body.append(row, hint);
    wrap.append(toggleBtn, body);
    replySlot.appendChild(wrap);
  }

  function recipeMissingFields(): string[] {
    return getMissingFields({
      title: recipeForm.title,
      tags: recipeForm.tags,
      ingredients: recipeForm.ingredients,
      directions: recipeForm.directions,
      images: recipeForm.images
    });
  }

  const RELAYS_MISSING = "The relays picked for this draft aren't in your list here. Choose where it goes.";
  // One already scheduled has no "post now" to fall back to: it only gets a new time.
  const pickNotScheduled = () =>
    "A scheduled post can't go to only some relays. Choose All relays or Pantry only" +
    (rescheduling ? '.' : ', or clear the time to post now.');

  function postValidation(): string | null {
    if (currentTab === 'recipes') {
      const missing = recipeMissingFields();
      if (missing.length) return `Still needed: ${missing.join(', ')}.`;
      const md = buildRecipeMarkdown(recipeForm);
      const valid = validateMarkdownTemplate(md);
      if (typeof valid === 'string') return valid;
      return null;
    }
    if (currentTab === 'reads') {
      if (!articleForm.title.trim()) return 'Add a title before publishing.';
      if (getWordCount(articleForm.body) < 50) return 'Articles must be at least 50 words.';
      return null;
    }
    if (currentTab === 'notes' && !editorApi.getText().trim() && !media.length) return 'Write something first.';
    if (isReplyMode && replyMissingImage())
      return replyContext?.requireImageMessage || 'Add a photo to post.';
    if (currentTab === 'polls' && (!editorApi.getText().trim() || !pollDraftIsValid(pollDraft as PollDraft | null)))
      return 'A poll needs its question and two filled options.';
    if (!isReplyMode && currentTab === 'notes' && devReplyExpanded && devReplyInput && devReplyInput.isConnected && devReplyInput.value.trim() && !replyTo)
      return 'Load the reply-to note first (press Enter or click Load), or clear the field.';
    if (relaysMissing()) {
      if (relayPopover.hidden) renderRelayPopover();
      return RELAYS_MISSING;
    }
    if (pickCantBeScheduled()) {
      if (relayPopover.hidden) renderRelayPopover();
      return pickNotScheduled();
    }
    return null;
  }

  /** Wait for the signer, but not forever. The button says so if it takes a while. */
  async function askSigner<T>(asked: Promise<T>): Promise<T> {
    const label = postLabel.textContent;
    const waiting = 'Waiting for signer\u2026';
    const slow = setTimeout(() => {
      if (posting && !destroyed) postLabel.textContent = waiting;
    }, 5000);
    try {
      return await signerAnswer(asked);
    } catch (e) {
      assertStillHere();
      throw e;
    } finally {
      clearTimeout(slow);
      if (!destroyed && postLabel.textContent === waiting) postLabel.textContent = label;
    }
  }

  /** Verify that both the active pubkey store and NDK signer still match mountOwner before signing. */
  async function assertMountOwnerForSign(): Promise<void> {
    if (!mountOwner) return;
    if (me() !== mountOwner) {
      throw new Error('Account changed before signing. Your draft is saved.');
    }
    // A remote signer may have dropped its connection since.
    const { getAuthManager } = await import('$lib/authManager');
    const authManager = getAuthManager();
    if (authManager) await askSigner(authManager.ensureNip46SignerReady());
    const $ndk = get(ndk);
    if (!$ndk?.signer) {
      throw new Error('Not signed in');
    }
    const user = await askSigner($ndk.signer.user());
    if (user.pubkey !== mountOwner || me() !== mountOwner) {
      throw new Error('Account changed before signing. Your draft is saved.');
    }
  }

  /** It did not go out: said in the composer, or on the page if the composer is gone. */
  function failedToSend(msg: string) {
    if (!destroyed) errEl.textContent = msg;
    if (destroyed || /Account changed/i.test(msg)) showToast('error', msg);
  }

  /** Leaving the page before it was signed stops it. Throws, so it is told. */
  function assertStillHere() {
    if (!destroyed) return;
    const lost = currentTab === 'recipes' && recipeForm.isFork;
    throw new Error(`Not published: you left before it was sent.${lost ? '' : ' It is saved in your drafts.'}`);
  }

  /** Asked from outside to show something else while a post goes out: not now. */
  function stillPosting(): boolean {
    if (posting) showToast('info', 'Still posting. Try again in a moment.');
    return posting;
  }

  function refusePostNow() {
    if (!rescheduling) return;
    errEl.textContent = postNowRefusedCopy(rescheduling, Math.floor(Date.now() / 1000));
    openMoreOptions('schedule', rescheduling.publishAt);
  }

  async function uploadStagedFirst(): Promise<boolean> {
    if (destroyed) return false;
    const from = startUploadHere();
    const tracked = media
      .filter((m) => SidecarCore.isStagedSlot(m) && m.localId)
      .map((m) => ({ localId: m.localId!, media: m }));
    const n = media.filter((m) => SidecarCore.isStagedSlot(m)).length;
    setPosting(true);
    postLabel.textContent = n === 1 ? 'Uploading picture\u2026' : `Uploading ${n} pictures\u2026`;
    refreshPostState();
    errEl.textContent = '';
    let ok = true;
    const uploadEnded = uploadStarted(from);
    try {
      await composer.finalizeMedia(media, mountOwner || me());
      for (const m of media) if (m && m.url) delete m.sourceUrl;
    } catch (e) {
      ok = false;
      if (!destroyed) {
        const err = e as { uploadFailed?: boolean; stagedMissing?: boolean; message?: string };
        if (err && (err.uploadFailed || err.stagedMissing)) {
          errEl.replaceChildren(...SidecarCore.uploadErrorParts(e));
        } else {
          errEl.textContent = err?.message || 'Could not upload the pictures.';
        }
      } else {
        showToast('error', `Not published: ${(e as Error)?.message || 'could not upload the pictures.'}`);
      }
    } finally {
      // Persist any already-finalized URLs for the same account so IndexedDB
      // blobs deleted during finalizeMedia are never left dangling in the draft.
      // After closing, patch only finished URLs matched by localId so stale
      // closed-composer text never overwrites newer edits or resurrects a deleted draft.
      if (!destroyed) {
        if (!closedByPost && (!mountOwner || me() === mountOwner)) saveNow();
      } else {
        landUploaded(from, tracked.filter((t) => Boolean(t.media.url)));
      }
      uploadEnded();
      setPosting(false);
      if (!destroyed) {
        renderThumbs();
        postLabel.textContent = postLabelText();
        refreshPostState();
        paintCount();
      }
    }
    if (ok && destroyed) {
      showToast('error', 'Not published: you left before it was sent. It is saved in your drafts.');
    }
    return ok && !destroyed;
  }

  async function publishArticleNow() {
    if (destroyed || posting) return;
    if (uploadsInFlight > 0) {
      errEl.textContent = 'Wait for your upload to finish before publishing.';
      return;
    }
    const problem = postValidation();
    if (problem) {
      errEl.textContent = problem;
      return;
    }
    const pubkey = mountOwner || me();
    const ndkInstance = get(ndk);
    if (live && !dryRunRequested() && (!ndkInstance || !ndkInstance.signer || !pubkey)) {
      errEl.textContent = 'Please sign in to publish.';
      return;
    }

    setPosting(true);
    postLabel.textContent = 'Publishing\u2026';
    refreshPostState();
    errEl.textContent = '';

    const opId = addPendingOp('Publishing article\u2026');
    try {
      const sentDraftId = articleForm.id;
      if (hasArticleUpload(articleForm.body)) {
        errEl.textContent = 'Wait for your upload to finish before posting.';
        return;
      }
      const cleanBody = stripArticleUploadingPlaceholders(articleForm.body).trim();
      const markdownContent = await addRelayHintsToMentions(cleanBody);
      assertStillHere();
      if (!markdownContent.trim()) {
        errEl.textContent = 'Article content cannot be empty.';
        return;
      }
      const identifier = resolvedArticleSlug();
      const nowSecs = Math.floor(Date.now() / 1000);
      const coverAlt = articleForm.cover ? articleForm.coverAlts[articleForm.cover] || '' : '';
      const tags = buildArticleEventTags({
        identifier,
        title: articleForm.title,
        subtitle: articleForm.summary,
        coverImage: articleForm.cover,
        coverAlt,
        tags: articleForm.topics,
        markdownContent,
        nowSecs
      });

      if (!live || dryRunRequested()) {
        console.info('[monocomposer dry-run article]', { kind: 30023, content: markdownContent, tags });
        showToast('success', 'Dry run: would publish article');
        errEl.textContent = 'Dry run: would publish article.';
        return;
      }

      const { getAuthManager } = await import('$lib/authManager');
      const authManager = getAuthManager();
      if (authManager) await askSigner(authManager.ensureNip46SignerReady());
      await assertMountOwnerForSign();
      assertStillHere();

      const event = new NDKEvent(ndkInstance!);
      event.kind = 30023;
      event.content = markdownContent;
      event.tags = tags;
      addClientTagToEvent(event);

      const articleRelayUrls = new Set<string>(RELAY_SETS.articles?.relays || []);
      for (const r of RELAY_SETS.default?.relays || []) articleRelayUrls.add(r);
      try {
        const outbox = await getOutboxRelays(pubkey);
        for (const r of outbox) articleRelayUrls.add(r);
      } catch {
        // Non-fatal: continue with article + default relays
      }

      await assertMountOwnerForSign();
      assertStillHere();
      await askSigner(event.sign());
      assertStillHere();

      const publishRelaySet = NDKRelaySet.fromRelayUrls([...articleRelayUrls], ndkInstance!, true);
      const publishPromise = event.publish(publishRelaySet);
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Publish timeout - please try again')), 30000)
      );
      await Promise.race([publishPromise, timeoutPromise]);

      const naddr = nip19.naddrEncode({
        identifier,
        pubkey,
        kind: 30023,
        relays: ['wss://relay.primal.net', 'wss://nos.lol']
      });

      if (sentDraftId && mountOwner && get(draftOwner) === mountOwner) {
        void deleteArticleDraft(sentDraftId);
      }
      if (articleForm.id === sentDraftId) loadArticleDraftIntoForm(createNewArticleDraft());
      const leftBefore = destroyed;
      tabDirty = false;
      closedByPost = true;
      showToast(
        'success',
        'Article published!',
        12000,
        leftBefore ? { label: 'View', href: `/reads/${naddr}` } : undefined
      );
      if (!destroyed) {
        if (opts.onClose) {
          opts.onClose();
        } else {
          setPane('reads');
        }
      }
      // Someone who has since left the page is not pulled back to it.
      if (!leftBefore) void goto(`/reads/${naddr}`);
    } catch (e) {
      failedToSend(
        e instanceof Error
          ? e.message
          : typeof e === 'string'
            ? e
            : 'Failed to publish article. Please check your connection and try again.'
      );
    } finally {
      removePendingOp(opId);
      setPosting(false);
      if (!destroyed) {
        postLabel.textContent = postLabelText();
        refreshPostState();
        paintDraftsCount();
      }
    }
  }

  /** Remembered with the draft too, so that publishing it later knows its own copy. */
  function setRecipeBasis(basis: RecipeBasis) {
    recipeForm.basis = basis;
    const stored = recipeForm.draftId ? getRecipeDraftWithSyncState(recipeForm.draftId) : undefined;
    if (!stored || !mountOwner || get(draftOwner) !== mountOwner) return;
    savingForm = true;
    try {
      saveRecipeDraft({ ...stored, basis }, stored.id, false);
    } finally {
      savingForm = false;
    }
  }

  let editDialog: RecipeEditDialog | null = null;
  function closeEditDialog() {
    if (!editDialog) return;
    editDialog.$destroy();
    editDialog = null;
    opts.onModalSuspend?.(false);
  }

  /** The edit wasn't published: the cook decides, or tries again. */
  function askAboutEdit(found: Exclude<FoundVersion, { status: 'newest' }>) {
    closeEditDialog();
    const { address } = recipeForm;
    opts.onModalSuspend?.(true);
    editDialog = new RecipeEditDialog({
      target: document.body,
      props: {
        found,
        // Once the dialog has given the focus back.
        onClose: () =>
          setTimeout(() => {
            if (!editDialog) return;
            closeEditDialog();
            // "Keep editing" is said over the review, so it leads past it.
            if (reviewing && !destroyed) setPreview('write');
          }),
        onGoOn: () => {
          closeEditDialog();
          // Something else is on screen by now.
          if (destroyed || recipeForm.address !== address) return;
          // Only what they were asked about. For anything newer still, they're asked again.
          if (found.status === 'newer') {
            const { id, created_at: at } = found.event;
            setRecipeBasis({ ...recipeForm.basis, version: { id, at } });
          } else if (found.status === 'deleted') {
            setRecipeBasis({ ...recipeForm.basis, deletedAt: found.at });
          }
          void publishRecipeNow(found.status === 'not-checked' ? found.silent : []);
        }
      }
    });
  }

  /** `silentBefore`: after Try again, the relays that didn't answer the first time. */
  async function publishRecipeNow(silentBefore: readonly string[] = []) {
    if (destroyed || posting) return;
    if (uploadsInFlight > 0) {
      errEl.textContent = 'Wait for your upload to finish before publishing.';
      return;
    }
    const problem = postValidation();
    if (problem) {
      errEl.textContent = problem;
      return;
    }
    const pubkey = mountOwner || me();
    const ndkInstance = get(ndk);
    if (live && !dryRunRequested() && (!ndkInstance || !ndkInstance.signer || !pubkey)) {
      errEl.textContent = 'Please sign in to publish.';
      return;
    }

    setPosting(true);
    postLabel.textContent = 'Publishing\u2026';
    recipeDuplicateHref = null;
    refreshPostState();
    errEl.textContent = '';

    const opId = addPendingOp('Publishing recipe\u2026');
    const stopped: Exclude<FoundVersion, { status: 'newest' }>[] = [];
    try {
      const md = buildRecipeMarkdown(recipeForm);
      const valid = validateMarkdownTemplate(md);
      if (typeof valid === 'string') {
        errEl.textContent = `Error: ${valid}`;
        return;
      }

      const place = recipeAddress(
        recipeForm.address,
        pubkey || '0'.repeat(64),
        recipeForm.title,
        recipeForm.draftId || ''
      );
      recipeForm.address = place.address;

      // Exact-source duplicate check for new recipes with a source URL
      if (!recipeForm.isFork && !isRecipeEdit(recipeForm, pubkey) && recipeForm.sourceUrl.trim() && ndkInstance && pubkey && live && !dryRunRequested()) {
        const dup = await findSourceDuplicate(ndkInstance, pubkey, recipeForm.sourceUrl, place.identifier);
        assertStillHere();
        if (dup) {
          recipeDuplicateHref = dup;
          errEl.textContent = 'You already published a recipe from this source URL.';
          setPreview('write'); // where the other one is linked
          return;
        }
      }

      const tags = buildRecipeEventTags(recipeForm, place.identifier);

      if (!live || dryRunRequested()) {
        console.info('[monocomposer dry-run recipe]', { kind: 30023, content: md, tags });
        showToast('success', 'Dry run: would publish recipe');
        errEl.textContent = 'Dry run: would publish recipe.';
        return;
      }

      const { getAuthManager } = await import('$lib/authManager');
      const authManager = getAuthManager();
      if (authManager) await askSigner(authManager.ensureNip46SignerReady());
      await assertMountOwnerForSign();
      assertStillHere();

      const isEdit = isRecipeEdit(recipeForm, pubkey);
      // A new recipe that was sent before may be out, and changed since.
      const mayReplace = isEdit || !!recipeForm.basis?.sent?.length;
      const maySend = async () => {
        const found = await beforePublishing(ndkInstance!, place.address, recipeForm.basis ?? {}, silentBefore);
        assertStillHere();
        // A new recipe isn't held back by relays that don't answer.
        if (found.status === 'newest' || (!isEdit && found.status === 'not-checked')) return true;
        stopped.push(found);
        return false;
      };
      if (mayReplace) {
        if (!(await maySend())) return;
        await assertMountOwnerForSign();
        assertStillHere();
      }

      const event = new NDKEvent(ndkInstance!);
      event.kind = 30023;
      event.content = md;
      event.tags = tags;
      addClientTagToEvent(event);

      if (mayReplace) {
        event.created_at = Math.max(Math.floor(Date.now() / 1000), newestDate(recipeForm.basis) + 1);
        // An anonymous post puts a throwaway key on ndk.signer for a moment.
        const swap = authManager?.getSignerSwap();
        await askSigner(event.sign(swap ? (swap.signer as NDKSigner) : ndkInstance!.signer));
        // A signer can take minutes, and a newer version may have been saved since.
        assertStillHere();
        if (signerAsks() && !(await maySend())) return;
        if (event.pubkey !== pubkey || me() !== pubkey) {
          throw new Error('Account changed before it was sent. Your draft is saved.');
        }
        recipeForm.basis = withSent(recipeForm.basis, { id: event.id, at: event.created_at });
      }

      // Persist draft right before publishing (for non-fork) so publishQueue can clean it up on retry success.
      let draftRef: { id: string; updatedAt: number } | undefined;
      if (!recipeForm.isFork && mountOwner && get(draftOwner) === mountOwner) {
        const saved = saveRecipeDraft(
          recipeDraftInputFromState(recipeForm),
          recipeForm.draftId || undefined,
          false
        );
        if (saved.draftId) {
          recipeForm.draftId = saved.draftId;
          recipeForm.address = saved.draft.address;
          draftRef = { id: saved.draftId, updatedAt: saved.draft.updatedAt };
          if (saved.stored) tellRecipeDraft(saved.draftId);
        }
      }

      // An edit is signed already. Signed here, not in the queue: one the signer never answered isn't
      // queued, so it can't go out later on its own.
      if (!mayReplace) {
        await assertMountOwnerForSign();
        assertStillHere();
        await askSigner(event.sign());
        assertStillHere();
      }

      const publishResult = await publishQueue.publishWithRetry(event, 'all', draftRef);
      // It may have reached a relay all the same.
      if (!publishResult.success && !mayReplace && event.sig && event.created_at) {
        setRecipeBasis(withSent(recipeForm.basis, { id: event.id, at: event.created_at }));
      }
      const naddr = nip19.naddrEncode({
        identifier: place.identifier,
        pubkey: event.pubkey || pubkey,
        kind: 30023
      });

      if (publishResult.success) {
        if (draftRef && mountOwner && get(draftOwner) === mountOwner) {
          deletePublishedRecipeDraft(draftRef);
        }
        recipePublished = { naddr, title: recipeForm.title.trim() || 'Untitled recipe' };
        recipeQueued = null;
        recipeForm.draftId = null;
        tellRecipeDraft(null);
        tabDirty = false;
        closedByPost = true;
        showToast('success', 'Recipe published!');
        opts.onRecipePublished?.({ naddr, title: recipePublished.title, queued: false });
        if (!destroyed) {
          if (showPreview) showPreview = false;
          paintPane('recipes', false);
        }
      } else if (publishResult.queued) {
        recipeQueued = {
          draftId: draftRef?.id ?? null,
          address: formatCoordinate({ kind: 30023, pubkey: event.pubkey || pubkey, identifier: place.identifier }),
          naddr,
          title: recipeForm.title.trim() || 'Untitled recipe'
        };
        savedEl.replaceChildren();
        if (!destroyed) {
          errEl.textContent = draftRef
            ? "Relays were slow to respond \u2014 we'll keep trying in the background and your draft is safe."
            : "Relays were slow to respond \u2014 we'll keep trying in the background.";
        }
        showToast('info', 'Recipe queued for background publishing');
        opts.onRecipePublished?.({ naddr, title: recipeForm.title.trim() || 'Untitled recipe', queued: true });
      } else {
        failedToSend(publishResult.error || 'Failed to publish recipe. Please try again.');
      }
    } catch (e) {
      failedToSend(
        e instanceof Error
          ? e.message
          : typeof e === 'string'
            ? e
            : 'Failed to publish recipe. Please check your connection and try again.'
      );
    } finally {
      removePendingOp(opId);
      setPosting(false);
      if (!destroyed) {
        postLabel.textContent = postLabelText();
        refreshPostState();
        paintDraftsCount();
        if (stopped[0]) askAboutEdit(stopped[0]);
      }
    }
  }

  /** One press is one post: the checks below wait on storage, and a second press
   *  in that gap would send it twice. */
  async function onPost() {
    if (destroyed || posting || checkingPost) return;
    checkingPost = true;
    try {
      await checkAndPost();
    } finally {
      checkingPost = false;
      if (!destroyed) paintSwitch();
    }
  }

  /** A note doesn't go to people, or without pictures, the screen didn't show when Post was pressed. */
  function sendChangedElsewhere(): boolean {
    if (isReplyMode || rescheduling) return false;
    const stored = activeId ? loadDrafts(mountOwner)[activeId] : undefined;
    const pictures = media.length;
    takeRestored(stored, false);
    if (media.length > pictures) {
      takeSend(stored?.send);
      errEl.textContent = 'Pictures saved with this draft on your phone were added. Check it, then press Post again.';
      return true;
    }
    if (!takeSend(stored?.send)) return false;
    errEl.textContent = 'How this is sent was changed on another device or tab. Check it, then press Post again.';
    return true;
  }

  async function checkAndPost() {
    if (uploadsInFlight > 0) {
      errEl.textContent = 'Wait for your upload to finish before posting.';
      return;
    }
    if (repeatAsked !== null && Date.now() < repeatHoldUntil) return;
    if (countdownRaf !== null) {
      // Pressing the filling bar is "Post now".
      stopCountdown();
      void publishNow(pendingFingerprint);
      return;
    }
    if (live && !dryRunRequested() && !me()) {
      if (opts.onRequestSignIn) {
        saveNow();
        opts.onRequestSignIn();
      } else {
        errEl.textContent = 'Please sign in to post.';
      }
      return;
    }
    if (currentTab === 'recipes' || currentTab === 'reads') {
      if (!reviewing) startReview();
      else if (Date.now() - reviewedAt < REVIEW_HOLD_MS) return;
      else if (currentTab === 'recipes') void publishRecipeNow();
      else void publishArticleNow();
      return;
    }
    if (rescheduling && scheduledAt === null) {
      refusePostNow();
      return;
    }
    if (sendChangedElsewhere()) return;
    const problem = postValidation();
    if (problem) {
      errEl.textContent = problem;
      return;
    }
    // An http:// link holds the first press (createHttpOffer); the next posts it as is.
    if (editorApi.holdForHttp(postLabelText())) return;
    // A staged picture missing from IndexedDB stops Post before countdown or upload.
    if (currentTab === 'notes' && (await SidecarCore.missingStagedMedia(media)).length) {
      if (destroyed) return;
      errEl.textContent = 'A picture in this post is no longer saved in this browser. Remove it, or add it again.';
      renderThumbs();
      return;
    }
    if (destroyed) return;
    // Ask once before posting the same note again within 15 minutes.
    let fp = '';
    try {
      fp = await SidecarCore.postFingerprint(
        me(),
        { text: editorApi.getText(), media, poll: currentTab === 'polls' ? pollDraft : null },
        isReplyMode ? replyTargetEvent : currentTab === 'notes' ? replyTo : null
      );
    } catch {
      fp = '';
    }
    if (destroyed) return;
    if (fp && repeatAsked !== fp) {
      const at = recentlyPostedAt(fp);
      if (at) {
        repeatAsked = fp;
        repeatHoldUntil = Date.now() + REPEAT_HOLD_MS;
        postLabel.textContent = postLabelText();
        refreshPostState();
        if (repeatHoldTimer) clearTimeout(repeatHoldTimer);
        repeatHoldTimer = setTimeout(() => {
          repeatHoldTimer = null;
          if (!destroyed) refreshPostState();
        }, REPEAT_HOLD_MS + 20);
        errEl.textContent = `You posted this ${SidecarCore.relTime(at)}.`;
        return;
      }
    }
    // Staged pictures upload before the countdown so the countdown is the final wait
    // and any upload failure stays in the editor with uploaded URLs preserved.
    if (currentTab === 'notes' && SidecarCore.hasStaged(media) && !(await uploadStagedFirst())) return;
    if (destroyed) return;
    if (uploadsInFlight > 0) {
      errEl.textContent = 'Wait for your upload to finish before posting.';
      return;
    }
    pendingFingerprint = fp;
    clearRepeatAsked();
    errEl.textContent = '';
    const settings = get(timerSettings);
    if (scheduledAt === null && countdownOn(settings) && settings.postCountdownSecs > 0) {
      startCountdown(settings.postCountdownSecs);
    } else {
      void publishNow(fp);
    }
  }

  /** Replies wait only when "Include replies" is on too. */
  function countdownOn(s: TimerSettings): boolean {
    return s.postCountdownEnabled && (!isReplyMode || s.postCountdownIncludesReplies);
  }

  /** The send countdown's own button, beside Post wherever Post can wait: the
   *  seconds when it will, the clock alone when it is off. */
  function paintWait() {
    const s = get(timerSettings);
    const on = countdownOn(s) && s.postCountdownSecs > 0;
    waitBtn.hidden =
      (currentTab !== 'notes' && currentTab !== 'polls') ||
      scheduledAt !== null ||
      !!rescheduling ||
      countdownRaf !== null;
    waitBtn.replaceChildren(ph(ClockIcon, on ? 16 : 20));
    if (on) waitBtn.append(document.createTextNode(`${s.postCountdownSecs}s`));
    waitBtn.title = on ? `Send countdown: ${s.postCountdownSecs} seconds` : 'Send countdown: off';
    waitBtn.setAttribute('aria-label', waitBtn.title);
  }

  function startCountdown(secs: number) {
    if (destroyed) return;
    const started = performance.now();
    cancelBtn.hidden = false;
    postBtn.classList.add('mono-post--counting');
    const tick = () => {
      if (destroyed) {
        stopCountdown();
        return;
      }
      const remaining = Math.max(0, secs - (performance.now() - started) / 1000);
      postBtn.style.setProperty('--fill', `${(1 - remaining / secs) * 100}%`);
      const label = `Post now (${Math.ceil(remaining)}s)`;
      postLabel.textContent = label;
      postLabelFill.textContent = label;
      if (remaining <= 0) {
        stopCountdown();
        void publishNow(pendingFingerprint);
        return;
      }
      countdownRaf = requestAnimationFrame(tick);
    };
    tick();
    paintWait();
    refreshPostState();
  }

  /** The countdown ends without sending, and says why. */
  function stopSend(why: string) {
    if (countdownRaf === null || destroyed) return;
    stopCountdown();
    errEl.textContent = `Not sent, because ${why}. Press Post when it is ready.`;
  }

  function stopCountdown() {
    if (countdownRaf !== null) cancelAnimationFrame(countdownRaf);
    countdownRaf = null;
    if (destroyed) return;
    const hadFocus = document.activeElement === cancelBtn;
    cancelBtn.hidden = true;
    postBtn.classList.remove('mono-post--counting');
    postBtn.style.removeProperty('--fill');
    postLabel.textContent = postLabelText();
    postLabelFill.textContent = '';
    paintWait();
    refreshPostState();
    if (hadFocus) postBtn.focus();
  }

  function clearAfterPublish() {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    if (activeId) {
      const r = removeDraft(loadDrafts(mountOwner), loadBlanks(mountOwner), activeId);
      storeDrafts(r.all, r.blanks, mountOwner);
      activeId = null;
      if (mountOwner && me() === mountOwner) void syncDrafts();
    }
    session = { id: null };
    blankSinceOpen = false;
    editorApi.setText('');
    media.length = 0;
    replyTo = null;
    isSensitive = false;
    scheduledAt = null;
    schedulePickerInitialAt = null;
    rescheduling = null;
    replacesUnsent = null;
    initialQuotedEvent = null;
    paintReschedBanner();
    paintReplySlot();
    paintOptionChips();
    renderThumbs();
    paintDraftsCount();
    savedEl.textContent = '';
    tabDirty = false;
    clearRepeatAsked();
    if (pollDraft) {
      pollDraft = null;
      pollConfiguredAt = undefined;
      if (currentTab === 'polls') setPane('polls');
    }
  }

  /** Whatever goes wrong on the way, it is said and the composer is let go. */
  async function publishNow(fingerprint = '') {
    if (destroyed || posting) return;
    const mine = sendCount + 1;
    try {
      await buildAndPublish(fingerprint);
    } catch (e) {
      failedToSend(String((e as Error)?.message || e));
    } finally {
      // On /create the next post can be on its way by now: that one isn't ours to let go.
      if (posting && sendCount === mine) {
        setPosting(false);
        if (!destroyed) {
          postLabel.textContent = postLabelText();
          refreshPostState();
        }
      }
    }
  }

  async function buildAndPublish(fingerprint: string) {
    if (uploadsInFlight > 0) {
      errEl.textContent = 'Wait for your upload to finish before posting.';
      return;
    }
    if (rescheduling && scheduledAt === null) {
      refusePostNow();
      return;
    }
    if (sendChangedElsewhere()) return;
    const problem = postValidation();
    if (problem) {
      errEl.textContent = problem;
      return;
    }
    const asPoll = currentTab === 'polls' && !!pollDraft;
    // Fail closed if any staged picture was added after onPost began.
    if (!asPoll && SidecarCore.hasStaged(media)) {
      if (!(await uploadStagedFirst())) return;
      if (destroyed) return;
      if (SidecarCore.hasStaged(media)) {
        errEl.textContent = 'A picture in this post could not be uploaded. Try again.';
        return;
      }
      if (sendChangedElsewhere()) return; // while they went up
    }
    if (uploadsInFlight > 0) {
      errEl.textContent = 'Wait for your upload to finish before posting.';
      return;
    }
    const scheduleTime = scheduledAt;
    if (scheduleTime !== null) {
      const problemNow = submitTimeProblem(scheduleTime, Math.floor(Date.now() / 1000));
      if (problemNow) {
        errEl.textContent =
          problemNow === 'too_soon'
            ? scheduleTime <= Date.now() / 1000
              ? 'The time this was set for has passed. Pick a new one, or press Clear to post it now.'
              : 'Pick a time at least 5 minutes from now, or press Clear to post it now.'
            : 'Pick a time within the next 90 days.';
        openMoreOptions('schedule');
        return;
      }
    }
    // One mine at a time: the miner keeps a single worker, and a second
    // post would wait unseen behind the first.
    if (scheduleTime === null && powBits !== null && get(miningOp)) {
      errEl.textContent = 'Still mining your last post. One at a time.';
      return;
    }
    // An upload above takes a while, and the note can be emptied meanwhile.
    const changed = postValidation();
    if (changed) {
      errEl.textContent = changed;
      return;
    }
    setPosting(true);
    // The button says where the post is; nothing repeats it beside it.
    // Signing first, since a remote signer can keep it waiting there.
    postLabel.textContent = 'Signing…';
    refreshPostState();
    errEl.textContent = '';
    const nowSecs = Math.floor(Date.now() / 1000);
    const activeRelayMode: ScheduleRelayMode = relayMode;
    // A bare npub/nevent becomes its nostr: form first, so it tags and
    // renders as a reference.
    const text = SidecarCore.linkBareRefs(composer.serializeEditor(editorApi.editor), deps.NT);
    let reply: { kind: number; tags: string[][] } | null = null;
    if (!asPoll && replyTo) {
      const hints: Record<string, string> = {};
      try {
        const hintAuthors = SidecarCore.replyHintAuthors(replyTo as unknown as Record<string, unknown>);
        if (hintAuthors.length) {
          const outboxMap = await Promise.race([
            getOutboxRelaysMany(hintAuthors),
            new Promise<Map<string, string[]>>((res) => setTimeout(() => res(new Map()), 1500))
          ]);
          for (const [pk, urls] of outboxMap) {
            if (urls && urls[0]) hints[pk] = urls[0];
          }
        }
      } catch {
        // Relay hints are optional; publish proceeds with empty hint slots if lookup fails.
      }
      assertStillHere();
      reply = SidecarCore.replyTags(replyTo as unknown as Record<string, unknown>, me(), hints);
    }
    const proseWithQuotes = SidecarCore.proseWithQuotes(text, asPoll ? [] : media);
    // What the text tags: a p per person mentioned or quoted, a q per quoted
    // note (including a quote that sits in the attachments), a t per hashtag.
    const body = SidecarCore.noteBodyTags(proseWithQuotes, deps.NT, reply ? reply.tags : []);
    const pTags = (body.p as string[][]).map((t) => [...t]);
    const qTags = (body.q as string[][]).map((t) => [...t]);
    // Enrich initial quoted event's q tag with relay hint + author p tag.
    if (!asPoll && initialQuotedEvent && proseWithQuotes.includes(initialQuotedEvent.nevent)) {
      const qEv = initialQuotedEvent.event;
      const observed = observedEventRelays(qEv);
      // Optional, as above.
      const relayHint = (await resolveAuthorRelayHint(qEv.pubkey, observed).catch(() => null)) || '';
      assertStillHere();
      const existingQ = qTags.find((t) => t[0] === 'q' && t[1] === qEv.id);
      if (existingQ) {
        if (!existingQ[2] && relayHint) existingQ[2] = relayHint;
        if (!existingQ[3] && qEv.pubkey) existingQ[3] = qEv.pubkey;
      } else {
        qTags.push(['q', qEv.id, relayHint, qEv.pubkey]);
      }
      if (qEv.pubkey && !pTags.some((t) => t[0] === 'p' && t[1] === qEv.pubkey)) {
        pTags.push(['p', qEv.pubkey]);
      }
    }
    const hashtagTags = buildHashtagTags(proseWithQuotes);
    // The person's own emoji (NIP-30), wherever a poll or a note can show one.
    const withEmoji = [text, ...(asPoll ? (pollDraft as PollDraft).options : [])].join('\n');
    const known = new Set(allCustomEmoji().map((e) => e.shortcode));
    if ([...withEmoji.matchAll(/:([\w-]+):/g)].some((m) => !known.has(m[1]))) {
      // Posted before they were read: a moment for them, not more.
      await Promise.race([loadCustomEmoji(), new Promise((res) => setTimeout(res, 3000))]);
      assertStillHere();
    }
    const emojiTags = customEmojiTags(withEmoji);
    const pollRelays =
      activeRelayMode === 'pantry'
        ? [PANTRY_RELAY_URL]
        : chosenRelays.size
          ? [...chosenRelays]
          : allRelays;
    const pollData = asPoll
      ? buildMonoPollEventData({
          poll: pollDraft as PollDraft,
          nowSecs,
          scheduleTime,
          pubkey: me(),
          relays: pollRelays,
          configuredAt: pollConfiguredAt
        })
      : null;

    if (isReplyMode && replyContext) {
      const replyContent = SidecarCore.composeNoteContent(text, media);
      const replyExtraTags: string[][] = [
        ...(isSensitive ? [['content-warning', '']] : []),
        ...pTags,
        ...qTags,
        ...hashtagTags,
        ...emojiTags,
        ...SidecarCore.imetaTagsForMedia(media),
        ...(replyContext.extraTags || [])
      ];

      if (!live || dryRunRequested()) {
        console.info('[monocomposer dry-run reply]', {
          parentEvent: replyContext.parentEvent.id,
          replyTo: replyContext.replyTo?.id,
          content: replyContent,
          extraTags: replyExtraTags,
          powBits
        });
        showToast('success', 'Dry run: would publish reply');
        errEl.textContent = 'Dry run: would publish reply.';
        setPosting(false);
        postLabel.textContent = postLabelText();
        refreshPostState();
        return;
      }

      if (powBits !== null) {
        await assertMountOwnerForSign();
        assertStillHere();
        saveNow();
        const draftSnapshot = {
          text: editorApi.getText(),
          media: toReplyMediaAttachments(media),
          poll: null,
          send: sendChoices()
        };
        const bits = powBits;
        if (draftTimer) {
          clearTimeout(draftTimer);
          draftTimer = null;
        }
        editorApi.setText('');
        media.length = 0;
        pollDraft = null;
        pollConfiguredAt = undefined;
        isSensitive = false;
        renderThumbs();
        savedEl.textContent = '';
        tabDirty = false;
        clearRepeatAsked();
        setPosting(false);
        postLabel.textContent = postLabelText();
        refreshPostState();
        void startMinedReply({
          ndk: get(ndk),
          parentEvent: replyContext.parentEvent,
          replyTo: replyContext.replyTo,
          content: replyContent,
          extraTags: replyExtraTags,
          bits,
          draft: draftSnapshot,
          pubkey: mountOwner || me(),
          onPosted: replyContext.onPosted ?? null,
          suppressSuccessToast: replyContext.suppressSuccessToast
        });
        if (opts.onClose) {
          closedByPost = true;
          opts.onClose();
        }
        return;
      }

      if (replyDraftKey) beginReplyPublish(replyDraftKey);
      const opId = addPendingOp('Posting reply...');
      try {
        const { getAuthManager } = await import('$lib/authManager');
        const authManager = getAuthManager();
        if (authManager) await askSigner(authManager.ensureNip46SignerReady());
        await assertMountOwnerForSign();
        assertStillHere();

        postLabel.textContent = 'Posting…';
        const { event: posted } = await postComment(get(ndk), {
          parentEvent: replyContext.parentEvent,
          replyTo: replyContext.replyTo,
          content: replyContent,
          extraTags: replyExtraTags,
          signingStrategy: 'explicit-with-timeout',
          askSigner,
          beforeSign: async () => {
            await assertMountOwnerForSign();
            assertStillHere();
          }
        });
        if (replyDraftKey) deleteReplyDraft(replyDraftKey);
        rememberPosted(fingerprint);
        clearAfterPublish();
        if (!replyContext.suppressSuccessToast) {
          const noteLink = posted.id ? eventIdPath(posted.id) : null;
          showToast(
            'success',
            'Reply published',
            12000,
            noteLink ? { label: 'View', href: noteLink } : undefined
          );
        }
        try {
          replyContext.onPosted?.(posted);
        } catch (cbErr) {
          console.error('[monocomposer] reply onPosted failed:', cbErr);
        }
        if (!destroyed && opts.onClose) {
          closedByPost = true;
          opts.onClose();
          return;
        }
      } catch (e) {
        console.error('[monocomposer] reply post failed:', e);
        const why = e instanceof PostCommentError && e.code === 'sign-failed' ? e.cause : e;
        const msg =
          why instanceof SignerSilentError ||
          (why instanceof Error && /Account changed|^Not published/i.test(why.message))
            ? why.message
            : "Couldn't post reply — please try again.";
        if (!destroyed) errEl.textContent = msg;
        showToast('error', msg);
      } finally {
        if (replyDraftKey) endReplyPublish(replyDraftKey);
        removePendingOp(opId);
        setPosting(false);
        if (!destroyed) {
          postLabel.textContent = postLabelText();
          refreshPostState();
        }
      }
      return;
    }

    const template = {
      kind: pollData ? pollData.kind : reply ? reply.kind : 1,
      // A poll carries no attachments (the core keeps the two apart); a
      // note's pictures ride in its content, as the preview shows them.
      content: asPoll ? text : SidecarCore.composeNoteContent(text, media),
      created_at: nowSecs,
      tags: [
        // The app's own tag, with its NIP-89 handler (as everything else it
        // publishes): clients show "via Zap Cooking" with its name and logo.
        ['client', CLIENT_TAG_IDENTIFIER, ZAP_COOKING_HANDLER_ADDRESS],
        ...(isSensitive ? [['content-warning', '']] : []),
        ...(reply ? reply.tags : []),
        ...pTags,
        ...qTags,
        ...hashtagTags,
        ...emojiTags,
        ...(pollData
          ? pollData.tags
          : // NIP-92: each described picture's words, and what the file says
            // about itself (type, size), for the client that draws it.
            SidecarCore.imetaTagsForMedia(media))
      ]
    };

    if (scheduleTime !== null) {
      const when = formatScheduleTime(scheduleTime, nowSecs);
      if (!live || dryRunRequested()) {
        console.info('[monocomposer dry-run schedule]', { ...template, created_at: scheduleTime, relayMode: activeRelayMode });
        showToast('success', `Dry run: would schedule for ${when}`);
        errEl.textContent = `Dry run: would schedule for ${when}.`;
        setPosting(false);
        postLabel.textContent = postLabelText();
        refreshPostState();
        return;
      }
      try {
        const { getAuthManager } = await import('$lib/authManager');
        const authManager = getAuthManager();
        if (authManager) await askSigner(authManager.ensureNip46SignerReady());
        await assertMountOwnerForSign();
        assertStillHere();

        const $ndk = get(ndk);
        const ev = new NDKEvent($ndk);
        ev.kind = template.kind;
        ev.content = template.content;
        ev.tags = template.tags as string[][];

        postLabel.textContent = rescheduling ? 'Rescheduling…' : 'Scheduling…';
        const outcome = await scheduleComposedNote(
          ev,
          scheduleTime,
          activeRelayMode,
          {
            signForSchedule: async (eventToSign, at) => {
              await assertMountOwnerForSign();
              return askSigner(signForSchedule(eventToSign, at));
            },
            scheduleEvent: async (signedEv, schedOpts) => {
              await assertMountOwnerForSign();
              if (destroyed) {
                throw new Error('Composer closed before scheduling.');
              }
              return scheduleEvent(signedEv, schedOpts);
            }
          },
          rescheduling
        );
        if (outcome.ok) {
          const replaces = replacesUnsent ? [replacesUnsent] : [];
          for (const id of replaces) await publishQueue.discard(id);
          window.dispatchEvent(new CustomEvent('zc:scheduled-changed'));
          const wasResched = !!rescheduling;
          clearAfterPublish();
          // Rare: the new one is stored but the original could not be canceled.
          const bothScheduled = outcome.replacement === 'original_still_scheduled';
          const msg = bothScheduled
            ? `Scheduled for ${when}, but the original is still scheduled too. Cancel it in Scheduled so it isn't posted twice.`
            : wasResched
              ? `Rescheduled for ${when}`
              : `Scheduled for ${when}`;
          const tellScheduled = () =>
            showToast(bothScheduled ? 'error' : 'success', msg, bothScheduled ? 20000 : 12000, {
              label: 'View scheduled',
              href: '/my-kitchen/scheduled'
            });
          if (!destroyed && opts.onClose) {
            tellScheduled();
            closedByPost = true;
            opts.onClose();
            return;
          }
          tellScheduled();
          if (!destroyed) errEl.textContent = bothScheduled ? msg : `${msg}.`;
        } else if (!destroyed && rescheduling && originalIsSettled(outcome)) {
          errEl.textContent = `${scheduleErrorCopy(outcome)} Nothing was changed, and your text is still here. Scheduling or posting it now makes a new post.`;
          rescheduling = null;
          session.temporary = false;
          paintReschedBanner();
          window.dispatchEvent(new CustomEvent('zc:scheduled-changed'));
        } else {
          failedToSend(scheduleErrorCopy(outcome));
          if (!destroyed && outcome.code === 'bad_publish_time') openMoreOptions('schedule');
        }
      } catch (e) {
        failedToSend(String((e as Error).message || e));
      } finally {
        setPosting(false);
        if (!destroyed) {
          postLabel.textContent = postLabelText();
          refreshPostState();
        }
      }
      return;
    }

    if (powBits !== null) {
      handOffToMiner(template, powBits, asPoll, fingerprint, activeRelayMode, replacesUnsent);
      return;
    }

    const useCustomRelaySubset =
      activeRelayMode === 'all' && (!!pickedRelays || chosenRelays.size < allRelays.length);

    if (live && !dryRunRequested() && !useCustomRelaySubset) {
      const replaces = replacesUnsent ? [replacesUnsent] : [];
      const wasPoll = asPoll;
      const opId = addPendingOp('Posting...');
      let closedEarly = false;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        setPosting(false);
        if (!destroyed) {
          postLabel.textContent = postLabelText();
          refreshPostState();
        }
      };
      const closeOnce = () => {
        if (closedEarly) return;
        closedEarly = true;
        rememberPosted(fingerprint);
        clearAfterPublish();
        if (destroyed) return;
        if (opts.onClose) {
          closedByPost = true;
          opts.onClose();
        } else {
          // On /create it stays open. The post is safe, so it's ready for the
          // next one, however long the signer takes.
          release();
        }
      };
      // Once it's ready for the next post, that one's messages aren't written over.
      const stillHere = () => !destroyed && !opts.onClose && !posting;
      const fail = (msg: string) => (released ? showToast('error', msg) : failedToSend(msg));
      try {
        const { getAuthManager } = await import('$lib/authManager');
        const authManager = getAuthManager();
        if (authManager) await askSigner(authManager.ensureNip46SignerReady());
        await assertMountOwnerForSign();
        assertStillHere();

        const $ndk = get(ndk);
        const ev = new NDKEvent($ndk);
        ev.kind = template.kind;
        ev.content = template.content;
        ev.tags = template.tags as string[][];
        ev.created_at = template.created_at;

        postLabel.textContent = 'Posting…';
        const result = await publishQueue.publishWithRetry(
          ev,
          activeRelayMode,
          undefined,
          replaces,
          closeOnce
        );
        if (result.success) {
          const noteLink = ev.id ? eventIdPath(ev.id) : null;
          showToast(
            'success',
            wasPoll ? 'Poll posted' : 'Note published',
            12000,
            noteLink ? { label: 'View', href: noteLink } : undefined
          );
          closeOnce();
          if (stillHere()) errEl.textContent = wasPoll ? 'Poll posted.' : 'Note published.';
        } else if (result.queued) {
          showToast('info', QUEUED_COPY, 5000);
          closeOnce();
          if (stillHere()) errEl.textContent = QUEUED_COPY;
        } else {
          fail(result.error || 'Failed to publish.');
        }
      } catch (e) {
        fail(String((e as Error).message || e));
      } finally {
        removePendingOp(opId);
        release();
      }
      return;
    }

    await assertMountOwnerForSign();
    assertStillHere();
    const signed = await askSigner(signAuth(template, mountOwner) as Promise<SidecarEvent>);
    assertStillHere();
    await actuallyPublish(signed, fingerprint, activeRelayMode);
  }

  // ── proof of work: mined in the background ───────────────────
  // A mine can take the better part of a minute, so the composer does not
  // wait for it, as the old composer did not: the draft is saved and kept,
  // the composer clears and closes, and the mine runs on in the app's
  // mining indicator (with Stop). Mined BEFORE it is signed, since the
  // signature covers the id; signed exactly as mined (the host signs the
  // event as built). The draft goes only once the relays have the note: a
  // stopped mine or a failed publish leaves it to open again.
  function handOffToMiner(
    template: Record<string, unknown>,
    bits: number,
    wasPoll: boolean,
    fingerprint: string,
    mode: ScheduleRelayMode,
    unsentId: string | null
  ) {
    const postingOwner = mountOwner || me();
    const dry = !live || dryRunRequested();
    // As chosen now: the composer can be on another note by the time it is mined.
    const relays = relaysToSend(mode);
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    saveNow();
    const draftId = activeId;
    if (!dry) {
      // The editor lets go of the draft before it clears, so clearing it
      // writes nothing; the stored copy stays until the note is out.
      activeId = null;
      session = { id: null };
      editorApi.setText('');
      media.length = 0;
      renderThumbs();
      if (pollDraft) {
        pollDraft = null;
        pollConfiguredAt = undefined;
        if (currentTab === 'polls') setPane('polls');
      }
      replyTo = null;
      replacesUnsent = null;
      initialQuotedEvent = null;
      paintReplySlot();
      savedEl.textContent = '';
      tabDirty = false;
      clearRepeatAsked();
    }
    setPosting(false);
    postLabel.textContent = postLabelText();
    refreshPostState();
    paintDraftsCount();
    void mineAndPost(template, bits, draftId, wasPoll, fingerprint, mode, unsentId, postingOwner, dry, relays);
    if (!dry && opts.onClose) {
      closedByPost = true;
      opts.onClose();
    }
  }

  async function mineAndPost(
    template: Record<string, unknown>,
    bits: number,
    draftId: string | null,
    wasPoll: boolean,
    fingerprint: string,
    mode: ScheduleRelayMode,
    unsentId: string | null,
    postingOwner: string,
    dry: boolean,
    relays: string[]
  ) {
    startMiningOp(bits, powCancel);
    let signed: SidecarEvent;
    try {
      const mined = await minePow(
        {
          pubkey: postingOwner,
          created_at: template.created_at as number,
          kind: template.kind as number,
          tags: (template.tags as string[][]).map((t) => [...t]),
          content: template.content as string
        },
        bits,
        (p) => reportMiningBest(p.best)
      );
      if (postingOwner && me() !== postingOwner) {
        endMiningOp();
        showToast('info', 'Account changed while mining. Post cancelled; your draft is saved.', 6000);
        return;
      }
      markMiningFound();
      // A long mine re-stamps created_at; the mined tags carry the nonce.
      signed = await signerAnswer(
        signAuth(
          {
            ...template,
            tags: mined.event.tags,
            created_at: mined.event.created_at
          },
          postingOwner
        ) as Promise<SidecarEvent>
      );
    } catch (e) {
      endMiningOp();
      if (isPowCanceled(e)) showToast('info', 'Mining stopped. Your draft is saved.', 5000);
      else if (e instanceof SignerSilentError) showToast('error', "Your signing app didn't answer, so nothing was sent. Your draft is saved.");
      else showToast('error', `${String((e as Error).message || e)}. Your draft is saved.`);
      return;
    }
    endMiningOp();
    if (postingOwner && me() !== postingOwner) {
      showToast('info', 'Account changed before publishing. Post cancelled; your draft is saved.', 6000);
      return;
    }
    const opId = addPendingOp('Posting...');
    try {
      const report = await doPublish(signed, mode, postingOwner, dry, relays);
      if (dry) {
        showToast(
          'info',
          `Dry run: mined (${bits} bits) and signed, not sent to relays. Your draft is still saved.`,
          6000
        );
        return;
      }
      if (!report.accepted.length) {
        showToast('error', 'No relay accepted it. Your draft is saved.');
        return;
      }
      rememberPosted(fingerprint);
      if (unsentId) await publishQueue.discard(unsentId);
      if (draftId) {
        const r = removeDraft(loadDrafts(postingOwner), loadBlanks(postingOwner), draftId);
        storeDrafts(r.all, r.blanks, postingOwner);
        if (postingOwner && me() === postingOwner) void draftSync.sync({ pull: false });
      }
      const noteLink = typeof signed.id === 'string' ? eventIdPath(signed.id) : null;
      showToast(
        'success',
        `${wasPoll ? 'Poll posted' : 'Posted'} with ${bits} bits of proof of work. Sent to ${report.accepted.length} of ${report.total} relays.`,
        12000,
        noteLink ? { label: 'View', href: noteLink } : undefined
      );
    } catch (e) {
      showToast('error', `${String((e as Error).message || e)}. Your draft is saved.`);
    } finally {
      removePendingOp(opId);
      // The drafts badge, if the composer is still on screen.
      if (root.isConnected) paintDraftsCount();
    }
  }

  async function actuallyPublish(
    signed: SidecarEvent,
    fingerprint = '',
    mode: ScheduleRelayMode = relayMode
  ) {
    postLabel.textContent = 'Posting…';
    const dry = !live || dryRunRequested();
    try {
      const report = await doPublish(signed, mode, mountOwner, dry);
      if (dry) {
        const msg = `Dry run: signed event was not sent to relays (${report.total} configured). Your draft is still saved.`;
        showToast('info', msg, 6000);
        if (!destroyed) errEl.textContent = msg;
        return;
      }
      if (!report.accepted.length) {
        failedToSend('No relay accepted it. It is still saved as a draft.');
        return;
      }
      rememberPosted(fingerprint);
      if (replacesUnsent) await publishQueue.discard(replacesUnsent);
      const wasPoll = !!pollDraft;
      clearAfterPublish();
      const sent = `Sent to ${report.accepted.length} of ${report.total} relays.`;
      const noteLink = typeof signed.id === 'string' ? eventIdPath(signed.id) : null;
      if (opts.onClose) {
        // Posted: the composer's job is done, so it goes, and the word that
        // it went out stays on the page behind it.
        showToast(
          'success',
          `${wasPoll ? 'Poll posted' : 'Posted'}. ${sent}`,
          12000,
          noteLink ? { label: 'View', href: noteLink } : undefined
        );
        closedByPost = true;
        if (!destroyed) opts.onClose();
        return;
      }
      if (!destroyed) errEl.textContent = sent;
    } catch (e) {
      failedToSend(String((e as Error).message || e));
    } finally {
      setPosting(false);
      if (!destroyed) {
        postLabel.textContent = postLabelText();
        refreshPostState();
      }
    }
  }

  // ── the editor (Notes and Polls share it) ────────────────────
  const editorApi = composer.createMentionEditor({
    placeholder: replyContext?.placeholder || (isReplyMode ? 'Write a reply...' : 'What are you eating, cooking, or loving?'),
    onChange: () => {
      draftSaveSoon();
      refreshPostState();
      paintCount();
      syncMediaDrawer();
    },
    onAttachUrl: (url: string) => {
      // A poll's question carries no attachments: a link in it stays a link.
      if (editorTab === 'polls') return;
      SidecarCore.removeUrlFromEditor(editorApi.editor, url);
      if (!media.some((m) => m && m.url === url)) {
        SidecarCore.addMedia(media, { url, isVideo: SidecarCore.urlIsVideo(url) });
      }
      editorApi.sync();
      renderThumbs();
      draftSaveSoon();
    },
    onNotice: (msg: string) => {
      if (msg) showToast('error', msg);
    },
    onFiles: (files: File[], info?: { pasted?: boolean }) => {
      if (editorTab === 'polls') {
        showToast('info', 'In a poll, pictures go on the options.');
        return;
      }
      const uploadable = files.filter(
        (f) => f.type.startsWith('image/') || f.type.startsWith('video/')
      );
      if (!uploadable.length) return;
      void uploadFiles(uploadable, { pasted: !!info?.pasted });
    },
    onPasteText: (plain: string) => {
      if (editorTab === 'polls') return false;
      const quotes = SidecarCore.quoteEntriesFromPaste(plain, media);
      if (!quotes.length) return false;
      media.push(...(quotes as { url: string }[]));
      renderThumbs();
      draftSaveSoon();
      paintCount();
      refreshPostState();
      // A note no relay shows us does not stay a quote: it goes back into the
      // text after what was already written (never in place of it), and the
      // toast says why. As Sidecar does.
      composer.checkPastedQuote(quotes[0], () => {
        const at = media.indexOf(quotes[0] as DraftMedia);
        if (at < 0) return; // already removed or replaced: nothing to undo
        media.splice(at, 1);
        closeAltEditor(false);
        const ref = String((quotes[0] as DraftMedia).quote || plain);
        const words = editorApi.getText().replace(/\s+$/, '');
        editorApi.setText(words ? words + '\n\n' + ref : ref);
        editorApi.sync();
        draftSaveSoon();
        paintCount();
        renderThumbs();
        refreshPostState();
        showToast('info', 'Couldn’t find that note, so it was pasted as text.');
      });
      return true;
    }
  });

  // ── the segment row (the kept icons) ─────────────────────────
  // Built once, before the poll editor: the core's poll editor paints at
  // construction and reaches for the media button (a poll and attachments
  // are one or the other), so that button has to exist already. Each tab
  // shows its own subset; nothing is rebuilt on a tab switch.
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/*,video/*';
  fileInput.multiple = true;
  fileInput.style.display = 'none';
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) void uploadFiles(Array.from(fileInput.files));
    fileInput.value = '';
  });

  function segment(Icon: ComponentType, title: string, onclick: () => void, disabled = false) {
    const b = iconButton(Icon, title, 'tool-btn mono-icon-btn mono-seg');
    b.disabled = disabled;
    b.addEventListener('click', onclick);
    return b;
  }
  const toggleRelays = () => {
    if (relayPopover.hidden) renderRelayPopover();
    else closeRelayPopover();
  };
  // An opened picker is brought into view above the pinned Post button
  // (its scroll-margin clears the footer); on a tall editor it opened out
  // of sight below it.
  const revealPicker = (wrap: HTMLElement) =>
    requestAnimationFrame(() => {
      if (!wrap.classList.contains('hidden')) wrap.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  const segs = {
    camera: segment(ImageIcon, 'Add a picture or video', () => {
      closeRelayPopover();
      closeMoreOptions();
      fileInput.click();
    }),
    gif: segment(GifIcon, 'GIF search', () => {
      closeRelayPopover();
      closeMoreOptions();
      // Below the button row, full width, as Sidecar seats it (inside the
      // row it was only as wide as its contents).
      if (gifPicker.wrap.previousElementSibling !== actionsEl) actionsEl.after(gifPicker.wrap);
      gifPicker.addBtn.click();
      revealPicker(gifPicker.wrap);
    }),
    emoji: segment(SmileyIcon, 'Emoji', () => {
      closeRelayPopover();
      closeMoreOptions();
      // Below the button row, full width, as Sidecar seats it (inside the
      // row it was only as wide as its contents).
      if (emojiPicker.wrap.previousElementSibling !== actionsEl) actionsEl.after(emojiPicker.wrap);
      emojiPicker.addBtn.click();
      revealPicker(emojiPicker.wrap);
    }),
    relays: segment(GlobeIcon, 'Where this posts', toggleRelays),
    more: segment(DotsThreeIcon, 'More options', () => {
      if (moreLayer.hidden || moreAnchor !== segs.more) openMoreOptions('main');
      else closeMoreOptions();
    })
  };
  segs.more.classList.add('mono-more-btn');
  segs.more.setAttribute('data-mono', 'more-btn');
  segs.more.setAttribute('aria-haspopup', 'dialog');
  segs.more.setAttribute('aria-expanded', 'false');
  const moreDotEl = document.createElement('span');
  moreDotEl.className = 'mono-more-dot';
  moreDotEl.hidden = true;
  moreDotEl.setAttribute('aria-hidden', 'true');
  segs.more.replaceChildren(ph(DotsThreeIcon, 22, 'bold'), moreDotEl);

  const SEGS_BY_TAB: Record<MonoTab, (keyof typeof segs)[]> = {
    notes: ['camera', 'gif', 'emoji', 'relays', 'more'],
    polls: ['emoji', 'relays', 'more'],
    recipes: [],
    reads: []
  };
  actionsEl.prepend(fileInput, ...Object.values(segs));

  // Proof of work for THIS note: seeded from Settings and never written back.
  let powBits: number | null = null;
  let powSettingSeen: number | null | undefined = undefined;
  void loadTimerSettings();

  function paintOptionChips() {
    paintWait();
    paintSwitch();
    const activePow = scheduledAt === null && powBits !== null;
    const anyActive = isSensitive || activePow || scheduledAt !== null;
    moreDotEl.hidden = !anyActive;
    segs.more.classList.toggle('on', (!moreLayer.hidden && moreAnchor === segs.more) || anyActive);
    segs.relays.classList.toggle('on', !relayPopover.hidden || relayMode === 'pantry');

    optChipsEl.replaceChildren();
    if (currentTab !== 'notes' && currentTab !== 'polls') {
      optChipsEl.hidden = true;
      return;
    }

    const addChip = (
      Icon: ComponentType,
      label: string,
      onOpen: () => void,
      onClear: () => void,
      clearLabel: string
    ) => {
      const chip = document.createElement('span');
      chip.className = 'mono-opt-chip';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'mono-opt-chip-open';
      openBtn.append(ph(Icon, 13, 'bold'), document.createTextNode(label));
      openBtn.addEventListener('click', onOpen);
      const xBtn = document.createElement('button');
      xBtn.type = 'button';
      xBtn.className = 'mono-opt-chip-x';
      xBtn.setAttribute('aria-label', clearLabel);
      xBtn.title = clearLabel;
      xBtn.append(ph(XIcon, 11, 'bold'));
      xBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const hadFocus = document.activeElement === xBtn;
        onClear();
        if (hadFocus) segs.more.focus(); // its chip is gone
      });
      chip.append(openBtn, xBtn);
      optChipsEl.appendChild(chip);
    };

    if (relayMode === 'pantry') {
      addChip(
        StorefrontIcon,
        'Pantry only',
        () => renderRelayPopover(),
        () => {
          useAllRelays();
          if (!relayPopover.hidden) renderRelayPopover();
        },
        'Switch back to all relays'
      );
    }
    if (isSensitive) {
      addChip(
        EyeSlashIcon,
        'Sensitive (NSFW)',
        () => openMoreOptions('main'),
        () => {
          isSensitive = false;
          sendChanged();
          paintOptionChips();
          if (!moreLayer.hidden) renderMoreOptions();
        },
        'Remove sensitive warning'
      );
    }
    if (activePow && powBits !== null) {
      addChip(
        PickaxeIcon,
        `PoW ${powBits}b`,
        () => openMoreOptions('main'),
        () => {
          powBits = null;
          paintOptionChips();
          if (!moreLayer.hidden) renderMoreOptions();
        },
        'Turn off proof of work'
      );
    }
    if (scheduledAt !== null) {
      const when = formatScheduleTime(scheduledAt, Math.floor(Date.now() / 1000));
      addChip(
        CalendarBlankIcon,
        when,
        () => openMoreOptions('schedule'),
        () => {
          scheduledAt = null;
          sendChanged();
          postLabel.textContent = postLabelText();
          paintOptionChips();
          if (!moreLayer.hidden) renderMoreOptions();
        },
        rescheduling ? 'Clear the new time' : 'Clear schedule'
      );
    }

    optChipsEl.hidden = optChipsEl.childElementCount === 0;
  }

  // What opened the menu, which it opens above: ⋯, or the clock beside Post.
  let moreAnchor: HTMLElement = segs.more;

  function positionMorePopover() {
    if (moreLayer.hidden) return;
    if (moreAnchor.hidden) return;
    if (window.matchMedia('(max-width: 640px)').matches) {
      moreSheet.style.removeProperty('bottom');
      moreSheet.style.removeProperty('left');
      return;
    }
    const sheetRect = sheetEl.getBoundingClientRect();
    const btnRect = moreAnchor.getBoundingClientRect();
    const bottom = Math.max(12, sheetRect.bottom - btnRect.top + 10);
    const room = sheetRect.width - moreSheet.offsetWidth - 12;
    const left = Math.max(12, Math.min(btnRect.left - sheetRect.left, room));
    moreSheet.style.bottom = `${Math.round(bottom)}px`;
    moreSheet.style.left = `${Math.round(left)}px`;
  }

  function closeMoreOptions(restoreFocus = false) {
    if (moreLayer.hidden) return;
    moreLayer.hidden = true;
    moreView = 'main';
    schedulePickerInitialAt = null;
    segs.more.setAttribute('aria-expanded', 'false');
    waitBtn.setAttribute('aria-expanded', 'false');
    paintOptionChips();
    if (restoreFocus) (moreAnchor.hidden ? postBtn : moreAnchor).focus();
  }

  function openMoreOptions(
    view: MoreView = 'main',
    pickerAt: number | null = null,
    anchor: HTMLElement = segs.more
  ) {
    closeRelayPopover();
    moreAnchor.setAttribute('aria-expanded', 'false');
    moreAnchor = anchor;
    moreView = view;
    schedulePickerInitialAt = pickerAt;
    moreLayer.hidden = false;
    anchor.setAttribute('aria-expanded', 'true');
    renderMoreOptions();
    paintOptionChips();
    positionMorePopover();
    requestAnimationFrame(positionMorePopover);
  }

  function renderMoreOptions() {
    moreSheet.replaceChildren();
    const viewName =
      moreView === 'schedule' ? 'Schedule post' : moreView === 'countdown' ? 'Send countdown' : 'More options';
    moreSheet.setAttribute('aria-label', viewName);
    moreSheet.classList.toggle('is-countdown', moreView === 'countdown');

    const grabber = document.createElement('div');
    grabber.className = 'mono-more-grabber';
    grabber.setAttribute('aria-hidden', 'true');
    moreSheet.appendChild(grabber);

    const head = document.createElement('div');
    head.className = 'mono-more-head';
    const headLeft = document.createElement('div');
    headLeft.className = 'mono-more-head-left';

    if (moreView === 'schedule') {
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'mono-more-icon-btn';
      backBtn.setAttribute('aria-label', 'Back to More options');
      backBtn.append(ph(ArrowLeftIcon, 16, 'bold'));
      backBtn.addEventListener('click', () => {
        moreView = 'main';
        renderMoreOptions();
        positionMorePopover();
      });
      headLeft.appendChild(backBtn);
    }

    const title = document.createElement('h3');
    title.className = 'mono-more-title';
    title.textContent = viewName;
    headLeft.appendChild(title);

    const closeBtnEl = document.createElement('button');
    closeBtnEl.type = 'button';
    closeBtnEl.className = 'mono-more-icon-btn';
    closeBtnEl.setAttribute('aria-label', 'Close menu');
    closeBtnEl.append(ph(XIcon, 15, 'bold'));
    closeBtnEl.addEventListener('click', () => closeMoreOptions(true));

    head.append(headLeft, closeBtnEl);
    moreSheet.appendChild(head);

    if (moreView === 'schedule') {
      const nowSecs = Math.floor(Date.now() / 1000);
      const bounds = pickerBounds(nowSecs);
      const initialAt = scheduledAt ?? schedulePickerInitialAt ?? Math.ceil((nowSecs + 3600) / 300) * 300;

      const body = document.createElement('div');
      body.className = 'mono-sched-body';

      const lbl = document.createElement('label');
      lbl.className = 'mono-sched-label';
      lbl.htmlFor = 'mono-sched-input';
      lbl.textContent = 'Post at';

      const input = document.createElement('input');
      input.id = 'mono-sched-input';
      input.className = 'mono-sched-input';
      input.type = 'datetime-local';
      input.min = toLocalInputValue(bounds.min);
      input.max = toLocalInputValue(bounds.max);
      input.value = toLocalInputValue(Math.min(Math.max(initialAt, bounds.min), bounds.max));

      const presets = document.createElement('div');
      presets.className = 'mono-sched-presets';
      const in1h = Math.ceil((nowSecs + 3600) / 60) * 60;
      const tmrw = new Date((nowSecs + 86400) * 1000);
      tmrw.setHours(9, 0, 0, 0);
      const tmrw9 = Math.floor(tmrw.getTime() / 1000);
      for (const [text, ts] of [
        ['In 1 hour', in1h],
        ['Tomorrow 9 AM', tmrw9]
      ] as [string, number][]) {
        const pb = document.createElement('button');
        pb.type = 'button';
        pb.className = 'mono-more-pill';
        pb.textContent = text;
        pb.addEventListener('click', () => {
          input.value = toLocalInputValue(ts);
          validate(true);
        });
        presets.appendChild(pb);
      }

      const hint = document.createElement('p');
      hint.className = 'mono-sched-hint';
      hint.textContent = 'Your local time. 5 minutes to 90 days ahead.';

      const validate = (quiet = false): number | null => {
        const picked = fromLocalInputValue(input.value);
        if (picked === null) {
          if (!quiet) {
            hint.textContent = 'Choose a valid date and time.';
            hint.classList.add('is-err');
          }
          return null;
        }
        const prob = pickedTimeProblem(picked, Math.floor(Date.now() / 1000));
        if (prob === 'too_soon') {
          hint.textContent = 'Pick a time at least 5 minutes from now.';
          hint.classList.add('is-err');
          return null;
        }
        if (prob === 'too_far') {
          hint.textContent = 'Pick a time within the next 90 days.';
          hint.classList.add('is-err');
          return null;
        }
        hint.textContent = `Will post ${formatScheduleTime(picked, Math.floor(Date.now() / 1000))}.`;
        hint.classList.remove('is-err');
        return picked;
      };

      input.addEventListener('input', () => validate(true));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const picked = validate();
          if (picked !== null) {
            scheduledAt = picked;
            sendChanged();
            postLabel.textContent = postLabelText();
            closeMoreOptions(true);
          }
        }
      });

      const footer = document.createElement('div');
      footer.className = 'mono-sched-actions';
      if (scheduledAt !== null) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'mono-sched-clear';
        clearBtn.textContent = 'Clear';
        clearBtn.addEventListener('click', () => {
          scheduledAt = null;
          sendChanged();
          postLabel.textContent = postLabelText();
          closeMoreOptions(true);
        });
        footer.appendChild(clearBtn);
      }
      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'mono-sched-done';
      doneBtn.textContent = 'Done';
      doneBtn.addEventListener('click', () => {
        const picked = validate();
        if (picked === null) return;
        scheduledAt = picked;
        sendChanged();
        postLabel.textContent = postLabelText();
        closeMoreOptions(true);
      });
      footer.appendChild(doneBtn);

      body.append(lbl, input, presets, hint, footer);
      moreSheet.appendChild(body);
      return;
    }

    const list = document.createElement('div');
    list.className = 'mono-more-list';

    const makeRow = (rowOpts: {
      icon: ComponentType;
      label: string;
      sub?: string;
      subAccent?: boolean;
      kind: 'chevron' | 'switch';
      checked?: boolean;
      disabled?: boolean;
      testId: string;
      onClick: () => void;
    }) => {
      const row = document.createElement('div');
      row.className = 'mono-more-row' + (rowOpts.checked ? ' is-on' : '');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mono-more-row-main';
      btn.setAttribute('data-mono', rowOpts.testId);
      if (rowOpts.kind === 'switch') {
        btn.setAttribute('role', 'switch');
        btn.setAttribute('aria-checked', String(!!rowOpts.checked));
      }
      if (rowOpts.disabled) btn.disabled = true;

      const ico = document.createElement('span');
      ico.className = 'mono-more-row-ico';
      ico.append(ph(rowOpts.icon, 20));

      const copy = document.createElement('span');
      copy.className = 'mono-more-row-copy';
      const lbl = document.createElement('span');
      lbl.className = 'mono-more-row-label';
      lbl.textContent = rowOpts.label;
      copy.appendChild(lbl);
      if (rowOpts.sub) {
        const sub = document.createElement('span');
        sub.className = 'mono-more-row-sub' + (rowOpts.subAccent ? ' is-accent' : '');
        sub.textContent = rowOpts.sub;
        copy.appendChild(sub);
      }

      const end = document.createElement('span');
      end.className = 'mono-more-row-end';
      if (rowOpts.kind === 'switch') {
        const sw = document.createElement('span');
        sw.className = 'mono-switch' + (rowOpts.checked ? ' is-on' : '');
        sw.setAttribute('aria-hidden', 'true');
        end.appendChild(sw);
      } else {
        end.append(ph(CaretRightIcon, 16, 'bold'));
      }

      btn.append(ico, copy, end);
      btn.addEventListener('click', rowOpts.onClick);
      row.appendChild(btn);
      return row;
    };

    // The clock beside Post opens this one setting, and ⋯ leaves it out.
    if (moreView === 'countdown') {
      const tSettings = get(timerSettings);
      const timerRow = makeRow({
        icon: ClockIcon,
        label: isReplyMode ? 'Wait before replying' : 'Wait before posting',
        sub: countdownOn(tSettings)
          ? `You have ${tSettings.postCountdownSecs} seconds to cancel.`
          : isReplyMode
            ? 'Replies go out right away.'
            : 'Posts go out right away.',
        kind: 'switch',
        checked: countdownOn(tSettings),
        testId: 'more-countdown',
        onClick: () => {
          const cur = get(timerSettings);
          const on = !countdownOn(cur);
          // In a reply this is "Include replies": off leaves the countdown on for posts.
          void saveTimerSettings(
            isReplyMode
              ? { ...cur, postCountdownEnabled: on || cur.postCountdownEnabled, postCountdownIncludesReplies: on }
              : { ...cur, postCountdownEnabled: on }
          );
          renderMoreOptions();
          positionMorePopover();
        }
      });
      if (countdownOn(tSettings)) {
        const subRow = document.createElement('div');
        subRow.className = 'mono-more-subrow';
        for (const secs of [5, 10, 15, 30]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'mono-more-pill' + (tSettings.postCountdownSecs === secs ? ' on' : '');
          b.textContent = `${secs}s`;
          b.addEventListener('click', () => {
            void saveTimerSettings({ ...get(timerSettings), postCountdownSecs: secs });
            renderMoreOptions();
          });
          subRow.appendChild(b);
        }
        timerRow.appendChild(subRow);
      }
      list.appendChild(timerRow);
      moreSheet.appendChild(list);
      return;
    }

    // 1. Mark as sensitive (NSFW / NIP-36 content-warning)
    list.appendChild(
      makeRow({
        icon: EyeSlashIcon,
        label: 'Mark as sensitive',
        sub: isSensitive ? 'Adds NSFW content warning tag' : undefined,
        subAccent: isSensitive,
        kind: 'switch',
        checked: isSensitive,
        testId: 'more-nsfw',
        onClick: () => {
          isSensitive = !isSensitive;
          sendChanged();
          paintOptionChips();
          renderMoreOptions();
        }
      })
    );

    // 2. Proof of work (toggle + difficulty pills)
    const powDisabled = scheduledAt !== null;
    const powOn = !powDisabled && powBits !== null;
    const powRow = makeRow({
      icon: PickaxeIcon,
      label: 'Proof of work',
      sub: powDisabled
        ? 'Off while a schedule time is set.'
        : powOn && powBits !== null
          ? `${powBits} bits · ${powLevelFor(powBits).cost}`
          : 'Mine proof of work into this note.',
      kind: 'switch',
      checked: powOn,
      disabled: powDisabled,
      testId: 'more-pow',
      onClick: () => {
        if (powDisabled) return;
        powBits = powBits !== null ? null : (powSettingSeen ?? 16);
        paintOptionChips();
        renderMoreOptions();
        positionMorePopover();
      }
    });
    if (powOn && powBits !== null) {
      const subRow = document.createElement('div');
      subRow.className = 'mono-more-subrow';
      for (const lvl of POW_LEVELS) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mono-more-pill' + (powBits === lvl.bits ? ' on' : '');
        b.textContent = `${lvl.bits}`;
        b.title = `${lvl.bits} bits · ${lvl.cost}`;
        b.addEventListener('click', () => {
          powBits = lvl.bits;
          paintOptionChips();
          renderMoreOptions();
        });
        subRow.appendChild(b);
      }
      powRow.appendChild(subRow);
    }
    list.appendChild(powRow);

    // 3. Schedule post (not applicable to replies)
    if (!isReplyMode) {
      const schedSub =
        scheduledAt !== null ? formatScheduleTime(scheduledAt, Math.floor(Date.now() / 1000)) : undefined;
      list.appendChild(
        makeRow({
          icon: CalendarBlankIcon,
          label: 'Schedule post',
          sub: schedSub,
          subAccent: scheduledAt !== null,
          kind: 'chevron',
          checked: scheduledAt !== null,
          testId: 'more-schedule',
          onClick: () => {
            moreView = 'schedule';
            renderMoreOptions();
            positionMorePopover();
          }
        })
      );
    }

    moreSheet.appendChild(list);
  }

  moreLayer.addEventListener('click', (e) => {
    if (e.target === moreLayer) closeMoreOptions(true);
  });

  const unsubPow = timerSettings.subscribe((t) => {
    const fromSettings = isPowBits(t.powBits) ? t.powBits : null;
    if (fromSettings !== powSettingSeen) {
      powSettingSeen = fromSettings;
      powBits = opts.initialPow !== undefined ? opts.initialPow : fromSettings;
    }
    paintOptionChips();
    if (!moreLayer.hidden && moreView !== 'schedule') renderMoreOptions();
  });

  function paintSegments() {
    const shown = SEGS_BY_TAB[currentTab].filter((name) => {
      if (isReplyMode && name === 'relays') return false;
      if (isReplyMode && replyContext?.allowGif === false && name === 'gif') return false;
      return true;
    });
    for (const [name, b] of Object.entries(segs)) {
      b.style.display = shown.includes(name as keyof typeof segs) ? '' : 'none';
    }
    actionsEl.style.display = shown.length ? '' : 'none';
    closeMoreOptions();
    paintOptionChips();
  }

  // ── polls: the same draft, raised on the Polls tab ──────────
  const unusedMediaBtn = document.createElement('button');
  const pollEditor = SidecarCore.buildPollEditor({
    poll: () => pollDraft,
    setPoll: (p: unknown) => {
      pollDraft = p;
      pollConfiguredAt = p ? Math.floor(Date.now() / 1000) : undefined;
    },
    changed: () => {
      pollConfiguredAt = Math.floor(Date.now() / 1000);
      draftSaveSoon();
      refreshPostState();
    },
    isReply: () => false,
    hasMedia: () => media.length > 0,
    // The poll editor hides this while there is a poll. Here the tab decides which
    // buttons show, and a reply keeps its poll while it is written as a note.
    mediaBtn: () => unusedMediaBtn,
    gif: () => null
  });

  const basePollPaint = pollEditor.paint.bind(pollEditor);
  // Pictures on their way to an option. Removing an option moves the ones after it.
  const optionUploads = new Set<{ from: EditorSession; idx: number }>();
  function decoratePollOptions() {
    const p = pollDraft as PollDraft | null;
    if (!p) return;
    const isZap = !!p.zapPoll?.enabled;
    const listEl = pollEditor.wrap.querySelector<HTMLElement>('.poll-options');
    if (!listEl) return;
    const rows = Array.from(listEl.querySelectorAll<HTMLElement>('.poll-option'));
    rows.forEach((row, idx) => {
      row.querySelector('.mono-poll-opt-img-btn')?.remove();
      row.querySelector('.mono-poll-opt-img-wrap')?.remove();
      // Keep optionImages aligned when Sidecar removes an option row.
      const rmBtn = row.querySelector<HTMLButtonElement>('.poll-option-x');
      if (rmBtn && !rmBtn.dataset.monoImgHooked) {
        rmBtn.dataset.monoImgHooked = '1';
        rmBtn.addEventListener(
          'click',
          () => {
            if (p.optionImages && idx < p.optionImages.length) {
              p.optionImages.splice(idx, 1);
            }
            for (const u of optionUploads) {
              if (u.from !== session && sessionKey(u.from) !== (sessionKey(session) || undefined)) continue;
              if (u.idx === idx) u.idx = -1;
              else if (u.idx > idx) u.idx--;
            }
            queueMicrotask(() => decoratePollOptions());
          },
          true
        );
      }
      if (isZap) return;
      const imgUrl = p.optionImages?.[idx];
      if (imgUrl) {
        const wrap = document.createElement('div');
        wrap.className = 'mono-poll-opt-img-wrap';
        const img = document.createElement('img');
        img.src = imgUrl;
        img.alt = `Option ${idx + 1} image`;
        img.referrerPolicy = 'no-referrer';
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'mono-poll-opt-img-x';
        clearBtn.title = 'Remove option image';
        clearBtn.setAttribute('aria-label', `Remove image for option ${idx + 1}`);
        clearBtn.append(ph(XIcon, 10, 'bold'));
        clearBtn.addEventListener('click', () => {
          if (p.optionImages) p.optionImages[idx] = undefined;
          draftSaveSoon();
          refreshPostState();
          decoratePollOptions();
        });
        wrap.append(img, clearBtn);
        if (rmBtn) rmBtn.before(wrap);
        else row.appendChild(wrap);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mono-poll-opt-img-btn';
        btn.title = 'Add image to option';
        btn.setAttribute('aria-label', `Add image to option ${idx + 1}`);
        btn.append(ph(ImageIcon, 15));
        btn.addEventListener('click', () => {
          const inp = document.createElement('input');
          inp.type = 'file';
          inp.accept = 'image/*';
          inp.onchange = async () => {
            const file = inp.files?.[0];
            if (!file) return;
            btn.disabled = true;
            const upload = { from: startUploadHere(), idx };
            const asStarted = JSON.parse(JSON.stringify(p)) as PollDraft;
            optionUploads.add(upload);
            uploadsInFlight++;
            refreshPostState();
            try {
              const uploaded = await uploadImage(get(ndk), file);
              if (upload.idx >= 0) {
                const kept = patchEditorDraft(upload.from, (draft) => {
                  // Left before anything in it was saved: this is the first thing.
                  const poll = (draft.poll ??= asStarted);
                  if (upload.idx >= poll.options.length) return;
                  poll.optionImages = [...(poll.optionImages || [])];
                  poll.optionImages[upload.idx] = uploaded;
                });
                if (!kept && !upload.from.temporary) {
                  showToast('error', 'Your picture uploaded, but the poll it was for is gone.');
                }
              }
            } catch (err) {
              showToast('error', err instanceof Error ? err.message : 'Could not upload option image.');
            } finally {
              optionUploads.delete(upload);
              uploadsInFlight--;
              if (!destroyed) refreshPostState();
              if (btn.isConnected) btn.disabled = false;
            }
          };
          inp.click();
        });
        if (rmBtn) rmBtn.before(btn);
        else row.appendChild(btn);
      }
    });
  }

  function decoratePollEditor() {
    const p = pollDraft as PollDraft | null;
    if (!p) return;
    pollEditor.wrap.querySelector('.mono-zap-poll-card')?.remove();
    const isZap = !!p.zapPoll?.enabled;
    const card = document.createElement('div');
    card.className = 'mono-zap-poll-card' + (isZap ? ' is-on' : '');
    const head = document.createElement('label');
    head.className = 'mono-zap-poll-head';
    const left = document.createElement('span');
    left.className = 'mono-zap-poll-label';
    left.append(ph(ZapIcon, 16, 'fill'), document.createTextNode('Zap Poll'));
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = isZap;
    toggle.setAttribute('data-mono', 'zap-poll-toggle');
    toggle.addEventListener('change', () => {
      if (toggle.checked) {
        p.zapPoll = {
          enabled: true,
          minSats: p.zapPoll?.minSats ?? 21,
          maxSats: p.zapPoll?.maxSats ?? 21000
        };
      } else {
        delete p.zapPoll;
      }
      draftSaveSoon();
      refreshPostState();
      decoratePollEditor();
    });
    head.append(left, toggle);
    card.appendChild(head);

    const sub = document.createElement('p');
    sub.className = 'mono-zap-poll-sub';
    sub.textContent = isZap
      ? 'Voters cast votes by zapping sats (kind 6969).'
      : 'Turn on to let voters vote with Lightning zaps instead of a standard NIP-88 poll.';
    card.appendChild(sub);

    if (isZap && p.zapPoll) {
      const satsRow = document.createElement('div');
      satsRow.className = 'mono-zap-poll-sats';
      const minLbl = document.createElement('label');
      minLbl.textContent = 'Min sats';
      const minInp = document.createElement('input');
      minInp.type = 'number';
      minInp.min = '1';
      minInp.value = String(p.zapPoll.minSats ?? 21);
      minInp.setAttribute('data-mono', 'zap-poll-min');
      minInp.addEventListener('input', () => {
        if (!p.zapPoll) return;
        p.zapPoll.minSats = Math.max(1, parseInt(minInp.value, 10) || 1);
        draftSaveSoon();
      });
      minLbl.appendChild(minInp);

      const maxLbl = document.createElement('label');
      maxLbl.textContent = 'Max sats (optional)';
      const maxInp = document.createElement('input');
      maxInp.type = 'number';
      maxInp.min = '0';
      maxInp.placeholder = 'No max';
      maxInp.value = p.zapPoll.maxSats ? String(p.zapPoll.maxSats) : '';
      maxInp.setAttribute('data-mono', 'zap-poll-max');
      maxInp.addEventListener('input', () => {
        if (!p.zapPoll) return;
        const parsed = parseInt(maxInp.value, 10);
        p.zapPoll.maxSats = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
        draftSaveSoon();
      });
      maxLbl.appendChild(maxInp);

      satsRow.append(minLbl, maxLbl);
      card.appendChild(satsRow);
    }

    pollEditor.wrap.prepend(card);
    const addOptBtn = pollEditor.wrap.querySelector<HTMLButtonElement>('.poll-add-option');
    if (addOptBtn && !addOptBtn.dataset.monoImgHooked) {
      addOptBtn.dataset.monoImgHooked = '1';
      addOptBtn.addEventListener('click', () => queueMicrotask(() => decoratePollOptions()));
    }
    decoratePollOptions();
  }

  pollEditor.paint = () => {
    basePollPaint();
    decoratePollEditor();
  };
  pollEditor.addBtn.addEventListener('click', () => queueMicrotask(() => decoratePollEditor()));

  // ── emoji and GIF pickers (the core's own) ───────────────────
  const emojiPicker = SidecarCore.buildEmojiPicker({
    onPick: (ch: string) => editorApi.insertText(ch),
    onClose: () => editorApi.focus()
  });
  // The person's own packs (NIP-30): a tab each, before the standard ones, and in search.
  const ownTabs: HTMLButtonElement[] = [];
  const emojiTabsEl = emojiPicker.wrap.querySelector('.emoji-tabs') as HTMLElement | null;
  const emojiGridEl = emojiPicker.wrap.querySelector('.emoji-grid') as HTMLElement | null;
  const emojiSearchEl = emojiPicker.wrap.querySelector('.emoji-picker-search') as HTMLInputElement | null;
  function ownEmojiCell(e: CustomEmoji): HTMLButtonElement {
    const name = `:${e.shortcode}:`;
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'emoji-cell mono-own-emoji';
    cell.title = name;
    cell.setAttribute('aria-label', name);
    cell.append(emojiImage(name, e.url));
    cell.addEventListener('mousedown', (ev) => ev.preventDefault()); // keeps the caret
    cell.addEventListener('click', () => {
      editorApi.insertText(name);
      emojiPicker.close();
    });
    return cell;
  }
  const unsubPacks = emojiPacks.subscribe((packs) => {
    const open = ownTabs.findIndex((tab) => tab.classList.contains('active'));
    for (const tab of ownTabs.splice(0)) tab.remove();
    for (const pack of packs) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'emoji-tab mono-own-tab';
      tab.title = pack.title;
      tab.setAttribute('aria-label', pack.title);
      tab.append(emojiImage(pack.title, pack.emojis[0].url));
      tab.addEventListener('click', () => {
        if (emojiSearchEl) emojiSearchEl.value = '';
        for (const other of emojiTabsEl?.children ?? []) other.classList.toggle('active', other === tab);
        emojiGridEl?.replaceChildren(...pack.emojis.map(ownEmojiCell));
      });
      ownTabs.push(tab);
    }
    // After the standard ones in the page (the picker counts its tabs), before them on screen.
    emojiTabsEl?.append(...ownTabs);
    emojiTabsEl?.classList.toggle('mono-has-own', packs.length > 0);
    ownTabs[open]?.click();
  });
  let ownSearch: ReturnType<typeof setTimeout> | null = null;
  emojiSearchEl?.addEventListener('input', () => {
    if (ownSearch) clearTimeout(ownSearch);
    // Just after the picker has shown its own answer (120 ms).
    ownSearch = setTimeout(() => {
      const q = emojiSearchEl.value.trim().toLowerCase().replace(/:/g, '');
      if (!q || !emojiPicker.isOpen()) return;
      const hits = allCustomEmoji().filter((e) => e.shortcode.toLowerCase().includes(q)).slice(0, 40);
      if (!hits.length) return;
      emojiGridEl?.querySelector('.emoji-none')?.remove();
      emojiGridEl?.prepend(...hits.map(ownEmojiCell));
    }, 140);
  });
  void loadCustomEmoji().then(() => {
    if (!destroyed && showPreview && (currentTab === 'notes' || currentTab === 'polls')) setPreview('preview');
  });
  const gifPicker = SidecarCore.buildGifPicker({
    onPick: (gif: { url: string; title?: string }) => {
      if (!media.some((m) => m.url === gif.url)) SidecarCore.addMedia(media, { url: gif.url, isVideo: false });
      renderThumbs();
      draftSaveSoon();
    }
  });

  // ── recipes and reads: the forms ─────────────────────────────
  function field(labelText: string, input: HTMLElement): HTMLElement {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'margin:10px 0';
    const label = document.createElement('div');
    label.textContent = labelText;
    label.style.cssText = 'font-size:12px;font-weight:600;color:var(--muted,#999);margin-bottom:4px';
    wrap.append(label, input);
    return wrap;
  }

  function textInput(placeholder: string, value: string, oninput: (v: string) => void): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.value = value;
    input.style.cssText =
      'width:100%;box-sizing:border-box;background:var(--bg-2,#191a1c);border:1px solid var(--border,#333);border-radius:10px;padding:10px 12px;color:var(--text,#fff);font:inherit';
    input.addEventListener('input', () => {
      oninput(input.value);
      draftSaveSoon();
    });
    return input;
  }

  function areaInput(placeholder: string, value: string, oninput: (v: string) => void, rows = 3): HTMLTextAreaElement {
    const area = document.createElement('textarea');
    area.placeholder = placeholder;
    area.rows = rows;
    area.value = value;
    area.style.cssText =
      'width:100%;box-sizing:border-box;background:var(--bg-2,#191a1c);border:1px solid var(--border,#333);border-radius:10px;padding:10px 12px;color:var(--text,#fff);font:inherit;resize:vertical';
    area.addEventListener('input', () => {
      oninput(area.value);
      draftSaveSoon();
    });
    return area;
  }

  function coverPicker(optsCover: {
    kind: 'photo' | 'image';
    getUrl: () => string;
    setUrl: (url: string) => void;
    getAlt?: () => string;
    setAlt?: (alt: string) => void;
    /** Taken when work starts: sets its result on the draft it was for. */
    later: () => {
      setUrl: (url: string) => boolean;
      setAlt: (url: string, alt: string) => boolean;
    };
  }): HTMLElement {
    const { kind, getUrl, setUrl, getAlt, setAlt } = optsCover;
    const labelNoun = kind === 'photo' ? 'cover photo' : 'cover image';
    const badgeText = kind === 'photo' ? 'Cover photo' : 'Cover image';
    const wrap = document.createElement('div');
    wrap.className = 'mono-lf-cover-wrap';

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.hidden = true;

    const dropBtn = document.createElement('button');
    dropBtn.type = 'button';
    dropBtn.className = 'mono-lf-drop';
    const ico = document.createElement('span');
    ico.className = 'mono-lf-drop-ico';
    ico.appendChild(ph(ImageIcon, 20));
    const textCol = document.createElement('span');
    textCol.className = 'mono-lf-drop-text';
    const strong = document.createElement('strong');
    strong.textContent = `Add a ${labelNoun}`;
    const sub = document.createElement('span');
    sub.textContent = 'Click to upload or drop an image — shown at the top and in link previews';
    textCol.append(strong, sub);
    dropBtn.append(ico, textCol);

    const coverBox = document.createElement('div');
    coverBox.className = 'mono-lf-cover';
    coverBox.hidden = true;

    const altBox = document.createElement('div');
    altBox.className = 'mono-cover-alt-box';
    altBox.hidden = true;
    let altOpen = false;
    let aiAltBusy = false;

    const urlToggle = document.createElement('button');
    urlToggle.type = 'button';
    urlToggle.className = 'mono-lf-disclose';
    urlToggle.textContent = 'Or paste an image URL';

    const urlRow = document.createElement('div');
    urlRow.className = 'mono-lf-url-row';
    urlRow.hidden = true;
    const urlInput = document.createElement('input');
    urlInput.type = 'url';
    urlInput.placeholder = 'https://…';
    urlInput.setAttribute('aria-label', `Paste ${labelNoun} URL`);
    const urlAdd = document.createElement('button');
    urlAdd.type = 'button';
    urlAdd.className = 'mono-lf-url-add';
    urlAdd.textContent = 'Use link';
    urlRow.append(urlInput, urlAdd);

    const coverErr = document.createElement('div');
    coverErr.className = 'mono-lf-err';
    coverErr.setAttribute('role', 'status');

    let busy = false;

    const paintAltBox = (currentUrl: string) => {
      if (!getAlt || !setAlt || !currentUrl || !altOpen) {
        altBox.hidden = true;
        altBox.replaceChildren();
        return;
      }
      altBox.hidden = false;
      altBox.replaceChildren();
      const top = document.createElement('div');
      top.className = 'mono-cover-alt-top';
      const lbl = document.createElement('span');
      lbl.textContent = 'Alt text (for screen readers)';
      const aiBtn = document.createElement('button');
      aiBtn.type = 'button';
      aiBtn.className = 'mono-ai-alt-btn';
      aiBtn.disabled = aiAltBusy;
      aiBtn.append(
        ph(SparkleIcon, 13, 'fill'),
        document.createTextNode(aiAltBusy ? 'Writing…' : 'Write with AI')
      );
      aiBtn.addEventListener('click', async () => {
        if (aiAltBusy) return;
        const pubkey = me();
        if (!pubkey) {
          showToast('error', 'Sign in to use Cook+ AI alt text.');
          return;
        }
        aiAltBusy = true;
        const later = optsCover.later();
        paintAltBox(currentUrl);
        try {
          const res = await generateAiAltText({ url: currentUrl, maxLength: 400 });
          if (res.ok) {
            later.setAlt(currentUrl, res.text);
            if (!destroyed) paint();
          } else {
            showToast('error', res.error);
          }
        } catch (e) {
          showToast('error', (e as Error)?.message || 'Could not write alt text.');
        } finally {
          aiAltBusy = false;
          if (!destroyed) paintAltBox(getUrl().trim());
        }
      });
      top.append(lbl, aiBtn);
      const input = document.createElement('input');
      input.type = 'text';
      input.placeholder = 'Describe this image…';
      input.value = getAlt();
      input.maxLength = 400;
      input.addEventListener('input', () => {
        setAlt(input.value);
        draftSaveSoon();
        const altBtn = coverBox.querySelector<HTMLButtonElement>('[data-cover-alt]');
        if (altBtn) altBtn.classList.toggle('has-alt', !!input.value.trim());
      });
      altBox.append(top, input);
    };

    const paint = () => {
      const current = getUrl().trim();
      if (current) {
        dropBtn.hidden = true;
        urlToggle.hidden = true;
        urlRow.hidden = true;
        coverBox.hidden = false;
        coverBox.replaceChildren();
        const img = document.createElement('img');
        img.src = current;
        img.alt = (getAlt && getAlt().trim()) || badgeText;
        img.decoding = 'async';
        const chip = document.createElement('span');
        chip.className = 'mono-lf-cover-chip';
        chip.append(ph(ImageIcon, 13), document.createTextNode(badgeText));
        const actions = document.createElement('div');
        actions.className = 'mono-lf-cover-actions';
        if (getAlt && setAlt) {
          const altBtn = document.createElement('button');
          altBtn.type = 'button';
          altBtn.dataset.coverAlt = '1';
          const hasAlt = !!getAlt().trim();
          altBtn.className = 'mono-lf-cover-btn' + (hasAlt ? ' has-alt' : '');
          altBtn.textContent = hasAlt ? 'ALT ✓' : '+ ALT';
          altBtn.title = 'Add or edit image description';
          altBtn.addEventListener('click', () => {
            altOpen = !altOpen;
            paintAltBox(current);
          });
          actions.appendChild(altBtn);
        }
        const replaceBtn = document.createElement('button');
        replaceBtn.type = 'button';
        replaceBtn.className = 'mono-lf-cover-btn';
        replaceBtn.textContent = busy ? 'Uploading…' : 'Replace';
        replaceBtn.disabled = busy;
        replaceBtn.addEventListener('click', () => fileInput.click());
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'mono-lf-cover-btn mono-lf-cover-btn--icon';
        removeBtn.title = `Remove ${labelNoun}`;
        removeBtn.setAttribute('aria-label', `Remove ${labelNoun}`);
        removeBtn.disabled = busy;
        removeBtn.appendChild(ph(XIcon, 14));
        removeBtn.addEventListener('click', () => {
          coverErr.textContent = '';
          altOpen = false;
          setUrl('');
          draftSaveSoon();
          paintNeed();
          refreshPostState();
          paint();
        });
        actions.append(replaceBtn, removeBtn);
        coverBox.append(img, chip, actions);
        paintAltBox(current);
      } else {
        coverBox.hidden = true;
        coverBox.replaceChildren();
        altOpen = false;
        paintAltBox('');
        dropBtn.hidden = false;
        dropBtn.disabled = busy;
        dropBtn.classList.toggle('is-uploading', busy);
        strong.textContent = busy ? `Uploading ${labelNoun}…` : `Add a ${labelNoun}`;
        sub.textContent = busy
          ? 'Sending to your media server'
          : 'Click to upload or drop an image — shown at the top and in link previews';
        urlToggle.hidden = busy;
      }
    };

    async function handleFile(file: File | null | undefined) {
      if (!file || busy) return;
      if (!file.type.startsWith('image/')) {
        coverErr.textContent = 'Please choose an image file.';
        return;
      }
      const pubkey = mountOwner || me();
      if (!pubkey) {
        coverErr.textContent = 'Sign in to upload a cover image.';
        return;
      }
      coverErr.textContent = '';
      busy = true;
      uploadsInFlight++;
      const later = optsCover.later();
      refreshPostState();
      paint();
      try {
        const info: Record<string, unknown> = {};
        const url = await composer.uploadMedia(file, pubkey, { info });
        if (!later.setUrl(url)) {
          showToast('error', `Your ${labelNoun} uploaded, but the draft it was for is gone.`);
        }
        urlInput.value = '';
        urlRow.hidden = true;
      } catch (e) {
        coverErr.replaceChildren(...SidecarCore.uploadErrorParts(e));
        showToast('error', (e as Error)?.message || `Could not upload ${labelNoun}.`);
      } finally {
        busy = false;
        uploadsInFlight = Math.max(0, uploadsInFlight - 1);
        if (!destroyed) {
          refreshPostState();
          paint();
        }
      }
    }

    const bindDrop = (target: HTMLElement) => {
      target.addEventListener('dragover', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        target.classList.add('drop-target');
      });
      target.addEventListener('dragleave', () => target.classList.remove('drop-target'));
      target.addEventListener('drop', (e) => {
        e.preventDefault();
        target.classList.remove('drop-target');
        const f = e.dataTransfer?.files?.[0];
        if (f) void handleFile(f);
      });
    };
    bindDrop(dropBtn);
    bindDrop(coverBox);

    dropBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0];
      fileInput.value = '';
      if (f) void handleFile(f);
    });

    urlToggle.addEventListener('click', () => {
      urlRow.hidden = !urlRow.hidden;
      if (!urlRow.hidden) urlInput.focus();
    });
    const commitUrl = () => {
      const raw = urlInput.value.trim();
      if (!raw) return;
      if (!/^https?:\/\/\S+$/i.test(raw)) {
        coverErr.textContent = 'Enter a valid http:// or https:// image URL.';
        return;
      }
      coverErr.textContent = '';
      setUrl(raw);
      urlInput.value = '';
      urlRow.hidden = true;
      draftSaveSoon();
      paintNeed();
      refreshPostState();
      paint();
    };
    urlAdd.addEventListener('click', commitUrl);
    urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitUrl();
      }
    });

    paint();
    repaintCover = paint;
    wrap.append(coverBox, altBox, dropBtn, urlToggle, urlRow, coverErr, fileInput);
    return wrap;
  }

  /** A recipe's photo or video, drawn as what it is. */
  function recipeMediaEl(url: string, alt: string): HTMLElement {
    if (!isVideoUrl(url)) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = alt;
      return img;
    }
    const video = document.createElement('video');
    video.src = url;
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.setAttribute('aria-label', alt);
    return video;
  }

  function buildRecipePane(): HTMLElement {
    const pane = document.createElement('div');

    if (recipePublished) {
      const done = document.createElement('div');
      done.className = 'mono-rcp-published';
      const h2 = document.createElement('h2');
      h2.textContent = 'Recipe published!';
      const p = document.createElement('p');
      p.textContent = `"${recipePublished.title}" is now live on Nostr.`;
      const actions = document.createElement('div');
      actions.className = 'mono-rcp-published-actions';
      const viewLink = document.createElement('a');
      viewLink.className = 'mono-rcp-published-primary';
      viewLink.href = `/recipe/${recipePublished.naddr}`;
      viewLink.textContent = 'View recipe';
      viewLink.addEventListener('click', (e) => {
        e.preventDefault();
        const target = `/recipe/${recipePublished!.naddr}`;
        opts.onClose?.();
        void goto(target);
      });
      const anotherBtn = document.createElement('button');
      anotherBtn.type = 'button';
      anotherBtn.className = 'mono-rcp-published-secondary';
      anotherBtn.textContent = 'Write another recipe';
      anotherBtn.addEventListener('click', () => {
        closedByPost = false;
        loadRecipeState(createEmptyRecipeState());
        tabDirty = false;
        paintPane('recipes', false);
      });
      actions.append(viewLink, anotherBtn);
      done.append(h2, p, actions);
      pane.appendChild(done);
      return pane;
    }

    if (recipeDuplicateHref) {
      const dup = document.createElement('div');
      dup.className = 'mono-rcp-dup';
      dup.setAttribute('role', 'alert');
      dup.append(document.createTextNode('You already published a recipe from this source URL: '));
      const a = document.createElement('a');
      a.href = recipeDuplicateHref;
      a.textContent = 'View existing recipe';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        const href = recipeDuplicateHref!;
        opts.onClose?.();
        void goto(href);
      });
      dup.appendChild(a);
      pane.appendChild(dup);
    }

    const touchRecipe = () => {
      draftSaveSoon();
      paintNeed();
      refreshPostState();
    };

    // ── Title ────────────────────────────────────────────────────
    const title = document.createElement('input');
    title.type = 'text';
    title.className = 'mono-lf-title';
    title.placeholder = 'Recipe name';
    title.setAttribute('aria-label', 'Recipe name');
    title.value = recipeForm.title;
    title.addEventListener('input', () => {
      recipeForm.title = title.value;
      touchRecipe();
    });
    pane.appendChild(title);

    // ── Multi-photo gallery (up to MAX_RECIPE_IMAGES = 10) ───────
    const photoWrap = document.createElement('div');
    photoWrap.className = 'mono-cover-wrap mono-lf-cover-wrap';
    const galleryEl = document.createElement('div');
    galleryEl.className = 'mono-rcp-gallery';
    const altBox = document.createElement('div');
    altBox.className = 'mono-cover-alt-box';
    altBox.hidden = true;
    const dropBtn = document.createElement('button');
    dropBtn.type = 'button';
    dropBtn.className = 'mono-lf-drop';
    const dropIco = document.createElement('span');
    dropIco.className = 'mono-lf-drop-ico';
    dropIco.append(ph(ImageIcon, 20));
    const dropLabel = document.createElement('span');
    dropLabel.className = 'mono-lf-drop-text';
    const dropStrong = document.createElement('strong');
    const dropSub = document.createElement('span');
    dropLabel.append(dropStrong, dropSub);
    dropBtn.append(dropIco, dropLabel);

    const urlToggle = document.createElement('button');
    urlToggle.type = 'button';
    urlToggle.className = 'mono-lf-disclose';
    urlToggle.textContent = 'Or paste an image URL';

    const urlRow = document.createElement('div');
    urlRow.className = 'mono-lf-url-row';
    urlRow.hidden = true;
    const urlInput = document.createElement('input');
    urlInput.type = 'url';
    urlInput.placeholder = 'https://…';
    urlInput.setAttribute('aria-label', 'Recipe photo URL');
    const urlAdd = document.createElement('button');
    urlAdd.type = 'button';
    urlAdd.className = 'mono-lf-url-add';
    urlAdd.textContent = 'Use link';
    urlRow.append(urlInput, urlAdd);

    const photoErr = document.createElement('p');
    photoErr.className = 'mono-lf-err';
    photoErr.setAttribute('role', 'status');

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.multiple = true;
    fileInput.hidden = true;

    let activeAltUrl: string | null = null;
    let photoBusy = 0;

    const paintAltBox = () => {
      altBox.replaceChildren();
      if (!activeAltUrl || !recipeForm.images.includes(activeAltUrl)) {
        activeAltUrl = null;
        altBox.hidden = true;
        return;
      }
      const targetUrl = activeAltUrl;
      altBox.hidden = false;
      const altInput = document.createElement('input');
      altInput.type = 'text';
      altInput.placeholder = 'Describe this photo for screen readers';
      altInput.maxLength = 400;
      altInput.value = recipeForm.imageAlts[targetUrl] || '';
      altInput.setAttribute('aria-label', 'Photo alt text');
      altInput.addEventListener('input', () => {
        const v = altInput.value.trim();
        if (v) recipeForm.imageAlts[targetUrl] = v;
        else delete recipeForm.imageAlts[targetUrl];
        draftSaveSoon();
        paintGallery();
      });
      const aiBtn = document.createElement('button');
      aiBtn.type = 'button';
      aiBtn.className = 'tool-btn mono-icon-btn';
      aiBtn.append(ph(SparkleIcon, 14), document.createTextNode('Write with AI'));
      aiBtn.addEventListener('click', async () => {
        aiBtn.disabled = true;
        photoErr.textContent = '';
        const form = recipeForm;
        const res = await generateAiAltText({ url: targetUrl, maxLength: 400 });
        aiBtn.disabled = false;
        if (!res.ok) {
          photoErr.textContent = res.error;
          return;
        }
        altInput.value = res.text;
        patchRecipe(mountOwner, form, (recipe) => {
          if (recipe.images.includes(targetUrl)) recipe.imageAlts[targetUrl] = res.text;
        });
      });
      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'tool-btn';
      doneBtn.textContent = 'Done';
      doneBtn.addEventListener('click', () => {
        activeAltUrl = null;
        paintAltBox();
      });
      altBox.append(altInput, aiBtn, doneBtn);
    };

    const paintGallery = () => {
      galleryEl.replaceChildren();
      galleryEl.hidden = recipeForm.images.length === 0;
      recipeForm.images.forEach((url, idx) => {
        const tile = document.createElement('div');
        tile.className = 'mono-rcp-photo' + (idx === 0 ? ' is-cover' : '');
        const isVideo = isVideoUrl(url);
        const kind = isVideo ? 'video' : 'photo';
        tile.appendChild(
          recipeMediaEl(url, recipeForm.imageAlts[url] || recipeForm.title || `Recipe ${kind} ${idx + 1}`)
        );

        if (idx === 0) {
          const badge = document.createElement('span');
          badge.className = 'mono-rcp-photo-badge';
          badge.textContent = 'Cover';
          tile.appendChild(badge);
        }

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'mono-rcp-photo-rm';
        rmBtn.title = `Remove ${kind}`;
        rmBtn.setAttribute('aria-label', `Remove ${kind}`);
        rmBtn.appendChild(ph(XIcon, 12));
        rmBtn.addEventListener('click', () => {
          recipeForm.images.splice(idx, 1);
          delete recipeForm.imageAlts[url];
          if (activeAltUrl === url) activeAltUrl = null;
          touchRecipe();
          paintGallery();
          paintAltBox();
        });
        tile.appendChild(rmBtn);

        const bar = document.createElement('div');
        bar.className = 'mono-rcp-photo-bar';
        if (idx > 0) {
          const coverBtn = document.createElement('button');
          coverBtn.type = 'button';
          coverBtn.className = 'mono-rcp-photo-btn';
          coverBtn.textContent = 'Cover';
          coverBtn.title = 'Make cover photo';
          coverBtn.addEventListener('click', () => {
            const [picked] = recipeForm.images.splice(idx, 1);
            recipeForm.images.unshift(picked);
            touchRecipe();
            paintGallery();
          });
          bar.appendChild(coverBtn);
        }
        const hasAlt = Boolean(recipeForm.imageAlts[url]?.trim());
        const altBtn = document.createElement('button');
        altBtn.type = 'button';
        altBtn.className = 'mono-rcp-photo-btn' + (hasAlt ? ' has-alt' : '');
        altBtn.textContent = hasAlt ? 'ALT \u2713' : '+ ALT';
        altBtn.title = hasAlt ? 'Edit photo description' : 'Add photo description';
        altBtn.addEventListener('click', () => {
          activeAltUrl = activeAltUrl === url ? null : url;
          paintAltBox();
        });
        bar.appendChild(altBtn);

        if (SidecarMemeify && !isVideo) {
          const memeBtn = document.createElement('button');
          memeBtn.type = 'button';
          memeBtn.className = 'mono-rcp-photo-btn';
          memeBtn.textContent = 'Memeify';
          memeBtn.title = 'Edit with Memeify';
          memeBtn.addEventListener('click', () => {
            void openMemeifyForUrl(url, (newUrl) => {
              const curIdx = recipeForm.images.indexOf(url);
              if (curIdx < 0) return;
              const prevAlt = recipeForm.imageAlts[url];
              recipeForm.images[curIdx] = newUrl;
              if (prevAlt) {
                recipeForm.imageAlts[newUrl] = prevAlt;
                delete recipeForm.imageAlts[url];
              }
              if (activeAltUrl === url) activeAltUrl = newUrl;
              touchRecipe();
              paintGallery();
              paintAltBox();
            });
          });
          bar.appendChild(memeBtn);
        }

        tile.appendChild(bar);
        galleryEl.appendChild(tile);
      });

      const atLimit = recipeForm.images.length >= MAX_RECIPE_IMAGES;
      dropBtn.hidden = atLimit;
      dropBtn.disabled = photoBusy > 0;
      dropBtn.classList.toggle('is-uploading', photoBusy > 0);
      dropStrong.textContent =
        photoBusy > 0
          ? 'Uploading photo\u2026'
          : recipeForm.images.length === 0
            ? 'Add a recipe photo'
            : `Add another photo (${recipeForm.images.length}/${MAX_RECIPE_IMAGES})`;
      dropSub.textContent =
        photoBusy > 0
          ? 'Sending to your media server'
          : 'Click to upload or drop up to 10 images \u2014 first photo is the cover';
      urlToggle.hidden = atLimit || photoBusy > 0;
      if (atLimit) urlRow.hidden = true;
    };

    async function handleRecipeFiles(files: File[]) {
      if (destroyed) return;
      const pubkey = mountOwner || me();
      if (!pubkey) {
        photoErr.textContent = 'Sign in to upload photos.';
        return;
      }
      const remaining = MAX_RECIPE_IMAGES - recipeForm.images.length;
      if (remaining <= 0) return;
      // Not video: recipe pages and cards draw everything here as a picture.
      const toUpload = files.filter((f) => f.type.startsWith('image/')).slice(0, remaining);
      if (!toUpload.length) {
        photoErr.textContent = files.some((f) => f.type.startsWith('video/'))
          ? "Recipes can't show videos yet. Please choose an image."
          : 'Please choose an image file.';
        return;
      }
      photoErr.textContent = '';
      const form = recipeForm;
      photoBusy++;
      uploadsInFlight++;
      refreshPostState();
      paintGallery();
      try {
        for (const file of toUpload) {
          if (me() !== pubkey) break;
          const info: Record<string, unknown> = {};
          const url = await composer.uploadMedia(file, pubkey, { info });
          const kept = patchRecipe(mountOwner, form, (recipe) => {
            if (recipe.images.length < MAX_RECIPE_IMAGES && !recipe.images.includes(url)) {
              recipe.images.push(url);
            }
          });
          if (!kept) {
            showToast('error', 'Your photo uploaded, but the recipe it was for is gone.');
            break;
          }
        }
      } catch (e) {
        if (!destroyed && recipeForm === form) photoErr.replaceChildren(...SidecarCore.uploadErrorParts(e));
        showToast('error', (e as Error)?.message || 'Could not upload photo.');
      } finally {
        photoBusy--;
        uploadsInFlight = Math.max(0, uploadsInFlight - 1);
        if (!destroyed) {
          refreshPostState();
          paintGallery();
        }
      }
    }

    dropBtn.addEventListener('click', () => fileInput.click());
    dropBtn.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      dropBtn.classList.add('drop-target');
    });
    dropBtn.addEventListener('dragleave', () => dropBtn.classList.remove('drop-target'));
    dropBtn.addEventListener('drop', (e) => {
      e.preventDefault();
      dropBtn.classList.remove('drop-target');
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length) void handleRecipeFiles(files);
    });
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (files.length) void handleRecipeFiles(files);
    });
    urlToggle.addEventListener('click', () => {
      urlRow.hidden = !urlRow.hidden;
      if (!urlRow.hidden) urlInput.focus();
    });
    const commitPhotoUrl = () => {
      const raw = urlInput.value.trim();
      if (!raw) return;
      if (!/^https?:\/\/\S+$/i.test(raw)) {
        photoErr.textContent = 'Enter a valid http:// or https:// image URL.';
        return;
      }
      if (recipeForm.images.length >= MAX_RECIPE_IMAGES) {
        photoErr.textContent = `Maximum ${MAX_RECIPE_IMAGES} photos per recipe.`;
        return;
      }
      photoErr.textContent = '';
      if (!recipeForm.images.includes(raw)) {
        recipeForm.images.push(raw);
      }
      urlInput.value = '';
      urlRow.hidden = true;
      touchRecipe();
      paintGallery();
    };
    urlAdd.addEventListener('click', commitPhotoUrl);
    urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitPhotoUrl();
      }
    });

    paintGallery();
    repaintGallery = paintGallery;
    photoWrap.append(galleryEl, altBox, dropBtn, urlToggle, urlRow, photoErr, fileInput);
    pane.appendChild(photoWrap);

    // ── Summary & Times / Servings ───────────────────────────────
    pane.appendChild(
      field(
        'Summary',
        areaInput('What makes this one worth making', recipeForm.summary, (v) => {
          recipeForm.summary = v;
        })
      )
    );
    const times = document.createElement('div');
    times.style.cssText = 'display:flex;gap:10px';
    times.append(
      field('Prep time', textInput('20 min', recipeForm.preptime, (v) => (recipeForm.preptime = v))),
      field('Cook time', textInput('1 hr', recipeForm.cooktime, (v) => (recipeForm.cooktime = v))),
      field('Servings', textInput('6', recipeForm.servings, (v) => (recipeForm.servings = v)))
    );
    times.querySelectorAll(':scope > div').forEach((d) => ((d as HTMLElement).style.flex = '1'));
    pane.appendChild(times);

    // ── Structured Ingredients & Directions builders ─────────────
    const listField = (
      labelText: string,
      placeholder: string,
      items: string[],
      set: (v: string[]) => void
    ) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'margin:10px 0';
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:8px';
      const input = textInput(placeholder, '', () => {});
      const commitInput = () => {
        const v = input.value.trim();
        if (!v) return;
        const lines = splitPastedLines(v);
        items.push(...(lines.length ? lines : [v]));
        set(items);
        input.value = '';
        paintItems();
        touchRecipe();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitInput();
        }
      });
      input.addEventListener('paste', (e) => {
        const text = e.clipboardData?.getData('text/plain') || '';
        if (!text.includes('\n')) return;
        const lines = splitPastedLines(text);
        if (lines.length <= 1) return;
        e.preventDefault();
        items.push(...lines);
        set(items);
        paintItems();
        touchRecipe();
      });
      const add = iconButton(PlusIcon, `Add ${labelText.toLowerCase()}`);
      add.addEventListener('click', commitInput);
      row.append(input, add);

      const listEl = document.createElement('div');
      listEl.className = 'mono-rcp-list';
      const paintItems = () => {
        listEl.replaceChildren();
        items.forEach((item, i) => {
          const line = document.createElement('div');
          line.className = 'mono-rcp-item';
          const num = document.createElement('span');
          num.className = 'mono-rcp-item-num';
          num.textContent = `${i + 1}.`;
          const editInput = document.createElement('input');
          editInput.type = 'text';
          editInput.className = 'mono-rcp-item-input';
          editInput.value = item;
          editInput.setAttribute('aria-label', `${labelText} item ${i + 1}`);
          editInput.addEventListener('input', () => {
            items[i] = editInput.value;
            set(items);
            touchRecipe();
          });
          const upBtn = iconButton(ArrowUpIcon, 'Move up');
          upBtn.disabled = i === 0;
          upBtn.addEventListener('click', () => {
            if (i === 0) return;
            [items[i - 1], items[i]] = [items[i], items[i - 1]];
            set(items);
            paintItems();
            touchRecipe();
          });
          const downBtn = iconButton(ArrowDownIcon, 'Move down');
          downBtn.disabled = i === items.length - 1;
          downBtn.addEventListener('click', () => {
            if (i >= items.length - 1) return;
            [items[i], items[i + 1]] = [items[i + 1], items[i]];
            set(items);
            paintItems();
            touchRecipe();
          });
          const x = iconButton(XIcon, 'Remove');
          x.addEventListener('click', () => {
            items.splice(i, 1);
            set(items);
            paintItems();
            touchRecipe();
          });
          line.append(num, editInput, upBtn, downBtn, x);
          listEl.appendChild(line);
        });
      };
      paintItems();
      wrap.append(field(labelText, row), listEl);
      return wrap;
    };

    pane.appendChild(
      listField('Ingredients', '2 cups flour (paste a list to add multiple)', recipeForm.ingredients, (v) => {
        recipeForm.ingredients = v;
      })
    );
    pane.appendChild(
      listField('Directions', 'Describe the next step (paste steps to add multiple)', recipeForm.directions, (v) => {
        recipeForm.directions = v;
      })
    );

    // ── Chef's notes ─────────────────────────────────────────────
    pane.appendChild(
      field(
        'Chef\u2019s notes',
        areaInput('Tips, substitutions, the story behind it', recipeForm.chefsnotes, (v) => {
          recipeForm.chefsnotes = v;
        }, 4)
      )
    );

    // ── Searchable Categories picker (150+ recipeTags + custom) ──
    const catWrap = document.createElement('div');
    catWrap.className = 'mono-rcp-cat-wrap';
    catWrap.style.cssText = 'margin:10px 0';
    const selectedBar = document.createElement('div');
    selectedBar.className = 'mono-topic-bar';
    const catInput = document.createElement('input');
    catInput.type = 'text';
    catInput.placeholder = 'Search categories or press Enter to add';
    catInput.setAttribute('aria-label', 'Recipe categories');
    const dropdown = document.createElement('div');
    dropdown.className = 'mono-rcp-cat-dropdown';
    dropdown.hidden = true;

    const addTag = (raw: string | { title: string; emoji?: string }) => {
      const normalized =
        typeof raw === 'string' ? normalizeRecipeTag(raw) : normalizeRecipeTag(raw.title);
      if (!normalized) return;
      const key = normalized.title.toLowerCase();
      if (!recipeForm.tags.some((t) => t.title.toLowerCase() === key)) {
        recipeForm.tags.push(normalized);
        touchRecipe();
        paintSelectedTags();
      }
      catInput.value = '';
      dropdown.hidden = true;
    };

    const paintSelectedTags = () => {
      selectedBar.replaceChildren();
      selectedBar.hidden = recipeForm.tags.length === 0;
      recipeForm.tags.forEach((tag, idx) => {
        const chip = document.createElement('span');
        chip.className = 'mono-topic-chip';
        chip.append(document.createTextNode(tag.emoji ? `${tag.emoji} ${tag.title}` : tag.title));
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.setAttribute('aria-label', `Remove ${tag.title}`);
        rm.textContent = '\u00d7';
        rm.addEventListener('click', () => {
          recipeForm.tags.splice(idx, 1);
          touchRecipe();
          paintSelectedTags();
          paintDropdown();
        });
        chip.appendChild(rm);
        selectedBar.appendChild(chip);
      });
    };

    const paintDropdown = () => {
      const q = catInput.value.trim();
      if (!q) {
        dropdown.hidden = true;
        dropdown.replaceChildren();
        return;
      }
      const matches = filterRecipeTagSuggestions(q, recipeForm.tags, 10);
      dropdown.replaceChildren();
      if (!matches.length) {
        dropdown.hidden = true;
        return;
      }
      for (const m of matches) {
        const opt = document.createElement('button');
        opt.type = 'button';
        opt.className = 'mono-rcp-cat-opt';
        opt.textContent = m.emoji ? `${m.emoji} ${m.title}` : m.title;
        opt.addEventListener('mousedown', (e) => {
          e.preventDefault();
          addTag(m);
        });
        dropdown.appendChild(opt);
      }
      dropdown.hidden = false;
    };

    catInput.addEventListener('input', paintDropdown);
    catInput.addEventListener('focus', paintDropdown);
    catInput.addEventListener('blur', () => {
      setTimeout(() => {
        dropdown.hidden = true;
      }, 150);
    });
    catInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ',') {
        if (catInput.value.trim()) {
          e.preventDefault();
          addTag(catInput.value);
        }
      } else if (e.key === 'Escape') {
        dropdown.hidden = true;
      }
    });

    const quickChips = document.createElement('div');
    quickChips.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:8px';
    for (const name of RECIPE_POPULAR_CATEGORIES) {
      const normalized = normalizeRecipeTag(name);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'tool-btn';
      chip.textContent = normalized?.emoji ? `${normalized.emoji} ${normalized.title}` : name;
      chip.addEventListener('click', () => addTag(name));
      quickChips.appendChild(chip);
    }

    paintSelectedTags();
    catWrap.append(field('Categories', catInput), dropdown, selectedBar, quickChips);
    pane.appendChild(catWrap);

    // ── Collapsible "More details" (Additional Markdown + Source URL) ─
    const extrasToggle = document.createElement('button');
    extrasToggle.type = 'button';
    extrasToggle.className = 'mono-rcp-extra-toggle';
    extrasToggle.setAttribute('aria-expanded', String(recipeExtrasOpen));
    const extrasBody = document.createElement('div');
    extrasBody.hidden = !recipeExtrasOpen;

    const paintExtrasToggle = () => {
      extrasToggle.replaceChildren(
        ph(recipeExtrasOpen ? CaretDownIcon : CaretRightIcon, 14),
        document.createTextNode('More details (additional resources & source URL)')
      );
      extrasToggle.setAttribute('aria-expanded', String(recipeExtrasOpen));
      extrasBody.hidden = !recipeExtrasOpen;
    };
    extrasToggle.addEventListener('click', () => {
      recipeExtrasOpen = !recipeExtrasOpen;
      paintExtrasToggle();
    });
    paintExtrasToggle();

    const extraMd = areaInput(
      'Optional additional resources, links, or markdown notes',
      recipeForm.additionalMarkdown,
      (v) => {
        recipeForm.additionalMarkdown = v;
      },
      3
    );
    const sourceInput = textInput('https://example.com/original-recipe', recipeForm.sourceUrl, (v) => {
      recipeForm.sourceUrl = v;
      recipeDuplicateHref = null;
    });
    sourceInput.type = 'url';
    sourceInput.addEventListener('blur', () => {
      const normalized = normalizeSourceUrl(sourceInput.value);
      if (normalized && normalized !== sourceInput.value) {
        sourceInput.value = normalized;
        recipeForm.sourceUrl = normalized;
        draftSaveSoon();
      }
    });
    extrasBody.append(field('Additional resources', extraMd), field('Source URL', sourceInput));
    pane.append(extrasToggle, extrasBody);

    // Cmd/Ctrl+S saves recipe draft immediately and syncs to relays
    pane.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        recipeForm.isFork = false;
        const ok = saveNow(true);
        if (ok) showToast('success', 'Draft saved');
      }
    });

    return pane;
  }

  /** The draft on the real recipe page. Changes to a published recipe aren't a draft, so have none. */
  function openFullRecipePreview() {
    if (stillPosting() || recipeForm.isFork) return;
    if (uploadsInFlight > 0) {
      errEl.textContent = 'Wait for your upload to finish first.';
      return;
    }
    if (!saveRecipeNow(false) || !recipeForm.draftId) {
      errEl.textContent = 'Could not save this draft to preview it.';
      return;
    }
    const path = draftPreviewPath(recipeForm.draftId);
    opts.onClose?.();
    void goto(path);
  }

  function renderRecipePreview(preview: HTMLElement) {
    preview.replaceChildren();
    const wrap = document.createElement('article');
    wrap.className = 'mono-read-preview';
    if (!recipeForm.isFork && mountOwner && recipeHasContent()) {
      const full = document.createElement('button');
      full.type = 'button';
      full.className = 'mono-rcp-published-secondary mono-rcp-full-preview';
      full.textContent = 'View as finished recipe';
      full.addEventListener('click', openFullRecipePreview);
      wrap.appendChild(full);
    }
    const coverUrl = recipeForm.images[0]?.trim() || '';
    if (coverUrl) {
      const cover = recipeMediaEl(coverUrl, recipeForm.imageAlts[coverUrl] || recipeForm.title || 'Recipe cover');
      cover.className = 'mono-read-preview-cover';
      wrap.appendChild(cover);
    }
    if (recipeForm.images.length > 1) {
      const extraGallery = document.createElement('div');
      extraGallery.className = 'mono-rcp-gallery';
      extraGallery.style.marginBottom = '14px';
      for (const url of recipeForm.images.slice(1)) {
        const tile = document.createElement('div');
        tile.className = 'mono-rcp-photo';
        tile.appendChild(recipeMediaEl(url, recipeForm.imageAlts[url] || recipeForm.title || 'Recipe photo'));
        extraGallery.appendChild(tile);
      }
      wrap.appendChild(extraGallery);
    }
    const h1 = document.createElement('h1');
    h1.className = 'mono-read-preview-title';
    h1.textContent = recipeForm.title.trim() || 'Untitled recipe';
    wrap.appendChild(h1);
    if (recipeForm.summary.trim()) {
      const sub = document.createElement('p');
      sub.className = 'mono-read-preview-sub';
      sub.textContent = recipeForm.summary.trim();
      wrap.appendChild(sub);
    }
    const meta = document.createElement('div');
    meta.className = 'mono-read-preview-meta';
    for (const tag of recipeForm.tags) {
      const pill = document.createElement('span');
      pill.className = 'mono-read-preview-tag';
      pill.textContent = tag.emoji ? `${tag.emoji} ${tag.title}` : tag.title;
      meta.appendChild(pill);
    }
    if (meta.childElementCount > 0) wrap.appendChild(meta);
    const bodyEl = document.createElement('div');
    bodyEl.className = 'mono-read-preview-body';
    const md = buildRecipeMarkdown(recipeForm);
    if (md.trim()) {
      bodyEl.innerHTML = parseMarkdown(md);
    } else {
      const empty = document.createElement('p');
      empty.style.cssText = 'color:var(--muted,#999);font-size:13px';
      empty.textContent = 'Add ingredients and directions to preview your recipe.';
      bodyEl.appendChild(empty);
    }
    wrap.appendChild(bodyEl);
    preview.appendChild(wrap);
  }

  function renderArticlePreview(preview: HTMLElement) {
    preview.replaceChildren();
    const wrap = document.createElement('article');
    wrap.className = 'mono-read-preview';
    const coverUrl = articleForm.cover.trim();
    if (coverUrl) {
      const img = document.createElement('img');
      img.className = 'mono-read-preview-cover';
      img.src = coverUrl;
      img.alt = articleForm.coverAlts[coverUrl] || articleForm.title || 'Article cover';
      wrap.appendChild(img);
    }
    const h1 = document.createElement('h1');
    h1.className = 'mono-read-preview-title';
    h1.textContent = articleForm.title.trim() || 'Untitled article';
    wrap.appendChild(h1);
    if (articleForm.summary.trim()) {
      const sub = document.createElement('p');
      sub.className = 'mono-read-preview-sub';
      sub.textContent = articleForm.summary.trim();
      wrap.appendChild(sub);
    }
    const words = getWordCount(articleForm.body);
    const meta = document.createElement('div');
    meta.className = 'mono-read-preview-meta';
    const rt = document.createElement('span');
    rt.textContent = `${words} ${words === 1 ? 'word' : 'words'} · ${getReadingTime(words)} min read`;
    meta.appendChild(rt);
    for (const tag of articleTagsToPublish(articleForm.topics)) {
      const pill = document.createElement('span');
      pill.className = 'mono-read-preview-tag';
      pill.textContent = `#${tag}`;
      meta.appendChild(pill);
    }
    wrap.appendChild(meta);
    const bodyEl = document.createElement('div');
    bodyEl.className = 'mono-read-preview-body';
    if (articleForm.body.trim()) {
      bodyEl.innerHTML = parseMarkdown(articleForm.body);
    } else {
      const empty = document.createElement('p');
      empty.style.cssText = 'color:var(--muted,#999);font-size:13px';
      empty.textContent = 'Start writing to see your article preview.';
      bodyEl.appendChild(empty);
    }
    wrap.appendChild(bodyEl);
    preview.appendChild(wrap);
  }

  function buildReadsPane(): HTMLElement {
    const pane = document.createElement('div');

    const slugWarn = document.createElement('p');
    slugWarn.className = 'mono-slug-warn';
    slugWarn.setAttribute('role', 'status');
    slugWarn.hidden = !articleSlugCollision;
    slugWarn.textContent = 'You already published an article with this URL slug — publishing will update it.';

    const slugInput = document.createElement('input');
    slugInput.type = 'text';
    slugInput.value = articleForm.customSlug;
    slugInput.placeholder = resolvedArticleSlug() || 'article-url-slug';
    slugInput.setAttribute('aria-label', 'Article URL slug');

    function scheduleSlugCheck() {
      slugInput.placeholder = generateArticleIdentifier(articleForm.title) || 'article-url-slug';
      const slug = resolvedArticleSlug();
      if (articleSlugCheckTimer) clearTimeout(articleSlugCheckTimer);
      const pubkey = me();
      if (!pubkey || !slug) {
        articleSlugCollision = false;
        slugWarn.hidden = true;
        return;
      }
      const seq = ++articleSlugCheckSeq;
      articleSlugCheckTimer = setTimeout(() => {
        articleSlugCheckTimer = null;
        void checkArticleSlugCollision(get(ndk), pubkey, slug).then((exists) => {
          if (seq !== articleSlugCheckSeq) return;
          articleSlugCollision = exists;
          slugWarn.hidden = !exists;
        });
      }, 650);
    }

    const title = document.createElement('input');
    title.type = 'text';
    title.className = 'mono-lf-title';
    title.placeholder = 'Article title';
    title.setAttribute('aria-label', 'Article title');
    title.value = articleForm.title;
    title.addEventListener('input', () => {
      articleForm.title = title.value;
      draftSaveSoon();
      paintNeed();
      refreshPostState();
      scheduleSlugCheck();
    });
    pane.appendChild(title);

    pane.appendChild(coverPicker({
      kind: 'image',
      getUrl: () => articleForm.cover,
      setUrl: (url) => { articleForm.cover = url; },
      getAlt: () => (articleForm.cover ? articleForm.coverAlts[articleForm.cover] || '' : ''),
      setAlt: (alt) => {
        const key = articleForm.cover.trim();
        if (!key) return;
        if (alt.trim()) articleForm.coverAlts[key] = alt;
        else delete articleForm.coverAlts[key];
      },
      later: () => {
        const ref = articleRef;
        // A new article is not stored until there is something in it.
        const unsaved = get(articleDraftsStore).some((d) => d.id === ref.id) ? undefined : toArticleDraft();
        return {
          setUrl: (url) => patchArticle(mountOwner, ref.id, (a) => { a.cover = url; }, unsaved),
          setAlt: (url, alt) => patchArticle(mountOwner, ref.id, (a) => { a.coverAlts[url] = alt; })
        };
      }
    }));

    pane.appendChild(field('Summary', areaInput('A sentence or two that readers see before they open it', articleForm.summary, (v) => {
      articleForm.summary = v;
      draftSaveSoon();
    })));

    // Interactive topic chip bar (NIP-23 `t` tags, max 20 deduplicated sanitized tags)
    const topicBar = document.createElement('div');
    topicBar.className = 'mono-topic-bar';
    const topicInput = document.createElement('input');
    topicInput.type = 'text';
    topicInput.className = 'mono-topic-input';
    topicInput.placeholder = 'Add a topic and press Enter';
    topicInput.setAttribute('aria-label', 'Article topics');

    // A recipe tag typed and not added is named until something else is typed; one
    // saved in a draft, until it is removed. Publishing leaves it out either way.
    const recipeTagNote = document.createElement('p');
    recipeTagNote.className = 'mono-topic-note';
    recipeTagNote.setAttribute('role', 'status');
    let refusedTopics: string[] = [];
    const paintRecipeTagNote = () => {
      const left = [...new Set([...refusedTopics, ...articleForm.topics])].filter(isRecipeOnlyTag);
      recipeTagNote.textContent = left.length
        ? `${left.map((tag) => `“${tag}”`).join(' and ')} ${
            left.length > 1
              ? 'mark a post as a recipe, so we left them off your article.'
              : 'marks a post as a recipe, so we left it off your article.'
          }`
        : '';
    };

    const paintTopics = () => {
      topicBar.replaceChildren();
      for (const tag of articleForm.topics) {
        const chip = document.createElement('span');
        chip.className = 'mono-topic-chip';
        chip.append(document.createTextNode(`#${tag}`));
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.setAttribute('aria-label', `Remove topic ${tag}`);
        rm.textContent = '×';
        rm.addEventListener('click', () => {
          articleForm.topics = articleForm.topics.filter((t) => t !== tag);
          draftSaveSoon();
          paintTopics();
          topicInput.focus();
        });
        chip.appendChild(rm);
        topicBar.appendChild(chip);
      }
      topicInput.disabled = articleForm.topics.length >= 20;
      topicInput.placeholder =
        articleForm.topics.length >= 20
          ? 'Max 20 topics'
          : articleForm.topics.length
            ? 'Add another…'
            : 'Add a topic and press Enter';
      topicBar.appendChild(topicInput);
      paintRecipeTagNote();
    };

    const commitTopics = (raw: string) => {
      const typed = raw.split(/[,\s]+/).map(sanitizeArticleTag).filter(Boolean);
      const parts = typed.filter((tag) => !isRecipeOnlyTag(tag));
      refusedTopics = typed.filter(isRecipeOnlyTag);
      paintRecipeTagNote();
      if (!parts.length) return;
      let changed = false;
      for (const clean of parts) {
        if (articleForm.topics.length >= 20) break;
        if (!articleForm.topics.includes(clean)) {
          articleForm.topics.push(clean);
          changed = true;
        }
      }
      if (changed) {
        draftSaveSoon();
        paintTopics();
      }
    };

    topicInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ',' || e.key === ' ') {
        if (topicInput.value.trim()) {
          e.preventDefault();
          commitTopics(topicInput.value);
          topicInput.value = '';
        }
      } else if (e.key === 'Backspace' && !topicInput.value && articleForm.topics.length) {
        articleForm.topics.pop();
        draftSaveSoon();
        paintTopics();
      }
    });
    topicInput.addEventListener('input', () => {
      refusedTopics = [];
      paintRecipeTagNote();
    });
    topicInput.addEventListener('blur', () => {
      if (topicInput.value.trim()) {
        commitTopics(topicInput.value);
        topicInput.value = '';
      }
    });
    topicBar.addEventListener('click', (e) => {
      if (e.target === topicBar) topicInput.focus();
    });
    paintTopics();
    pane.append(field('Topics', topicBar), recipeTagNote);

    // Custom URL slug row + collision warning
    const slugRow = document.createElement('div');
    slugRow.className = 'mono-slug-row';
    const slugPrefix = document.createElement('span');
    slugPrefix.className = 'mono-slug-prefix';
    slugPrefix.textContent = 'zap.cooking/reads/';
    slugInput.addEventListener('input', () => {
      articleForm.customSlug = slugInput.value;
      draftSaveSoon();
      scheduleSlugCheck();
    });
    slugRow.append(slugPrefix, slugInput);
    const slugWrap = document.createElement('div');
    slugWrap.append(slugRow, slugWarn);
    pane.appendChild(field('URL slug (optional)', slugWrap));

    const toolbar = document.createElement('div');
    toolbar.className = 'mono-toolbar';
    const body = areaInput('Write your article. Markdown works: **bold**, ## headings, > quotes.', articleForm.body, (v) => {
      articleForm.body = v;
      paintCount();
      paintNeed();
      refreshPostState();
      draftSaveSoon();
    }, 14);
    body.style.minHeight = '280px';
    articleBodyEl = body;

    const insertAtCursor = (text: string, selectStartOffset?: number, selectEndOffset?: number) => {
      const at = body.selectionStart ?? body.value.length;
      const end = body.selectionEnd ?? at;
      body.value = body.value.slice(0, at) + text + body.value.slice(end);
      body.focus();
      const s = selectStartOffset !== undefined ? at + selectStartOffset : at + text.length;
      const e = selectEndOffset !== undefined ? at + selectEndOffset : s;
      body.setSelectionRange(s, e);
      articleForm.body = body.value;
      paintCount();
      paintNeed();
      refreshPostState();
      draftSaveSoon();
    };

    const wrapSelection = (before: string, after = before) => {
      const at = body.selectionStart ?? body.value.length;
      const end = body.selectionEnd ?? at;
      const selected = body.value.slice(at, end);
      const next = before + selected + after;
      body.value = body.value.slice(0, at) + next + body.value.slice(end);
      body.focus();
      if (selected) body.setSelectionRange(at + before.length, at + before.length + selected.length);
      else body.setSelectionRange(at + before.length, at + before.length);
      articleForm.body = body.value;
      paintCount();
      paintNeed();
      refreshPostState();
      draftSaveSoon();
    };

    for (const [Icon, label, before, after] of [
      [TextBIcon, 'Bold', '**', '**'],
      [TextItalicIcon, 'Italic', '_', '_'],
      [TextHTwoIcon, 'Heading', '## ', ''],
      [QuotesIcon, 'Quote', '> ', ''],
      [ListBulletsIcon, 'Bulleted list', '- ', ''],
      [ListNumbersIcon, 'Numbered list', '1. ', ''],
      [CodeIcon, 'Code', '`', '`']
    ] as [ComponentType, string, string, string][]) {
      const b = iconButton(Icon, label);
      b.addEventListener('click', () => wrapSelection(before, after));
      toolbar.appendChild(b);
    }

    const linkBtn = iconButton(LinkIcon, 'Insert link');
    linkBtn.addEventListener('click', () => {
      const at = body.selectionStart ?? body.value.length;
      const end = body.selectionEnd ?? at;
      const selected = body.value.slice(at, end);
      if (/^https?:\/\/\S+$/i.test(selected.trim())) {
        const snippet = `[link text](${selected.trim()})`;
        insertAtCursor(snippet, 1, 10);
      } else {
        const labelText = selected || 'link text';
        const snippet = `[${labelText}](https://)`;
        insertAtCursor(snippet, labelText.length + 3, snippet.length - 1);
      }
    });
    toolbar.appendChild(linkBtn);

    // Inline image upload via the same media port used by Notes & cover pickers.
    const bodyFileInput = document.createElement('input');
    bodyFileInput.type = 'file';
    bodyFileInput.accept = 'image/*';
    bodyFileInput.multiple = true;
    bodyFileInput.hidden = true;
    const imgToolBtn = iconButton(ImageIcon, 'Upload image', 'tool-btn mono-icon-btn mono-lf-tool');
    let bodyUploads = 0;

    async function uploadInlineImage(file: File) {
      if (destroyed || !file.type.startsWith('image/')) return;
      const pubkey = mountOwner || me();
      if (!pubkey) {
        showToast('error', 'Sign in to upload images.');
        return;
      }
      const ref = articleRef;
      const token = beginArticleUpload(file.name);
      const at = body.selectionStart ?? body.value.length;
      const end = body.selectionEnd ?? at;
      const before = body.value.slice(0, at);
      const after = body.value.slice(end);
      const lead = !before ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
      const trail = !after ? '\n\n' : after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
      const block = `${lead}${token}${trail}`;
      body.value = before + block + after;
      const nextPos = before.length + block.length;
      body.setSelectionRange(nextPos, nextPos);
      articleForm.body = body.value;
      paintCount();
      paintNeed();
      draftSaveSoon();

      bodyUploads++;
      uploadsInFlight++;
      imgToolBtn.classList.add('is-uploading');
      refreshPostState();
      try {
        const info: Record<string, unknown> = {};
        const url = await composer.uploadMedia(file, pubkey, { info });
        if (!finishArticleUpload(mountOwner, ref.id, token, url)) {
          showToast('error', 'Your picture uploaded, but the article it was for is gone.');
        }
      } catch (e) {
        finishArticleUpload(mountOwner, ref.id, token, null);
        if (!destroyed && articleRef === ref) {
          errEl.replaceChildren(...SidecarCore.uploadErrorParts(e));
        }
        showToast('error', (e as Error)?.message || 'Could not upload image.');
      } finally {
        bodyUploads = Math.max(0, bodyUploads - 1);
        uploadsInFlight = Math.max(0, uploadsInFlight - 1);
        if (!destroyed) {
          if (!bodyUploads) imgToolBtn.classList.remove('is-uploading');
          refreshPostState();
        }
      }
    }

    imgToolBtn.addEventListener('click', () => bodyFileInput.click());
    bodyFileInput.addEventListener('change', () => {
      const files = Array.from(bodyFileInput.files || []);
      bodyFileInput.value = '';
      for (const f of files) void uploadInlineImage(f);
    });
    body.addEventListener('paste', (e) => {
      const allFiles = Array.from(e.clipboardData?.files || []);
      const files = allFiles.filter((f) => f.type.startsWith('image/'));
      if (files.length) {
        e.preventDefault();
        for (const f of files) void uploadInlineImage(f);
        return;
      }
      if (allFiles.some((f) => f.type.startsWith('video/'))) {
        e.preventDefault();
        showToast('info', 'Inline video uploads aren\u2019t supported in articles yet. Paste a YouTube link to embed video.');
        return;
      }
      const html = e.clipboardData?.getData('text/html') || '';
      if (html && isLegacyHtmlContent(html) && !isMarkdownSource(e.clipboardData?.getData('text/plain') || '', html)) {
        const md = htmlToArticleMarkdown(html).trim();
        if (md) {
          e.preventDefault();
          insertAtCursor(md);
        }
      }
    });
    body.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    });
    body.addEventListener('drop', (e) => {
      const allFiles = Array.from(e.dataTransfer?.files || []);
      const files = allFiles.filter((f) => f.type.startsWith('image/'));
      if (!files.length) {
        if (allFiles.some((f) => f.type.startsWith('video/'))) {
          e.preventDefault();
          showToast('info', 'Inline video uploads aren\u2019t supported in articles yet. Paste a YouTube link to embed video.');
        }
        return;
      }
      e.preventDefault();
      for (const f of files) void uploadInlineImage(f);
    });

    pane.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        const ok = saveNow(true);
        if (ok) showToast('success', 'Draft saved');
      }
    });

    toolbar.appendChild(imgToolBtn);
    const bodyWrap = document.createElement('div');
    bodyWrap.className = 'mono-lf-body';
    bodyWrap.append(body);
    attachTextareaMentions(body, bodyWrap, () => {
      articleForm.body = body.value;
      paintCount();
      paintNeed();
      refreshPostState();
      draftSaveSoon();
    });
    pane.append(toolbar, bodyFileInput, bodyWrap);
    scheduleSlugCheck();
    return pane;
  }

  // ── paint per-tab extras (need hint, count) ──────────────────
  function paintNeed() {
    if (currentTab === 'recipes') {
      if (recipePublished) {
        needEl.hidden = true;
        needEl.textContent = '';
        return;
      }
      const missing = recipeMissingFields();
      needEl.hidden = false;
      needEl.textContent = missing.length ? `Still needed: ${missing.join(', ')}` : '';
    } else if (currentTab === 'reads') {
      const missing: string[] = [];
      if (!articleForm.title.trim()) missing.push('a title');
      const words = getWordCount(articleForm.body);
      if (words < 50) {
        const remaining = 50 - words;
        missing.push(words === 0 ? 'at least 50 words' : `${remaining} more ${remaining === 1 ? 'word' : 'words'}`);
      }
      needEl.hidden = false;
      needEl.textContent = missing.length ? `Still needed: ${missing.join(' and ')}` : '';
    } else if (isReplyMode && replyMissingImage()) {
      needEl.hidden = false;
      needEl.textContent = replyContext?.requireImageMessage || 'Add a photo to post.';
    } else {
      needEl.hidden = true;
      needEl.textContent = '';
    }
  }

  function paintCount() {
    if (currentTab === 'reads') {
      const words = getWordCount(articleForm.body);
      countEl.textContent = `${words} ${words === 1 ? 'word' : 'words'} · ${getReadingTime(words)} min read`;
    } else if (currentTab === 'notes' || currentTab === 'polls') {
      countEl.textContent = String(editorApi.getText().length);
    } else {
      countEl.textContent = '';
    }
  }

  // ── tabs and panes ───────────────────────────────────────────

  function startReview() {
    const problem = postValidation();
    if (problem) {
      errEl.textContent = problem;
      return;
    }
    editorScroll = scrollRoot ? scrollRoot.scrollTop : window.scrollY;
    setPreview('preview');
    reviewing = true;
    reviewedAt = Date.now();
    errEl.textContent = '';
    reviewTitle.textContent = currentTab === 'recipes' ? 'Review your recipe' : 'Review your article';
    paintReview();
    (scrollRoot ?? window).scrollTo(0, 0);
    reviewTitle.focus({ preventScroll: true });
  }

  /** Back to writing, or on to something else: publishing takes another look. */
  function endReview() {
    if (!reviewing) return;
    reviewing = false;
    paintReview();
  }

  function paintReview() {
    sheetEl.classList.toggle('mono-reviewing', reviewing);
    reviewHead.hidden = !reviewing;
    reviewBack.hidden = !reviewing;
    setBottomDockClaim(reviewDock, reviewing);
    postLabel.textContent = postLabelText();
    refreshPostState();
    syncDockState();
  }

  reviewBack.addEventListener('click', () => {
    setPreview('write');
    (scrollRoot ?? window).scrollTo(0, editorScroll);
    postBtn.focus({ preventScroll: true });
  });

  function setPreview(which: 'write' | 'preview') {
    endReview();
    showPreview = which === 'preview';
    // The preview draws the attachments full size, so the strip of small
    // ones (and a description being written) steps aside until Write.
    if (showPreview) closeAltEditor();
    sheetEl.classList.toggle('mono-previewing', showPreview);
    subtabWrite.classList.toggle('active', !showPreview);
    subtabPreview.classList.toggle('active', showPreview);
    slotEl.innerHTML = '';
    slotEl.classList.remove('hidden');
    if (showPreview) {
      const preview = document.createElement('div');
      preview.className = 'compose-preview compose-preview-lg';
      preview.style.cssText = `min-height:${currentTab === 'notes' ? (isReplyMode ? 100 : 160) : 240}px`;
      if (currentTab === 'notes' || currentTab === 'polls') {
        // Into a .preview-body, as Sidecar does: its preview rules (mentions in
        // the accent, bold) are written against that box.
        const body = document.createElement('div');
        body.className = 'preview-body';
        preview.appendChild(body);
        composer.renderNotePreview(body, SidecarCore.previewNoteContent(editorApi.getText(), currentTab === 'polls' ? [] : media));
        emojifyElement(body, new Map(allCustomEmoji().map((e) => [e.shortcode, e.url])));
      } else if (currentTab === 'reads') {
        renderArticlePreview(preview);
      } else {
        renderRecipePreview(preview);
      }
      slotEl.appendChild(preview);
      syncDockState();
      return;
    }
    setPane(currentTab, true);
  }

  // Sidecar's stylesheet keys the note-only parts (the poll block among
  // them) off the sheet's data-mode, so the sheet carries Sidecar's name
  // for the tab's kind.
  const SHEET_MODE: Record<MonoTab, string> = { notes: 'note', polls: 'note', recipes: 'recipe', reads: 'article' };
  const sheetEl = page.querySelector('.compose-sheet') as HTMLElement;
  sheetEl.classList.toggle('mono-reply', isReplyMode);

  // The tab change is reported at the END, after the pane is built. A
  // listener may answer by calling setTab, and building a pane can run
  // Svelte's flush synchronously (each icon is a component, and creating
  // one flushes pending updates) — reported first, that answer ran in the
  // middle of the build and the recipe form was drawn twice.
  function setPane(tab: MonoTab, keepPreview = false) {
    // A save still waiting (or dirty content on the tab being left) is
    // written before switching away.
    if (tab !== currentTab) {
      parkCurrentDraft();
      // What was posted on the tab being left says nothing about this one.
      closedByPost = false;
    } else if (draftTimer) saveNow();
    paintPane(tab, keepPreview);
    opts.onTabChange?.(tab);
  }

  function paintPane(tab: MonoTab, keepPreview: boolean) {
    endReview();
    // Notes and Polls each bring back their own draft.
    if (tab === 'notes' || tab === 'polls') swapEditorTo(tab);
    currentTab = tab;
    sheetEl.dataset.mode = SHEET_MODE[tab];
    sheetEl.dataset.tab = tab; // the mono layer's own per-tab rules
    kindsEl.querySelectorAll<HTMLButtonElement>('.compose-mode').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    if (countdownRaf !== null) stopCountdown();
    clearRepeatAsked();
    closeRelayPopover();
    errEl.textContent = '';
    postLabel.textContent = postLabelText();
    paintReschedBanner();
    paintReplySlot();
    paintSegments();
    paintNeed();
    paintCount();
    // A note's attachments stay with the note: on the other tabs they, and the
    // description being written for one, step aside untouched, as in Sidecar.
    for (const strip of [thumbsEl, altRow]) {
      if (strip) strip.style.display = tab === 'notes' ? '' : 'none';
    }
    if (showPreview && !keepPreview) {
      setPreview('preview');
      return;
    }
    slotEl.innerHTML = '';
    slotEl.classList.remove('hidden');
    if (tab === 'notes' || tab === 'polls') {
      slotEl.appendChild(editorApi.wrap);
      if (tab === 'polls') {
        if (!pollDraft) pollEditor.addBtn.click(); // Sidecar's own raise-the-poll path
        // A poll already in hand (a draft restored, the tab left and come
        // back to) is drawn as it is: the editor only fills itself when one
        // is raised, so without this it stood empty.
        else pollEditor.paint();
        slotEl.appendChild(pollEditor.wrap);
        pollEditor.wrap.classList.remove('hidden');
      }
      editorApi.focus();
      refreshPostState();
      syncDockState();
      return;
    }
    if (tab === 'recipes') {
      slotEl.appendChild(buildRecipePane());
      refreshPostState();
      syncDockState();
      return;
    }
    if (tab === 'reads') {
      slotEl.appendChild(buildReadsPane());
      refreshPostState();
      syncDockState();
      return;
    }
  }

  subtabWrite.addEventListener('click', () => setPreview('write'));
  subtabPreview.addEventListener('click', () => setPreview('preview'));
  kindsEl.querySelectorAll<HTMLButtonElement>('.compose-mode').forEach((b) => {
    b.addEventListener('click', () => {
      showPreview = false;
      sheetEl.classList.remove('mono-previewing');
      subtabWrite.classList.add('active');
      subtabPreview.classList.remove('active');
      setPane((b.dataset.tab || 'notes') as MonoTab);
    });
  });

  // ── suggested hashtags ───────────────────────────────────────
  // The text is the only record of what is picked: a pill is on when its tag
  // is in the note, typed or tapped, and the count is the food feed's own.
  const tagsEl = el('tags');
  const tagsHint = document.createElement('span');
  tagsHint.className = 'mono-tags-hint';
  const tagsCount = document.createElement('span');
  tagsCount.className = 'mono-tags-count';
  tagsCount.setAttribute('aria-live', 'polite');
  const tagPills = SUGGESTED_HASHTAGS.map((tag) => {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'mono-tag';
    pill.textContent = `#${tag}`;
    // The editor keeps the caret (and a phone its keyboard) through the tap.
    pill.addEventListener('mousedown', (e) => e.preventDefault());
    pill.addEventListener('click', () => {
      const text = editorApi.getText();
      const next = toggleHashtag(text, tag);
      if (next === text) return;
      const writing = editorApi.editor.contains(document.activeElement);
      editorApi.setText(next);
      draftSaveSoon();
      refreshPostState();
      paintCount();
      // Picked with the keyboard, the pill keeps it for the next one.
      if (!writing) return;
      // Redrawing the text dropped the caret: back to the end, after the tags.
      editorApi.focus();
      const end = document.createRange();
      end.selectNodeContents(editorApi.editor);
      end.collapse(false);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(end);
    });
    return { tag, pill };
  });
  const tagsHead = document.createElement('div');
  tagsHead.className = 'mono-tags-head';
  tagsHead.append(tagsHint, tagsCount);
  const tagsRow = document.createElement('div');
  tagsRow.className = 'mono-tags-row';
  tagsRow.setAttribute('role', 'group');
  tagsRow.setAttribute('aria-label', 'Suggested hashtags');
  tagsRow.append(...tagPills.map(({ pill }) => pill));
  tagsEl.append(tagsHead, tagsRow);

  function paintTags() {
    tagsEl.hidden = currentTab !== 'notes' || isReplyMode;
    if (tagsEl.hidden) return;
    const text = editorApi.getText();
    const full = atHashtagCap(text);
    const over = overHashtagCap(text);
    tagsHint.textContent = full
      ? `At the ${MAX_HASHTAGS}-tag limit — remove one to add another.`
      : 'Tap a tag so this shows up in OnlyFood.';
    tagsCount.textContent = `${suggestedTagCount(text)}/${MAX_HASHTAGS} tags${over ? ' · over the food feed limit' : ''}`;
    tagsCount.classList.toggle('is-over', over);
    for (const { tag, pill } of tagPills) {
      const on = isHashtagSelected(text, tag);
      pill.setAttribute('aria-pressed', String(on));
      pill.disabled = full && !on;
      pill.title = on ? `Remove #${tag}` : full ? `${MAX_HASHTAGS} tags is the limit for the food feed` : `Add #${tag}`;
    }
  }

  // ── post button state ────────────────────────────────────────
  function refreshPostState() {
    paintSwitch();
    paintTags();
    if (currentTab === 'recipes') {
      postBtn.disabled =
        posting ||
        uploadsInFlight > 0 ||
        !!recipePublished ||
        // On its way already, and unchanged since.
        (!!recipeForm.isFork && !!recipeQueued) ||
        recipeMissingFields().length > 0;
      return;
    }
    if (currentTab === 'reads') {
      postBtn.disabled =
        posting ||
        uploadsInFlight > 0 ||
        !articleForm.title.trim() ||
        getWordCount(articleForm.body) < 50;
      return;
    }
    const hasBody = !!editorApi.getText().trim() || media.length > 0;
    const pollOk = currentTab !== 'polls' || (!!editorApi.getText().trim() && pollDraftIsValid(pollDraft as PollDraft | null));
    const missingRequiredImg = isReplyMode && replyMissingImage();
    const repeatHold = repeatAsked !== null && Date.now() < repeatHoldUntil;
    // A post sent mid-upload would leave the file behind.
    postBtn.disabled = posting || uploadsInFlight > 0 || !hasBody || !pollOk || missingRequiredImg || repeatHold;
    if (isReplyMode) paintNeed();
  }

  function saveAndClearComposer() {
    closeRelayPopover();
    closeMoreOptions();
    closeDraftsPane();
    if (countdownRaf !== null) stopCountdown();
    if (showPreview) setPreview('write');
    errEl.textContent = '';

    if (currentTab === 'notes' || currentTab === 'polls') {
      const hadContent = !rescheduling && draftHasContent(noteFields());
      let savedOk = false;
      if (hadContent) {
        savedOk = saveNow();
        if (mountOwner && me() === mountOwner) void syncDrafts();
      }
      parked[editorTab] = null;
      replyTo = null;
      isSensitive = false;
      leaveSchedule();
      paintReplySlot();
      paintOptionChips();
      loadEditor(null);
      if (currentTab === 'polls') {
        pollEditor.addBtn.click();
        pollEditor.paint();
      }
      if (hadContent) {
        if (savedOk) {
          const check = ph(CheckIcon, 13);
          check.classList.add('mono-saved-check');
          savedEl.replaceChildren(check, document.createTextNode('Draft saved'));
          showToast('success', 'Draft saved');
        } else {
          savedEl.textContent = 'Could not save';
        }
      } else {
        savedEl.replaceChildren();
      }
      paintCount();
      paintDraftsCount();
      syncDockState();
      editorApi.focus();
      return;
    }

    if (currentTab === 'recipes') {
      const hadContent = recipeHasContent();
      if (hadContent && !recipeForm.isFork) {
        const ok = saveNow(true);
        if (ok) showToast('success', 'Draft saved');
      }
      loadRecipeState(createEmptyRecipeState());
      tabDirty = false;
      paintPane('recipes', false);
      if (hadContent && !recipeForm.isFork) {
        const check = ph(CheckIcon, 13);
        check.classList.add('mono-saved-check');
        savedEl.replaceChildren(check, document.createTextNode('Draft saved'));
      } else {
        savedEl.replaceChildren();
      }
      paintDraftsCount();
      return;
    }

    if (currentTab === 'reads') {
      const hadContent = articleHasContent();
      if (hadContent) {
        const ok = saveNow(true);
        if (ok) showToast('success', 'Draft saved');
      }
      const fresh = createNewArticleDraft();
      loadArticleDraftIntoForm(fresh);
      tabDirty = false;
      paintPane('reads', false);
      if (hadContent) {
        const check = ph(CheckIcon, 13);
        check.classList.add('mono-saved-check');
        savedEl.replaceChildren(check, document.createTextNode('Draft saved'));
      } else {
        savedEl.replaceChildren();
      }
      paintDraftsCount();
    }
  }

  dockToolsBtn.addEventListener('click', () => {
    const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 'auto'
      : 'smooth';
    sheetEl.scrollIntoView({ block: 'end', behavior });
  });
  postBtn.addEventListener('click', () => void onPost());
  // Only while a post counts down. The way out is the × in the header, which keeps the draft.
  cancelBtn.addEventListener('click', stopCountdown);
  waitBtn.addEventListener('click', () => {
    if (moreLayer.hidden || moreAnchor !== waitBtn) openMoreOptions('countdown', null, waitBtn);
    else closeMoreOptions();
  });

  // ── drafts button + pane ─────────────────────────────────────
  const draftsBtn = el<HTMLButtonElement>('drafts');
  draftsBtn.append(draftsIcon, draftsCountEl);
  if (isReplyMode) {
    draftsBtn.hidden = true;
  } else {
    draftsBtn.addEventListener('click', () => {
      closeRelayPopover();
      renderDraftsPane();
    });
  }
  const expandBtn = page.querySelector<HTMLButtonElement>('[data-mono="expand"]');
  if (expandBtn) {
    let expanded = !!opts.expanded;
    const paintExpanded = () => {
      root.classList.toggle('mono-expanded', expanded);
      const label = expanded ? 'Shrink composer' : 'Expand composer';
      expandBtn.title = label;
      expandBtn.setAttribute('aria-label', label);
      expandBtn.replaceChildren(ph(expanded ? ArrowsInIcon : ArrowsOutIcon, 22));
    };
    paintExpanded();
    expandBtn.addEventListener('click', () => {
      expanded = !expanded;
      paintExpanded();
      opts.onExpandedChange?.(expanded);
    });
  }
  const closeBtn = page.querySelector<HTMLButtonElement>('[data-mono="close"]');
  if (closeBtn) {
    closeBtn.appendChild(ph(XCircleIcon, 24));
    closeBtn.addEventListener('click', () => {
      if (opts.onClose) opts.onClose();
      else saveAndClearComposer();
    });
  }
  // Posts of this account that no relay has yet: the way to them, while writing.
  const unsentLink = el<HTMLAnchorElement>('unsent');
  const unsubUnsent = unsentItems.subscribe((items) => {
    const count = me() === mountOwner ? items.length : 0;
    unsentLink.hidden = !count;
    unsentLink.textContent = count ? `${count} not sent` : '';
  });
  unsentLink.addEventListener('click', (e) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // a new tab: nothing closes
    e.preventDefault();
    if (stillPosting()) return;
    opts.onClose?.();
    void goto(SCHEDULED_PATH);
  });

  segs.relays.setAttribute('aria-haspopup', 'dialog');
  segs.relays.setAttribute('aria-expanded', 'false');
  const onRelayPointerDown = (e: PointerEvent) => {
    const target = e.target as Node | null;
    if (!relayPopover.hidden && (!target || (!relayPopover.contains(target) && !segs.relays.contains(target)))) {
      closeRelayPopover();
    }
    if (!moreLayer.hidden && (!target || (!moreSheet.contains(target) && !segs.more.contains(target) && !waitBtn.contains(target)))) {
      closeMoreOptions();
    }
  };
  const onRelayKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !moreLayer.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeMoreOptions(true);
      return;
    }
    if (e.key === 'Escape' && !relayPopover.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeRelayPopover(true);
    }
  };
  document.addEventListener('pointerdown', onRelayPointerDown, true);
  document.addEventListener('keydown', onRelayKeyDown, true);

  // ── who is writing ───────────────────────────────────────────
  (async () => {
    const pubkey = deps.activePubkey() as string;
    if (!pubkey) {
      el('name').textContent = 'Not signed in';
      return;
    }
    const nameEl = el('name');
    nameEl.textContent = pubkey.slice(0, 10) + '…';
    const profile = (await (deps.fetchPreviewProfile as (pk: string) => Promise<{ name: string; picture?: string } | null>)(pubkey));
    if (!profile) return;
    nameEl.textContent = profile.name;
    applyAvatar(el('avatar'), profile);
  })();

  // ── sticky footer, compact dock strip, and caret clearance ───
  const dialogEl = root.closest('dialog');
  const scrollRoot: HTMLElement | null = opts.inModal
    ? dialogEl
    : (root.closest('#app-scroll') as HTMLElement | null);
  let caretTimer: ReturnType<typeof setTimeout> | null = null;
  let dockRaf: number | null = null;

  function readLayoutMetrics() {
    if (dialogEl) {
      const cs = getComputedStyle(dialogEl);
      root.style.setProperty('--mono-pad-b', cs.paddingBottom);
      root.style.setProperty('--mono-pad-x', cs.paddingLeft);
      root.style.setProperty('--mono-card-r', cs.borderTopLeftRadius);
    } else {
      const cs = getComputedStyle(sheetEl);
      root.style.setProperty('--mono-sheet-pad-x', cs.paddingLeft);
      root.style.setProperty('--mono-sheet-pad-b', cs.paddingBottom);
      root.style.setProperty('--mono-card-r', cs.borderTopLeftRadius);
    }
  }

  function syncDockState() {
    // As tall as it gets, the dialog runs to the window's bottom edge, and has no
    // corners there. (Its layout height: a rect is off while it is still zooming in.)
    if (dialogEl) {
      const tallest = parseFloat(getComputedStyle(dialogEl).maxHeight) || Infinity;
      dialogEl.classList.toggle('reaches-bottom', dialogEl.offsetHeight >= tallest - 1);
    }
    // A note's footer, and a review's: Publish and Back stay on screen however long the piece is.
    const docks =
      (currentTab === 'notes' || reviewing) && !page.querySelector('.compose-drafts-pane');
    if (!docks) {
      footEl.classList.remove('is-docked');
      dialogEl?.style.removeProperty('--dialog-scroll-end');
      return;
    }
    const footRect = footEl.getBoundingClientRect();
    // Its own place is the end of the sheet, hanging over the padding below.
    // Rects are smaller while the dialog zooms in, and what CSS says is not.
    const zoom = footEl.offsetHeight ? footRect.height / footEl.offsetHeight : 1;
    const hang = (parseFloat(getComputedStyle(footEl).marginBottom) || 0) * zoom;
    const sheetEnd = sheetEl.getBoundingClientRect().bottom - (parseFloat(getComputedStyle(sheetEl).paddingBottom) || 0) * zoom;
    const docked = footRect.height > 0 && sheetEnd - hang > footRect.bottom + 2 * zoom;
    footEl.classList.toggle('is-docked', docked);
    // The dialog's scrollbar ends above the docked footer, and stays that long
    // where the footer is back in its place.
    if (dialogEl && (docked || !dialogEl.style.getPropertyValue('--dialog-scroll-end')))
      dialogEl.style.setProperty('--dialog-scroll-end', `${docked ? Math.round(footEl.offsetHeight) + 6 : 78}px`);
  }

  // Keep the line being typed above the sticky footer: browsers only scroll
  // the caret clear of the scrollport edge, not past a sticky bar inside it.
  function keepCaretClear() {
    if (currentTab !== 'notes' || showPreview || !footEl.classList.contains('is-docked')) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
    if (!editorApi.editor.contains(sel.anchorNode)) return;
    const range = sel.getRangeAt(0);
    let r = range.getBoundingClientRect();
    if (!r.height) {
      const n = range.startContainer;
      const node =
        n.nodeType === 1
          ? (n.childNodes[range.startOffset]?.nodeType === 1
              ? (n.childNodes[range.startOffset] as Element)
              : (n as Element))
          : n.parentElement;
      if (node) r = node.getBoundingClientRect();
    }
    if (!r.height) return;
    const limit = footEl.getBoundingClientRect().top - 12;
    if (r.bottom > limit) {
      const delta = Math.ceil(r.bottom - limit);
      if (scrollRoot) scrollRoot.scrollBy(0, delta);
      else window.scrollBy(0, delta);
    }
  }

  const onResize = () => {
    readLayoutMetrics();
    syncDockState();
    positionRelayPopover();
    positionMorePopover();
  };
  const onScroll = () => {
    syncDockState();
    // The footer sticks while the page moves, and the menu opened from it goes along.
    if (moreAnchor === waitBtn) positionMorePopover();
  };
  const onSelectionChange = () => {
    if (caretTimer) clearTimeout(caretTimer);
    caretTimer = setTimeout(keepCaretClear, 0);
  };
  const scrollTarget: HTMLElement | Window = scrollRoot || window;
  readLayoutMetrics();
  window.addEventListener('resize', onResize);
  scrollTarget.addEventListener('scroll', onScroll, { passive: true });
  document.addEventListener('selectionchange', onSelectionChange);
  // Zoomed in: nothing changes size at the end of it, so nothing else would ask again.
  const onZoomed = (e: AnimationEvent) => {
    if (e.target === dialogEl) syncDockState();
  };
  dialogEl?.addEventListener('animationend', onZoomed);

  const sheetObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (dockRaf !== null) return;
          dockRaf = requestAnimationFrame(() => {
            dockRaf = null;
            syncDockState();
            keepCaretClear();
            positionRelayPopover();
            positionMorePopover();
          });
        })
      : null;
  sheetObserver?.observe(sheetEl);
  // Its room changes with the window, on docking, and as Cancel replaces the countdown.
  const dockStripObserver =
    typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fitDockStrip) : null;
  dockStripObserver?.observe(dockStripEl);

  // ── boot ───────────────────────────────────────────────────────
  restoreSavedDraft();
  void SidecarCore.sweepStagedOnce(() =>
    combineDraftsForMediaSweep(loadAllScopedDrafts(), get(replyDraftsStore))
  );

  let openScheduleOnBoot: { open: boolean; at: number | null } | null = null;
  if (opts.initialRestore) {
    const restore = opts.initialRestore;
    const owner = get(draftOwner);
    const key = draftKey(NOTE_DRAFT, owner);
    let restoredDraft: Record<string, unknown> | null = null;
    try {
      const raw = readNoteDraft(owner);
      if (raw) restoredDraft = JSON.parse(raw) as Record<string, unknown>;
      localStorage.removeItem(key);
    } catch {
      /* ignore storage errors */
    }
    const nowSecs = Math.floor(Date.now() / 1000);
    activeId = null;
    session = { id: null };
    activeLoadedRelayAt = 0;
    activeLoadedSum = '';
    blankSinceOpen = false;
    pollDraft = null;
    media.length = 0;
    // This post's choices, not those of the draft restored above.
    applySend(restore.sensitive ? { sensitive: true } : undefined);
    relayMode = restore.relayMode;
    const rawMedia = Array.isArray(restoredDraft?.media)
      ? (restoredDraft.media as MediaAttachment[])
      : [];
    const restoredContent = typeof restoredDraft?.content === 'string' ? restoredDraft.content : '';
    const cleanedContent = rawMedia.length
      ? stripAttachmentUrlLines(
          restoredContent,
          rawMedia.map((a) => a.url).filter(Boolean)
        )
      : restoredContent;
    const restoredPoll = pollDraftFromRestore(restore.poll, restore.zapPoll, nowSecs);
    rescheduling = restore.rescheduling ?? parseReschedulingTarget(restoredDraft?.rescheduling);
    replacesUnsent =
      restore.replacesUnsent ||
      (typeof restoredDraft?.replacesUnsent === 'string' && restoredDraft.replacesUnsent
        ? restoredDraft.replacesUnsent
        : null);
    if (restore.publishAt > 0 && submitTimeProblem(restore.publishAt, nowSecs) === null) {
      scheduledAt = restore.publishAt;
    }
    if (restoredPoll) {
      currentTab = 'polls';
      editorTab = 'polls';
      pollDraft = restoredPoll;
      pollConfiguredAt = nowSecs;
    } else {
      currentTab = 'notes';
      editorTab = 'notes';
      pollDraft = null;
      for (const att of rawMedia) {
        if (!att?.url) continue;
        const slot: DraftMedia = {
          url: att.url,
          isVideo: !!att.isVideo,
          ...(att.alt ? { alt: att.alt } : {})
        };
        media.push(slot);
        dockSeen.add(slot);
      }
    }
    editorApi.setText(cleanedContent);
    if (restore.openPicker) {
      openScheduleOnBoot = { open: true, at: restore.publishAt || null };
    }
    renderThumbs();
    refreshPostState();
  } else {
    if (opts.initialQuote) {
      currentTab = 'notes';
      editorTab = 'notes';
      const ref = `nostr:${opts.initialQuote.nevent}`;
      const alreadyAttached =
        media.some((m) => m && m.quote === ref) || editorApi.getText().includes(ref);
      if (!alreadyAttached) {
        const quoteSlot = { quote: ref } as DraftMedia;
        media.push(quoteSlot);
        dockSeen.add(quoteSlot);
      }
      renderThumbs();
      refreshPostState();
    }
    if (opts.initialText && !editorApi.getText().includes(opts.initialText)) {
      editorApi.setText(opts.initialText);
      tabDirty = true;
      refreshPostState();
    }
  }

  if (opts.initialSchedulePreset) {
    if (opts.initialSchedulePreset.publishAt !== null) {
      scheduledAt = opts.initialSchedulePreset.publishAt;
      blankSinceOpen = false; // a sync's draft would take the time away
    }
    if (opts.initialSchedulePreset.pickerAt !== null) {
      openScheduleOnBoot = {
        open: true,
        at: opts.initialSchedulePreset.pickerAt
      };
    }
  }

  // Flush in-memory recipe/article drafts before an account switch rotates storage scopes.
  const stopBeforeOwner = beforeDraftOwnerChanges(() => {
    if ((currentTab !== 'reads' && currentTab !== 'recipes') || (!tabDirty && !draftTimer)) return;
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = null;
    const hasContent = currentTabHasContent();
    if (!(currentTab === 'reads' ? saveArticleNow(false) : saveRecipeNow(false))) return;
    // Saved, for the account that wrote it: closing has nothing left to save.
    tabDirty = false;
    if (hasContent && !recipeUntouched()) parkedDirtyHasContent = true;
  });
  const stopRecipeGaveUp = publishQueue.onRecipeGaveUp((gaveUpAddress) => {
    if (!recipeQueued || gaveUpAddress !== recipeQueued.address) return;
    const hadDraft = recipeQueued.draftId !== null;
    recipeQueued = null;
    errEl.textContent = hadDraft
      ? "We couldn't confirm that your recipe was sent. It's saved in your drafts."
      : "We couldn't confirm that your recipe was sent. Your changes are still here: publish again to retry.";
    refreshPostState();
  });
  /** The saved copy of the recipe on screen was changed by a sync, or in another tab.
   *  An untouched form shows it. An edit under way becomes a draft of its own. */
  function recipeChangedElsewhere() {
    if (savingForm || posting || recipeQueued || recipePublished || !recipeForm.draftId) return;
    const stored = getRecipeDraftWithSyncState(recipeForm.draftId);
    if (!stored) return;
    const sum = recipeSum(stored);
    if (sum === recipeBase) return;
    // Another composer saved the same thing.
    const same = sum === recipeSum({ ...stored, ...recipeDraftInputFromState(recipeForm) });
    if (same) recipeBase = sum;
    else if (recipeEdited) {
      recipeForm.draftId = null;
      recipeForm.address = undefined;
      recipeForm.basis = { isNew: true };
      recipeBase = '';
      // Once the sync has stored what it brought.
      queueMicrotask(() => saveRecipeNow(false));
    } else {
      const next = recipeStateFromDraft(stored, me());
      loadRecipeState({ ...next, imageAlts: { ...recipeForm.imageAlts, ...next.imageAlts } });
      if (currentTab === 'recipes') paintPane('recipes', false);
    }
  }
  function articleChangedElsewhere(all: ArticleDraft[]) {
    if (savingForm || posting) return;
    const stored = all.find((d) => d.id === articleForm.id);
    if (!stored) return;
    const sum = articleSum(stored);
    if (sum === articleBase) return;
    if (sum === articleSum(toArticleDraft())) articleBase = sum;
    else if (articleEdited) {
      const { id, createdAt } = createEmptyArticleDraft();
      articleRef.id = id; // its uploads go with it
      articleForm.id = id;
      articleForm.createdAt = createdAt;
      articleForm.localOnly = undefined;
      articleBase = '';
      articleCurrentDraftId.set(id);
      queueMicrotask(() => saveArticleNow(false));
    } else {
      loadArticleDraftIntoForm({ ...stored, coverAlts: { ...articleForm.coverAlts, ...stored.coverAlts } });
      if (currentTab === 'reads') paintPane('reads', false);
    }
  }
  let articleDraftsInit = true;
  const unsubArticleDrafts = articleDraftsStore.subscribe((all) => {
    if (articleDraftsInit) {
      articleDraftsInit = false;
      return;
    }
    if (destroyed || get(draftOwner) !== mountOwner) return;
    articleChangedElsewhere(all);
    draftStatesChanged();
  });
  const unsubUploaded = uploadedArticles.subscribe(() => draftStatesChanged());
  let recipeDraftsInit = true;
  const unsubRecipeDrafts = recipeDraftsStore.subscribe((drafts) => {
    if (recipeDraftsInit) {
      recipeDraftsInit = false;
      return;
    }
    if (destroyed || get(draftOwner) !== mountOwner) return;
    paintDraftsCount();
    recipeChangedElsewhere();
    draftStatesChanged();
    if (recipeQueued?.draftId && !drafts.some((d) => d.id === recipeQueued?.draftId)) {
      const done = recipeQueued;
      recipeQueued = null;
      recipePublished = { naddr: done.naddr, title: done.title };
      recipeForm.draftId = null;
      if (currentTab === 'recipes') closedByPost = true;
      tellRecipeDraft(null);
      if (currentTab === 'recipes') {
        if (showPreview) showPreview = false;
        paintPane('recipes', false);
      }
    }
  });
  // Found by a sync, or gone from another tab, while the list is open.
  let shownConverted = get(convertedNotesStore).length;
  const unsubConverted = convertedNotesStore.subscribe((found) => {
    if (found.length === shownConverted) return;
    shownConverted = found.length;
    if (!destroyed && page.querySelector('.compose-drafts-pane')) paintDraftsPane();
  });
  // Re-render article/recipe preview when async NIP-27 profile mention names resolve.
  let mentionInit = true;
  const unsubMentions = mentionNamesVersion.subscribe(() => {
    if (mentionInit) {
      mentionInit = false;
      return;
    }
    if (showPreview && currentTab === 'reads') {
      const preview = slotEl.querySelector<HTMLElement>('.compose-preview');
      if (preview) renderArticlePreview(preview);
    } else if (showPreview && currentTab === 'recipes') {
      const preview = slotEl.querySelector<HTMLElement>('.compose-preview');
      if (preview) renderRecipePreview(preview);
    }
  });
  // If openMonoRead(draftId) switches the selected article draft while mounted, load it.
  let articleDraftInit = true;
  const unsubArticleDraftId = articleCurrentDraftId.subscribe((id) => {
    if (articleDraftInit) {
      articleDraftInit = false;
      return;
    }
    if (destroyed || get(draftOwner) !== mountOwner) return;
    if (posting || !id || id === articleForm.id) return;
    const found = get(articleDraftsStore).find((d) => d.id === id) || get(articleCurrentDraft);
    if (!found || found.id !== id) return;
    // What was typed since the last save is still only in the form.
    if (tabDirty && currentTab === 'reads') saveArticleNow(false);
    if (draftTimer && currentTab === 'reads') {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    loadArticleDraftIntoForm(found);
    tabDirty = false;
    if (currentTab === 'reads') {
      if (showPreview) setPreview('write');
      else paintPane('reads', false);
    }
    paintDraftsCount();
  });

  const unregisterForms = registerOpenForms({
    owner: mountOwner,
    article: () => articleForm,
    recipe: () => recipeForm,
    articleChanged: () => formChanged('reads'),
    recipeChanged: () => formChanged('recipes')
  });

  // The draft on screen is a poll (options filled in): it opens where it
  // was being written, not on Notes with its poll out of sight.
  setPane(currentTab);
  if (isReplyMode || opts.quoteWasReply) {
    queueMicrotask(() => editorApi.focus());
  }
  if (openScheduleOnBoot?.open) {
    openMoreOptions('schedule', openScheduleOnBoot.at);
  }
  // Catch-up: a draft changed since its last push (the tab was killed, the
  // phone backgrounded it) goes up now, and the relays' drafts come in.
  if (!isReplyMode && mountOwner) void syncDrafts();
  paintDraftsCount();
  syncDockState();

  /** The draft on screen, to come back to. No id when what was saved is in another tab. */
  function savedDraft(): SavedDraft {
    if (isReplyMode && replyContext) return { tab: currentTab, reply: replyContext };
    if (currentTab === 'recipes') return { tab: currentTab, id: recipeHasContent() ? recipeForm.draftId : null };
    if (currentTab === 'reads') return { tab: currentTab, id: articleHasContent() ? articleForm.id : null };
    return { tab: currentTab, id: currentTabHasContent() ? activeId : null };
  }

  return {
    destroy() {
      if (destroyed) return;
      // Closing is the push: flush pending local edits under mountOwner without
      // rewriting an untouched snapshot (which could clobber a remote edit or
      // resurrect a remotely deleted draft), then push what changed.
      // Closing a reschedule abandons the temporary copy cleanly without
      // saving a duplicate draft.
      if (!closedByPost && !switchedAway && !rescheduling) {
        const currentDirty = tabDirty || draftTimer !== null;
        const hadUnsavedEdits = currentDirty || parkedDirtyHasContent;
        const syncRemote =
          (currentTab === 'reads' || currentTab === 'recipes') && Boolean(mountOwner) && me() === mountOwner;
        const ok = currentDirty ? saveNow(syncRemote) : true;
        const hasDraftContent =
          (currentTab === 'recipes' ? !recipeForm.isFork && recipeHasContent() : currentTabHasContent()) ||
          parkedDirtyHasContent;
        if (hadUnsavedEdits && hasDraftContent) {
          if (ok && !parkedSaveFailed) {
            const saved = savedDraft();
            const reopen =
              opts.onReopen && me() === mountOwner
                ? {
                    label: 'Reopen',
                    onClick: () => {
                      if (me() === mountOwner) opts.onReopen?.(saved);
                    }
                  }
                : undefined;
            showToast('success', 'Draft saved', reopen ? 8000 : undefined, undefined, reopen);
          } else showToast('error', 'Could not save the draft');
        }
      }
      if (mountOwner && me() === mountOwner && get(draftOwner) === mountOwner) {
        for (const draft of get(articleDraftsStore).filter((d) => unsentArticles.has(d.id))) {
          saveArticleDraft(draft, true);
        }
      }
      destroyed = true;
      setBottomDockClaim(reviewDock, false);
      unregisterForms();
      openEditors.delete(openEditor);
      if (draftTimer) {
        clearTimeout(draftTimer);
        draftTimer = null;
      }
      // Send only: the next open reads the relays, and every read can mean
      // signer requests. Only push if the mounted account is still active.
      if (!isReplyMode && mountOwner && me() === mountOwner) void draftSync.sync({ pull: false });
      if (countdownRaf !== null) cancelAnimationFrame(countdownRaf);
      if (repeatHoldTimer) clearTimeout(repeatHoldTimer);
      if (caretTimer) clearTimeout(caretTimer);
      if (dockRaf !== null) cancelAnimationFrame(dockRaf);
      if (articleSlugCheckTimer) clearTimeout(articleSlugCheckTimer);
      stopBeforeOwner();
      stopRecipeGaveUp();
      closeEditDialog();
      unsubRecipeDrafts();
      unsubConverted();
      unsubMentions();
      unsubPacks();
      if (ownSearch) clearTimeout(ownSearch);
      unsubArticleDraftId();
      unsubArticleDrafts();
      unsubUploaded();
      unsubUnsent();
      sheetObserver?.disconnect();
      dockStripObserver?.disconnect();
      scrollTarget.removeEventListener('scroll', onScroll);
      document.removeEventListener('selectionchange', onSelectionChange);
      dialogEl?.removeEventListener('animationend', onZoomed);
      document.removeEventListener('pointerdown', onRelayPointerDown, true);
      document.removeEventListener('keydown', onRelayKeyDown, true);
      unsubPow();
      releaseGifRoute();
      window.removeEventListener('resize', onResize);
      mountedIcons.splice(0).forEach((c) => c.$destroy());
      // Explicitly dispose any open Memeify overlay (even if Apply/Reset is busy)
      // so global keydown/focusin/resize listeners and bitmaps are always released.
      SidecarMemeify?.close?.();
      for (const overlay of document.querySelectorAll<HTMLElement>('.modal-overlay.meme-overlay')) {
        if (overlay.isConnected) overlay.remove();
      }
      root.remove();
      styleEl.remove();
    },
    /** Open the saved drafts list (opens, never toggles it shut). */
    showDrafts() {
      if (stillPosting()) return;
      if (rescheduling) return;
      if (!page.querySelector('.compose-drafts-pane')) renderDraftsPane();
    },
    setTab(tab: MonoTab) {
      const otherKind = !!rescheduling && (tab === 'notes' || tab === 'polls') && tab !== editorTab;
      if (tab !== currentTab && (otherKind || stillPosting())) {
        queueMicrotask(() => opts.onTabChange?.(currentTab));
        return;
      }
      closeDraftsPane();
      // Already there: nothing to rebuild (the modal echoes back the tab
      // the composer just reported).
      if (tab === currentTab || isReplyMode) return;
      setPane(tab);
    },
    /** Load a specific recipe draft by id (or blank when null/'__new__'). */
    openRecipeDraft(draftId: string | null) {
      if (stillPosting()) return;
      closeDraftsPane();
      if (currentTab === 'recipes' && recipeHasContent() && !recipePublished && !recipeForm.isFork) {
        saveRecipeNow(false);
      }
      if (!draftId || draftId === '__new__') {
        loadRecipeState(createEmptyRecipeState());
      } else {
        loadRecipeDraftById(draftId);
      }
      tabDirty = false;
      closedByPost = false;
      if (showPreview) {
        showPreview = false;
        sheetEl.classList.remove('mono-previewing');
        subtabWrite.classList.add('active');
        subtabPreview.classList.remove('active');
      }
      paintPane('recipes', false);
      opts.onTabChange?.('recipes');
      paintDraftsCount();
    },
    /** Load a specific note or poll draft by id from composerDrafts. */
    openComposerDraft(draftId: string) {
      if (stillPosting()) return;
      closeDraftsPane();
      const d = loadDrafts()[draftId];
      if (!d) return;
      openDraft(d);
      paintDraftsCount();
    },
    /** Immediately persist the active recipe draft (used by /create cancel flow). */
    saveRecipeDraftNow(): boolean {
      if (recipePublished) return true;
      return !recipeForm.isFork && saveRecipeNow(true);
    }
  };
}
