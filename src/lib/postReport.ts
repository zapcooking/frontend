/**
 * One report, two places: a public one other apps can read, and one to our own
 * review page. Either can fail alone, so each is remembered and a retry sends
 * only what's missing.
 *
 * "Child safety" and "Illegal content" go to us alone. A public report would point everyone at
 * the post, so there is never one, not even when ours couldn't be saved.
 */
import { nip19 } from 'nostr-tools';
import type { ReportType, PublicReportType } from '$lib/freshFeed/social';
import { isPrivateReport } from '$lib/freshFeed/social';
import type { NostrEvent } from '$lib/relayCollect';
import type { SendResult } from '$lib/signedSend';
import type { ReadsReportReason } from '$lib/reads/reportReason';
import { readsReportReason } from '$lib/reads/reportReason';
import { eventForReport, type ReportedEvent } from '$lib/reads/reportedAddress';

export interface PostReport {
  account: string;
  post: { id: string; pubkey: string } & Partial<ReportedEvent>;
  type: ReportType;
  note: string;
}

export interface SiteReport {
  eventId: string;
  pubkey: string;
  /** For a post that gets a new id when it's edited, such as a Bite. */
  naddr?: string;
  /** The post, so the server can check that address. Not stored. */
  event?: ReportedEvent;
  reason: ReadsReportReason;
  details?: string;
}

export type SaveResult = { ok: boolean; error?: string };

export interface ReportWays {
  /** Send the public report, or `signed` again if there is one. */
  publish: (type: PublicReportType, signed?: NostrEvent) => Promise<SendResult>;
  /** Save it for our review page. */
  save: (report: SiteReport) => Promise<SaveResult>;
  /** What our review page is told, when the note alone isn't enough. */
  details?: (type: PublicReportType, note: string) => string;
}

export interface ReportProgress {
  about: string;
  saved: 'yes' | 'no' | 'limit';
  /** `private`: this one has no public report. */
  published: 'yes' | 'no' | 'unconfirmed' | 'stopped' | 'private';
  signed?: NostrEvent;
}

const aboutOf = ({ account, post, type, note }: PostReport) =>
  JSON.stringify([account, post.id, type, note.trim()]);

function naddrOf({ pubkey, kind = 0, tags = [] }: PostReport['post']): string | undefined {
  if (kind < 30000 || kind >= 40000) return undefined;
  try {
    const identifier = tags.find((t) => t[0] === 'd')?.[1] ?? '';
    return nip19.naddrEncode({ kind, pubkey, identifier });
  } catch {
    return undefined; // Too long. The id still goes.
  }
}

/** Sends what `before` didn't get through, if that was the same report. */
export async function sendPostReport(
  report: PostReport,
  ways: ReportWays,
  before?: ReportProgress | null
): Promise<ReportProgress> {
  const { post, type } = report;
  const note = report.note.trim();
  const about = aboutOf(report);
  const earlier = before?.about === about ? before : null;

  const save = async (): Promise<ReportProgress['saved']> => {
    if (earlier?.saved === 'yes') return 'yes';
    // An address can carry words from the title, so a private report goes without it.
    const naddr = isPrivateReport(type) ? undefined : naddrOf(post);
    const event = naddr && eventForReport(post);
    const details = isPrivateReport(type) || !ways.details ? note : ways.details(type, note);
    const result = await ways
      .save({
        eventId: post.id,
        pubkey: post.pubkey,
        ...(naddr && { naddr }),
        ...(event && { event }),
        reason: readsReportReason(type),
        details: details || undefined
      })
      .catch((): SaveResult => ({ ok: false }));
    if (result.ok) return 'yes';
    return result.error === 'rate_limited' ? 'limit' : 'no';
  };

  if (isPrivateReport(type)) return { about, saved: await save(), published: 'private' };

  const publish = async (): Promise<Pick<ReportProgress, 'published' | 'signed'>> => {
    if (earlier?.published === 'yes') return { published: 'yes' };
    const signed = earlier?.signed;
    const result = await ways.publish(type, signed).catch(() => null);
    if (result?.status === 'sent') return { published: 'yes' };
    if (result?.status === 'stopped') return { published: 'stopped', signed };
    if (result?.status === 'unconfirmed')
      return { published: 'unconfirmed', signed: result.signed };
    // Signed earlier and maybe out already, so the next try is still the same one.
    return signed ? { published: 'unconfirmed', signed } : { published: 'no' };
  };

  const [saved, sent] = await Promise.all([save(), publish()]);
  return { about, saved, ...sent };
}

export const reportDone = (p: ReportProgress) =>
  p.saved === 'yes' && (p.published === 'yes' || p.published === 'private');

/** At least one of the two has it. */
export const reportReached = (p: ReportProgress) => p.saved === 'yes' || p.published === 'yes';

const AGAIN = 'Please try again.';
const LIMIT = 'too many reports came from your connection. Please try again later.';

/** What to say when it isn't done: which part got through, and which didn't. */
export function reportProblem({ saved, published }: ReportProgress): string {
  if (saved === 'yes') {
    return published === 'unconfirmed'
      ? `Zap Cooking has your report, but we couldn't confirm that the public one was sent. ${AGAIN}`
      : `Zap Cooking has your report, but the public one wasn't sent. ${AGAIN}`;
  }
  const why = saved === 'limit' ? `: ${LIMIT}` : `. ${AGAIN}`;
  if (published === 'yes') {
    return `Your public report was sent, but it didn't reach Zap Cooking${why}`;
  }
  if (published === 'unconfirmed') {
    return `We couldn't confirm that your public report was sent, and it didn't reach Zap Cooking${why}`;
  }
  return `Your report wasn't sent${why}`;
}
