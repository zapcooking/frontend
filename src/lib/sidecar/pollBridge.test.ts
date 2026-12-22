import { describe, expect, it } from 'vitest';
import {
  buildMonoPollEventData,
  pollConfigFromDraft,
  pollDraftFromRestore,
  pollDraftIsValid,
  pollDraftValidOptions,
  resolvePollCloseTime
} from './pollBridge';
import type { PollDraft } from '$lib/composerDrafts';

describe('pollBridge', () => {
  it('builds a NIP-88 (kind 1068) poll with option images and relay tags', () => {
    const poll: PollDraft = {
      options: ['Tacos', 'Ramen', ''],
      optionImages: ['https://img.example/tacos.jpg', undefined, 'https://img.example/pizza.jpg'],
      multiple: true,
      ends: { kind: 'in', secs: 3600 }
    };
    expect(pollDraftIsValid(poll)).toBe(true);
    expect(pollDraftValidOptions(poll)).toHaveLength(3); // 3rd option is image-only

    const res = buildMonoPollEventData({
      poll,
      nowSecs: 1_700_000_000,
      scheduleTime: null,
      pubkey: 'a'.repeat(64),
      relays: ['wss://r1.example', 'wss://r2.example']
    });

    expect(res.kind).toBe(1068);
    expect(res.tags.filter((t) => t[0] === 'option')).toHaveLength(3);
    const optTags = res.tags.filter((t) => t[0] === 'option');
    expect(optTags[0][2]).toBe('Tacos');
    expect(optTags[0][3]).toBe('https://img.example/tacos.jpg');
    expect(optTags[2][2]).toBe('');
    expect(optTags[2][3]).toBe('https://img.example/pizza.jpg');
    expect(res.tags).toContainEqual(['polltype', 'multiplechoice']);
    expect(res.tags).toContainEqual(['endsAt', String(1_700_003_600)]);
    expect(res.tags).toContainEqual(['relay', 'wss://r1.example']);
    expect(res.tags).toContainEqual(['relay', 'wss://r2.example']);
  });

  it('builds a Zap Poll (kind 6969) with creator p tag, value_minimum, value_maximum, and closed_at', () => {
    const poll: PollDraft = {
      options: ['Sourdough', 'Brioche'],
      optionImages: ['https://img.example/ignored-for-zap.jpg'],
      multiple: false,
      ends: { kind: 'in', secs: 7200 },
      zapPoll: { enabled: true, minSats: 21, maxSats: 2100 }
    };

    const res = buildMonoPollEventData({
      poll,
      nowSecs: 1_700_000_000,
      scheduleTime: null,
      pubkey: 'b'.repeat(64),
      relays: ['wss://pantry.zap.cooking']
    });

    expect(res.kind).toBe(6969);
    expect(res.tags).toContainEqual(['p', 'b'.repeat(64), 'wss://pantry.zap.cooking']);
    expect(res.tags).toContainEqual(['value_minimum', '21']);
    expect(res.tags).toContainEqual(['value_maximum', '2100']);
    expect(res.tags).toContainEqual(['closed_at', String(1_700_007_200)]);
    expect(res.tags.filter((t) => t[0] === 'poll_option')).toHaveLength(2);
    // Zap polls ignore image-only options and never include NIP-88 option tags
    expect(res.tags.filter((t) => t[0] === 'option')).toHaveLength(0);
  });

  it('shifts poll close time relative to scheduleTime for both duration and custom timestamp', () => {
    const durationPoll: PollDraft = {
      options: ['A', 'B'],
      multiple: false,
      ends: { kind: 'in', secs: 86400 }
    };
    expect(resolvePollCloseTime(durationPoll, 1000, 5000)).toBe(91400);

    const customPoll: PollDraft = {
      options: ['A', 'B'],
      multiple: false,
      ends: { kind: 'at', at: 4600 }
    };
    // configuredAt=1000, endsAt=4600 (3600s duration) → scheduled for 10000 → closes at 13600
    expect(resolvePollCloseTime(customPoll, 1000, 10000, 1000)).toBe(13600);
  });

  it('restores NIP-88 and Zap Poll configs from ComposerRestore', () => {
    const now = 1_700_000_000;
    const restoredNip88 = pollDraftFromRestore(
      {
        options: [
          { id: '0', label: 'Yes', image: 'https://img.example/yes.png' },
          { id: '1', label: 'No' }
        ],
        pollType: 'singlechoice',
        endsAt: now + 3600
      },
      null,
      now
    );
    expect(restoredNip88).toEqual({
      options: ['Yes', 'No'],
      optionImages: ['https://img.example/yes.png', undefined],
      multiple: false,
      ends: { kind: 'in', secs: 3600 }
    });

    const restoredZap = pollDraftFromRestore(
      null,
      {
        options: [
          { id: '0', label: 'Cats' },
          { id: '1', label: 'Dogs' }
        ],
        pollType: 'multiplechoice',
        closedAt: now + 7200,
        valueMinimum: 50,
        valueMaximum: 5000
      },
      now
    );
    expect(restoredZap).toEqual({
      options: ['Cats', 'Dogs'],
      multiple: true,
      // Two hours is not a length the editor offers, so it is shown as the moment.
      ends: { kind: 'at', at: now + 7200 },
      zapPoll: { enabled: true, minSats: 50, maxSats: 5000 }
    });
  });

  it('restores a close time a few seconds off as the length it was', () => {
    const now = 1_700_000_000;
    const options = [{ id: '0', label: 'Yes' }, { id: '1', label: 'No' }];
    const ends = (endsAt?: number) =>
      pollDraftFromRestore({ options, pollType: 'singlechoice', endsAt }, null, now)?.ends;
    expect(ends(now + 86400 - 40)).toEqual({ kind: 'in', secs: 86400 });
    expect(ends(now + 86400 - 3 * 3600)).toEqual({ kind: 'at', at: now + 86400 - 3 * 3600 });
    expect(ends(undefined)).toEqual({ kind: 'none' });
  });

  it('round-trips PollDraft through pollConfigFromDraft for replyDraftStore persistence', () => {
    const now = 1_700_000_000;
    const nip88Draft: PollDraft = {
      options: ['Tacos', 'Pho'],
      optionImages: ['https://img.example/tacos.jpg', undefined],
      multiple: true,
      ends: { kind: 'in', secs: 3600 }
    };
    const cfg = pollConfigFromDraft(nip88Draft, now);
    expect(cfg?.pollType).toBe('multiplechoice');
    expect(cfg?.endsAt).toBe(now + 3600);
    expect(cfg?.options).toHaveLength(2);
    expect(typeof cfg?.options[0]?.id).toBe('string');
    expect(cfg?.options[0]?.label).toBe('Tacos');
    expect(cfg?.options[0]?.image).toBe('https://img.example/tacos.jpg');
    expect(typeof cfg?.options[1]?.id).toBe('string');
    expect(cfg?.options[1]?.label).toBe('Pho');
    expect(cfg?.options[1]?.image).toBeUndefined();
    expect(pollDraftFromRestore(cfg, null, now)).toEqual(nip88Draft);

    const zapDraft: PollDraft = {
      options: ['Gas', 'Induction'],
      multiple: false,
      ends: { kind: 'in', secs: 7200 },
      zapPoll: { enabled: true, minSats: 21, maxSats: 2100 }
    };
    // Reply drafts currently store NIP-88 PollConfig; pollConfigFromDraft returns null for Zap Polls
    // or converts cleanly — verify round-trip matches pollConfigFromDraft behavior.
    const zapCfg = pollConfigFromDraft(zapDraft, now);
    expect(zapCfg).not.toBeNull();
    expect(zapCfg?.options.map((o) => o.label)).toEqual(['Gas', 'Induction']);
    expect(zapCfg?.endsAt).toBe(now + 7200);
  });
});
