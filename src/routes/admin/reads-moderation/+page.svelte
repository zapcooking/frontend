<script lang="ts">
  /**
   * /admin/reads-moderation — edit Reads blocklists / denylist and review
   * the reports and keyword hits. Never load or preview a reported post here
   * (ReportList.svelte).
   *
   * NIP-98 signed, same as /admin/promos. KV writes may take ~1m to
   * propagate across Cloudflare edges.
   */
  import { ndk, userPublickey } from '$lib/nostr';
  import { isAdmin } from '$lib/adminAuth';
  import { whenAuthManagerCreated } from '$lib/authManager';
  import { signNip98AuthHeader } from '$lib/nip98';
  import type { ReadsModerationLists } from '$lib/reads/moderationConfig';
  import type { ReportedItem, ReportQueue } from '$lib/reads/reportQueue';
  import { parseCoordinate } from '$lib/coordinate';
  import { readTarget } from '$lib/hiddenList';
  import HideEverywhere from './HideEverywhere.svelte';
  import ReportList from './ReportList.svelte';

  let loading = false;
  let loadError = '';
  let lists: ReadsModerationLists | null = null;
  /** null when the reports couldn't be read. */
  let queue: ReportQueue | null = null;
  let reportError = '';
  let busy = false;
  let actionError = '';
  let savedHint = '';

  let hideEverywhere: HideEverywhere;

  let pubkeysText = '';
  let eventIdsText = '';
  let naddrsText = '';
  let denylistText = '';

  $: authed = isAdmin($userPublickey);

  $: if (authed && lists === null && !loading && !loadError) {
    loadAll();
  }

  function linesToList(text: string): string[] {
    return text
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  async function signedFetch(method: 'GET' | 'POST', path: string, bodyString?: string) {
    const url = new URL(path, window.location.origin).toString();
    const auth = await signNip98AuthHeader($ndk, { method, url, bodyString });
    const headers: Record<string, string> = { Authorization: auth };
    if (bodyString !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(url, { method, headers, body: bodyString });
  }

  function applyLists(next: ReadsModerationLists) {
    lists = next;
    pubkeysText = next.blockedPubkeys.join('\n');
    eventIdsText = next.blockedEventIds.join('\n');
    naddrsText = next.blockedNaddrs.join('\n');
    denylistText = next.denylist.join('\n');
  }

  async function loadAll() {
    loading = true;
    loadError = '';
    try {
      // The admin messages link straight here, and on a page load the account is known before
      // it can sign. Someone who turns out to be signed out is asked to sign in instead.
      await (await whenAuthManagerCreated()).whenRestored();
      if (!isAdmin($userPublickey)) return;
      const res = await signedFetch('GET', '/api/admin/reads-moderation');
      if (res.status === 403) throw new Error('Forbidden');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        lists: ReadsModerationLists;
        queue: ReportQueue | null;
      };
      applyLists(data.lists);
      queue = data.queue;
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
    } finally {
      loading = false;
    }
  }

  async function save() {
    if (busy) return;
    busy = true;
    actionError = '';
    savedHint = '';
    const bodyString = JSON.stringify({
      action: 'save',
      lists: {
        blockedPubkeys: linesToList(pubkeysText),
        blockedEventIds: linesToList(eventIdsText),
        blockedNaddrs: linesToList(naddrsText),
        denylist: linesToList(denylistText)
      }
    });
    try {
      const res = await signedFetch('POST', '/api/admin/reads-moderation', bodyString);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { lists: ReadsModerationLists };
      applyLists(data.lists);
      savedHint = 'Saved. Propagation across edges can take about a minute.';
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  /** One of the buttons on a report. Says what went wrong next to the reports. */
  async function act(body: Record<string, unknown>) {
    const res = await signedFetch('POST', '/api/admin/reads-moderation', JSON.stringify(body));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function run(work: () => Promise<void>) {
    if (busy) return;
    busy = true;
    reportError = '';
    try {
      await work();
    } catch (err) {
      reportError = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  const without = (items: ReportedItem[], { id }: ReportedItem) => items.filter((i) => i.id !== id);

  const handle = (item: ReportedItem) =>
    run(async () => {
      const { handled } = await act({
        action: 'handle-report',
        id: item.id,
        upTo: item.last,
        seen: item.count
      });
      if (!queue) return;
      queue = {
        ...queue,
        open: without(queue.open, item),
        openTotal: queue.openTotal - 1,
        handled: [{ ...item, open: false, handled }, ...queue.handled],
        handledTotal: queue.handledTotal + 1
      };
    });

  const reopen = (item: ReportedItem) =>
    run(async () => {
      await act({ action: 'reopen-report', id: item.id });
      if (!queue) return;
      const opened = { ...item, open: true, handled: undefined };
      queue = {
        ...queue,
        handled: without(queue.handled, item),
        handledTotal: queue.handledTotal - 1,
        open: item.urgent ? [opened, ...queue.open] : [...queue.open, opened],
        openTotal: queue.openTotal + 1
      };
    });

  const showNotes = (item: ReportedItem) =>
    run(async () => {
      const { notes, moreNotes } = await act({
        action: 'report-notes',
        id: item.id,
        upTo: item.last,
        skip: item.notes.length
      });
      const add = (i: ReportedItem) =>
        i.id === item.id ? { ...i, notes: [...i.notes, ...notes], moreNotes } : i;
      if (queue) queue = { ...queue, open: queue.open.map(add), handled: queue.handled.map(add) };
    });

  const blockFromReport = (pubkey: string) =>
    run(async () => {
      applyLists((await act({ action: 'block-pubkey', pubkey })).lists);
    });

  /** Both only fill in the question under "Hide everywhere". Nothing is hidden until it's answered. */
  const hidePost = ({ naddr, eventId, pubkey }: ReportedItem) => {
    // Anyone can send a report, so its address counts only for the author it names.
    const target = readTarget(naddr);
    const theirs = 'type' in target && parseCoordinate(target.value)?.pubkey === pubkey;
    hideEverywhere.ask(theirs || !eventId ? naddr : eventId, 'post');
  };
  const hideAccount = ({ pubkey }: ReportedItem) => hideEverywhere.ask(pubkey, 'account');
</script>

<svelte:head>
  <title>Reads moderation — Admin</title>
</svelte:head>

<div class="page">
  <p class="crumb"><a href="/admin">Admin</a> / Reads moderation</p>
  <h1>Reads moderation</h1>
  <p class="lede">
    Blocklist and NSFW/spam denylist for long-form articles. Seed values live in
    <code>src/lib/reads/moderationConfig.ts</code>; saving here writes Cloudflare KV so you
    don't need a redeploy. Keyword hits auto-add the author pubkey.
  </p>

  {#if !authed}
    <p class="muted">Sign in with the admin account to use this tool.</p>
  {:else if loading}
    <p class="muted">Loading…</p>
  {:else if loadError}
    <p class="error">{loadError}</p>
    <button class="save" on:click={loadAll}>Try again</button>
  {:else if lists}
    <section>
      <h2>Open reports</h2>
      <p class="hint">
        Child safety and illegal content come first. The posts are never loaded here, and a report
        hides nothing for anyone except the person who sent it. Changes can take about a minute to
        show after a reload.
      </p>
      {#if reportError}<p class="error">{reportError}</p>{/if}
      {#if !queue}
        <p class="error">The reports couldn't be loaded. Reload the page to try again.</p>
      {:else}
        {#if queue.incomplete}
          <p class="error">There are too many older reports to read, so some are missing here.</p>
        {/if}
        <ReportList
          items={queue.open}
          total={queue.openTotal}
          {busy}
          on:handle={(e) => handle(e.detail)}
          on:notes={(e) => showNotes(e.detail)}
          on:block={(e) => blockFromReport(e.detail.pubkey)}
          on:hidePost={(e) => hidePost(e.detail)}
          on:hideAccount={(e) => hideAccount(e.detail)}
        />
      {/if}
    </section>
    {#if queue}
      <section>
        <h2>Handled reports</h2>
        <ReportList
          items={queue.handled}
          total={queue.handledTotal}
          {busy}
          on:reopen={(e) => reopen(e.detail)}
          on:notes={(e) => showNotes(e.detail)}
          on:block={(e) => blockFromReport(e.detail.pubkey)}
          on:hidePost={(e) => hidePost(e.detail)}
          on:hideAccount={(e) => hideAccount(e.detail)}
        />
      </section>
    {/if}
    <HideEverywhere bind:this={hideEverywhere} {signedFetch} />
    <section>
      <h2>Blocked pubkeys</h2>
      <textarea bind:value={pubkeysText} rows="6" spellcheck="false"></textarea>
    </section>
    <section>
      <h2>Blocked event ids</h2>
      <textarea bind:value={eventIdsText} rows="4" spellcheck="false"></textarea>
    </section>
    <section>
      <h2>Blocked naddrs</h2>
      <textarea bind:value={naddrsText} rows="4" spellcheck="false"></textarea>
    </section>
    <section>
      <h2>Keyword denylist</h2>
      <p class="hint">One term or phrase per line. Scanned against title, summary, hashtags, and the first 500 characters of the body.</p>
      <textarea bind:value={denylistText} rows="10" spellcheck="false"></textarea>
    </section>

    {#if actionError}
      <p class="error">{actionError}</p>
    {/if}
    {#if savedHint}
      <p class="ok">{savedHint}</p>
    {/if}

    <button class="save" on:click={save} disabled={busy}>{busy ? 'Saving…' : 'Save lists'}</button>

    <section>
      <h2>Keyword hits</h2>
      {#if !queue}
        <p class="error">The keyword hits couldn't be loaded. Reload the page to try again.</p>
      {:else if queue.hits.length === 0}
        <p class="muted">None.</p>
      {:else}
        <ul class="logs">
          {#each queue.hits as hit}
            <li>
              <div class="time">{hit.createdAt}</div>
              <div class="mono">{hit.pubkey}</div>
              {#if hit.eventId}<div class="mono dim">{hit.eventId}</div>{/if}
              <div>term: <strong>{hit.matchedTerm}</strong> ({hit.field || '—'})</div>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/if}
</div>

<style>
  .page {
    max-width: 760px;
    margin: 0 auto;
    padding: 2rem 1.25rem 4rem;
    color: var(--color-text-primary);
  }
  h1 {
    font-size: 1.5rem;
    font-weight: 700;
    margin: 0 0 0.5rem;
  }
  h2 {
    font-size: 1rem;
    font-weight: 600;
    margin: 0 0 0.5rem;
  }
  .crumb {
    font-size: 0.85rem;
    margin-bottom: 1rem;
    color: var(--color-text-secondary);
  }
  .lede,
  .hint,
  .muted {
    color: var(--color-text-secondary);
    font-size: 0.9rem;
    margin: 0 0 1.25rem;
    line-height: 1.45;
  }
  code {
    font-size: 0.8rem;
  }
  section {
    margin: 1.25rem 0;
  }
  textarea {
    width: 100%;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.8rem;
    padding: 0.75rem;
    border-radius: 0.5rem;
    border: 1px solid var(--color-input-border);
    background: var(--color-input-bg);
    color: var(--color-text-primary);
  }
  .save {
    background: var(--color-action);
    color: var(--color-on-action);
    border: none;
    border-radius: 999px;
    padding: 0.6rem 1.25rem;
    font-weight: 600;
    cursor: pointer;
  }
  .save:disabled {
    opacity: 0.6;
  }
  .error {
    color: var(--color-danger);
  }
  .ok {
    color: var(--color-success);
    font-size: 0.9rem;
  }
  .logs {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .logs li {
    border: 1px solid var(--color-input-border);
    border-radius: 0.5rem;
    padding: 0.75rem 1rem;
    background: var(--color-bg-secondary);
    font-size: 0.85rem;
  }
  .time,
  .dim {
    color: var(--color-text-secondary);
    font-size: 0.75rem;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.75rem;
    word-break: break-all;
  }
</style>
