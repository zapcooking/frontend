/**
 * Bridge between Monocomposer's PollDraft (Sidecar shape + Zap Cooking
 * extensions) and Zap Cooking's NIP-88 (kind 1068) / Zap Poll (kind 6969)
 * wire formats ($lib/polls, $lib/composerSchedule).
 */
import type { PollDraft } from '$lib/composerDrafts';
import {
  buildPollTags,
  buildZapPollTags,
  generateOptionId,
  type PollConfig,
  type PollOption,
  type ZapPollConfig
} from '$lib/polls';
import { pollCloseForSchedule } from '$lib/composerSchedule';

const POLL_RELAY_LIMIT = 5;

/** The lengths the poll editor offers (POLL_DURATIONS in composer-core.js). */
const DURATIONS = [3600, 6 * 3600, 86400, 3 * 86400, 7 * 86400, 14 * 86400, 30 * 86400];

/** A stored closing time as the editor can show it: one of its lengths if that is
 *  what is left, else the moment itself. */
function endsFromClose(closeAt: number | undefined, nowSecs: number): PollDraft['ends'] {
  if (!closeAt || closeAt <= nowSecs) return { kind: 'none' };
  const left = closeAt - nowSecs;
  const secs = DURATIONS.find((d) => Math.abs(d - left) <= 120);
  return secs ? { kind: 'in', secs } : { kind: 'at', at: closeAt };
}

export function pollDraftFromRestore(
  poll: PollConfig | null,
  zapPoll: ZapPollConfig | null,
  nowSecs: number
): PollDraft | null {
  if (zapPoll) {
    return {
      options: zapPoll.options.length >= 2 ? zapPoll.options.map((o) => o.label) : ['', ''],
      multiple: zapPoll.pollType === 'multiplechoice',
      ends: endsFromClose(zapPoll.closedAt, nowSecs),
      zapPoll: {
        enabled: true,
        minSats: zapPoll.valueMinimum ?? 21,
        maxSats: zapPoll.valueMaximum ?? 21000
      }
    };
  }
  if (poll) {
    const optionImages = poll.options.map((o) => o.image);
    return {
      options: poll.options.length >= 2 ? poll.options.map((o) => o.label) : ['', ''],
      ...(optionImages.some(Boolean) ? { optionImages } : {}),
      multiple: poll.pollType === 'multiplechoice',
      ends: endsFromClose(poll.endsAt, nowSecs)
    };
  }
  return null;
}

export function pollDraftValidOptions(poll: PollDraft | null): PollOption[] {
  if (!poll || !Array.isArray(poll.options)) return [];
  const isZap = !!poll.zapPoll?.enabled;
  const images = poll.optionImages || [];
  const used = new Set<string>();
  const out: PollOption[] = [];
  poll.options.forEach((rawLabel, idx) => {
    const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
    const image = !isZap && typeof images[idx] === 'string' && images[idx]!.trim() ? images[idx]!.trim() : undefined;
    if (!label && !image) return;
    let id = generateOptionId();
    while (used.has(id)) id = generateOptionId();
    used.add(id);
    out.push(image ? { id, label, image } : { id, label });
  });
  return out;
}

export function pollDraftIsValid(poll: PollDraft | null): boolean {
  return pollDraftValidOptions(poll).length >= 2;
}

export function pollConfigFromDraft(poll: PollDraft | null, nowSecs: number): PollConfig | null {
  if (!poll || !Array.isArray(poll.options)) return null;
  const images = poll.optionImages || [];
  const options: PollOption[] = [];
  poll.options.forEach((rawLabel, idx) => {
    const label = typeof rawLabel === 'string' ? rawLabel : '';
    const image = typeof images[idx] === 'string' && images[idx]!.trim() ? images[idx]!.trim() : undefined;
    if (!label.trim() && !image) return;
    options.push(image ? { id: generateOptionId(), label, image } : { id: generateOptionId(), label });
  });
  if (options.length === 0) return null;
  const endsAt = resolvePollCloseTime(poll, nowSecs, null);
  return {
    options,
    pollType: poll.multiple ? 'multiplechoice' : 'singlechoice',
    ...(endsAt ? { endsAt } : {})
  };
}

export function resolvePollCloseTime(
  poll: PollDraft,
  nowSecs: number,
  scheduleTime: number | null,
  configuredAt?: number
): number | undefined {
  const ends = poll.ends;
  if (!ends || ends.kind === 'none') return undefined;
  if (ends.kind === 'in' && typeof ends.secs === 'number' && ends.secs > 0) {
    return (scheduleTime ?? nowSecs) + ends.secs;
  }
  if (ends.kind === 'at' && typeof ends.at === 'number' && ends.at > 0) {
    if (scheduleTime !== null) {
      return pollCloseForSchedule(ends.at, configuredAt ?? nowSecs, scheduleTime);
    }
    return ends.at;
  }
  return undefined;
}

export function buildMonoPollEventData(opts: {
  poll: PollDraft;
  nowSecs: number;
  scheduleTime: number | null;
  pubkey: string;
  relays: string[];
  configuredAt?: number;
}): { kind: 1068 | 6969; tags: string[][] } {
  const { poll, nowSecs, scheduleTime, pubkey, relays, configuredAt } = opts;
  const validOptions = pollDraftValidOptions(poll);
  const pollType = poll.multiple ? 'multiplechoice' : 'singlechoice';
  const closeAt = resolvePollCloseTime(poll, nowSecs, scheduleTime, configuredAt);

  if (poll.zapPoll?.enabled) {
    const tags: string[][] = [];
    // Zap polls require a p tag with the creator's pubkey for Lightning routing.
    if (pubkey) {
      const relay = relays[0] || '';
      tags.push(relay ? ['p', pubkey, relay] : ['p', pubkey]);
    }
    const minSats = Math.max(1, Math.floor(Number(poll.zapPoll.minSats) || 21));
    const maxSatsRaw = Math.floor(Number(poll.zapPoll.maxSats) || 0);
    tags.push(
      ...buildZapPollTags({
        options: validOptions.map((o) => ({ id: o.id, label: o.label })),
        pollType,
        closedAt: closeAt,
        valueMinimum: minSats,
        ...(maxSatsRaw > 0 ? { valueMaximum: maxSatsRaw } : {})
      })
    );
    return { kind: 6969, tags };
  }

  const tags = buildPollTags({
    options: validOptions,
    pollType,
    endsAt: closeAt
  });
  for (const u of relays.slice(0, POLL_RELAY_LIMIT)) {
    tags.push(['relay', u]);
  }
  return { kind: 1068, tags };
}
