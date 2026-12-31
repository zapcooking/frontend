/**
 * NIP-30 custom emoji: `:shortcode:` in an event's text, drawn as the picture an
 * `["emoji", shortcode, url, set address]` tag of that same event names. A person's
 * own are in their kind 10030 list, directly or through the kind 30030 sets it points
 * to (customEmojiStore.ts loads them). Pure, apart from `emojifyElement`.
 */

export const USER_EMOJI_LIST = 10030;
export const EMOJI_SET = 30030;

export interface CustomEmoji {
  shortcode: string;
  url: string;
  /** Address of the set it is from. */
  set?: string;
}

export interface EmojiPack {
  title: string;
  emojis: CustomEmoji[];
}

const NAME = /^[A-Za-z0-9_-]+$/;
const SHORTCODE = /:([A-Za-z0-9_-]+):/g;

/** Only https: the page's own rules load no other picture. */
const usable = (tag: string[]) =>
  tag[0] === 'emoji' && NAME.test(tag[1] || '') && /^https:\/\/\S+$/i.test(tag[2] || '');

/** What an event's own tags say its shortcodes are. */
export function emojiUrls(tags: string[][] | undefined): Map<string, string> {
  const urls = new Map<string, string>();
  for (const t of tags || []) if (usable(t) && !urls.has(t[1])) urls.set(t[1], t[2]);
  return urls;
}

/** Text cut at each shortcode there is a picture for; `url` marks those pieces. */
export function splitCustomEmoji(text: string, urls: Map<string, string>): { text: string; url?: string }[] {
  if (!urls.size || !text.includes(':')) return [{ text }];
  const out: { text: string; url?: string }[] = [];
  let last = 0;
  SHORTCODE.lastIndex = 0;
  for (let m; (m = SHORTCODE.exec(text)); ) {
    const url = urls.get(m[1]);
    if (!url) {
      // Its closing colon may open the next one: `10:30:soup:`.
      SHORTCODE.lastIndex = m.index + m[0].length - 1;
      continue;
    }
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[0], url });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** The picture of a reaction whose whole content is one custom emoji. */
export function reactionUrl(content: string, tags: string[][] | undefined): string | undefined {
  const name = /^:([A-Za-z0-9_-]+):$/.exec((content || '').trim())?.[1];
  return name ? emojiUrls(tags).get(name) : undefined;
}

/**
 * What tells one reaction from another. A custom one is its name and its picture: two people's
 * `:chef:` can be different pictures, and nobody's picture may stand in for someone else's.
 */
export const reactionKey = (emoji: string, url?: string): string => (url ? `${emoji} ${url}` : emoji);
export function reactionOf(key: string): { emoji: string; url?: string } {
  const m = /^(:[A-Za-z0-9_-]+:) (.+)$/.exec(key);
  return m ? { emoji: m[1], url: m[2] } : { emoji: key };
}

/** The tag that goes with `emoji` when it is a custom one. */
export function customEmojiTag(emoji: CustomEmoji): string[] {
  return ['emoji', emoji.shortcode, emoji.url, ...(emoji.set ? [emoji.set] : [])];
}

/** A tag for each of these emoji that a text uses, once. */
export function emojiTagsFor(text: string, known: CustomEmoji[]): string[][] {
  const byName = new Map(known.map((e) => [e.shortcode, e]));
  const urls = new Map(known.map((e) => [e.shortcode, e.url]));
  const names = splitCustomEmoji(text, urls).flatMap((p) => (p.url ? [p.text.slice(1, -1)] : []));
  return [...new Set(names)].map((n) => customEmojiTag(byName.get(n)!));
}

export type ListEvent = { kind?: number; pubkey: string; created_at?: number; tags: string[][] };

/** The sets a kind 10030 list points to, with the relay it says to ask, if any. */
export function setRefs(list: ListEvent | null): { address: string; pubkey: string; d: string; relay?: string }[] {
  const refs = new Map<string, { address: string; pubkey: string; d: string; relay?: string }>();
  for (const [name, address = '', relay] of list?.tags || []) {
    const m = /^30030:([0-9a-f]{64}):(.*)$/s.exec(name === 'a' ? address : '');
    if (m && !refs.has(address)) refs.set(address, { address, pubkey: m[1], d: m[2], ...(relay ? { relay } : {}) });
  }
  return [...refs.values()];
}

/**
 * A person's emoji, grouped as they keep them: the ones in the list itself, then each
 * set in the list's order. A shortcode means one picture in a text, so where two packs
 * share a name the first has it (as on Android), and the other isn't offered.
 */
export function buildPacks(list: ListEvent | null, sets: ListEvent[]): EmojiPack[] {
  const newest = new Map<string, ListEvent>();
  for (const s of sets) {
    const address = `${EMOJI_SET}:${s.pubkey}:${s.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`;
    if ((s.created_at ?? 0) >= (newest.get(address)?.created_at ?? 0)) newest.set(address, s);
  }
  const taken = new Set<string>();
  const take = (tags: string[][], set?: string): CustomEmoji[] =>
    tags.filter(usable).flatMap(([, shortcode, url, from]) => {
      if (taken.has(shortcode)) return [];
      taken.add(shortcode);
      const address = set ?? (from?.startsWith(`${EMOJI_SET}:`) ? from : undefined);
      return [{ shortcode, url, ...(address ? { set: address } : {}) }];
    });
  const packs: EmojiPack[] = [{ title: 'My emoji', emojis: take(list?.tags || []) }];
  for (const ref of setRefs(list)) {
    const event = newest.get(ref.address);
    if (!event) continue;
    const title = event.tags.find((t) => t[0] === 'title')?.[1] || event.tags.find((t) => t[0] === 'name')?.[1];
    packs.push({ title: title || ref.d || 'Emoji', emojis: take(event.tags, ref.address) });
  }
  return packs.filter((p) => p.emojis.length);
}

/** Draw the custom emoji in text already on the page (the composer's preview). */
export function emojifyElement(root: HTMLElement, urls: Map<string, string>): void {
  if (!urls.size) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    if (node.parentElement?.closest('a, .mention')) continue;
    const pieces = splitCustomEmoji(node.data, urls);
    if (!pieces.some((p) => p.url)) continue;
    node.replaceWith(...pieces.map((p) => (p.url ? emojiImage(p.text, p.url) : document.createTextNode(p.text))));
  }
}

export function emojiImage(name: string, url: string): HTMLImageElement {
  const img = document.createElement('img');
  img.className = 'custom-emoji';
  img.src = url;
  img.alt = name;
  img.title = name;
  img.decoding = 'async';
  // A picture that is gone leaves its name, as it was written.
  img.addEventListener('error', () => img.replaceWith(name), { once: true });
  return img;
}
