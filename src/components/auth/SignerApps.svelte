<script lang="ts">
  import alby from '$lib/assets/signers/alby.webp';
  import amber from '$lib/assets/signers/amber.webp';
  import amethyst from '$lib/assets/signers/amethyst.webp';
  import coaster from '$lib/assets/signers/coaster.webp';
  import primal from '$lib/assets/signers/primal.webp';
  import sidecar from '$lib/assets/signers/sidecar.webp';

  import { createEventDispatcher } from 'svelte';

  /** On a phone or tablet, an app that can sign in there does so when it's pressed
   *  (`pair`). Primal opens every primal.net link itself, so a link to its download
   *  page would show that page to someone who has it. */
  export let touch = false;
  export let android = false;
  const dispatch = createEventDispatcher<{ pair: void }>();
  $: signsIn = (name: string) => touch && (name === 'Primal' || (name === 'Amber' && android));

  /** Apps that hold a Nostr key. Amethyst opens this site in its own browser. */
  const APPS = [
    { name: 'Sidecar', where: 'Computer', icon: sidecar, url: 'https://sidecar.top' },
    { name: 'Coaster', where: 'Computer', icon: coaster, url: 'https://sidecar.top/coaster' },
    { name: 'Alby', where: 'Computer', icon: alby, url: 'https://getalby.com/alby-extension' },
    { name: 'Primal', where: 'Any phone', icon: primal, url: 'https://primal.net/downloads' },
    {
      name: 'Amber',
      where: 'Android',
      icon: amber,
      url: 'https://zapstore.dev/apps/com.greenart7c3.nostrsigner'
    },
    { name: 'Amethyst', where: 'App browser', icon: amethyst, url: 'https://amethyst.social' }
  ];
</script>

<section class="signers" aria-labelledby="signers-title">
  <h2 id="signers-title">Need a signer?</h2>
  <ul>
    {#each APPS as app (app.name)}
      <li>
        {#if signsIn(app.name)}
          <button type="button" aria-label="Sign in with {app.name}" on:click={() => dispatch('pair')}>
            <img src={app.icon} alt="" width="40" height="40" />
            <strong>{app.name}</strong>
            <small>Sign in</small>
          </button>
        {:else}
          <a href={app.url} target="_blank" rel="noopener noreferrer">
            <img src={app.icon} alt="" width="40" height="40" />
            <strong>{app.name}</strong>
            <small>{app.where}</small>
          </a>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
  .signers {
    margin-top: 1.25rem;
  }
  h2 {
    margin: 0 0 0.75rem;
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--color-text-primary);
  }
  ul {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 0.75rem 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  a,
  button {
    display: flex;
    flex-direction: column;
    align-items: center;
    border-radius: 12px;
    line-height: 1.35;
    white-space: nowrap;
    text-decoration: none;
    color: var(--color-text-primary);
  }
  button {
    width: 100%;
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    line-height: 1.35;
    cursor: pointer;
  }
  img {
    margin-bottom: 0.375rem;
    border-radius: 9px;
    box-shadow: 0 0 0 1px var(--color-input-border);
    transition: transform 150ms ease;
  }
  a:hover img,
  button:hover img {
    transform: translateY(-2px);
  }
  a:focus-visible,
  button:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 4px;
  }
  strong {
    font-size: 0.8125rem;
    font-weight: 600;
  }
  small {
    font-size: 0.75rem;
    color: var(--color-caption);
  }
  @media (prefers-reduced-motion: reduce) {
    img {
      transition: none;
    }
  }
</style>
