<script lang="ts">
  /**
   * A link from a friend. One button signs in or makes an account, follows the sender and
   * opens their profile. Following is public, so it only ever comes from that button.
   */
  import { onDestroy, onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { nip19 } from 'nostr-tools';
  import Avatar from '../../../components/Avatar.svelte';
  import Button from '../../../components/Button.svelte';
  import NameLabel from '../../../components/NameLabel.svelte';
  import { requireAuth } from '$lib/auth/requireAuth';
  import { hiddenListChanges, isBlockedPubkey } from '$lib/blockedAccounts';
  import { followErrorMessage, updateFollows } from '$lib/followUpdate';
  import { friendIn, pubkeyOfName } from '$lib/friendLink';
  import { ndk, userPublickey } from '$lib/nostr';
  import { formatNpub } from '$lib/profileSearchService';
  import { profileFor, type ProfileState } from '$lib/profileStore';

  let ready = false;
  onMount(() => (ready = true));

  let state: 'looking' | 'found' | 'nobody' | 'unsure' = 'looking';
  let sender = '';
  let relays: string[] | undefined;
  let error = '';

  $: if (ready) void look($page.params.who ?? '');
  let looks = 0;
  async function look(who: string) {
    const mine = ++looks;
    state = 'looking';
    sender = error = '';
    const friend = friendIn(who);
    let pubkey: string | null = null;
    try {
      if (friend) pubkey = 'name' in friend ? await pubkeyOfName(friend.name) : friend.pubkey;
    } catch {
      if (mine === looks) state = 'unsure';
      return;
    }
    if (mine !== looks) return;
    relays = friend && 'relays' in friend ? friend.relays : undefined;
    sender = pubkey ?? '';
    state = pubkey ? 'found' : 'nobody';
  }

  // Also when the list of hidden accounts arrives after this did.
  $: blocked = $hiddenListChanges >= 0 && isBlockedPubkey(sender);
  $: isMe = !!sender && sender === $userPublickey;
  // People try their own link before they send it.
  $: if (isMe) void goto('/with', { replaceState: true });

  $: profile = sender && !blocked ? profileFor(sender, relays) : null;
  $: label = labelOf(sender, profile ? $profile : null);
  function labelOf(
    pubkey: string,
    found: ProfileState | null | undefined
  ): { kind: 'skeleton' } | { kind: 'text'; text: string } {
    if (!found || found.status === 'loading') return { kind: 'skeleton' };
    const named = found.status === 'found' ? found.profile : null;
    const text = (named?.display_name || named?.name || '').trim();
    return { kind: 'text', text: text || formatNpub(pubkey) };
  }
  $: name = label.kind === 'text' ? label.text : 'them';

  // Read here, not from the shared list, which can still be another account's or an old one.
  let following = false;
  $: void checkFollowing($userPublickey, sender);
  async function checkFollowing(me: string, friend: string) {
    following = false;
    if (!me || !friend || me === friend) return;
    const list = await $ndk.fetchEvent({ kinds: [3], authors: [me] }).catch(() => null);
    if (me !== $userPublickey || friend !== sender) return;
    following = !!list?.tags.some((t) => t[0] === 'p' && t[1] === friend);
  }

  let here = true;
  onDestroy(() => (here = false));

  /** Whose follow is being saved. */
  let saving = '';
  async function follow(signup = false) {
    const friend = sender;
    if (saving === friend) return;
    error = '';
    if (!(await requireAuth({ kind: 'follow', reason: `Sign in to follow ${name}`, signup }))) return;
    const me = $userPublickey;
    // They left while signing in, or it's their own link: that one opens /with by itself.
    const stillHere = () => here && friend === sender && me === $userPublickey;
    if (!me || friend === me || !stillHere() || saving === friend) return;
    saving = friend;
    try {
      await updateFollows($ndk, me, { add: [friend] });
      if (stillHere()) await openProfile();
    } catch (e) {
      console.error('[FriendLink] Could not follow:', e);
      if (stillHere()) error = followErrorMessage(e);
    } finally {
      if (saving === friend) saving = '';
    }
  }
  $: busy = !!saving && saving === sender;
  const openProfile = () => goto(`/user/${nip19.npubEncode(sender)}`);

  const TITLE = "You're invited to Zap Cooking";
  const DESCRIPTION = 'Join free, share recipes and support cooks directly. No algorithms or ads.';
  const IMAGE = 'https://zap.cooking/friend-share.png';
</script>

<!-- The server puts the sender's name in these when it can (resolveFriendOgMeta). -->
<svelte:head>
  <title>{TITLE}</title>
  <meta name="description" content={DESCRIPTION} />
  <meta property="og:title" content={TITLE} />
  <meta property="og:description" content={DESCRIPTION} />
  <meta property="og:image" content={IMAGE} />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content={TITLE} />
  <meta name="twitter:description" content={DESCRIPTION} />
  <meta name="twitter:image" content={IMAGE} />
</svelte:head>

<!-- The site's own column, so it lines up with the footer. -->
<div class="w-full max-w-2xl">
  <div class="mx-auto flex w-full max-w-xs flex-col items-center pt-10 pb-10 text-center">
    {#if state === 'nobody' || blocked}
      <h1 class="text-xl font-bold" style="color: var(--color-text-primary);">This link doesn't work</h1>
      <Button class="mt-5 min-h-11 w-full" on:click={() => goto('/explore')}>Explore Zap Cooking</Button>
    {:else if state === 'unsure'}
      <h1 class="text-xl font-bold" style="color: var(--color-text-primary);">Couldn't open this link right now</h1>
      <Button class="mt-5 min-h-11 w-full" on:click={() => look($page.params.who ?? '')}>Try again</Button>
    {:else}
      <div class="h-24 w-24" aria-hidden="true">
        {#if sender}<Avatar pubkey={sender} size={96} interactive={false} alt="" />{/if}
      </div>
      <h1 class="mt-4 w-full truncate text-2xl font-bold" style="color: var(--color-text-primary);">
        <NameLabel {label} />
      </h1>
      <p style="color: var(--color-caption);">invited you to Zap Cooking</p>

      <!-- Kept in place until it's known who is here, so nothing jumps or changes. -->
      <div class="mt-6 w-full" class:invisible={!ready || state === 'looking' || isMe}>
        {#if following && !busy}
          <Button class="min-h-11 w-full" on:click={openProfile}>See their recipes</Button>
        {:else}
          {#if $userPublickey}
            <Button class="min-h-11 w-full" disabled={busy} on:click={() => follow()}>
              {busy ? 'Following…' : 'Follow'}
            </Button>
          {:else}
            <Button class="min-h-11 w-full" on:click={() => follow(true)}>Join free</Button>
            <Button variant="secondary" class="mt-3 min-h-11 w-full" on:click={() => follow()}>Sign in</Button>
          {/if}
          <p class="mt-3 truncate text-sm" style="color: var(--color-caption);">You'll follow {name}.</p>
        {/if}
        {#if error}<p class="mt-3 text-sm text-danger" role="alert">{error}</p>{/if}
      </div>
    {/if}
  </div>
</div>
