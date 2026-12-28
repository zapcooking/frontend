<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { goto } from '$app/navigation';
	import { userPublickey } from '$lib/nostr';
	import { resumeDraftUploads } from '$lib/nip37DraftService';
	import { inTime } from '$lib/draftUploads';
	import { showToast } from '$lib/toast';
	import {
		articleRelayState,
		articlesChecked,
		checkUploadedArticles,
		drafts as articleDraftsStore,
		loadDrafts as loadArticleDrafts,
		deleteDraft as deleteArticleDraft,
		saveDraftToRelays as saveArticleToRelays,
		syncDraftsFromRemote as syncArticleDrafts,
		uploadedArticles
	} from '../../components/reads/articleDraftStore';
	import {
		canSaveDraftToRelays,
		convertedNotesStore,
		draftRelayState,
		draftsStore as recipeDraftsStore,
		initializeDraftStore,
		deleteDraft as deleteRecipeDraft,
		saveDraftToRelays as saveRecipeToRelays,
		syncDrafts as syncRecipeDrafts,
		type RecipeDraft
	} from '$lib/draftStore';
	import { draftPreviewPath } from '$lib/recipeDraftPreview';
	import { convertedNotes } from '$lib/convertedNotes';
	import {
		listDrafts as listComposerDrafts,
		loadDrafts as loadComposerDrafts,
		loadBlanks as loadComposerBlanks,
		needsPush,
		noteRelayState,
		removeDraft as removeComposerDraft,
		storeDrafts as storeComposerDrafts,
		unopenedText,
		useDraftScope,
		type ComposerDraft,
		type CoreHelpers
	} from '$lib/composerDrafts';
	import {
		replyDraftsStore,
		replyDraftResumeTarget,
		deleteReplyDraft,
		type ReplyDraftRecord
	} from '$lib/replyDraftStore';
	import {
		monoComposerOpen,
		openMonoComposer,
		openMonoComposerDrafts,
		openMonoNoteDraft,
		openMonoRead,
		openMonoRecipe
	} from '$lib/monoComposerStore';
	import { eventIdPath } from '$lib/utils/eventUrl';
	import { getWordCount, getReadingTime, type ArticleDraft } from '$lib/articleEditor';
	import PencilSimpleLineIcon from 'phosphor-svelte/lib/PencilSimpleLine';
	import PencilSimpleIcon from 'phosphor-svelte/lib/PencilSimple';
	import ForkKnifeIcon from 'phosphor-svelte/lib/ForkKnife';
	import NewspaperIcon from 'phosphor-svelte/lib/Newspaper';
	import EyeIcon from 'phosphor-svelte/lib/Eye';
	import TrashIcon from 'phosphor-svelte/lib/Trash';
	import PlusIcon from 'phosphor-svelte/lib/Plus';
	import ClockIcon from 'phosphor-svelte/lib/Clock';
	import FileTextIcon from 'phosphor-svelte/lib/FileText';
	import CloudArrowUpIcon from 'phosphor-svelte/lib/CloudArrowUp';
	import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
	import { format } from 'date-fns';

	type FilterTab = 'all' | 'recipes' | 'reads' | 'notes' | 'replies';
	type UnifiedDraftKind = 'recipe' | 'read' | 'note' | 'poll' | 'reply';

	interface UnifiedDraftItem {
		key: string;
		id: string;
		kind: UnifiedDraftKind;
		badge: string;
		title: string;
		subtitle?: string;
		preview: string;
		coverImage?: string;
		updatedAt: number;
		meta: string[];
		tags: string[];
		/** Where it is, next to its copy on relays. */
		place: string;
		/** Has something relays don't, and may go there. */
		canSave: boolean;
	}

	const PLACES = {
		synced: 'On your relays',
		stale: 'Latest changes not on your relays',
		sending: 'On its way to your relays',
		pending: 'In this browser',
		device: 'In this browser',
		unknown: 'In this browser'
	};

	let activeFilter: FilterTab = 'all';
	let deleteConfirmTarget: { id: string; kind: UnifiedDraftKind; title: string } | null = null;
	let composerDrafts: ComposerDraft[] = [];
	let isSyncing = false;
	let syncStatusText = '';
	let wasComposerOpen = false;
	/** Drafts on their way to relays, because their button was pressed. */
	let savingKeys = new Set<string>();
	/** Relays are being asked which Reads they have. */
	let askingReads = false;

	$: isSignedIn = $userPublickey !== '';

	// Redirect if not signed in
	$: if (!isSignedIn && typeof window !== 'undefined') {
		goto('/login?redirect=/drafts');
	}

	function refreshComposerDrafts() {
		if (typeof window === 'undefined' || !$userPublickey) {
			composerDrafts = [];
			return;
		}
		useDraftScope($userPublickey);
		composerDrafts = listComposerDrafts(loadComposerDrafts($userPublickey));
	}

	onMount(() => {
		initializeDraftStore();
		loadArticleDrafts();
		refreshComposerDrafts();
		askingReads = true;
		void checkUploadedArticles()
			.catch(() => {})
			.finally(() => (askingReads = false));
	});

	$: if (typeof window !== 'undefined' && $userPublickey) {
		refreshComposerDrafts();
	}

	// Re-read local composer drafts right after Monocomposer closes so edits/deletes
	// made in the modal reflect immediately on /drafts.
	$: {
		if (wasComposerOpen && !$monoComposerOpen) {
			refreshComposerDrafts();
		}
		wasComposerOpen = $monoComposerOpen;
	}

	function cleanSnippet(raw: string, fallback: string): string {
		if (!raw) return fallback;
		const text = raw
			.replace(/<[^>]*>/g, ' ')
			.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
			.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
			.replace(/[#*_`>~]+/g, ' ')
			.replace(/\s+/g, ' ')
			.trim();
		if (!text) return fallback;
		return text.length <= 160 ? text : `${text.slice(0, 160)}...`;
	}

	function formatDate(timestamp: number): string {
		return format(new Date(timestamp), 'MMM d, yyyy h:mm a');
	}

	function toRecipeItem(draft: RecipeDraft): UnifiedDraftItem {
		const meta: string[] = [];
		const ingCount = draft.ingredients.filter((s) => s.trim()).length;
		const dirCount = draft.directions.filter((s) => s.trim()).length;
		if (ingCount) meta.push(`${ingCount} ingredient${ingCount === 1 ? '' : 's'}`);
		if (dirCount) meta.push(`${dirCount} step${dirCount === 1 ? '' : 's'}`);
		if (draft.images.length) meta.push(`${draft.images.length} photo${draft.images.length === 1 ? '' : 's'}`);
		return {
			key: `recipe:${draft.id}`,
			id: draft.id,
			kind: 'recipe',
			badge: 'Recipe',
			title: draft.title?.trim() || 'Untitled recipe',
			preview: cleanSnippet(
				draft.summary || draft.chefsnotes || draft.directions.join(' '),
				'No description yet...'
			),
			coverImage: draft.images[0] || undefined,
			updatedAt: draft.updatedAt,
			meta,
			tags: draft.tags.map((t) => t.title).filter(Boolean),
			place: PLACES[draftRelayState(draft.id)],
			canSave: canSaveDraftToRelays(draft.id)
		};
	}

	function toReadItem(
		draft: ArticleDraft,
		state: ReturnType<typeof articleRelayState>,
		asking: boolean
	): UnifiedDraftItem {
		const words = getWordCount(draft.content);
		const readTime = getReadingTime(words);
		return {
			key: `read:${draft.id}`,
			id: draft.id,
			kind: 'read',
			badge: 'Read',
			title: draft.title?.trim() || 'Untitled article',
			subtitle: draft.subtitle?.trim() || undefined,
			preview: cleanSnippet(draft.content, 'No content yet...'),
			coverImage: draft.coverImage || undefined,
			updatedAt: draft.updatedAt,
			meta: [`${words} words`, `${readTime} min read`],
			tags: draft.tags || [],
			place: PLACES[state],
			canSave: state !== 'synced' && !(state === 'unknown' && asking)
		};
	}

	function toComposerItem(draft: ComposerDraft): UnifiedDraftItem {
		const isPoll = draft.kind === 'poll';
		const meta: string[] = [];
		if (isPoll && draft.poll) {
			const filled = draft.poll.options.filter((o) => typeof o === 'string' && o.trim()).length;
			meta.push(`${filled} option${filled === 1 ? '' : 's'}`);
			if (draft.poll.zapPoll?.enabled) meta.push('Zap Poll');
		} else if (draft.media.length) {
			meta.push(`${draft.media.length} attachment${draft.media.length === 1 ? '' : 's'}`);
		}
		const firstLine = draft.text.trim().split('\n')[0]?.trim() || '';
		const title = isPoll
			? firstLine || 'Untitled poll'
			: firstLine
				? firstLine.length > 72
					? `${firstLine.slice(0, 72)}...`
					: firstLine
				: draft.media.length
					? `Note with ${draft.media.length} attachment${draft.media.length === 1 ? '' : 's'}`
					: 'Untitled note';
		const firstImage = draft.media.find((m) => !m.isVideo && m.url)?.url;
		return {
			key: `${draft.kind}:${draft.id}`,
			id: draft.id,
			kind: isPoll ? 'poll' : 'note',
			badge: isPoll ? 'Poll' : 'Note',
			title,
			preview: cleanSnippet(
				draft.text,
				isPoll ? 'Poll options saved...' : 'Media attachment saved...'
			),
			coverImage: firstImage,
			updatedAt: draft.updatedAt,
			meta,
			tags: [],
			place: PLACES[noteRelayState(draft)],
			canSave: needsPush(draft)
		};
	}

	function toReplyItem(draft: ReplyDraftRecord): UnifiedDraftItem {
		const meta: string[] = [];
		if (draft.media.length) {
			meta.push(`${draft.media.length} attachment${draft.media.length === 1 ? '' : 's'}`);
		}
		if (draft.poll) {
			meta.push(`Poll (${draft.poll.options.length} options)`);
		}
		return {
			key: `reply:${draft.targetId}`,
			id: draft.targetId,
			kind: 'reply',
			badge: 'Reply',
			title: draft.preview || 'Saved reply',
			preview: cleanSnippet(draft.text, 'Continue replying in thread...'),
			coverImage: draft.media.find((m) => !m.isVideo && m.url)?.url,
			updatedAt: draft.savedAt,
			meta,
			tags: [],
			place: 'In this browser',
			canSave: false
		};
	}

	// Notes an earlier build saved as recipes: kept out of the list, sorted out in the composer.
	$: convertedCount =
		$convertedNotesStore && composerDrafts ? convertedNotes($userPublickey).length : 0;

	$: recipeItems = $recipeDraftsStore.map(toRecipeItem);
	$: readItems = $articleDraftsStore.map((d) =>
		toReadItem(d, articleRelayState(d, $uploadedArticles, $articlesChecked), askingReads)
	);
	$: notePollItems = composerDrafts.map(toComposerItem);
	$: replyItems = $replyDraftsStore
		.filter((d) => $userPublickey && d.pubkey === $userPublickey)
		.map(toReplyItem);

	$: allItems = [...recipeItems, ...readItems, ...notePollItems, ...replyItems].sort(
		(a, b) => b.updatedAt - a.updatedAt
	);

	$: visibleItems =
		activeFilter === 'recipes'
			? [...recipeItems].sort((a, b) => b.updatedAt - a.updatedAt)
			: activeFilter === 'reads'
				? [...readItems].sort((a, b) => b.updatedAt - a.updatedAt)
				: activeFilter === 'notes'
					? [...notePollItems].sort((a, b) => b.updatedAt - a.updatedAt)
					: activeFilter === 'replies'
						? [...replyItems].sort((a, b) => b.updatedAt - a.updatedAt)
						: allItems;

	function handleOpen(item: UnifiedDraftItem) {
		if (item.kind === 'recipe') {
			openMonoRecipe(item.id);
		} else if (item.kind === 'read') {
			openMonoRead(item.id);
		} else if (item.kind === 'note' || item.kind === 'poll') {
			openMonoNoteDraft(item.id, item.kind);
		} else if (item.kind === 'reply') {
			replyDraftResumeTarget.set(item.id);
			goto(eventIdPath(item.id));
		}
	}

	function handleDeleteRequest(item: UnifiedDraftItem) {
		deleteConfirmTarget = { id: item.id, kind: item.kind, title: item.title };
	}

	async function confirmDelete() {
		if (!deleteConfirmTarget) return;
		const { id, kind } = deleteConfirmTarget;
		deleteConfirmTarget = null;
		if (kind === 'recipe') {
			deleteRecipeDraft(id);
		} else if (kind === 'read') {
			await deleteArticleDraft(id);
		} else if (kind === 'note' || kind === 'poll') {
			useDraftScope($userPublickey);
			const res = removeComposerDraft(
				loadComposerDrafts($userPublickey),
				loadComposerBlanks($userPublickey),
				id
			);
			storeComposerDrafts(res.all, res.blanks, $userPublickey);
			refreshComposerDrafts();
			// Its relay copy goes now, or it would be back with the next sync elsewhere.
			void syncComposerNoteDrafts().catch(() => {});
		} else if (kind === 'reply') {
			deleteReplyDraft(id);
		}
	}

	function cancelDelete() {
		deleteConfirmTarget = null;
	}

	async function noteDraftSync() {
		const { buildSidecarDeps } = await import('$lib/sidecar/host');
		const deps = buildSidecarDeps(true);
		await import('$lib/vendor/sidecar/composer-core.js');
		const SidecarCore = (window as unknown as { SidecarCore?: CoreHelpers }).SidecarCore;
		if (!SidecarCore) return null;
		const { composerDraftSync } = await import('$lib/composerDraftsIO');
		useDraftScope($userPublickey);
		return composerDraftSync(SidecarCore, deps.NT);
	}

	async function syncComposerNoteDrafts(retry = false): Promise<{ failed: number; unopened?: number }> {
		if (!$userPublickey) return { failed: 0 };
		return (await noteDraftSync())?.sync({ retry }) ?? { failed: 0 };
	}

	/** Save one draft to relays. Nothing is published. */
	async function handleSaveToRelays({ key, id, kind }: UnifiedDraftItem) {
		if (savingKeys.has(key)) return;
		const owner = $userPublickey;
		savingKeys = new Set(savingKeys).add(key);
		resumeDraftUploads();
		let saved = false;
		try {
			if (kind === 'recipe') saved = await inTime(saveRecipeToRelays(id));
			else if (kind === 'read') saved = await inTime(saveArticleToRelays(id));
			else saved = await inTime(noteDraftSync().then(async (sync) => (await sync?.save(id))?.saved ?? false));
		} catch {
			/* said below */
		} finally {
			savingKeys.delete(key);
			savingKeys = new Set(savingKeys);
		}
		if ($userPublickey !== owner) return;
		refreshComposerDrafts();
		await tick();
		if (!allItems.some((item) => item.key === key)) return; // deleted meanwhile
		if (saved) showToast('success', 'Saved to your relays.');
		else showToast('error', 'Could not save it to your relays. It is still in this browser.');
	}

	async function handleSyncAll() {
		if (isSyncing || !$userPublickey) return;
		resumeDraftUploads();
		isSyncing = true;
		syncStatusText = 'Syncing drafts with your relays...';
		try {
			const [composerReport] = await Promise.all([
				syncComposerNoteDrafts(true).catch(() => ({ failed: 1, unopened: 0 })),
				syncRecipeDrafts().catch(() => {}),
				syncArticleDrafts().catch(() => {})
			]);
			refreshComposerDrafts();
			syncStatusText =
				composerReport && composerReport.failed
					? 'Some drafts could not reach your relays.'
					: unopenedText(composerReport.unopened) || 'Drafts are up to date with your relays.';
		} finally {
			isSyncing = false;
		}
	}
</script>

<svelte:head>
	<title>My Drafts | zap.cooking</title>
	<meta
		name="description"
		content="Manage your saved recipe, article, note, poll, and reply drafts on zap.cooking"
	/>
</svelte:head>

<div class="drafts-page">
	<header class="page-header">
		<div class="header-content">
			<h1 class="page-title">My Drafts</h1>
			<p class="page-subtitle">
				All your saved drafts across notes, polls, recipes, reads, and replies
			</p>
			{#if syncStatusText}
				<p class="sync-status" role="status">{syncStatusText}</p>
			{/if}
		</div>

		<div class="header-actions">
			<button
				class="sync-btn"
				on:click={handleSyncAll}
				disabled={isSyncing || !isSignedIn}
				title="Sync encrypted NIP-37 drafts with your relays"
			>
				<ArrowsClockwiseIcon size={16} class={isSyncing ? 'animate-spin' : ''} />
				<span>{isSyncing ? 'Syncing...' : 'Sync now'}</span>
			</button>
			<button class="new-draft-btn secondary" on:click={() => openMonoComposer('notes')}>
				<PencilSimpleIcon size={16} />
				<span>New Note</span>
			</button>
			<button class="new-draft-btn secondary" on:click={() => openMonoRecipe()}>
				<ForkKnifeIcon size={16} />
				<span>New Recipe</span>
			</button>
			<button class="new-draft-btn" on:click={() => openMonoRead()}>
				<NewspaperIcon size={16} />
				<span>New Read</span>
			</button>
		</div>
	</header>

	{#if convertedCount}
		<div class="converted-notice">
			<p>
				{convertedCount === 1
					? '1 note was saved as a recipe by mistake.'
					: `${convertedCount} notes were saved as recipes by mistake.`}
			</p>
			<button class="new-draft-btn secondary" on:click={openMonoComposerDrafts}>Review</button>
		</div>
	{/if}

	<nav class="filter-tabs" aria-label="Filter drafts by type">
		<button
			class="filter-tab"
			class:active={activeFilter === 'all'}
			on:click={() => (activeFilter = 'all')}
		>
			<span>All</span>
			<span class="tab-count">{allItems.length}</span>
		</button>
		<button
			class="filter-tab"
			class:active={activeFilter === 'recipes'}
			on:click={() => (activeFilter = 'recipes')}
		>
			<span>Recipes</span>
			<span class="tab-count">{recipeItems.length}</span>
		</button>
		<button
			class="filter-tab"
			class:active={activeFilter === 'reads'}
			on:click={() => (activeFilter = 'reads')}
		>
			<span>Reads</span>
			<span class="tab-count">{readItems.length}</span>
		</button>
		<button
			class="filter-tab"
			class:active={activeFilter === 'notes'}
			on:click={() => (activeFilter = 'notes')}
		>
			<span>Notes &amp; Polls</span>
			<span class="tab-count">{notePollItems.length}</span>
		</button>
		<button
			class="filter-tab"
			class:active={activeFilter === 'replies'}
			on:click={() => (activeFilter = 'replies')}
		>
			<span>Replies</span>
			<span class="tab-count">{replyItems.length}</span>
		</button>
	</nav>

	{#if visibleItems.length === 0}
		<div class="empty-state">
			<FileTextIcon size={48} />
			<h2>
				{activeFilter === 'all'
					? 'No drafts yet'
					: `No ${activeFilter === 'notes' ? 'note or poll' : activeFilter.slice(0, -1)} drafts yet`}
			</h2>
			<p>Everything you write in the composer auto-saves here so you never lose a draft.</p>
			<div class="empty-actions">
				<button class="start-writing-btn" on:click={() => openMonoComposer('notes')}>
					<PlusIcon size={18} />
					<span>Start a Note</span>
				</button>
				<button class="start-writing-btn secondary" on:click={() => openMonoRecipe()}>
					<ForkKnifeIcon size={18} />
					<span>Create a Recipe</span>
				</button>
				<button class="start-writing-btn secondary" on:click={() => openMonoRead()}>
					<NewspaperIcon size={18} />
					<span>Write a Read</span>
				</button>
			</div>
		</div>
	{:else}
		<div class="drafts-list">
			{#each visibleItems as item (item.key)}
				<article class="draft-card">
					{#if item.coverImage}
						<div class="draft-cover">
							<img src={item.coverImage} alt="" />
						</div>
					{/if}

					<div class="draft-content">
						<div class="draft-heading">
							<span class="kind-badge kind-{item.kind}">{item.badge}</span>
							<h2 class="draft-title">{item.title}</h2>
						</div>

						{#if item.subtitle}
							<p class="draft-subtitle">{item.subtitle}</p>
						{/if}

						<p class="draft-preview">{item.preview}</p>

						<div class="draft-meta">
							<span class="meta-item">
								<ClockIcon size={14} />
								{formatDate(item.updatedAt)}
							</span>
							{#each item.meta as m}
								<span class="meta-divider">·</span>
								<span class="meta-item">{m}</span>
							{/each}
							<span class="meta-divider">·</span>
							<span class="meta-item">{item.place}</span>
						</div>

						{#if item.tags.length > 0}
							<div class="draft-tags">
								{#each item.tags.slice(0, 3) as tag}
									<span class="tag">#{tag}</span>
								{/each}
								{#if item.tags.length > 3}
									<span class="tag more">+{item.tags.length - 3}</span>
								{/if}
							</div>
						{/if}
					</div>

					<div class="draft-actions">
						<button
							class="action-btn edit"
							on:click={() => handleOpen(item)}
							title={item.kind === 'reply' ? 'Open thread to continue reply' : 'Edit draft'}
						>
							<PencilSimpleLineIcon size={18} />
							<span>{item.kind === 'reply' ? 'Resume' : 'Edit'}</span>
						</button>
						{#if item.kind === 'recipe'}
							<a
								class="action-btn save"
								href={draftPreviewPath(item.id)}
								title="See it as it will look once published"
							>
								<EyeIcon size={18} />
								<span>Preview</span>
							</a>
						{/if}
						{#if item.canSave || savingKeys.has(item.key)}
							<button
								class="action-btn save"
								on:click={() => handleSaveToRelays(item)}
								aria-disabled={savingKeys.has(item.key)}
								title="Save this draft to your relays, without publishing it"
							>
								<CloudArrowUpIcon size={18} />
								<span>{savingKeys.has(item.key) ? 'Saving…' : 'Save to relays'}</span>
							</button>
						{/if}
						<button
							class="action-btn delete"
							on:click={() => handleDeleteRequest(item)}
							title="Delete draft"
						>
							<TrashIcon size={18} />
						</button>
					</div>
				</article>
			{/each}
		</div>
	{/if}
</div>

<!-- Delete Confirmation Modal -->
{#if deleteConfirmTarget}
	<div class="modal-backdrop" on:click|self={cancelDelete} role="presentation">
		<div class="confirm-modal" role="alertdialog" aria-modal="true">
			<h3>Delete Draft?</h3>
			<p>
				This action cannot be undone. "{deleteConfirmTarget.title}" will be permanently deleted.
			</p>
			<div class="confirm-actions">
				<button class="confirm-btn cancel" on:click={cancelDelete}>Cancel</button>
				<button class="confirm-btn delete" on:click={confirmDelete}>Delete</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.drafts-page {
		max-width: 960px;
		margin: 0 auto;
		padding: 1rem 0 2.5rem;
	}

	.page-header {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		flex-wrap: wrap;
		gap: 1rem;
		margin-bottom: 1.25rem;
		padding-bottom: 1.25rem;
		border-bottom: 1px solid var(--color-input-border);
	}

	.header-content {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}

	.page-title {
		font-size: 1.75rem;
		font-weight: 700;
		color: var(--color-text-primary);
	}

	.page-subtitle {
		font-size: 0.875rem;
		color: var(--color-text-secondary);
	}

	.sync-status {
		font-size: 0.75rem;
		color: var(--color-text-secondary);
		margin-top: 0.25rem;
	}

	.header-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
	}

	.sync-btn,
	.new-draft-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		padding: 0.55rem 0.9rem;
		border-radius: 9999px;
		font-size: 0.85rem;
		font-weight: 600;
		transition: all 0.15s ease;
	}

	.sync-btn {
		background: var(--color-input-bg);
		border: 1px solid var(--color-input-border);
		color: var(--color-text-primary);
	}

	.sync-btn:hover:not(:disabled) {
		border-color: var(--color-primary);
	}

	.sync-btn:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	.new-draft-btn {
		background: linear-gradient(135deg, var(--color-action), var(--color-action));
		color: var(--color-on-action);
		box-shadow: 0 4px 12px color-mix(in srgb, var(--color-primary) 25%, transparent);
	}

	.new-draft-btn.secondary {
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-input-border);
		color: var(--color-text-primary);
		box-shadow: none;
	}

	.new-draft-btn.secondary:hover {
		border-color: var(--color-primary);
	}

	.new-draft-btn:hover {
		transform: translateY(-1px);
	}

	.converted-notice {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		margin-bottom: 1rem;
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-input-border);
		border-radius: 0.75rem;
		background: color-mix(in srgb, var(--color-primary) 8%, transparent);
		font-size: 0.875rem;
		color: var(--color-text-primary);
	}

	/* Filter Tabs */
	.filter-tabs {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin-bottom: 1.5rem;
	}

	.filter-tab {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		padding: 0.45rem 0.85rem;
		border-radius: 9999px;
		font-size: 0.85rem;
		font-weight: 500;
		background: var(--color-input-bg);
		border: 1px solid var(--color-input-border);
		color: var(--color-text-secondary);
		transition: all 0.15s ease;
	}

	.filter-tab:hover {
		color: var(--color-text-primary);
		border-color: var(--color-primary);
	}

	.filter-tab.active {
		background: var(--color-action);
		border-color: var(--color-action);
		color: var(--color-on-action);
	}

	.tab-count {
		font-size: 0.75rem;
		font-weight: 600;
		padding: 0.05rem 0.4rem;
		border-radius: 9999px;
		background: rgba(0, 0, 0, 0.12);
	}

	.filter-tab:not(.active) .tab-count {
		background: var(--color-bg-secondary);
		color: var(--color-text-secondary);
	}

	/* Empty State */
	.empty-state {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		padding: 4rem 1.5rem;
		text-align: center;
		color: var(--color-text-secondary);
	}

	.empty-state h2 {
		font-size: 1.25rem;
		font-weight: 600;
		color: var(--color-text-primary);
		margin: 1rem 0 0.5rem;
	}

	.empty-state p {
		margin-bottom: 1.5rem;
		max-width: 420px;
	}

	.empty-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 0.65rem;
	}

	.start-writing-btn {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.65rem 1.15rem;
		border-radius: 0.6rem;
		background: var(--color-action);
		color: var(--color-on-action);
		font-weight: 500;
		font-size: 0.875rem;
		transition: all 0.15s ease;
	}

	.start-writing-btn.secondary {
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-input-border);
		color: var(--color-text-primary);
	}

	.start-writing-btn:hover {
		opacity: 0.9;
	}

	/* Drafts List */
	.drafts-list {
		display: flex;
		flex-direction: column;
		gap: 0.9rem;
	}

	.draft-card {
		display: flex;
		gap: 1rem;
		padding: 1.15rem 1.25rem;
		background: var(--color-bg-secondary);
		border: 1px solid var(--color-input-border);
		border-radius: 0.75rem;
		transition: all 0.15s ease;
	}

	.draft-card:hover {
		border-color: var(--color-primary);
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);
	}

	.draft-cover {
		flex-shrink: 0;
		width: 112px;
		height: 80px;
		border-radius: 0.5rem;
		overflow: hidden;
	}

	.draft-cover img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.draft-content {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.draft-heading {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
	}

	.kind-badge {
		flex-shrink: 0;
		padding: 0.125rem 0.5rem;
		border-radius: 9999px;
		font-size: 0.7rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.03em;
		background: var(--color-input-bg);
		color: var(--color-text-secondary);
		border: 1px solid var(--color-input-border);
	}

	.kind-badge.kind-recipe {
		color: #ea580c;
		border-color: color-mix(in srgb, #ea580c 35%, transparent);
	}

	.kind-badge.kind-read {
		color: #2563eb;
		border-color: color-mix(in srgb, #2563eb 35%, transparent);
	}

	.kind-badge.kind-poll {
		color: #9333ea;
		border-color: color-mix(in srgb, #9333ea 35%, transparent);
	}

	.kind-badge.kind-reply {
		color: #059669;
		border-color: color-mix(in srgb, #059669 35%, transparent);
	}

	.draft-title {
		font-size: 1.05rem;
		font-weight: 600;
		color: var(--color-text-primary);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.draft-subtitle {
		font-size: 0.875rem;
		color: var(--color-text-secondary);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.draft-preview {
		font-size: 0.875rem;
		color: var(--color-text-secondary);
		line-height: 1.45;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}

	.draft-meta {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.45rem;
		font-size: 0.75rem;
		color: var(--color-text-secondary);
		margin-top: 0.2rem;
	}

	.meta-item {
		display: flex;
		align-items: center;
		gap: 0.25rem;
	}

	.meta-divider {
		opacity: 0.5;
	}

	.draft-tags {
		display: flex;
		flex-wrap: wrap;
		gap: 0.375rem;
		margin-top: 0.35rem;
	}

	.tag {
		padding: 0.125rem 0.5rem;
		background: var(--color-input-bg);
		color: var(--color-primary);
		font-size: 0.75rem;
		font-weight: 500;
		border-radius: 9999px;
	}

	.tag.more {
		color: var(--color-text-secondary);
	}

	.draft-actions {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		flex-shrink: 0;
	}

	.action-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 0.375rem;
		padding: 0.5rem 0.75rem;
		border-radius: 0.5rem;
		font-size: 0.875rem;
		font-weight: 500;
		transition: all 0.15s ease;
	}

	.action-btn.edit {
		background: var(--color-action);
		color: var(--color-on-action);
	}

	.action-btn.edit:hover {
		opacity: 0.9;
	}

	.action-btn.save {
		border: 1px solid var(--color-input-border);
		color: var(--color-text-primary);
		white-space: nowrap;
	}

	.action-btn.save:hover {
		border-color: var(--color-primary);
	}

	.action-btn.save[aria-disabled='true'] {
		opacity: 0.6;
		cursor: default;
	}

	.action-btn.delete {
		color: var(--color-text-secondary);
		padding: 0.5rem;
	}

	.action-btn.delete:hover {
		background: #fee2e2;
		color: #dc2626;
	}

	/* Modal */
	.modal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 100;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(0, 0, 0, 0.5);
		padding: 1rem;
	}

	.confirm-modal {
		background: var(--color-bg-secondary);
		border-radius: 1rem;
		padding: 1.5rem;
		max-width: 400px;
		width: 100%;
		box-shadow: 0 20px 40px rgba(0, 0, 0, 0.3);
	}

	.confirm-modal h3 {
		font-size: 1.125rem;
		font-weight: 600;
		color: var(--color-text-primary);
		margin-bottom: 0.75rem;
	}

	.confirm-modal p {
		font-size: 0.875rem;
		color: var(--color-text-secondary);
		margin-bottom: 1.5rem;
		line-height: 1.5;
	}

	.confirm-actions {
		display: flex;
		gap: 0.75rem;
		justify-content: flex-end;
	}

	.confirm-btn {
		padding: 0.5rem 1rem;
		border-radius: 0.5rem;
		font-size: 0.875rem;
		font-weight: 500;
		transition: all 0.15s ease;
	}

	.confirm-btn.cancel {
		color: var(--color-text-secondary);
	}

	.confirm-btn.cancel:hover {
		background: var(--color-hover-bg);
	}

	.confirm-btn.delete {
		background: #dc2626;
		color: white;
	}

	.confirm-btn.delete:hover {
		background: #b91c1c;
	}

	/* Mobile Responsive */
	@media (max-width: 640px) {
		.page-header {
			flex-direction: column;
		}

		.header-actions {
			width: 100%;
		}

		.draft-card {
			flex-direction: column;
		}

		.draft-cover {
			width: 100%;
			height: 120px;
		}

		.draft-actions {
			flex-direction: row;
			justify-content: flex-end;
		}

		.action-btn.edit {
			flex: 1;
		}
	}
</style>
