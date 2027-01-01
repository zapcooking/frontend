/**
 * Bridge between Monocomposer's PollDraft (Sidecar shape + Zap Cooking
 * extensions) and Zap Cooking's NIP-88 (kind 1068) wire format ($lib/polls, $lib/composerSchedule).
 */
import type { PollDraft } from '$lib/composerDrafts';
import {
  buildPollTags,
  generateOptionId,
  type PollConfig,
  type PollOption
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
  nowSecs: number
): PollDraft | null {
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
  const images = poll.optionImages || [];
  const used = new Set<string>();
  const out: PollOption[] = [];
  poll.options.forEach((rawLabel, idx) => {
    const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
    const image = typeof images[idx] === 'string' && images[idx]!.trim() ? images[idx]!.trim() : undefined;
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
  relays: string[];
  configuredAt?: number;
}): { kind: 1068; tags: string[][] } {
  const { poll, nowSecs, scheduleTime, relays, configuredAt } = opts;
  const validOptions = pollDraftValidOptions(poll);
  const pollType = poll.multiple ? 'multiplechoice' : 'singlechoice';
  const closeAt = resolvePollCloseTime(poll, nowSecs, scheduleTime, configuredAt);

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
