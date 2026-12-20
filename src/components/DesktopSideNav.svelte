<script lang="ts">
  import { page } from '$app/stores';
  import { theme } from '$lib/themeStore';
  import { userPublickey } from '$lib/nostr';
  import { openUserSidePanel } from '$lib/stores/userSidePanel';
  import CustomAvatar from './CustomAvatar.svelte';
  import { lockedVaultPubkey } from '$lib/auth/lockedVault';
  import { navBalanceVisible } from '$lib/wallet';
  import SidebarWallet from './SidebarWallet.svelte';
  import TagsSearchAutocomplete from './TagsSearchAutocomplete.svelte';
  import HeaderActions from './HeaderActions.svelte';
  import IdentityControl from './IdentityControl.svelte';
  import TierBadge from './TierBadge.svelte';
  import ContinueAsChip from './ContinueAsChip.svelte';
  import DeviceMobileIcon from 'phosphor-svelte/lib/DeviceMobile';
  import { openSearch, openTag } from '$lib/searchNav';
  import { slide } from 'svelte/transition';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import CalculatorIcon from 'phosphor-svelte/lib/Calculator';
  import EggTimerIcon from './icons/EggTimerIcon.svelte';
  import BasketIcon from 'phosphor-svelte/lib/Basket';
  import { cookingToolsStore } from '$lib/stores/cookingToolsWidget';

  import ForkKnifeIcon from 'phosphor-svelte/lib/ForkKnife';
  import ChartBarHorizontalIcon from 'phosphor-svelte/lib/ChartBarHorizontal';
  import FlameIcon from 'phosphor-svelte/lib/Flame';
  import EnvelopeSimpleIcon from 'phosphor-svelte/lib/EnvelopeSimple';

  import NewspaperIcon from 'phosphor-svelte/lib/Newspaper';
  import FilmStripIcon from 'phosphor-svelte/lib/FilmStrip';
  import BroadcastIcon from 'phosphor-svelte/lib/Broadcast';
  import CookbookIcon from 'phosphor-svelte/lib/BookOpen';
  import CrownSimpleIcon from 'phosphor-svelte/lib/CrownSimple';
  import HandshakeIcon from 'phosphor-svelte/lib/Handshake';
  import StorefrontIcon from 'phosphor-svelte/lib/Storefront';
  import LeafIcon from 'phosphor-svelte/lib/Leaf';
  import ClockCounterClockwiseIcon from 'phosphor-svelte/lib/ClockCounterClockwise';
  import { totalUnreadCount } from '$lib/stores/messages';
  import { loginOverlayOpen, openSignup } from '$lib/stores/loginOverlay';

  $: pathname = $page.url.pathname;
  $: resolvedTheme = $theme === 'system' ? theme.getResolvedTheme() : $theme;
  $: isDarkMode = resolvedTheme === 'dark';

  type NavItem = {
    href: string;
    label: string;
    icon: any;
    match?: (path: string) => boolean;
    badge?: 'members' | 'messagesDot';
    external?: boolean;
  };


  const primary: NavItem[] = [
    {
      href: '/feed',
      label: 'Feed',
      icon: FlameIcon,
      match: (p) => p === '/' || p.startsWith('/feed')
    },
    {
      href: '/recipes',
      label: 'Recipes',
      icon: ForkKnifeIcon,
      // Match /recent too so the nav stays highlighted while the legacy
      // URL redirects through to /recipes — avoids a flash of unhighlighted
      // tab during the 301 round-trip on cold links.
      match: (p) => p.startsWith('/recipes') || p.startsWith('/recent')
    },
    {
      href: '/reads',
      label: 'Reads',
      icon: NewspaperIcon,
      match: (p) => p.startsWith('/reads') || p.startsWith('/r/')
    },
    {
      href: '/live',
      label: 'Live',
      icon: BroadcastIcon,
      match: (p) => p.startsWith('/live')
    },
    {
      href: '/bites',
      label: 'Bites',
      icon: FilmStripIcon,
      match: (p) => p === '/bites'
    },
  ];

  // The community surfaces: social and interactive, not cooking. Grouped
  // (collapsed by default) to keep the primary list scannable.
  const community: NavItem[] = [
    {
      href: '/messages',
      label: 'Messages',
      icon: EnvelopeSimpleIcon,
      match: (p) => p.startsWith('/messages'),
      badge: 'messagesDot'
    },
    {
      href: '/market',
      label: 'Market',
      icon: StorefrontIcon,
      match: (p) => p.startsWith('/market') || p.startsWith('/my-store')
    },
    {
      href: '/polls',
      label: 'Polls',
      icon: ChartBarHorizontalIcon,
      match: (p) => p.startsWith('/polls')
    },
    {
      href: '/memories',
      label: 'Memories',
      icon: ClockCounterClockwiseIcon,
      match: (p) => p.startsWith('/memories')
    }
  ];

  const kitchen: NavItem[] = [
    {
      href: '/my-kitchen',
      label: 'My Kitchen',
      icon: CookbookIcon,
      match: (p) => p.startsWith('/my-kitchen')
    },
    {
      href: '/nourish',
      label: 'Nourish',
      icon: LeafIcon,
      match: (p) => p.startsWith('/nourish')
    },
    {
      href: '/membership',
      label: 'Membership',
      icon: CrownSimpleIcon,
      match: (p) => p.startsWith('/membership')
    },
    {
      href: '/sponsors',
      label: 'Sponsors',
      icon: HandshakeIcon,
      match: (p) => p.startsWith('/sponsors')
    },
    {
      href: '/pantry',
      label: 'The Pantry Relay',
      icon: BasketIcon,
      match: (p) => p.startsWith('/pantry')
    },
  ];

  // My Kitchen collapses to save vertical space; defaults open when the
  // user is already on one of its pages (so the active link isn't
  // hidden). The sidebar isn't remounted on navigation, so a one-time
  // init would leave the group collapsed when a link lands on a kitchen
  // route from elsewhere: reactively expand on match, leave the choice
  // untouched everywhere else. ($page directly: the `pathname` reactive
  // hasn't run at init time.)
  let kitchenExpanded = kitchen.some((item) =>
    item.match ? item.match($page.url.pathname) : $page.url.pathname === item.href
  );

  let communityExpanded = community.some((item) =>
    item.match ? item.match($page.url.pathname) : $page.url.pathname === item.href
  );

  // Auto-expand only (never auto-collapse): arriving on a kitchen route
  // while the group is closed reveals the active link; browsing away
  // preserves whatever open/closed state the user last chose.
  // Auto-expand only on ARRIVAL at a route of the group, never on the
  // expansion state itself: the reactive re-runs when `communityExpanded`
  // changes, and without the route-change guard a collapse click on the
  // section's own page would be undone instantly.
  let lastAutoExpandPath = '';
  let wasInKitchen = false;
  let wasInCommunity = false;
  $: {
    const path = $page.url.pathname;
    if (path !== lastAutoExpandPath) {
      lastAutoExpandPath = path;
      const inKitchen = kitchen.some((item) =>
        item.match ? item.match(path) : path === item.href
      );
      const inCommunity = community.some((item) =>
        item.match ? item.match(path) : path === item.href
      );
      // Expand only when ARRIVING in the group from outside it: navigating
      // between a group's own sub-routes must not resurrect a group the
      // user collapsed.
      if (inKitchen && !wasInKitchen && !kitchenExpanded) {
        kitchenExpanded = true;
      }
      if (inCommunity && !wasInCommunity && !communityExpanded) {
        communityExpanded = true;
      }
      wasInKitchen = inKitchen;
      wasInCommunity = inCommunity;
    }
  }

  function linkClasses(active: boolean) {
    return [
      'group',
      'w-full',
      'flex',
      'items-center',
      'gap-3',
      'px-3',
      'py-1.5',
      'rounded-xl',
      'transition-colors',
      'cursor-pointer',
      active ? 'nav-active border-l-2 border-primary' : 'nav-hover'
    ].join(' ');
  }

</script>

<!-- Stays visible (dimmed and blurred like the rest of the page)
     under the user side panel's backdrop — it must NOT fade itself
     out when the panel opens, or the backdrop completely obscures the
     menu and logo (issue #426). -->
<aside class="hidden lg:block lg:w-56 xl:w-80 fixed top-0 left-0 h-screen z-10">
  <div
    class="mood-canvas h-full overflow-y-auto scrollbar-hide p-3"
    style="background-color: var(--color-bg-primary);"
  >
    <!-- Logo on the header's center line: the button is exactly the
         header row's height (51px, same var the header centers its
         search bar and icons in) so logo, search and icons share one
         optical axis. -->
    <a
      href="/explore"
      class="flex h-[var(--header-row-h)] items-center pl-2 cursor-pointer transition-transform duration-150 active:scale-95 active:opacity-80"
    >
      <img src="/zapcooking-text-light.svg" class="logo-light w-40 dark:hidden" alt="Zap Cooking" />
      <img
        src="/zapcooking-text-dark.svg"
        class="logo-dark w-40 hidden dark:block"
        alt="Zap Cooking"
      />
    </a>
    <!-- ≥xl: the header strip is gone — search, then a user bar
         (identity left, utilities right), then the nav. -->
    <div class="hidden xl:flex flex-col gap-2 mt-1">
      <TagsSearchAutocomplete
        placeholderString={'Search recipes, tags, or users...'}
        action={openTag}
        onSubmitQuery={openSearch}
      />
      <div class="flex items-center justify-between gap-1 h-12 px-1.5 rounded-xl transition-colors hover:bg-accent-gray cursor-default">
        {#if $userPublickey !== '' && !$lockedVaultPubkey}
          <div class="flex items-center gap-1.5 h-full">
            <button
              type="button"
              class="flex items-center h-full px-0.5 rounded-full cursor-pointer hover:bg-accent-gray transition-colors"
              on:click={() => openUserSidePanel('left')}
              aria-label="Open user menu"
            >
              <CustomAvatar pubkey={$userPublickey} size={34} />
            </button>
            <TierBadge />
          </div>
        {:else if $lockedVaultPubkey}
          <ContinueAsChip pubkey={$lockedVaultPubkey} />
        {:else}
          <IdentityControl />
        {/if}
        <HeaderActions panelAlign="left" />
      </div>
    </div>
    <nav class="flex flex-col gap-3 mt-3">
      <div>
        <!-- The Home group runs unlabeled; this spacer holds the height
             the removed heading occupied so the items (and the dotted
             separator aligned to the Feed row) don't shift. -->
        <div class="h-[25px]" aria-hidden="true"></div>
        <ul class="flex flex-col gap-1">
          {#each primary as item (item.href)}
            {@const active = item.match ? item.match(pathname) : pathname === item.href}
            <li>
              <a
                href={item.href}
                class={linkClasses(active)}
                style="color: var(--color-text-primary);"
                aria-current={active ? 'page' : undefined}
                target={item.external ? '_blank' : undefined}
                rel={item.external ? 'noopener noreferrer' : undefined}
              >
                <span class="relative flex items-center justify-center w-9 h-9 rounded-xl">
                  <svelte:component
                    this={item.icon}
                    size={20}
                    weight={item.href === '/messages' && $totalUnreadCount > 0
                      ? 'fill'
                      : 'regular'}
                  />
                  {#if item.badge === 'messagesDot' && $totalUnreadCount > 0}
                    <span
                      class="absolute top-1.5 right-1.5 w-2.5 h-2.5 rounded-full bg-red-500 border-2"
                      style="border-color: var(--color-bg-primary);"
                      aria-hidden="true"
                    ></span>
                  {/if}
                </span>
                <span class="font-medium">{item.label}</span>
                {#if item.badge === 'members'}
                  <span class="ml-auto">
                    <span
                      class="text-xs px-2 py-0.5 rounded-full bg-primary/10 text-primary font-medium"
                      >Members</span
                    >
                  </span>
                {/if}
              </a>
            </li>
          {/each}
        </ul>
      </div>

      <!-- Wallet lives in its own section (not a nav link): a balance
           card, like the mobile app's wallet surface. Tapping it opens
           the wallet modal. Sits ABOVE the My Kitchen group so opening
           that group doesn't shift the card, and carries no heading —
           the widget is self-evident. Hidden for logged-out (and locked) users and
           when the wallet widget is switched off in settings. -->
      {#if $userPublickey && !$lockedVaultPubkey && $navBalanceVisible}
        <div class="mt-1">
          <SidebarWallet />
        </div>
      {:else if !$userPublickey && !$lockedVaultPubkey}
        <!-- Signed out: the wallet's slot is prime sidebar real estate —
             put the auth pair there instead of leaving a hole. Same two
             buttons and treatments as the header: Sign in stays a quiet
             ghost, Join free carries the darker auth gradient. -->
        <div class="mt-1">
          <div class="nav-auth-pair" role="group" aria-label="Sign in or create an account">
            <button
              type="button"
              class="nav-auth-signin"
              on:click={() => loginOverlayOpen.set(true)}>Sign in</button
            >
            <button type="button" class="nav-auth-join" on:click={openSignup}>Join free</button>
          </div>
        </div>
      {/if}
      {#if !$userPublickey}
        <!-- Get the app lives in the user panel for signed-in viewers, but
             signed-out visitors have no panel — keep the download reachable
             in the sidebar's wallet slot region. -->
        <div class="mt-1">
          <a
            href="/downloads"
            class="nav-auth-download"
            style="color: var(--color-text-primary);"
          >
            <span class="relative flex items-center justify-center w-9 h-9 rounded-xl">
              <DeviceMobileIcon size={20} />
            </span>
            <span class="font-medium">Get the app</span>
          </a>
        </div>
      {/if}

      <!-- Community group: collapsed by default to keep the primary
           list scannable; auto-expands on any of its routes. The
           header carries the unread dot while collapsed so a closed
           group can't hide new messages. -->
      <div class="mt-1">
        <button
          type="button"
          class="w-full flex items-center justify-between px-3 pb-2 font-semibold uppercase tracking-wider cursor-pointer transition-colors hover:opacity-80"
          style="color: var(--color-caption); font-size: 12px;"
          on:click={() => (communityExpanded = !communityExpanded)}
          aria-expanded={communityExpanded}
          aria-controls="community-nav-desktop"
        >
          <span class="flex items-center gap-2">
            Community
            {#if !communityExpanded && $totalUnreadCount > 0}
              <span
                class="w-2 h-2 rounded-full bg-red-500"
                aria-label="Unread messages"
              ></span>
            {/if}
          </span>
          <CaretDownIcon
            size={12}
            weight="bold"
            class="transition-transform duration-200 {communityExpanded ? 'rotate-180' : ''}"
          />
        </button>
        {#if communityExpanded}
          <ul id="community-nav-desktop" class="flex flex-col gap-1" transition:slide={{ duration: 200 }}>
            {#each community as item (item.href)}
              {@const active = item.match ? item.match(pathname) : pathname === item.href}
              <li>
                <a
                  href={item.href}
                  class={linkClasses(active)}
                  style="color: var(--color-text-primary);"
                  aria-current={active ? 'page' : undefined}
                  target={item.external ? '_blank' : undefined}
                  rel={item.external ? 'noopener noreferrer' : undefined}
                >
                  <span class="relative flex items-center justify-center w-9 h-9 rounded-xl">
                    <svelte:component
                      this={item.icon}
                      size={20}
                      weight={item.href === '/messages' && $totalUnreadCount > 0
                        ? 'fill'
                        : 'regular'}
                    />
                    {#if item.badge === 'messagesDot' && $totalUnreadCount > 0}
                      <span
                        class="absolute top-1.5 right-1.5 w-2.5 h-2.5 rounded-full bg-red-500 border-2"
                        style="border-color: var(--color-bg-primary);"
                        aria-hidden="true"
                      ></span>
                    {/if}
                  </span>
                  <span class="font-medium">{item.label}</span>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      <div class="mt-1">
        <!-- Expandable group header (defaults closed — see kitchenExpanded) -->
        <button
          type="button"
          class="w-full flex items-center justify-between px-3 pb-2 font-semibold uppercase tracking-wider cursor-pointer transition-colors hover:opacity-80"
          style="color: var(--color-caption); font-size: 12px;"
          on:click={() => (kitchenExpanded = !kitchenExpanded)}
          aria-expanded={kitchenExpanded}
          aria-controls="kitchen-nav-desktop"
        >
          My Kitchen
          <CaretDownIcon
            size={12}
            weight="bold"
            class="transition-transform duration-200 {kitchenExpanded ? 'rotate-180' : ''}"
          />
        </button>
        {#if kitchenExpanded}
          <ul id="kitchen-nav-desktop" class="flex flex-col gap-1" transition:slide={{ duration: 200 }}>
            {#each kitchen as item (item.href)}
            {@const active = item.match ? item.match(pathname) : pathname === item.href}
            <li>
              <a
                href={item.href}
                class={linkClasses(active)}
                style="color: var(--color-text-primary);"
                aria-current={active ? 'page' : undefined}
              >
                <span class="relative flex items-center justify-center w-9 h-9 rounded-xl">
                  <svelte:component this={item.icon} size={20} />
                </span>
                <span class="font-medium">{item.label}</span>
                {#if item.badge === 'members'}
                  <span class="ml-auto">
                    <span class="text-xs px-2 py-0.5 rounded-full bg-primary/10 text-primary font-medium">Members</span>
                  </span>
                {/if}
              </a>
            </li>
          {/each}

          <!-- Gadgets — a tool launcher, not a destination: one click
               opens the cooking-tools widget (same as the header's
               egg timer), so no nested expander needed. -->
          <li>
            <button
              type="button"
              class="w-full flex items-center gap-3 px-3 py-1.5 rounded-xl transition-colors cursor-pointer nav-hover"
              style="color: var(--color-text-primary);"
              on:click={() => cookingToolsStore.toggle()}
            >
              <span class="relative flex items-center justify-center w-9 h-9 rounded-xl">
                <EggTimerIcon size={20} />
              </span>
              <span class="font-medium">Gadgets</span>
            </button>
          </li>
          </ul>
        {/if}
      </div>
    </nav>
  </div>
</aside>

<style>
  /* The sidebar's signed-out auth pair mirrors the header's buttons: same
     labels, same treatments — Sign in stays a quiet background-colored
     ghost, Join free carries the darker auth gradient — so the two
     surfaces never disagree about which action is which. */
  .nav-auth-pair {
    display: flex;
    gap: 0.375rem;
  }
  .nav-auth-signin,
  .nav-auth-join {
    flex: 1 1 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.625rem 0.5rem;
    border-radius: 999px;
    font-size: 0.875rem;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
    transition:
      filter 140ms ease,
      background-color 140ms ease,
      border-color 140ms ease;
  }
  .nav-auth-signin {
    color: var(--color-text-primary);
    border: 1px solid var(--color-input-border);
    background: none;
  }
  .nav-auth-signin:hover {
    border-color: var(--color-accent-gray);
    background-color: var(--color-input-bg);
  }
  .nav-auth-join {
    color: var(--color-auth-on-action);
    border: 1px solid transparent;
    background: linear-gradient(
      135deg,
      var(--color-auth-action) 0%,
      var(--color-auth-action-hover) 100%
    );
  }
  .nav-auth-join:hover {
    filter: brightness(1.06);
  }
  .nav-auth-signin:focus-visible,
  .nav-auth-join:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: -2px;
  }
  .nav-auth-download {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.375rem 0.75rem;
    border-radius: 0.75rem;
    transition: background-color 140ms ease;
    cursor: pointer;
  }
  .nav-auth-download:hover {
    background-color: var(--color-input-bg);
  }
  .nav-auth-download:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: -2px;
  }
</style>
