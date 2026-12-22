/**
 * Article Editor constants and types
 * Separate from recipe system - uses #zapreads hashtag instead of #zapcooking
 */

// Tag used for articles (NOT recipes)
export const ARTICLE_TAG = 'zapreads';

// Auto-save interval in milliseconds
export const AUTOSAVE_INTERVAL_MS = 30000; // 30 seconds

// Reading speed for estimated reading time
export const WORDS_PER_MINUTE = 250;

/**
 * Article draft interface
 */
export interface ArticleDraft {
	id: string;
	title: string;
	subtitle: string;
	content: string; // Markdown (or legacy HTML from Tiptap, auto-migrated on open)
	/** Set by the Markdown editor. Without it, `content` may be the old editor's HTML. */
	format?: 'markdown';
	coverImage: string;
	/** Cover alt text keyed by cover URL (NIP-92 imeta). Keyed so swapping
	 *  the cover never publishes the previous image's description. */
	coverAlts?: Record<string, string>;
	tags: string[];
	/** Optional user-edited URL slug (NIP-23 `d` tag override). */
	customSlug?: string;
	/** Not uploaded until the author saves it. See StoredDraft in draftStorage.ts. */
	localOnly?: boolean;
	createdAt: number; // Unix timestamp
	updatedAt: number; // Unix timestamp
}

/**
 * Draft save status
 */
export type DraftStatus = 'saved' | 'saving' | 'unsaved' | 'error';

/**
 * Generate a unique draft ID
 */
export function generateDraftId(): string {
	return `draft_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Calculate word count from Markdown or legacy HTML content
 */
export function getWordCount(content: string): number {
	if (!content) return 0;
	const text = content
		// Strip HTML tags (legacy Tiptap drafts)
		.replace(/<[^>]*>/g, ' ')
		// Strip Markdown image URLs while keeping any alt text
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
		// Strip Markdown link URLs while keeping link labels
		.replace(/\[([^\]]+)\]\([^)]*\)/g, ' $1 ')
		// Strip bare Markdown punctuation tokens
		.replace(/(^|\s)[#>*_`~-]+(?=\s|$)/g, ' ')
		.trim();
	if (!text) return 0;
	return text.split(/\s+/).filter((word) => word.length > 0).length;
}

/**
 * Calculate estimated reading time in minutes
 */
export function getReadingTime(wordCount: number): number {
	return Math.max(1, Math.ceil(wordCount / WORDS_PER_MINUTE));
}

/**
 * Create an empty draft
 */
export function createEmptyDraft(): ArticleDraft {
	const now = Date.now();
	return {
		id: generateDraftId(),
		title: '',
		subtitle: '',
		content: '',
		coverImage: '',
		tags: [],
		createdAt: now,
		updatedAt: now
	};
}

/**
 * Validate that a draft has minimum required content
 */
export function isDraftPublishable(draft: ArticleDraft): boolean {
	return draft.title.trim().length > 0 && getWordCount(draft.content) > 50;
}
