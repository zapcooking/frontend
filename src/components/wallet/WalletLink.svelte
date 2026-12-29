<script lang="ts">
  /**
   * A link sent with a payment, as a card: what the page is, and where. Until that is
   * known, or if it never is, the card shows the address, at the same height.
   */
  import { linkCard, type LinkCard } from '$lib/wallet/linkCard';
  import LinkIcon from 'phosphor-svelte/lib/Link';

  export let link: { url: string; host: string; label: string };
  /** The page's picture comes from its own server, so only for someone they follow. */
  export let picture = false;

  let card: LinkCard | null = null;
  let looking = true;
  let broken = false;

  async function look() {
    card = await linkCard(link.url);
    looking = false;
  }

  /** Only once it is on screen: the list can be long. */
  function seen(node: HTMLElement) {
    if (typeof IntersectionObserver === 'undefined') {
      void look();
      return {};
    }
    const watch = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        watch.disconnect();
        void look();
      },
      { rootMargin: '200px' }
    );
    watch.observe(node);
    return { destroy: () => watch.disconnect() };
  }

  $: host = link.host.replace(/^www\./, '');
</script>

<button type="button" class="card" title={link.url} use:seen on:click>
  <span class="image" class:looking>
    {#if card?.image && picture && !broken}
      <img
        src={card.image}
        alt=""
        loading="lazy"
        decoding="async"
        referrerpolicy="no-referrer"
        on:error={() => (broken = true)}
      />
    {:else}
      <LinkIcon size={20} />
    {/if}
  </span>
  <span class="words">
    <span class="title">{card ? card.title : link.label}</span>
    <span class="about">{host}{#if card?.about}<span class="more">{' · '}{card.about}</span>{/if}</span>
  </span>
</button>

<style>
  /* Above the button that covers the whole row. */
  .card {
    position: relative;
    z-index: 1;
    display: flex;
    width: 100%;
    max-width: 28rem;
    height: 4rem;
    margin-block: 0.25rem;
    overflow: hidden;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
    text-align: start;
    cursor: pointer;
  }
  .card:hover {
    background-color: color-mix(in srgb, var(--color-text-primary) 6%, transparent);
  }
  .card:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  .image {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 4rem;
    color: var(--color-caption);
    background: var(--color-input-bg);
  }
  .image img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .looking {
    animation: pulse 1.6s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.5;
    }
  }
  .words {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 0.125rem;
    padding: 0 0.75rem;
  }
  .title,
  .about {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .title {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .about {
    font-size: 0.75rem;
    color: var(--color-caption);
  }
  /* No room for what it's about, so a long title gets a second line instead. */
  @media (max-width: 639px) {
    .more {
      display: none;
    }
    .title {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      line-clamp: 2;
      line-height: 1.25;
      white-space: normal;
      overflow-wrap: anywhere;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .looking {
      animation: none;
    }
  }
</style>
