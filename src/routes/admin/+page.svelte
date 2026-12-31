<script lang="ts">
  /**
   * /admin — index hub linking the admin sub-pages.
   *
   * Lightweight directory page; each sub-route owns its own auth gate
   * (NIP-98 on write endpoints, header check on read endpoints) so
   * this page is intentionally just a list of links — visiting
   * unauthenticated still renders, but the linked endpoints reject.
   */
  import { isAdmin } from '$lib/adminAuth';
  import { userPublickey } from '$lib/nostr';

  $: authed = isAdmin($userPublickey);
</script>

<svelte:head>
  <title>Admin — Zap Cooking</title>
</svelte:head>

<div class="page">
  <h1>Admin</h1>

  {#if !authed}
    <div class="unauthorized">
      <p>Sign in with the admin account to use these tools.</p>
    </div>
  {:else}
    <ul class="links">
      <li>
        <a href="/admin/deletion-requests">
          <span class="title">Deletion requests</span>
          <span class="desc">Account deletions due within 30 days; flags the ones that need a Stripe check.</span>
        </a>
      </li>
      <li>
        <a href="/admin/survey">
          <span class="title">Survey answers</span>
          <span class="desc">Answers from /support/survey; mark each one paid or declined after you zap by hand.</span>
        </a>
      </li>
      <li>
        <a href="/admin/fresh">
          <span class="title">Who’s in Fresh</span>
          <span class="desc">Look up a person, see the picked and blocked lists, and add a cook.</span>
        </a>
      </li>
      <li>
        <a href="/admin/kitchen-blogs">
          <span class="title">Blogs to check</span>
          <span class="desc">Blogs that blocked our check, or that two accounts say are theirs.</span>
        </a>
      </li>
      <li>
        <a href="/admin/blog-lists">
          <span class="title">Load a blog’s recipes</span>
          <span class="desc">Give a cook the list we read from their blog, to choose from.</span>
        </a>
      </li>
      <li>
        <a href="/admin/promos">
          <span class="title">Cookbook promos</span>
          <span class="desc">Toggle promos on/off, create and disable codes.</span>
        </a>
      </li>
      <li>
        <a href="/admin/nourish-flags">
          <span class="title">Nourish flags</span>
          <span class="desc">Review user flags + rescore stale recipes.</span>
        </a>
      </li>
      <li>
        <a href="/admin/live">
          <span class="title">Go live</span>
          <span class="desc">Hosting rollout, approved hosts, reports and holds, blocks, action log.</span>
        </a>
      </li>
      <li>
        <a href="/admin/live/metrics">
          <span class="title">Live metrics</span>
          <span class="desc">Streams, hours, viewer-minutes, estimated Cloudflare cost and sats, per host and per stream.</span>
        </a>
      </li>
      <li>
        <a href="/admin/reads-moderation">
          <span class="title">Reads moderation</span>
          <span class="desc">Block NSFW/spam articles, edit the keyword denylist, review reports.</span>
        </a>
      </li>
    </ul>
  {/if}
</div>

<style>
  .page {
    max-width: 720px;
    margin: 0 auto;
    padding: 2rem 1.25rem;
    color: var(--color-text-primary);
  }
  h1 {
    font-size: 1.5rem;
    font-weight: 700;
    margin: 0 0 1.25rem;
  }
  .unauthorized {
    padding: 2rem;
    text-align: center;
    color: var(--color-text-secondary);
  }
  .links {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .links a {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 1rem 1.25rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.5rem;
    background: var(--color-bg-secondary);
    text-decoration: none;
    color: inherit;
    transition: border-color 120ms ease;
  }
  .links a:hover {
    border-color: var(--color-primary);
  }
  .title {
    font-weight: 600;
  }
  .desc {
    font-size: 0.8125rem;
    color: var(--color-text-secondary);
  }
</style>
