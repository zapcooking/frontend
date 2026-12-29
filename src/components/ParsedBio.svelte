<script lang="ts">
  import { ndk } from '$lib/nostr';
  import { nip19 } from 'nostr-tools';
  import { onMount } from 'svelte';
  import { browser } from '$app/environment';
  import { isOnBlog } from '$lib/kitchenPage/links';
  import NofferButton from './clink/NofferButton.svelte';

  export let text: string = '';
  export let class_: string = '';
  /**
   * Show links in their short form from the first paint, on the server too, so the text
   * doesn't change length when the page's code loads.
   */
  export let early = false;
  /**
   * A blog that's connected to this person's account. Links to it say the visit came from
   * zap.cooking, and nothing else. Every other link says nothing.
   */
  export let blog: string | null | undefined = null;

  interface BioSegment {
    type: 'text' | 'url' | 'nostr' | 'noffer';
    content: string;
    href?: string;
    pubkey?: string;
    displayName?: string;
  }

  let segments: BioSegment[] = [];
  let loading = true;

  // Regex patterns
  const URL_REGEX = /(https?:\/\/[^\s<>"\)]+)/g;
  const NOSTR_REGEX = /(nostr:n(?:pub|profile)1[023456789acdefghjklmnpqrstuvwxyz]+)/g;
  // CLINK noffer — both `nostr:noffer1…` and bare `noffer1…`. Word boundary
  // before the bare form so we don't match in the middle of an identifier.
  const NOFFER_REGEX =
    /((?:nostr:)?noffer1[023456789acdefghjklmnpqrstuvwxyz]{6,})/g;

  function parseText(input: string): BioSegment[] {
    const result: BioSegment[] = [];

    // Combined regex to match URLs, nostr profile links, and CLINK noffers.
    // Order matters: noffer goes first so a bare `noffer1…` token isn't
    // accidentally swallowed by the URL pattern (it wouldn't be, since
    // bech32 has no `://`, but precedence keeps intent clear).
    //
    // IMPORTANT: do NOT wrap each `.source` in extra parens here — the
    // base regexes already each contain one capturing group, and wrapping
    // them doubles the groups (outer + inner) which shifts the indices.
    // The code below expects match[1]=noffer, [2]=url, [3]=nostr — that
    // only holds when each alternative contributes exactly one group.
    const combinedRegex = new RegExp(
      `${NOFFER_REGEX.source}|${URL_REGEX.source}|${NOSTR_REGEX.source}`,
      'g'
    );

    let lastIndex = 0;
    let match;

    while ((match = combinedRegex.exec(input)) !== null) {
      // Add text before the match
      if (match.index > lastIndex) {
        result.push({
          type: 'text',
          content: input.slice(lastIndex, match.index)
        });
      }

      if (match[1]) {
        // Noffer match
        result.push({
          type: 'noffer',
          content: match[1]
        });
      } else if (match[2]) {
        // URL match
        result.push({
          type: 'url',
          content: match[2],
          href: match[2]
        });
      } else if (match[3]) {
        // Nostr match
        result.push({
          type: 'nostr',
          content: match[3]
        });
      }

      lastIndex = match.index + match[0].length;
    }

    // Add remaining text
    if (lastIndex < input.length) {
      result.push({
        type: 'text',
        content: input.slice(lastIndex)
      });
    }

    return result;
  }

  function decodeNostrLink(nostrString: string): { pubkey: string; npub: string } | null {
    try {
      const decoded = nip19.decode(nostrString.replace('nostr:', ''));
      if (decoded.type === 'nprofile') {
        return {
          pubkey: decoded.data.pubkey,
          npub: nip19.npubEncode(decoded.data.pubkey)
        };
      } else if (decoded.type === 'npub') {
        return {
          pubkey: decoded.data as string,
          npub: nostrString.replace('nostr:', '')
        };
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  function truncateNpub(npub: string): string {
    if (npub.length <= 16) return npub;
    return `${npub.slice(0, 10)}...${npub.slice(-6)}`;
  }

  async function resolveNostrSegments(segs: BioSegment[]): Promise<BioSegment[]> {
    const resolved = [...segs];

    for (let i = 0; i < resolved.length; i++) {
      const seg = resolved[i];
      if (seg.type === 'nostr') {
        const decoded = decodeNostrLink(seg.content);
        if (decoded) {
          seg.pubkey = decoded.pubkey;
          seg.href = `/user/${decoded.npub}`;

          // Try to fetch profile for display name
          try {
            const user = $ndk.getUser({ pubkey: decoded.pubkey });
            await user.fetchProfile();

            if (user.profile?.nip05) {
              // Use NIP-05 identifier (without domain if it's _@)
              const nip05 = user.profile.nip05;
              seg.displayName = nip05.startsWith('_@') ? nip05.slice(2) : nip05;
            } else if (user.profile?.displayName || user.profile?.name) {
              seg.displayName = user.profile.displayName || user.profile.name;
            } else {
              seg.displayName = truncateNpub(decoded.npub);
            }
          } catch (e) {
            seg.displayName = truncateNpub(decoded.npub);
          }
        }
      }
    }

    return resolved;
  }

  /** The short form, before any names have been looked up. */
  function shortForm(input: string): BioSegment[] {
    return parseText(input).map((seg) => {
      const decoded = seg.type === 'nostr' ? decodeNostrLink(seg.content) : null;
      return decoded
        ? { ...seg, href: `/user/${decoded.npub}`, displayName: truncateNpub(decoded.npub) }
        : seg;
    });
  }

  function showEarly(input: string) {
    const mine = shortForm(input);
    segments = mine;
    loading = false;
    if (browser && mine.some((s) => s.type === 'nostr'))
      void resolveNostrSegments(mine.map((s) => ({ ...s }))).then((resolved) => {
        // Another bio can have taken its place meanwhile.
        if (segments === mine) segments = resolved;
      });
  }

  onMount(async () => {
    if (early) return;
    if (!text) {
      loading = false;
      return;
    }

    // Parse text into segments
    const parsed = parseText(text);

    // Resolve nostr links
    segments = await resolveNostrSegments(parsed);
    loading = false;
  });

  // Re-parse when text changes
  $: if (early) showEarly(text);
  else if (text) {
    loading = true;
    const parsed = parseText(text);
    resolveNostrSegments(parsed).then(resolved => {
      segments = resolved;
      loading = false;
    });
  }
</script>

<span class={class_} style="white-space: pre-wrap;">
  {#if loading}
    <span class="opacity-50">{text}</span>
  {:else}
    {#each segments as segment}
      {#if segment.type === 'text'}
        {segment.content}
      {:else if segment.type === 'url'}
        <a
          href={segment.href}
          target="_blank"
          rel={isOnBlog(segment.href ?? '', blog) ? 'noopener' : 'noopener noreferrer'}
          referrerpolicy={isOnBlog(segment.href ?? '', blog) ? 'strict-origin' : undefined}
          class="text-primary hover:underline"
        >{segment.content.replace(/^https?:\/\//, '').replace(/\/$/, '')}</a>
      {:else if segment.type === 'nostr'}
        <a
          href={segment.href}
          class="text-primary hover:underline"
        >@{segment.displayName || segment.content}</a>
      {:else if segment.type === 'noffer'}
        <NofferButton noffer={segment.content} />
      {/if}
    {/each}
  {/if}
</span>
