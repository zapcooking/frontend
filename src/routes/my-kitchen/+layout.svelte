<script lang="ts">
  /**
   * My Kitchen hub shell — persistent section nav above every hub
   * section. The Recipes page is the hub index; the [naddr] collection
   * detail escapes this layout via +page@.svelte (full-bleed view with
   * its own back affordance).
   */
  import SectionNav from '../../components/SectionNav.svelte';
  import KitchenSaveStatus from '../../components/KitchenSaveStatus.svelte';
  import BookOpenIcon from 'phosphor-svelte/lib/BookOpen';
  import ShoppingCartIcon from 'phosphor-svelte/lib/ShoppingCart';
  import CalendarBlankIcon from 'phosphor-svelte/lib/CalendarBlank';
  import BasketIcon from 'phosphor-svelte/lib/Basket';
  import LeafIcon from 'phosphor-svelte/lib/Leaf';
  import ClockCountdownIcon from 'phosphor-svelte/lib/ClockCountdown';
  import SlidersIcon from 'phosphor-svelte/lib/SlidersHorizontal';
  import HeartIcon from 'phosphor-svelte/lib/Heart';
  import { kitchenProfileFlag } from '$lib/stores/kitchenProfile';
  import { keepersFlag } from '$lib/stores/keepers';
  import { kitchenEditorOf, kitchenPagesFlag } from '$lib/stores/kitchenPages';
  import { browser } from '$app/environment';
  import { page } from '$app/stores';
  import { userPublickey } from '$lib/nostr';
  import { otherTabAccount } from '$lib/otherTabAccount';
  import { groceryStore } from '$lib/stores/groceryStore';
  import { pantryStore } from '$lib/stores/pantryStore';
  import { plannerStore } from '$lib/stores/plannerStore';
  import StorefrontIcon from 'phosphor-svelte/lib/Storefront';

  // Changes an earlier visit couldn't send are put back and sent from any section.
  $: if (browser && $userPublickey) {
    void plannerStore.putBackKept();
    void groceryStore.putBackKept();
    void pantryStore.putBackKept();
  }

  $: isStopped =
    $otherTabAccount !== '' &&
    /^\/my-kitchen\/(planner|grocery|pantry)(\/|$)/.test($page.url.pathname);

  const baseSections = [
    {
      href: '/my-kitchen',
      label: 'Recipes',
      icon: BookOpenIcon,
      // Exact match: child routes (grocery, planner, nourish, pantry) must not
      // false-highlight the index section.
      match: (p: string) => p === '/my-kitchen'
    },
    {
      href: '/my-kitchen/planner',
      label: 'Planner',
      icon: CalendarBlankIcon,
      match: (p: string) => p.startsWith('/my-kitchen/planner')
    },
    {
      href: '/my-kitchen/pantry',
      label: 'Pantry',
      icon: BasketIcon,
      match: (p: string) => p.startsWith('/my-kitchen/pantry')
    },
    {
      href: '/my-kitchen/grocery',
      label: 'Grocery',
      icon: ShoppingCartIcon,
      // startsWith so the /my-kitchen/grocery/[id] detail keeps the tab active
      match: (p: string) => p.startsWith('/my-kitchen/grocery')
    },
    {
      href: '/my-kitchen/nourish',
      label: 'Nourish',
      icon: LeafIcon,
      match: (p: string) => p.startsWith('/my-kitchen/nourish')
    },
    {
      href: '/my-kitchen/scheduled',
      label: 'Scheduled',
      icon: ClockCountdownIcon,
      match: (p: string) => p.startsWith('/my-kitchen/scheduled')
    }
  ];

  // Cooking preferences beta: only listed while PUBLIC_KITCHEN_PROFILE_ENABLED is on.
  const preferencesSection = {
    href: '/my-kitchen/preferences',
    label: 'Preferences',
    icon: SlidersIcon,
    match: (p: string) => p.startsWith('/my-kitchen/preferences')
  };
  // Only listed while PUBLIC_KEEPERS_ENABLED is on.
  const keepersSection = {
    href: '/my-kitchen/keepers',
    label: 'Keepers',
    icon: HeartIcon,
    match: (p: string) => p.startsWith('/my-kitchen/keepers')
  };
  // Only listed for accounts that can have a public page, while those are switched on.
  const myPageSection = {
    href: '/my-kitchen/page',
    label: 'My page',
    icon: StorefrontIcon,
    match: (p: string) => p === '/my-kitchen/page'
  };
  let pageAccount = '';
  $: void findPageAccount($kitchenPagesFlag ? $userPublickey : '');
  async function findPageAccount(pubkey: string) {
    pageAccount = '';
    if (!pubkey) return;
    const editor = await kitchenEditorOf(pubkey);
    if (editor?.allowed && pubkey === $userPublickey) pageAccount = pubkey;
  }
  $: sections = [
    ...baseSections,
    ...($keepersFlag ? [keepersSection] : []),
    ...($kitchenProfileFlag ? [preferencesSection] : []),
    ...(pageAccount ? [myPageSection] : [])
  ];
</script>

<div class="flex flex-col gap-4">
  <SectionNav items={sections} />
  <!-- Stopped, because another tab signed in as someone else: what's typed stays, and can't be saved. -->
  <div inert={isStopped ? true : undefined}>
    <slot />
  </div>
</div>
<KitchenSaveStatus />
