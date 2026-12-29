/** What a page says about itself, for the card in place of a link sent with a payment. */
import type { MessagePart } from './messageParts';

export interface LinkCard {
  title: string;
  about: string;
  image: string;
}

const cards = new Map<string, Promise<LinkCard | null>>();

/**
 * Asked through our server only, so neither the page nor a preview service learns who
 * is looking. Null when there is nothing to show; a failure is asked for again later.
 */
export function linkCard(url: string): Promise<LinkCard | null> {
  const known = cards.get(url);
  if (known) return known;
  const asked = (async () => {
    const answer = await fetch(`/api/link-preview?url=${encodeURIComponent(url)}`);
    if (!answer.ok) throw new Error(`Link preview: ${answer.status}`);
    const page = await answer.json();
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
    if (page.error || !text(page.title)) return null;
    const image = text(page.image);
    return { title: text(page.title), about: text(page.description), image: image.startsWith('https://') ? image : '' };
  })().catch(() => {
    cards.delete(url);
    return null;
  });
  cards.set(url, asked);
  return asked;
}

type Link = Exclude<MessagePart, { text: string }>;
const MOST_CARDS = 2;

/** The first links get cards. One that ends the message is only its card; in a sentence it stays there too. */
export function withCards(parts: MessagePart[]): { words: MessagePart[]; links: Link[] } {
  const links: Link[] = [];
  for (const part of parts) {
    if ('text' in part || links.length === MOST_CARDS || links.some((l) => l.url === part.url)) continue;
    links.push(part);
  }
  const words = [...parts];
  for (let last = words[words.length - 1]; last; last = words[words.length - 1]) {
    if ('text' in last ? last.text.trim() : !links.some((l) => l.url === (last as Link).url)) break;
    words.pop();
  }
  const end = words[words.length - 1];
  if (end && 'text' in end) words[words.length - 1] = { text: end.text.trimEnd() };
  return { words, links };
}
