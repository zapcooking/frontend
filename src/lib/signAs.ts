import type { NDKSigner } from '@nostr-dev-kit/ndk';
import { getEventHash, verifyEvent } from 'nostr-tools';
import type { NostrEvent } from '$lib/relayCollect';

export type EventTemplate = Pick<NostrEvent, 'kind' | 'created_at' | 'tags' | 'content'>;

const SIGN_MS = 60_000;

/**
 * Sign as this account or not at all, whoever is signed in by the time the
 * signer answers. Straight to the signer: NDKEvent.sign() would turn hashtags
 * and mentions in the text into tags.
 */
export async function signAs(
  pubkey: string,
  signer: NDKSigner | undefined,
  template: EventTemplate
): Promise<NostrEvent> {
  if (!signer) throw new Error('not signed in');
  const unsigned = { ...template, pubkey };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sig = await Promise.race([
    // A copy: some signers write their own pubkey into what they're given.
    signer.sign({ ...unsigned, tags: unsigned.tags.map((t) => [...t]) }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('signing timed out')), SIGN_MS);
    })
  ]).finally(() => clearTimeout(timer));
  const event = { ...unsigned, id: getEventHash(unsigned), sig };
  if (!verifyEvent({ ...event })) throw new Error('signed by another account, or changed');
  return event;
}
