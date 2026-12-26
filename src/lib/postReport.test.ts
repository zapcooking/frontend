import { describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import {
  reportDone,
  reportProblem,
  reportReached,
  sendPostReport,
  type PostReport,
  type ReportProgress,
  type ReportWays,
  type SaveResult
} from './postReport';
import { platedReportDetails } from './plated/report';
import { REPORT_TYPES, isPrivateReport } from './freshFeed/social';
import type { SendResult } from './signedSend';

const post = { id: 'c'.repeat(64), pubkey: 'a'.repeat(64) };
const signed = { id: 'signed' } as never;
const report = (over: Partial<PostReport> = {}): PostReport => ({
  account: 'b'.repeat(64),
  post,
  type: 'spam',
  note: ' bot ',
  ...over
});
const SENT = { status: 'sent' } as SendResult;
const NOT_SIGNED = { status: 'not-signed' } as SendResult;
const UNCONFIRMED = { status: 'unconfirmed', signed } as SendResult;
const LIMIT: SaveResult = { ok: false, error: 'rate_limited' };

function ways(published: SendResult = SENT, saved: SaveResult = { ok: true }) {
  return {
    publish: vi.fn(async (..._: Parameters<ReportWays['publish']>) => published),
    save: vi.fn(async (..._: Parameters<ReportWays['save']>) => saved)
  };
}

describe('a report', () => {
  it('goes to our review page as well as being public, whatever the reason', async () => {
    for (const { value: type } of REPORT_TYPES) {
      if (isPrivateReport(type)) continue;
      const w = ways();
      expect(reportDone(await sendPostReport(report({ type }), w))).toBe(true);
      expect(w.publish).toHaveBeenCalledTimes(1);
      expect(w.save.mock.calls).toEqual([
        [
          {
            eventId: post.id,
            pubkey: post.pubkey,
            reason: type === 'nudity' ? 'nsfw' : type,
            details: 'bot'
          }
        ]
      ]);
    }
  });

  it('about a Bite says its address, because an edit gives it a new id', async () => {
    const bite = { ...post, kind: 34236, tags: [['d', 'My Clip']] };
    const w = ways();
    await sendPostReport(report({ post: bite }), w);
    const { eventId, naddr } = w.save.mock.calls[0][0];
    expect(eventId).toBe(post.id);
    expect(nip19.decode(naddr!).data).toMatchObject({
      kind: 34236,
      pubkey: post.pubkey,
      identifier: 'My Clip'
    });
    // The post goes along once it's all there, so the server can check that address.
    expect(w.save.mock.calls[0][0].event).toBeUndefined();
    const whole = { ...bite, created_at: 1_700_000_000, content: 'Chop.' };
    await sendPostReport(report({ post: whole }), w);
    expect(w.save.mock.calls[1][0].event).toEqual({
      kind: 34236,
      created_at: 1_700_000_000,
      tags: bite.tags,
      content: 'Chop.'
    });
    // An address can carry words from the title, so private reports go without it.
    for (const { value: type } of REPORT_TYPES.filter(({ value }) => isPrivateReport(value))) {
      const quiet = ways();
      await sendPostReport(report({ post: whole, type }), quiet);
      expect(quiet.save.mock.calls[0][0].naddr).toBeUndefined();
      expect(quiet.save.mock.calls[0][0].event).toBeUndefined();
    }
  });

  it('about a Plated photo is filed once, with its recipe', async () => {
    const w = ways();
    await sendPostReport(report(), {
      ...w,
      details: (type, note) => platedReportDetails('30023:x:pie', type, note)
    });
    expect(w.save).toHaveBeenCalledTimes(1);
    expect(w.save.mock.calls[0][0].details).toBe(
      'Plated photo on recipe 30023:x:pie — type: spam — bot'
    );
  });
});

describe('one half failing', () => {
  it("our half: says so, and a retry doesn't publish again", async () => {
    const w = ways(SENT, { ok: false, error: 'network' });
    const first = await sendPostReport(report(), w);
    expect(reportDone(first)).toBe(false);
    expect(reportReached(first)).toBe(true);
    expect(reportProblem(first)).toBe(
      "Your public report was sent, but it didn't reach Zap Cooking. Please try again."
    );
    w.save.mockResolvedValue({ ok: true });
    expect(reportDone(await sendPostReport(report(), w, first))).toBe(true);
    expect(w.publish).toHaveBeenCalledTimes(1);
  });

  it("the public half: says so, and a retry doesn't file again", async () => {
    const w = ways(NOT_SIGNED);
    const first = await sendPostReport(report(), w);
    expect(reportProblem(first)).toBe(
      "Zap Cooking has your report, but the public one wasn't sent. Please try again."
    );
    w.publish.mockResolvedValue(SENT);
    expect(reportDone(await sendPostReport(report(), w, first))).toBe(true);
    expect(w.save).toHaveBeenCalledTimes(1);
  });

  it('unconfirmed: a retry sends the same signed report', async () => {
    const w = ways(UNCONFIRMED);
    const first = await sendPostReport(report(), w);
    expect(reportProblem(first)).toContain("couldn't confirm that the public one was sent");
    // Still the same one after a try that failed in another way.
    w.publish.mockRejectedValueOnce(new Error('no relays'));
    const second = await sendPostReport(report(), w, first);
    expect(second).toMatchObject({ published: 'unconfirmed', signed });
    await sendPostReport(report(), w, second);
    expect(w.publish.mock.calls.map((c: unknown[]) => c[1])).toEqual([undefined, signed, signed]);
  });

  it('too many reports: says that, and to wait', async () => {
    const said = reportProblem(await sendPostReport(report(), ways(SENT, LIMIT)));
    expect(said).toBe(
      "Your public report was sent, but it didn't reach Zap Cooking: too many reports came from your connection. Please try again later."
    );
  });

  it('both: nothing reached anyone', async () => {
    const w = ways();
    w.save.mockRejectedValue(new Error('offline'));
    w.publish.mockRejectedValue(new Error('offline'));
    const result = await sendPostReport(report(), w);
    expect(reportReached(result)).toBe(false);
    expect(reportProblem(result)).toBe("Your report wasn't sent. Please try again.");
  });

  it('a changed report is a new one', async () => {
    const w = ways(SENT, LIMIT);
    const first = await sendPostReport(report(), w);
    await sendPostReport(report({ account: 'd'.repeat(64) }), w, first);
    expect(w.publish).toHaveBeenCalledTimes(2);
  });
});

describe('illegal content', () => {
  const illegal = report({ type: 'illegal' });

  it('goes only to our review page, with only the note', async () => {
    const w = { ...ways(), details: vi.fn(() => 'recipe address') };
    const result = await sendPostReport(illegal, w);
    expect(result).toMatchObject({ saved: 'yes', published: 'private' });
    expect(reportDone(result)).toBe(true);
    expect(w.publish).not.toHaveBeenCalled();
    expect(w.save.mock.calls).toEqual([
      [{ eventId: post.id, pubkey: post.pubkey, reason: 'illegal', details: 'bot' }]
    ]);
  });

  it('is never made public instead, however ours fails', async () => {
    const w = ways();
    let before: ReportProgress | null = null;
    for (const [result, said] of [
      [{ ok: false, error: 'network' }, "Your report wasn't sent. Please try again."],
      [
        LIMIT,
        "Your report wasn't sent: too many reports came from your connection. Please try again later."
      ]
    ] as const) {
      w.save.mockResolvedValue(result);
      before = await sendPostReport(illegal, w, before);
      expect(reportDone(before)).toBe(false);
      expect(reportReached(before)).toBe(false);
      expect(reportProblem(before)).toBe(said);
    }
    expect(w.publish).not.toHaveBeenCalled();
  });

  it('is not made public by a public report of the same post that failed first', async () => {
    const w = ways(UNCONFIRMED, LIMIT);
    const spam = await sendPostReport(report(), w);
    await sendPostReport(illegal, w, spam);
    expect(w.publish).toHaveBeenCalledTimes(1);
  });
});
