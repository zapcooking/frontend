/** The words, links and pictures in what was written with a payment. Anyone can write one. */
import { verifyEvent, type Event } from 'nostr-tools';
import { isImageUrl } from '$lib/imageUrls';

export type MessagePart = { text: string } | { url: string; before: string; host: string; label: string };
export interface Message {
  parts: MessagePart[];
  pictures: string[];
}

/** Who wrote it, shown by their signature. */
export interface SignedWords {
  by: string;
  said: string;
}

/**
 * A payment's description can name anyone as the sender. This is only what they signed
 * themselves, or nothing. Asked for words with a link in them: the rest needs no proof.
 */
export function signedWords(zapRequest: unknown): SignedWords | undefined {
  const request = zapRequest as Event | null;
  if (request?.kind !== 9734 || typeof request.content !== 'string') return undefined;
  if (!/https?:/i.test(request.content)) return undefined;
  try {
    return verifyEvent(request) ? { by: request.pubkey, said: request.content } : undefined;
  } catch {
    return undefined;
  }
}

const LINK = /https?:\/\/[^\s<>"'`]+/gi;
const MOST_PICTURES = 4;

/** Where it stops: not at the period after it, nor at a bracket around it. */
function trimEnd(url: string): string {
  for (;;) {
    const last = url[url.length - 1];
    const unopened =
      (last === ')' && !url.includes('(')) || (last === ']' && !url.includes('[')) || last === '}';
    if (!unopened && !/[.,;:!?*]/.test(last)) return url;
    url = url.slice(0, -1);
  }
}

/** `broken`: pictures that didn't load, which are links instead. */
export function messageParts(message: string, broken: ReadonlySet<string> = new Set()): Message {
  const parts: MessagePart[] = [];
  const pictures: string[] = [];
  let from = 0;
  const say = (text: string) => text && parts.push({ text });
  for (const found of message.matchAll(LINK)) {
    const typed = trimEnd(found[0]);
    let url: URL;
    try {
      url = new URL(typed);
    } catch {
      continue;
    }
    say(message.slice(from, found.index));
    from = found.index! + typed.length;
    const { href, host } = url;
    const before = href.slice(0, href.length - `${host}${url.pathname}${url.search}${url.hash}`.length);
    if (pictures.includes(href)) continue;
    if (isImageUrl(href) && !broken.has(href) && pictures.length < MOST_PICTURES) pictures.push(href);
    // As the browser reads it, so that what is shown is where it goes.
    else parts.push({ url: href, before, host, label: href.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') });
  }
  say(message.slice(from));
  // A picture leaves its spaces and line breaks behind.
  const first = parts[0];
  if (first && 'text' in first) first.text = first.text.trimStart();
  const last = parts[parts.length - 1];
  if (last && 'text' in last) last.text = last.text.trimEnd();
  return { parts: parts.filter((p) => !('text' in p) || p.text), pictures };
}
