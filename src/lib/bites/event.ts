/** The event a Bite is published as. The contract is docs/bites-contract.md. */
import { CLIENT_TAG_IDENTIFIER } from '$lib/consts';
import { buildImetaTag } from '$lib/feed/imeta';
import { KIND_ADDRESSABLE_SHORT } from '$lib/nip71';
import { ZAP_COOKING_HANDLER_ADDRESS } from '$lib/nip89';
import type { NostrEvent } from '$lib/relayCollect';
import type { EventTemplate } from '$lib/signAs';
import type { BiteDraft } from './draft';

export type BiteTemplate = EventTemplate;

const RECIPE_HINT = 'wss://nos.lol';
const seconds = (n: number) => String(Math.round(n * 10) / 10);
const tagOf = (event: BiteTemplate | null, name: string) =>
  event?.tags.find((t) => t[0] === name)?.[1];

const MAX_TITLE = 100;

/** The caption's first line, or the recipe's name. Cut at a word if it's long. */
export function biteTitle({ caption, recipe }: Pick<BiteDraft, 'caption' | 'recipe'>): string {
  const line = (caption.trim() || recipe?.title.trim() || '').split(/\r?\n/)[0].trim();
  const letters = [...line];
  if (letters.length <= MAX_TITLE) return line;
  const start = letters.slice(0, MAX_TITLE + 1).join('');
  const word = start.slice(0, start.search(/\s\S*$/)).trim();
  return /\s/.test(start) ? word : letters.slice(0, MAX_TITLE).join('');
}

export function biteTemplate(draft: BiteDraft, now: number): BiteTemplate {
  const { video, signed } = draft;
  if (!video) throw new Error('The video has not been uploaded');
  const title = biteTitle(draft);
  return {
    kind: KIND_ADDRESSABLE_SHORT,
    // Later than the version it replaces, even if this device's clock went back.
    created_at: signed ? Math.max(now, signed.created_at + 1) : now,
    content: draft.caption.trim(),
    tags: [
      ['d', draft.d],
      ...(title ? [['title', title]] : []),
      ['published_at', tagOf(signed, 'published_at') ?? String(now)],
      ['alt', title ? `Cooking video: ${title}` : 'Cooking video'],
      ['duration', seconds(video.duration)],
      buildImetaTag(video.url, {
        m: video.mime,
        dim: video.dim && `${video.dim.w}x${video.dim.h}`,
        x: video.hash,
        size: String(video.size),
        image: video.poster,
        duration: seconds(video.duration)
      }),
      ['t', 'zapcooking'],
      ['t', 'foodstr'],
      ...(draft.recipe ? [['a', draft.recipe.a, RECIPE_HINT]] : []),
      ['client', CLIENT_TAG_IDENTIFIER, ZAP_COOKING_HANDLER_ADDRESS]
    ]
  };
}

/** Does the signed event still say what the draft says? */
export function isUpToDate(draft: BiteDraft): boolean {
  if (!draft.signed || !draft.video) return false;
  const now = biteTemplate(draft, draft.signed.created_at);
  return (
    now.content === draft.signed.content &&
    // Some signers add a tag of their own; none of ours may be missing.
    now.tags.every((t) =>
      draft.signed!.tags.some((s) => JSON.stringify(s) === JSON.stringify(t))
    ) &&
    draft.signed.tags.filter((t) => t[0] === 'a').length === (draft.recipe ? 1 : 0)
  );
}
