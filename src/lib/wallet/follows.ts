import type NDK from '@nostr-dev-kit/ndk';
import { loadFollowing } from '$lib/freshFeed/social';

let of = '';
let asked: Promise<Set<string>> | null = null;

/** Who they follow, read once however many payments ask. Throws when it can't be read. */
export function followsOf(ndk: NDK, pubkey: string): Promise<Set<string>> {
  if (of !== pubkey || !asked) {
    of = pubkey;
    const mine = (asked = loadFollowing(ndk, pubkey));
    mine.catch(() => {
      if (asked === mine) asked = null;
    });
  }
  return asked;
}
