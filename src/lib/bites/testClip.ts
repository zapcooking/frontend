/** Signed clips for the Bites tests. */
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import type { NostrEvent } from '$lib/relayCollect';

export const NOW = 1_800_000_000;
export const ana = generateSecretKey();
export const ben = generateSecretKey();

export interface ClipOptions {
  key?: Uint8Array;
  kind?: number;
  d?: string;
  at?: number;
  t?: string[];
  title?: string;
  caption?: string;
  url?: string;
  imeta?: string[];
  duration?: string;
  tags?: string[][];
}

let count = 0;
export function clip(o: ClipOptions = {}): NostrEvent {
  const n = ++count;
  const kind = o.kind ?? 34236;
  return sign(o.key ?? ana, {
    kind,
    created_at: o.at ?? NOW - n,
    content: o.caption ?? '',
    tags: [
      ...(kind === 34236 ? [['d', o.d ?? `clip-${n}`]] : []),
      ...(o.title === undefined ? [] : [['title', o.title]]),
      ...(o.duration === undefined ? [] : [['duration', o.duration]]),
      ['imeta', `url ${o.url ?? `https://v.example/${n}.mp4`}`, 'm video/mp4', ...(o.imeta ?? [])],
      ...(o.t ?? ['foodstr']).map((t) => ['t', t]),
      ...(o.tags ?? [])
    ]
  });
}

export function sign(
  key: Uint8Array,
  e: { kind: number; created_at: number; tags: string[][]; content: string }
): NostrEvent {
  return JSON.parse(JSON.stringify(finalizeEvent(e, key)));
}
