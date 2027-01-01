import MarkdownIt from 'markdown-it';
import tlds from 'tlds';
import { get, writable } from 'svelte/store';
import { nip19 } from 'nostr-tools';
import { sanitizeHTML, sanitizeRecipeAnswerHTML } from '$lib/sanitize';

const md = new MarkdownIt({ linkify: true });

// Locked-down markdown renderer for Cheffy replies grounded in an attached
// recipe: no raw HTML, no bare-domain linkification, and link/image/autolink
// rules disabled. Routed through sanitizeRecipeAnswerHTML without enhanceContent.
const recipeAnswerMd = new MarkdownIt({ html: false, linkify: false }).disable([
  'link',
  'image',
  'autolink'
]);

// linkify-it only fuzzy-links scheme-less domains on a short built-in TLD
// list (com, net, org, … plus 2-letter ccTLDs), so `zap.cooking`,
// `jumble.social` or `wisp.dev` stayed plain text. Extend it with the full
// IANA list so every real TLD links.
md.linkify.tlds(tlds, true);

// Override link renderer to open links in new tab
const defaultRender = md.renderer.rules.link_open || function(tokens, idx, options, env, self) {
  return self.renderToken(tokens, idx, options);
};

md.renderer.rules.link_open = function(tokens, idx, options, env, self) {
  tokens[idx].attrSet('target', '_blank');
  tokens[idx].attrSet('rel', 'noopener noreferrer');
  return defaultRender(tokens, idx, options, env, self);
};

const YOUTUBE_PATTERNS = [
  /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/watch\?(?:[^#]*&)?v=([a-zA-Z0-9_-]{11})(?:[&#].*)?$/,
  /^(?:https?:\/\/)?(?:www\.|m\.)?youtu\.be\/([a-zA-Z0-9_-]{11})(?:[?#].*)?$/,
  /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})(?:[?#].*)?$/,
  /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/embed\/([a-zA-Z0-9_-]{11})(?:[?#].*)?$/
];

function extractYoutubeId(url: string): string | null {
  const trimmed = url.trim();
  for (const re of YOUTUBE_PATTERNS) {
    const m = trimmed.match(re);
    if (m) return m[1];
  }
  return null;
}

const HASHTAG_RE = /#([\p{L}\p{N}_]+)/gu;
const HASHTAG_SKIP_TAGS = new Set(['A', 'CODE', 'PRE', 'SCRIPT', 'STYLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

function collectTextNodes(el: Element, out: Text[]): void {
  if (HASHTAG_SKIP_TAGS.has(el.nodeName)) return;
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3) {
      out.push(child as Text);
    } else if (child.nodeType === 1) {
      collectTextNodes(child as Element, out);
    }
  }
}

function linkHashtagsInElement(root: Element, doc: Document): void {
  const textNodes: Text[] = [];
  collectTextNodes(root, textNodes);
  for (const node of textNodes) {
    const text = node.textContent || '';
    HASHTAG_RE.lastIndex = 0;
    if (!HASHTAG_RE.test(text)) continue;
    HASHTAG_RE.lastIndex = 0;

    const fragment = doc.createDocumentFragment();
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HASHTAG_RE.exec(text)) !== null) {
      if (match.index > lastIndex) {
        fragment.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)));
      }
      const a = doc.createElement('a');
      a.setAttribute('href', `/tag/${match[1].toLowerCase()}`);
      a.className = 'hashtag-link';
      a.textContent = match[0];
      fragment.appendChild(a);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
      fragment.appendChild(doc.createTextNode(text.slice(lastIndex)));
    }
    node.parentNode?.replaceChild(fragment, node);
  }
}

/**
 * Inline profile mentions, per NIP-27: the author's content holds a bare
 * `nostr:npub1…` / `nostr:nprofile1…` URI and the reader is responsible
 * for turning it into a name and a link. Without this pass a mention
 * renders as the raw bech32 string - markdown-it's linkify doesn't know
 * the `nostr:` scheme, so it passes straight through as text.
 *
 * Names come from a module-level cache. A miss renders a shortened npub
 * immediately and queues a lookup; `mentionNamesVersion` is bumped when
 * one lands so reactive callers can re-render with the real name. Nothing
 * here awaits, so a cold cache never blocks the article body.
 */
const NOSTR_MENTION_RE =
  /nostr:(npub1[023456789acdefghjklmnpqrstuvwxyz]{58}|nprofile1[023456789acdefghjklmnpqrstuvwxyz]+)/g;

/** Bumped whenever a mentioned profile's name resolves. */
export const mentionNamesVersion = writable(0);

const mentionNames = new Map<string, string>();
const mentionLookupsInFlight = new Set<string>();

/**
 * Fetches a mentioned profile's name in the background. `profileResolver`
 * is imported lazily: `parser.ts` is used in SSR paths and pulling the
 * NDK singleton in at module load would drag a relay connection with it.
 */
function queueMentionLookup(pubkey: string): void {
  if (typeof window === 'undefined') return;
  if (mentionNames.has(pubkey) || mentionLookupsInFlight.has(pubkey)) return;
  mentionLookupsInFlight.add(pubkey);

  (async () => {
    try {
      const [{ resolveProfileByPubkey }, { ndk }] = await Promise.all([
        import('$lib/profileResolver'),
        import('$lib/nostr')
      ]);
      const profile = await resolveProfileByPubkey(pubkey, get(ndk));
      // Deliberately not getUsername(): its anon-name fallback would
      // dress an unresolvable mention up as a real handle. A shortened
      // npub is the honest answer for a profile we never found.
      const name = profile?.display_name || profile?.name;
      if (name) {
        mentionNames.set(pubkey, name);
        mentionNamesVersion.update((n) => n + 1);
      }
    } catch {
      // A mention that can't be resolved keeps its shortened npub.
    } finally {
      mentionLookupsInFlight.delete(pubkey);
    }
  })();
}

function shortNpub(npub: string): string {
  return npub.length <= 16 ? npub : `${npub.slice(0, 10)}…${npub.slice(-4)}`;
}

/** Resolves a mention URI to the pubkey and npub it points at. */
function decodeMention(identifier: string): { pubkey: string; npub: string } | null {
  try {
    const decoded = nip19.decode(identifier);
    if (decoded.type === 'npub') {
      return { pubkey: decoded.data, npub: identifier };
    }
    if (decoded.type === 'nprofile') {
      return { pubkey: decoded.data.pubkey, npub: nip19.npubEncode(decoded.data.pubkey) };
    }
  } catch {
    // Malformed bech32: leave the text as the author wrote it.
  }
  return null;
}

function linkMentionsInElement(root: Element, doc: Document): void {
  const textNodes: Text[] = [];
  collectTextNodes(root, textNodes);
  for (const node of textNodes) {
    const text = node.textContent || '';
    NOSTR_MENTION_RE.lastIndex = 0;
    if (!NOSTR_MENTION_RE.test(text)) continue;
    NOSTR_MENTION_RE.lastIndex = 0;

    const fragment = doc.createDocumentFragment();
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    let replaced = false;
    while ((match = NOSTR_MENTION_RE.exec(text)) !== null) {
      const target = decodeMention(match[1]);
      if (!target) continue;

      if (match.index > lastIndex) {
        fragment.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)));
      }

      const name = mentionNames.get(target.pubkey);
      if (!name) queueMentionLookup(target.pubkey);

      const a = doc.createElement('a');
      a.setAttribute('href', `/user/${target.npub}`);
      a.className = 'nostr-mention';
      // textContent, not innerHTML: the name is profile metadata from a
      // relay and is not to be trusted as markup.
      a.textContent = `@${name || shortNpub(target.npub)}`;
      fragment.appendChild(a);

      lastIndex = match.index + match[0].length;
      replaced = true;
    }
    if (!replaced) continue;
    if (lastIndex < text.length) {
      fragment.appendChild(doc.createTextNode(text.slice(lastIndex)));
    }
    node.parentNode?.replaceChild(fragment, node);
  }
}

function buildYoutubeEmbed(id: string, doc: Document): HTMLElement {
  const wrapper = doc.createElement('div');
  wrapper.className = 'youtube-embed';
  const iframe = doc.createElement('iframe');
  iframe.setAttribute('src', `https://www.youtube-nocookie.com/embed/${id}`);
  iframe.setAttribute('title', 'YouTube video player');
  iframe.setAttribute('frameborder', '0');
  iframe.setAttribute(
    'allow',
    'accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share'
  );
  iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
  // Third-party frame embedded from untrusted note content: deny
  // top-level navigation, popups, form submission and downloads.
  // allow-scripts + allow-same-origin are both required for the player;
  // allow-presentation keeps casting working.
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
  iframe.setAttribute('allowfullscreen', '');
  iframe.setAttribute('loading', 'lazy');
  wrapper.appendChild(iframe);
  return wrapper;
}

function embedYoutubeInElement(root: Element, doc: Document): void {
  const paragraphs = Array.from(root.querySelectorAll('p'));
  for (const p of paragraphs) {
    const links = p.querySelectorAll('a');
    if (links.length !== 1) continue;
    const link = links[0];
    const href = link.getAttribute('href') || '';
    const id = extractYoutubeId(href);
    if (!id) continue;

    const wrapper = buildYoutubeEmbed(id, doc);

    // Replace the paragraph only if the link is a bare URL (link text === href),
    // meaning the author didn't write custom label text. For labeled links like
    // [Watch the pitch](https://youtu.be/...) the original text is preserved and
    // the embed is inserted after the paragraph.
    const linkText = (link.textContent || '').trim();
    if (linkText === href) {
      p.replaceWith(wrapper);
    } else {
      p.parentNode?.insertBefore(wrapper, p.nextSibling);
    }
  }
}

function enhanceContent(html: string): string {
  if (!html || typeof DOMParser === 'undefined') return html;
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  const root = doc.body.firstElementChild as HTMLElement | null;
  if (!root) return html;
  embedYoutubeInElement(root, doc);
  linkMentionsInElement(root, doc);
  linkHashtagsInElement(root, doc);
  return root.innerHTML;
}

/**
 * Renders markdown for the *editor*, not for reading.
 *
 * Differs from `parseMarkdown` in two ways that matter when the output is
 * going back into Tiptap and will be turned back into markdown on save:
 *
 * - Profile mentions become Tiptap mention spans, so they survive the
 *   round-trip as `nostr:` URIs. Rendering them as reader-facing anchors
 *   instead would come back through turndown as `[@name](/user/npub…)`
 *   markdown links, quietly demoting a real Nostr mention to a relative
 *   web link.
 * - No hashtag links and no YouTube embeds. Those are reading
 *   affordances; an iframe has no business inside a text editor.
 *
 * `mentionLabels` supplies display names by pubkey where they're known.
 * The label is cosmetic - `data-id` is what publishing reads - so an
 * unresolved mention falls back to a shortened npub without affecting
 * what gets saved.
 */
export function parseMarkdownToEditorHtml(
  markdown: string,
  mentionLabels?: Map<string, string>
): string {
  const sanitized = sanitizeHTML(md.render(markdown || ''));
  if (!sanitized || typeof DOMParser === 'undefined') return sanitized;

  const doc = new DOMParser().parseFromString(`<div>${sanitized}</div>`, 'text/html');
  const root = doc.body.firstElementChild as HTMLElement | null;
  if (!root) return sanitized;

  const textNodes: Text[] = [];
  collectTextNodes(root, textNodes);
  for (const node of textNodes) {
    const text = node.textContent || '';
    NOSTR_MENTION_RE.lastIndex = 0;
    if (!NOSTR_MENTION_RE.test(text)) continue;
    NOSTR_MENTION_RE.lastIndex = 0;

    const fragment = doc.createDocumentFragment();
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    let replaced = false;
    while ((match = NOSTR_MENTION_RE.exec(text)) !== null) {
      const target = decodeMention(match[1]);
      if (!target) continue;

      if (match.index > lastIndex) {
        fragment.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)));
      }

      const label =
        mentionLabels?.get(target.pubkey) ||
        mentionNames.get(target.pubkey) ||
        shortNpub(target.npub);

      // Matches what Tiptap's Mention extension renders, so the editor
      // picks it up as a mention node rather than loose markup.
      const span = doc.createElement('span');
      span.className = 'mention';
      span.setAttribute('data-type', 'mention');
      // Always an npub: publishing re-adds relay hints, and the turndown
      // rule emits `nostr:${data-id}` verbatim.
      span.setAttribute('data-id', target.npub);
      span.setAttribute('data-label', label);
      span.textContent = `@${label}`;
      fragment.appendChild(span);

      lastIndex = match.index + match[0].length;
      replaced = true;
    }
    if (!replaced) continue;
    if (lastIndex < text.length) {
      fragment.appendChild(doc.createTextNode(text.slice(lastIndex)));
    }
    node.parentNode?.replaceChild(fragment, node);
  }

  return root.innerHTML;
}

export function parseMarkdown(markdown: string, mentionNamesRevision?: number) {
  // `mentionNamesRevision` is ignored on purpose: callers pass
  // $mentionNamesVersion purely so their reactive statements re-run when
  // a queued mention-name lookup lands — the re-parse then renders real
  // names instead of the shortened npubs the first pass showed.
  void mentionNamesRevision;
  const parsedMarkdown = md.render(markdown);
  const sanitized = sanitizeHTML(parsedMarkdown);
  return enhanceContent(sanitized);
}

/**
 * Render markdown for a Cheffy answer that had an attached recipe in its
 * turn or history: blocks all links, images, embeds, mentions, and hashtag
 * links while keeping ordinary formatting (headings, lists, bold, code).
 */
export function parseRecipeAnswerMarkdown(markdown: string): string {
  const parsed = recipeAnswerMd.render(markdown || '');
  return sanitizeRecipeAnswerHTML(parsed);
}

// Re-export pure, zero-dependency recipe markdown utilities for backward compatibility.
// Callers that do not render HTML should import directly from `$lib/recipeValidator`
// to avoid pulling markdown-it, tlds, and DOMPurify into their bundles.
export {
  type MarkdownInformation,
  type MarkdownTemplate,
  type DirectionPhase,
  type RecipeDetails,
  type OtherSection,
  parseMarkdownForEditing,
  validateMarkdownTemplate,
  createMarkdown,
  extractAndGroupDirections,
  extractRecipeDetails,
  partName,
  isRecipeFormat
} from './recipeValidator';
