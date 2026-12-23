import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { nip19 } from 'nostr-tools';
import { sourceUrl } from './anonImport';

/**
 * Another recipe this cook published from the same link, for a new import. A recipe that's
 * already published can always be edited, so it has none. Historical recipes without r tags
 * cannot be matched.
 */
export function findSourceDuplicate(
  ndk: NDK,
  pubkey: string,
  raw: string,
  /** The address being published at. New recipes have one too, before they're published. */
  ownIdentifier?: string,
  timeoutMs = 2500
): Promise<string | null> {
  const url = sourceUrl(raw);
  if (!url || !pubkey) return Promise.resolve(null);
  return new Promise((resolve) => {
    let subscription: ReturnType<NDK['subscribe']> | undefined;
    let done = false;
    let duplicate: string | null = null;
    const finish = (href: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      subscription?.stop();
      resolve(href);
    };
    const timer = setTimeout(() => finish(duplicate), timeoutMs);
    try {
      subscription = ndk.subscribe(
        [
          { kinds: [30023], authors: [pubkey], '#r': [url], limit: 10 },
          // It may have been published before recipes kept their link, so not by link.
          ...(ownIdentifier
            ? [{ kinds: [30023 as number], authors: [pubkey], '#d': [ownIdentifier] }]
            : [])
        ],
        { closeOnEose: true }
      );
      subscription.on('event', (event: NDKEvent) => {
        const identifier = event.tags.find((t) => t[0] === 'd')?.[1];
        if (event.pubkey !== pubkey || event.kind !== 30023 || !identifier) return;
        if (identifier === ownIdentifier) return finish(null);
        if (duplicate || !event.tags.some((t) => t[0] === 'r' && sourceUrl(t[1] || '') === url))
          return;
        try {
          duplicate = `/recipe/${nip19.naddrEncode({ kind: 30023, pubkey, identifier })}`;
          // Otherwise the recipe being edited may still come.
          if (!ownIdentifier) finish(duplicate);
        } catch {
          /* Ignore malformed relay records. */
        }
      });
      subscription.on('eose', () => finish(duplicate));
    } catch {
      finish(null);
    }
  });
}
