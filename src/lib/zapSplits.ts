/**
 * NIP-57 Appendix G — Zap Splits (`["zap", <pubkey>, <relay>, <weight>]`).
 */

export interface ZapSplitRecipient {
  pubkey: string;
  relay: string;
  weight: number;
}

export interface ZapSplitAllocation extends ZapSplitRecipient {
  /** Integer satoshis allocated to this recipient */
  amountSats: number;
  /** Percentage share (0–100, rounded to 1 decimal place) */
  percentage: number;
}

const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/i;

/**
 * Parse NIP-57 `zap` split tags from an event's tags array.
 * Returns an empty array if no valid `zap` tags are present.
 */
export function parseZapSplitTags(tags: string[][] | undefined): ZapSplitRecipient[] {
  if (!Array.isArray(tags) || tags.length === 0) return [];

  const parsed: Array<{ pubkey: string; relay: string; rawWeight: number | null }> = [];
  const seen = new Map<string, number>();

  for (const tag of tags) {
    if (!Array.isArray(tag) || tag[0] !== 'zap') continue;
    const pubkey = (tag[1] || '').trim().toLowerCase();
    if (!HEX_PUBKEY_RE.test(pubkey)) continue;

    const relay = (tag[2] || '').trim();
    const weightStr = tag[3];
    const parsedWeight =
      weightStr !== undefined && weightStr !== '' ? Number(weightStr) : null;
    const validWeight =
      parsedWeight !== null && Number.isFinite(parsedWeight) && parsedWeight > 0
        ? parsedWeight
        : null;

    const existingIdx = seen.get(pubkey);
    if (existingIdx !== undefined) {
      const existing = parsed[existingIdx];
      if (validWeight !== null) {
        existing.rawWeight = (existing.rawWeight ?? 0) + validWeight;
      }
      if (!existing.relay && relay) existing.relay = relay;
    } else {
      seen.set(pubkey, parsed.length);
      parsed.push({ pubkey, relay, rawWeight: validWeight });
    }
  }

  if (parsed.length === 0) return [];

  // Per NIP-57 Appendix G: if no weights are provided, split equally.
  const anyWeights = parsed.some((r) => r.rawWeight !== null);
  return parsed.map((r) => ({
    pubkey: r.pubkey,
    relay: r.relay,
    weight: anyWeights ? (r.rawWeight ?? 0) : 1
  })).filter((r) => r.weight > 0);
}

/**
 * Returns true if the event declares explicit NIP-57 zap splits (2+ recipients,
 * or 1 recipient whose pubkey differs from the event author).
 */
export function hasZapSplits(
  tags: string[][] | undefined,
  authorPubkey?: string
): boolean {
  const splits = parseZapSplitTags(tags);
  if (splits.length >= 2) return true;
  if (splits.length === 1 && authorPubkey && splits[0].pubkey !== authorPubkey.toLowerCase()) {
    return true;
  }
  return false;
}

/**
 * Allocate `totalSats` across zap split recipients proportionally by weight.
 * Guarantees exact conservation of sats (sum of `amountSats === totalSats`)
 * using largest-remainder apportionment.
 */
export function allocateZapSplitAmounts(
  totalSats: number,
  recipients: ZapSplitRecipient[]
): ZapSplitAllocation[] {
  const total = Math.max(0, Math.floor(totalSats));
  if (total <= 0 || recipients.length === 0) return [];

  const totalWeight = recipients.reduce((acc, r) => acc + Math.max(0, r.weight), 0);
  if (totalWeight <= 0) return [];

  const exact = recipients.map((r, idx) => {
    const share = (r.weight / totalWeight) * total;
    const floored = Math.floor(share);
    return {
      idx,
      recipient: r,
      floored,
      remainder: share - floored,
      percentage: Math.round((r.weight / totalWeight) * 1000) / 10
    };
  });

  let remaining = total - exact.reduce((acc, e) => acc + e.floored, 0);

  // Distribute leftover sats to entries with largest fractional remainders
  const byRemainder = [...exact].sort(
    (a, b) => b.remainder - a.remainder || b.recipient.weight - a.recipient.weight || a.idx - b.idx
  );
  for (let i = 0; i < byRemainder.length && remaining > 0; i++) {
    byRemainder[i].floored += 1;
    remaining -= 1;
  }

  return exact
    .map((e) => ({
      ...e.recipient,
      amountSats: e.floored,
      percentage: e.percentage
    }))
    .filter((a) => a.amountSats > 0);
}
