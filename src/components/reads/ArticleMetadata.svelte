<script lang="ts">
	import { ndk } from '$lib/nostr';
	import { NDKEvent } from '@nostr-dev-kit/ndk';
	import { Fetch } from 'hurdak';
	import { isImageUrl } from '$lib/imageUrls';
	import { stripImageExif } from '$lib/imageExif';
	import { cleanArticleTag, isRecipeOnlyTag, MAX_ARTICLE_TAGS } from '$lib/articleTags';
	import XIcon from 'phosphor-svelte/lib/X';
	import ImageIcon from 'phosphor-svelte/lib/Image';
	import UploadIcon from 'phosphor-svelte/lib/UploadSimple';
	import LinkIcon from 'phosphor-svelte/lib/Link';
	import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';

	export let title: string = '';
	export let subtitle: string = '';
	export let coverImage: string = '';
	export let tags: string[] = [];

	let fileInput: HTMLInputElement;
	let isUploading = false;
	let tagInput = '';
	let isDragging = false;
	let uploadError = '';
	let coverUrlInput = '';
	let isCheckingCoverUrl = false;
	let coverUrlError = '';
	let coverUrlWarning = '';

	// Upload to nostr.build
	async function uploadToNostrBuild(file: File): Promise<string | null> {
		// Check if NDK and signer are available
		if (!$ndk || !$ndk.signer) {
			console.error('Upload failed: Not signed in');
			throw new Error('Please sign in to upload images');
		}

		const sanitized = await stripImageExif(file);
		const body = new FormData();
		body.append('file[]', sanitized);

		const url = 'https://nostr.build/api/v2/upload/files';
		const template = new NDKEvent($ndk);
		template.kind = 27235;
		template.created_at = Math.floor(Date.now() / 1000);
		template.content = '';
		template.tags = [
			['u', url],
			['method', 'POST']
		];

		try {
			await template.sign();
		} catch (error) {
			console.error('Failed to sign auth event:', error);
			throw new Error('Failed to authenticate upload');
		}

		const authEvent = {
			id: template.id,
			pubkey: template.pubkey,
			created_at: template.created_at,
			kind: template.kind,
			tags: template.tags,
			content: template.content,
			sig: template.sig
		};

		try {
			const result = await Fetch.fetchJson(url, {
				body,
				method: 'POST',
				headers: {
					Authorization: `Nostr ${btoa(JSON.stringify(authEvent))}`
				}
			});

			if (result && result.data && result.data[0]?.url) {
				return result.data[0].url;
			}
			console.error('Upload response missing URL:', result);
		} catch (error) {
			console.error('Upload request failed:', error);
			throw error;
		}
		return null;
	}

	// Handle cover image upload
	async function handleCoverUpload(files: FileList | File[]) {
		const file = Array.from(files).find((f) => f.type.startsWith('image/'));
		if (!file) return;

		isUploading = true;
		uploadError = '';
		try {
			const url = await uploadToNostrBuild(file);
			if (url) {
				coverImage = url;
			} else {
				uploadError = 'Upload failed. Please try again.';
			}
		} catch (error: unknown) {
			console.error('Cover upload failed:', error);
			if (error instanceof Error) {
				uploadError = error.message;
			} else {
				uploadError = 'Upload failed. Please try again.';
			}
		}
		isUploading = false;
	}

	function handleFileSelect(e: Event) {
		const target = e.target as HTMLInputElement;
		if (target.files?.length) {
			handleCoverUpload(target.files);
			target.value = '';
		}
	}

	function handleDrop(e: DragEvent) {
		e.preventDefault();
		isDragging = false;
		if (e.dataTransfer?.files) {
			handleCoverUpload(e.dataTransfer.files);
		}
	}

	function handleDragOver(e: DragEvent) {
		e.preventDefault();
		isDragging = true;
	}

	function handleDragLeave() {
		isDragging = false;
	}

	function removeCover() {
		coverImage = '';
		coverUrlWarning = '';
	}

	/**
	 * Accepting a pasted cover URL.
	 *
	 * The scheme is checked rather than just `new URL()` parsing, which
	 * happily accepts `javascript:` and `data:` - this string ends up in
	 * an `<img src>` here and in the event's `image` tag for every other
	 * client that renders the article.
	 */
	function isHttpUrl(value: string): boolean {
		try {
			const { protocol } = new URL(value);
			return protocol === 'http:' || protocol === 'https:';
		} catch {
			return false;
		}
	}

	const COVER_PROBE_TIMEOUT_MS = 10000;

	/** Loads the URL to confirm it really is an image the browser renders. */
	function loadsAsImage(url: string): Promise<boolean> {
		return new Promise((resolve) => {
			const img = new Image();
			const done = (result: boolean) => {
				clearTimeout(timer);
				img.onload = null;
				img.onerror = null;
				resolve(result);
			};
			const timer = setTimeout(() => done(false), COVER_PROBE_TIMEOUT_MS);
			img.onload = () => done(true);
			img.onerror = () => done(false);
			img.src = url;
		});
	}

	async function applyCoverUrl() {
		const url = coverUrlInput.trim();
		coverUrlError = '';
		coverUrlWarning = '';
		if (!url) return;

		if (!isHttpUrl(url)) {
			coverUrlError = 'Enter an image URL starting with http:// or https://';
			return;
		}

		isCheckingCoverUrl = true;
		const loaded = await loadsAsImage(url);
		isCheckingCoverUrl = false;

		if (loaded) {
			coverImage = url;
			coverUrlInput = '';
			return;
		}

		// Some hosts block hotlinking or need a referrer, so a failed probe
		// doesn't prove the URL is bad. If it still looks like an image,
		// take it and say the preview couldn't be confirmed rather than
		// refusing a URL that may well work for readers.
		if (isImageUrl(url)) {
			coverImage = url;
			coverUrlInput = '';
			coverUrlWarning = "Couldn't load a preview from that host. Check the cover looks right before publishing.";
			return;
		}

		coverUrlError = "That URL didn't load as an image.";
	}

	function handleCoverUrlKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			e.preventDefault();
			applyCoverUrl();
		}
	}

	// Tag management
	// A recipe tag that was typed and not added. It stays after the field is
	// cleared or left, until something else is typed.
	let refusedTag = '';
	// A draft saved with one keeps it on screen until the writer removes it;
	// publishing leaves it out either way.
	$: recipeOnlyTags = [
		...new Set([refusedTag, ...tags].map(cleanArticleTag).filter(isRecipeOnlyTag))
	];

	function addTag() {
		const newTag = cleanArticleTag(tagInput);
		if (isRecipeOnlyTag(newTag)) {
			refusedTag = newTag;
		} else if (newTag && !tags.includes(newTag) && tags.length < MAX_ARTICLE_TAGS) {
			tags = [...tags, newTag];
		}
		tagInput = '';
	}

	function removeTag(tag: string) {
		tags = tags.filter((t) => t !== tag);
	}

	function handleTagKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' || e.key === ',') {
			e.preventDefault();
			addTag();
		} else if (e.key === 'Backspace' && tagInput === '' && tags.length > 0) {
			// Remove last tag on backspace if input is empty
			tags = tags.slice(0, -1);
		}
	}
</script>

<div class="article-metadata">
	<!-- Title -->
	<div class="field">
		<input
			type="text"
			bind:value={title}
			placeholder="Article title..."
			class="title-input"
		/>
	</div>

	<!-- Subtitle -->
	<div class="field">
		<textarea
			bind:value={subtitle}
			placeholder="Add a subtitle or summary (optional)..."
			class="subtitle-input"
			rows="2"
		/>
	</div>

	<!-- Cover Image -->
	<div class="field">
		<span class="field-label" id="cover-image-label">Cover Image</span>

		<input
			bind:this={fileInput}
			type="file"
			accept="image/*"
			class="hidden"
			on:change={handleFileSelect}
			aria-labelledby="cover-image-label"
		/>

		{#if coverImage}
			<div class="cover-preview">
				<img src={coverImage} alt="Cover" class="cover-image" />
				<button type="button" class="remove-cover" on:click={removeCover} aria-label="Remove cover">
					<XIcon size={16} weight="bold" />
				</button>
				<div class="cover-badge">
					<ImageIcon size={14} />
					Cover
				</div>
			</div>
			{#if coverUrlWarning}
				<p class="upload-warning">{coverUrlWarning}</p>
			{/if}
		{:else}
			<button
				type="button"
				class="cover-upload-area"
				class:dragging={isDragging}
				on:click={() => fileInput.click()}
				on:drop={handleDrop}
				on:dragover={handleDragOver}
				on:dragleave={handleDragLeave}
			>
				{#if isUploading}
					<ArrowsClockwiseIcon size={24} class="animate-spin" />
					<span>Uploading...</span>
				{:else}
					<UploadIcon size={24} />
					<span>Add cover image</span>
					<span class="hint">Drag & drop or click to upload</span>
				{/if}
			</button>
			{#if uploadError}
				<p class="upload-error">{uploadError}</p>
			{/if}

			<!-- Or point at an image that's already hosted somewhere. -->
			<div class="cover-url-row">
				<label class="cover-url-label" for="cover-url">or paste an image URL</label>
				<div class="cover-url-controls">
					<div class="cover-url-field">
						<LinkIcon size={16} />
						<input
							id="cover-url"
							type="url"
							bind:value={coverUrlInput}
							on:keydown={handleCoverUrlKeydown}
							placeholder="https://example.com/image.jpg"
							autocomplete="off"
							spellcheck="false"
							class="cover-url-input"
						/>
					</div>
					<button
						type="button"
						class="cover-url-submit"
						on:click={applyCoverUrl}
						disabled={!coverUrlInput.trim() || isCheckingCoverUrl}
					>
						{isCheckingCoverUrl ? 'Checking...' : 'Use'}
					</button>
				</div>
			</div>
			{#if coverUrlError}
				<p class="upload-error">{coverUrlError}</p>
			{/if}
		{/if}
	</div>

	<!-- Tags -->
	<div class="field">
		<span class="field-label" id="tags-label">Tags</span>
		<div class="tags-container" role="group" aria-labelledby="tags-label">
			{#each tags as tag}
				<span class="tag">
					#{tag}
					<button type="button" class="tag-remove" on:click={() => removeTag(tag)}>
						<XIcon size={12} />
					</button>
				</span>
			{/each}
			<input
				type="text"
				bind:value={tagInput}
				on:keydown={handleTagKeydown}
				on:input={() => (refusedTag = '')}
				on:blur={addTag}
				aria-describedby="recipe-tag-note"
				placeholder={tags.length === 0 ? 'Add tags...' : ''}
				class="tag-input"
			/>
		</div>
		<div>
			<div id="recipe-tag-note" role="status">
				{#if recipeOnlyTags.length}
					<p class="tag-note">
						{recipeOnlyTags.map((tag) => `“${tag}”`).join(' and ')}
						{recipeOnlyTags.length > 1
							? 'mark a post as a recipe, so we left them off your article.'
							: 'marks a post as a recipe, so we left it off your article.'}
					</p>
				{/if}
			</div>
			<p class="field-hint">Press Enter or comma to add tags</p>
		</div>
	</div>
</div>

<style>
	.article-metadata {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.field-label {
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-text-secondary);
	}

	.field-hint {
		font-size: 0.75rem;
		color: var(--color-text-secondary);
		margin-top: 0.25rem;
	}

	.hidden {
		display: none;
	}

	.title-input {
		font-size: 1.75rem;
		font-weight: 700;
		padding: 0.5rem 0;
		border: none;
		background: transparent;
		color: var(--color-text-primary);
		width: 100%;
	}

	.title-input::placeholder {
		color: var(--color-text-secondary);
		opacity: 0.6;
	}

	.title-input:focus {
		outline: none;
	}

	.subtitle-input {
		font-size: 1.125rem;
		padding: 0.5rem 0;
		border: none;
		background: transparent;
		color: var(--color-text-secondary);
		width: 100%;
		resize: none;
		line-height: 1.5;
	}

	.subtitle-input::placeholder {
		color: var(--color-text-secondary);
		opacity: 0.5;
	}

	.subtitle-input:focus {
		outline: none;
	}

	/* Cover image */
	.cover-preview {
		position: relative;
		border-radius: 0.75rem;
		overflow: hidden;
	}

	.cover-image {
		width: 100%;
		max-height: 200px;
		object-fit: cover;
	}

	.remove-cover {
		position: absolute;
		top: 0.75rem;
		right: 0.75rem;
		background: rgba(0, 0, 0, 0.6);
		color: white;
		padding: 0.5rem;
		border-radius: 9999px;
		transition: background 0.15s ease;
	}

	.remove-cover:hover {
		background: #dc2626;
	}

	.cover-badge {
		position: absolute;
		bottom: 0.75rem;
		left: 0.75rem;
		background: rgba(0, 0, 0, 0.6);
		color: white;
		font-size: 0.75rem;
		font-weight: 500;
		padding: 0.375rem 0.625rem;
		border-radius: 9999px;
		display: flex;
		align-items: center;
		gap: 0.375rem;
	}

	.cover-upload-area {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 0.5rem;
		padding: 2rem;
		border: 2px dashed var(--color-input-border);
		border-radius: 0.75rem;
		background: var(--color-input-bg);
		color: var(--color-text-secondary);
		cursor: pointer;
		transition: all 0.15s ease;
	}

	.cover-upload-area:hover,
	.cover-upload-area.dragging {
		border-color: var(--color-primary);
		background: color-mix(in srgb, var(--color-primary) 5%, transparent);
	}

	.cover-upload-area .hint {
		font-size: 0.75rem;
		opacity: 0.7;
	}

	.upload-error {
		font-size: 0.875rem;
		color: #dc2626;
		margin-top: 0.5rem;
	}

	.upload-warning {
		font-size: 0.875rem;
		color: #b45309;
		margin-top: 0.5rem;
	}

	.tag-note {
		font-size: 0.875rem;
		color: var(--color-text-primary);
	}

	/* Cover image by URL */
	.cover-url-row {
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
		margin-top: 0.75rem;
	}

	.cover-url-label {
		font-size: 0.75rem;
		color: var(--color-text-secondary);
	}

	.cover-url-controls {
		display: flex;
		gap: 0.5rem;
	}

	.cover-url-field {
		flex: 1;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0 0.625rem;
		border: 1px solid var(--color-input-border);
		border-radius: 0.5rem;
		background: var(--color-input-bg);
		color: var(--color-text-secondary);
		min-width: 0;
	}

	.cover-url-field:focus-within {
		border-color: var(--color-primary);
	}

	.cover-url-input {
		flex: 1;
		min-width: 0;
		border: none;
		background: transparent;
		color: var(--color-text-primary);
		font-size: 0.875rem;
		padding: 0.5rem 0;
	}

	.cover-url-input:focus {
		outline: none;
	}

	.cover-url-input::placeholder {
		color: var(--color-text-secondary);
		opacity: 0.6;
	}

	.cover-url-submit {
		padding: 0.5rem 1rem;
		border-radius: 0.5rem;
		background: var(--color-input-bg);
		border: 1px solid var(--color-input-border);
		color: var(--color-text-primary);
		font-size: 0.875rem;
		font-weight: 500;
		white-space: nowrap;
		transition: all 0.15s ease;
	}

	.cover-url-submit:hover:not(:disabled) {
		border-color: var(--color-primary);
		color: var(--color-primary);
	}

	.cover-url-submit:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	/* Tags */
	.tags-container {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		padding: 0.625rem;
		border: 1px solid var(--color-input-border);
		border-radius: 0.5rem;
		background: var(--color-input-bg);
		min-height: 2.75rem;
	}

	.tag {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.25rem 0.5rem;
		background: var(--color-action);
		color: var(--color-on-action);
		font-size: 0.875rem;
		font-weight: 500;
		border-radius: 9999px;
	}

	.tag-remove {
		display: flex;
		align-items: center;
		justify-content: center;
		opacity: 0.7;
		transition: opacity 0.15s ease;
	}

	.tag-remove:hover {
		opacity: 1;
	}

	.tag-input {
		flex: 1;
		min-width: 80px;
		border: none;
		background: transparent;
		color: var(--color-text-primary);
		font-size: 0.875rem;
		padding: 0.25rem;
	}

	.tag-input:focus {
		outline: none;
	}

	.tag-input::placeholder {
		color: var(--color-text-secondary);
	}

	/* Animation */
	:global(.animate-spin) {
		animation: spin 1s linear infinite;
	}

	@keyframes spin {
		from {
			transform: rotate(0deg);
		}
		to {
			transform: rotate(360deg);
		}
	}
</style>
