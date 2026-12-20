import MarkdownIt from 'markdown-it';
import tlds from 'tlds';
import { get, writable } from 'svelte/store';
import { nip19 } from 'nostr-tools';
import { sanitizeHTML } from '$lib/sanitize';

const md = new MarkdownIt({ linkify: true });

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

interface MarkdownInformation {

  prepTime: string;
  cookTime: string;
  servings: string;
}

interface MarkdownTemplate {
  chefNotes?: string;
  information?: MarkdownInformation;
  ingredients: string[];
  directions: string[];
  additionalMarkdown?: string;
  /** What the app has no field for. See OtherSection. */
  otherSections?: OtherSection[];
}

const SECTION_NAMES = [
  "Chef's notes",
  'Details',
  'Ingredients',
  'Directions',
  'Additional Resources'
] as const;
type SectionName = (typeof SECTION_NAMES)[number];

/**
 * A part of a recipe the edit forms have no field for, such as `## Notes` or a line
 * before the first heading. It's kept as written, to go back where it was.
 */
export interface OtherSection {
  /** The section it comes after, or '' at the start of the recipe. */
  after: SectionName | '';
  text: string;
  /** Lines inside that section, such as "Total time" in Details, not a part after it. */
  inside?: true;
}

/**
 * A recipe's text with its sections at `## `, the start of a line. A section ends only
 * at the next one, so any other `#` inside it is just text.
 *
 * Some recipes use smaller or indented headings (`### Directions`). Those count as
 * sections only when the recipe has no `## Ingredients` or no `## Directions`, and
 * only for a name that has no `## ` heading of its own.
 */
function withSectionHeadings(markdown: string): string {
  const text = markdown.replace(/^ {1,3}(?=## )/gm, '');
  const has = (name: string) => new RegExp(`^## ${name}`, 'im').test(text);
  if (has('Ingredients') && has('Directions')) return text;
  return SECTION_NAMES.filter((name) => !has(name)).reduce(
    (result, name) =>
      result.replace(new RegExp(`^[ \\t]*#{2,6} (?=${name}[A-Za-z ']*$)`, 'gim'), '## '),
    text
  );
}

interface RecipeSection {
  /** The text of the `## ` line, or empty for what comes before the first one. */
  heading: string;
  body: string;
  /** The section the app takes it for. Its heading may say more: "Ingredients for the sauce". */
  name?: SectionName;
  /** The heading is just that name. */
  plain: boolean;
  /** All of it, as written. */
  text: string;
}

function splitSections(markdown: string): RecipeSection[] {
  const sections = withSectionHeadings(markdown)
    .split(/^(?=## )/m)
    .map((part): RecipeSection => {
      if (!part.startsWith('## ')) return { heading: '', body: part, plain: false, text: part };
      const end = part.indexOf('\n');
      const heading = (end < 0 ? part : part.slice(0, end)).slice(3).trim();
      // Cheffy's prompt template spells one heading `## Chef's notes (optional)`, and
      // models sometimes copy it verbatim.
      const title = heading.replace(/^(Chef's notes)\s*\(optional\)$/i, '$1').toLowerCase();
      const name = /^[a-z\s']+$/.test(title)
        ? SECTION_NAMES.find((n) => title.startsWith(n.toLowerCase()))
        : undefined;
      return {
        heading,
        body: end < 0 ? '' : part.slice(end + 1),
        name,
        plain: title === name?.toLowerCase(),
        text: part
      };
    });

  // Cooks type `## ` headings of their own in the two free-text fields. Right after one
  // of those, a heading the app doesn't know is still part of it.
  return sections.filter(({ heading, body, name }, i) => {
    let before = i - 1;
    while (before >= 0 && sections[before].heading && !sections[before].name) before--;
    const field = sections[before];
    if (!heading || name || !field) return true;
    if (field.name !== "Chef's notes" && field.name !== 'Additional Resources') return true;
    field.body = `${field.body.trimEnd()}\n\n## ${heading}\n${body}`;
    return false;
  });
}

/**
 * Lenient parser for editing - extracts content without strict validation
 * Used when loading recipes for editing to avoid losing data due to format issues.
 *
 * `keepEveryLine` keeps everything the recipe page shows: smaller headings and very
 * short lines in the two lists, each as its own item, and every section with a known
 * name. Repeated ones are joined, with a longer heading kept as a smaller one. Use it
 * when the result is published again. Without it, only the first plain one is read.
 * It also returns the sections the app doesn't know, for createMarkdown to put back.
 */
export function parseMarkdownForEditing(
  markdown: string,
  { keepEveryLine = false } = {}
): MarkdownTemplate {
  const template: MarkdownTemplate = {
    ingredients: [],
    directions: []
  };

  template.information = {
    prepTime: '',
    cookTime: '',
    servings: ''
  };

  const sections = splitSections(markdown);
  const read = (name: SectionName): string | undefined => {
    let found = sections.filter((section) => section.name === name);
    if (!keepEveryLine) found = found.filter((section) => section.plain).slice(0, 1);
    if (found.length === 0) return undefined;
    return found
      .map(({ heading, body, plain }) => (plain ? body : `### ${heading}\n${body}`).trim())
      .filter(Boolean)
      .join('\n\n');
  };

  template.chefNotes = read("Chef's notes");

  // Extract Details
  const details = read('Details');
  const timesAndServings: (RegExpMatchArray | null)[] = [];
  if (details) {
    const prepMatch = details.match(/⏲️ Prep time[:\s]+([^\n]+)/i);
    const cookMatch = details.match(/🍳 Cook time[:\s]+([^\n]+)/i);
    const servingsMatch = details.match(/🍽️ Servings[:\s]+([^\n]+)/i);
    timesAndServings.push(prepMatch, cookMatch, servingsMatch);
    if (prepMatch) template.information.prepTime = prepMatch[1].trim();
    if (cookMatch) template.information.cookTime = cookMatch[1].trim();
    if (servingsMatch) template.information.servings = servingsMatch[1].trim();
  }

  // Extract Ingredients - be lenient with format
  const ingredients = read('Ingredients');
  if (ingredients) {
    const lines = ingredients.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('- ')) {
        template.ingredients.push(trimmed.substring(2).trim());
      } else if (trimmed.startsWith('* ')) {
        template.ingredients.push(trimmed.substring(2).trim());
      } else if (trimmed && (keepEveryLine || !trimmed.startsWith('#'))) {
        // Include non-empty lines that aren't headers
        template.ingredients.push(trimmed);
      }
    }
  }

  // Extract Directions - be lenient with format
  const directions = read('Directions');
  if (directions) {
    const lines = directions.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      // Match numbered steps (1. 2. etc)
      const numberedMatch = trimmed.match(/^(\d+)\.\s*(.+)$/);
      if (numberedMatch) {
        template.directions.push(numberedMatch[2].trim());
      } else if (trimmed.startsWith('- ')) {
        template.directions.push(trimmed.substring(2).trim());
      } else if (
        trimmed &&
        (keepEveryLine || (!trimmed.startsWith('#') && trimmed.length > 10))
      ) {
        // Include substantial non-empty lines
        template.directions.push(trimmed);
      }
    }
  }

  // Extract Additional Resources
  template.additionalMarkdown = read('Additional Resources');

  if (keepEveryLine) {
    const others: OtherSection[] = [];
    const detailLines = timesAndServings
      .reduce((rest, match) => (match ? rest.replace(match[0], () => '') : rest), details ?? '')
      .split('\n')
      .filter((line) => !/^\s*[-*]\s*$/.test(line))
      .join('\n')
      .trim();
    if (detailLines) others.push({ after: 'Details', text: detailLines, inside: true });
    let after: OtherSection['after'] = '';
    for (const { name, text } of sections) {
      if (name) after = name;
      else if (text.trim()) others.push({ after, text: text.trim() });
    }
    if (others.length > 0) template.otherSections = others;
  }

  return template;
}

export function validateMarkdownTemplate(markdown: string): MarkdownTemplate | string {
  const template: MarkdownTemplate = {
    ingredients: [],
    directions: []
  };

  template.information = {
    prepTime: '',
    cookTime: '',
    servings: ''
  };

  const sections = withSectionHeadings(markdown)
    .split(/^(?=## )/m)
    .filter((section) => /^## [A-Za-z\s']+\n/.test(section));

  if (sections.length === 0) {
    return 'Sections are missing.';
  }

  for (const section of sections) {
    if (section.startsWith("## Chef's notes")) {
      const chefNotes = section.slice("## Chef's notes".length).trim();
      if (chefNotes.length > 99999) {
        return "Chef's notes exceed character limit.";
      }
      template.chefNotes = chefNotes;
    } else if (section.startsWith('## Details')) {
      const detailsLines = section.split('\n').slice(1);
      for (const line of detailsLines) {
        const [key, value = ''] = line.split(': ');
        if (key === '- ⏲️ Prep time') {
          if (value.length > 999) {
            return 'Prep time exceeds character limit.';
          }
          template.information.prepTime = value;
        } else if (key === '- 🍳 Cook time') {
          if (value.length > 999) {
            return 'Cook time exceeds character limit.';
          }
          template.information.cookTime = value;
        } else if (key === '- 🍽️ Servings') {
          if (value.length > 999) {
            return 'Servings exceed character limit.';
          }
          template.information.servings = value;
        }
      }
    } else if (section.startsWith('## Ingredients')) {
      const ingredientsLines = section.split('\n').slice(1);
      for (const line of ingredientsLines) {
        if (line.startsWith('- ')) {
          const ingredient = line.substring(2).trim();
          if (ingredient.length > 9999) {
            return 'An ingredient exceeds the character limit.';
          }
          template.ingredients.push(ingredient);
        }
      }
    } else if (section.startsWith('## Directions')) {
      const directionsLines = section.split('\n').slice(1);
      let prevStepNumber = 0;
      // Loose text and wrong numbering mean this isn't a recipe, but only up to the
      // first `#`. Recipes have been published with anything after one, so refusing
      // them now would hide them. That text is kept instead.
      let strict = true;
      for (const line of directionsLines) {
        if (line.match(/^\d+\./)) {
          // @ts-expect-error i'm not going to mess with this, it's probably fine though.
          const stepNumber = parseInt(line.match(/^\d+/)[0], 10);
          if (strict && stepNumber !== prevStepNumber + 1) {
            return 'Directions are not in the correct ordered list format.';
          }
          const stepDescription = line.split(/^\d+\./)[1].trim();
          if (stepDescription.length > 9999) {
            return 'A step in the directions exceeds the character limit.';
          }
          template.directions.push(stepDescription);
          prevStepNumber = stepNumber;
        } else if (line.trim() !== '') {
          if (strict && !line.trim().startsWith('#')) {
            return 'Directions are not in the correct ordered list format.';
          }
          template.directions.push(line.trim());
        }
        if (line.includes('#')) strict = false;
      }
    } else if (section.startsWith('## Additional Resources')) {
      const additionalMarkdown = section.slice('## Additional Resources'.length).trim();
      template.additionalMarkdown = additionalMarkdown;
    }
  }

  if (template.directions.length < 1 || template.ingredients.length < 1) {
    return 'Directions and/or ingredients list too short.';
  }

  return template;
}

export function createMarkdown(
  chefsnotes: string,
  preptime: string,
  cooktime: string,
  servings: string,
  ingredients: string,
  directions: string,
  additionalMarkdown: string,
  otherSections: OtherSection[] = []
) {
  const othersAfter = (name: OtherSection['after']) =>
    otherSections
      .filter(({ after, inside }) => after === name && !inside)
      .map(({ text }) => `\n${text}\n`)
      .join('');

  const detailLines = otherSections
    .filter(({ after, inside }) => after === 'Details' && inside)
    .map(({ text }) => `${text}\n`)
    .join('');

  // A smaller heading among the items goes back as a heading, not as an item.
  ingredients = ingredients.replace(/^- (?=#{3,6} )/gm, '');
  let step = 0;
  directions = directions.replace(/^\d+\. (#{3,6} )?/gm, (_, heading) =>
    heading ? heading : `${++step}. `
  );

  let template: string = othersAfter('');

  if (chefsnotes !== '') {
    template += `
## Chef's notes

${chefsnotes}
`;
  }
  template += othersAfter("Chef's notes");

  if (preptime !== '' || cooktime !== '' || servings !== '' || detailLines) {
    template += `
## Details

`;
    if (preptime !== '') {
      template += `- ⏲️ Prep time: ${preptime}
`;
    }

    if (cooktime !== '') {
      template += `- 🍳 Cook time: ${cooktime}
`;
    }

    // Where nearly every recipe has its total time.
    template += detailLines;

    if (servings !== '') {
      template += `- 🍽️ Servings: ${servings}
`;
    }
  }
  template += othersAfter('Details');

  if (ingredients.length > 1) {
    template += `
## Ingredients

`;
    template += ingredients;
  }
  template += othersAfter('Ingredients');

  if (directions.length > 1) {
    template += `

## Directions

`;
    template += directions;
  }
  template += othersAfter('Directions');

  if (additionalMarkdown !== '') {
    template += `

## Additional Resources

${additionalMarkdown}

`;
  }
  template += othersAfter('Additional Resources');

  return template;
}

// Phase shape preserved for component/print-modal compatibility. We no longer
// auto-group directions into phases — the keyword heuristic frequently
// mis-classified steps (e.g. assigning "Bake for 65 minutes" to Finishing),
// which confused readers more than it helped. `extractAndGroupDirections` now
// always returns a single "Directions" phase containing every step.
export interface DirectionPhase {
  id: string;
  title: string;
  steps: Array<{ number: number; text: string }>;
}

/**
 * Flexible parser for directions that handles various formats
 */
function extractDirectionsFlexible(markdown: string): Array<{ number: number; text: string }> {
  // Try strict validation first (numbered format)
  const validated = validateMarkdownTemplate(markdown);
  if (typeof validated !== 'string' && validated.directions && validated.directions.length > 0) {
    return validated.directions.map((text, index) => ({
      number: index + 1,
      text
    }));
  }

  // Fallback: Try to extract from ## Directions section with flexible parsing
  const directionsMatch = markdown.match(/## Directions\s*\n([\s\S]*?)(?=\n## |$)/i);
  if (directionsMatch) {
    const directionsContent = directionsMatch[1].trim();
    const steps: Array<{ number: number; text: string }> = [];
    
    // Split by lines and process each
    const lines = directionsContent.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    
    let stepNumber = 1;
    for (const line of lines) {
      // Check if line starts with a number (numbered format)
      const numberedMatch = line.match(/^(\d+)\.\s*(.+)$/);
      if (numberedMatch) {
        steps.push({
          number: parseInt(numberedMatch[1], 10),
          text: numberedMatch[2].trim()
        });
        stepNumber = parseInt(numberedMatch[1], 10) + 1;
      } else if (line.match(/^[-*•]\s+/)) {
        // Bullet point format - treat as step
        steps.push({
          number: stepNumber++,
          text: line.replace(/^[-*•]\s+/, '').trim()
        });
      } else if (line.length > 10) {
        // Plain text line (not a header or empty) - treat as step
        // Skip very short lines that might be formatting
        steps.push({
          number: stepNumber++,
          text: line
        });
      }
    }
    
    if (steps.length > 0) {
      return steps;
    }
  }

  // Last resort: Look for "Directions" heading (case-insensitive, without ##)
  const altDirectionsMatch = markdown.match(/(?:^|\n)Directions\s*\n([\s\S]*?)(?=\n(?:## |[A-Z][a-z]+:)|$)/i);
  if (altDirectionsMatch) {
    const directionsContent = altDirectionsMatch[1].trim();
    const steps: Array<{ number: number; text: string }> = [];
    
    // Split by periods followed by space or newline, or by newlines. The
    // marker dance replaces lookbehind (a parse-time SyntaxError on iOS
    // Safari < 16.4): sentence boundaries become \u0000, newlines keep
    // their \n attached to the preceding piece exactly like (?<=\n) did.
    const sentences = directionsContent
      .replace(/([.!?])\s+(?=[A-Z])/g, '$1\u0000')
      .replace(/\n/g, '\n\u0000')
      .split('\u0000')
      .map(s => s.trim())
      .filter(s => s.length > 10); // Filter out very short fragments
    
    sentences.forEach((sentence, index) => {
      steps.push({
        number: index + 1,
        text: sentence.replace(/^[-*•\d+\.]\s*/, '').trim() // Remove any leading bullets or numbers
      });
    });
    
    if (steps.length > 0) {
      return steps;
    }
  }

  return [];
}

/**
 * Extracts directions from markdown. Returns a single "Directions" phase so
 * downstream renderers/print code don't have to change shape.
 */
export function extractAndGroupDirections(markdown: string): {
  directions: DirectionPhase[];
  markdownWithoutDirections: string;
} {
  const steps = extractDirectionsFlexible(markdown);

  // Remove Directions section from markdown (case-insensitive, handles various formats)
  let markdownWithoutDirections = markdown;
  const directionsSectionRegex = /## Directions\s*\n[\s\S]*?(?=\n## |$)/i;
  if (directionsSectionRegex.test(markdownWithoutDirections)) {
    markdownWithoutDirections = markdownWithoutDirections.replace(directionsSectionRegex, '').trim();
  } else {
    const altDirectionsRegex = /(?:^|\n)Directions\s*\n[\s\S]*?(?=\n(?:## |[A-Z][a-z]+:)|$)/i;
    if (altDirectionsRegex.test(markdownWithoutDirections)) {
      markdownWithoutDirections = markdownWithoutDirections.replace(altDirectionsRegex, '').trim();
    }
  }

  if (steps.length === 0) {
    return { directions: [], markdownWithoutDirections };
  }

  return {
    directions: [{ id: 'directions', title: 'Directions', steps }],
    markdownWithoutDirections
  };
}

/**
 * Extracts recipe details (prep time, cook time, servings) from markdown
 * Returns null values if not found
 */
export interface RecipeDetails {
  prepTime: string | null;
  cookTime: string | null;
  servings: string | null;
}

export function extractRecipeDetails(markdown: string): RecipeDetails {
  const details: RecipeDetails = {
    prepTime: null,
    cookTime: null,
    servings: null
  };

  // Try using validateMarkdownTemplate first (handles strict format)
  const validated = validateMarkdownTemplate(markdown);
  if (typeof validated !== 'string' && validated.information) {
    details.prepTime = validated.information.prepTime || null;
    details.cookTime = validated.information.cookTime || null;
    details.servings = validated.information.servings || null;
    
    // If we got any details, return early
    if (details.prepTime || details.cookTime || details.servings) {
      return details;
    }
  }

  // Fallback: Try flexible extraction from Details section
  const detailsMatch = markdown.match(/## Details\s*\n([\s\S]*?)(?=\n## |$)/i);
  if (detailsMatch) {
    const detailsContent = detailsMatch[1].trim();
    const lines = detailsContent.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    
    for (const line of lines) {
      // Match patterns like "- ⏲️ Prep time: ..." or "- Prep time: ..."
      const prepMatch = line.match(/[-•]\s*(?:⏲️|⏱️)?\s*Prep\s+time:?\s*(.+)/i);
      if (prepMatch) {
        details.prepTime = prepMatch[1].trim();
        continue;
      }
      
      // Match patterns like "- 🍳 Cook time: ..." or "- Cook time: ..."
      const cookMatch = line.match(/[-•]\s*(?:🍳|🔥|⏰)?\s*Cook\s+time:?\s*(.+)/i);
      if (cookMatch) {
        details.cookTime = cookMatch[1].trim();
        continue;
      }
      
      // Match patterns like "- 🍽️ Servings: ..." or "- Servings: ..."
      const servingsMatch = line.match(/[-•]\s*(?:🍽️|👥|🥘)?\s*Servings:?\s*(.+)/i);
      if (servingsMatch) {
        details.servings = servingsMatch[1].trim();
        continue;
      }
    }
  }

  return details;
}
