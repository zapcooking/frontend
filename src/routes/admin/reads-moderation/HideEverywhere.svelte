<script lang="ts">
  /**
   * Hide a post or an account for everyone, and undo it ($lib/hiddenList). Never load,
   * link to or preview what is hidden here. The server checks the admin on every change.
   */
  import { onMount, tick } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import { ADMIN_PUBKEY, ADMIN_PUBKEYS, BACKUP_ADMIN_PUBKEY } from '$lib/adminAuth';
  import { parseCoordinate } from '$lib/coordinate';
  import {
    readTarget,
    type HiddenItem,
    type HiddenTarget,
    type TargetProblem
  } from '$lib/hiddenList';

  export let signedFetch: (
    method: 'GET' | 'POST',
    path: string,
    bodyString?: string
  ) => Promise<Response>;

  const PATH = '/api/admin/hidden';
  const PROBLEMS: Record<TargetProblem, string> = {
    unclear:
      'That could be a post or an account. Paste the link, or the ID that starts with npub, note or nevent.',
    'needs-address':
      'This kind of post gets a new ID when it’s edited. Paste the ID that starts with naddr.',
    unknown: 'That isn’t a link or an ID we can read.'
  };

  let items: HiddenItem[] | null = null;
  let loading = false;
  let loadError = false;
  let pasted = '';
  let asking: HiddenTarget | null = null;
  let busy = false;
  let error = '';
  let done = '';
  let question: HTMLElement | undefined;

  $: hidden = (items ?? []).filter((i) => !i.undone);
  $: undone = (items ?? []).filter((i) => i.undone);

  const isAccount = ({ type }: HiddenTarget) => type === 'account';
  const what = (target: HiddenTarget) => (isAccount(target) ? 'account' : 'post');
  const keyOf = ({ type, value }: HiddenTarget) => `${type}:${value}`;
  const when = (iso: string) => new Date(iso).toLocaleString();
  const who = (pubkey: string) =>
    pubkey === ADMIN_PUBKEY
      ? 'the main admin'
      : pubkey === BACKUP_ADMIN_PUBKEY
        ? 'the backup admin'
        : pubkey;

  /** The ID as people see it in links. */
  function shownId({ type, value }: HiddenTarget): string {
    if (type === 'account') return nip19.npubEncode(value);
    if (type === 'post') return nip19.noteEncode(value);
    const at = parseCoordinate(value);
    return at ? nip19.naddrEncode(at) : value;
  }

  async function load() {
    loading = true;
    loadError = false;
    try {
      const res = await signedFetch('GET', PATH);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      items = (await res.json()).items;
    } catch {
      loadError = true;
    } finally {
      loading = false;
    }
  }
  onMount(load);

  /** From the box, or from a report, which says whether a bare ID is a post or an account. */
  export async function ask(text: string, bareId?: 'account' | 'post') {
    if (busy) return;
    error = '';
    done = '';
    asking = null;
    const bare = bareId && /^[0-9a-f]{64}$/.test(text);
    const target = bare ? { type: bareId, value: text } : readTarget(text);
    if ('problem' in target) error = PROBLEMS[target.problem];
    else if (isAccount(target) && ADMIN_PUBKEYS.includes(target.value))
      error = 'That’s an admin’s account, so it can’t be hidden.';
    else if (hidden.some((i) => keyOf(i) === keyOf(target)))
      error = `This ${what(target)} is already hidden.`;
    else asking = target;
    await tick();
    question?.scrollIntoView?.({ block: 'center' });
  }

  async function change(action: 'hide' | 'undo', { type, value }: HiddenTarget) {
    if (busy) return;
    busy = true;
    error = '';
    done = '';
    try {
      const res = await signedFetch('POST', PATH, JSON.stringify({ action, type, value }));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { item } = (await res.json()) as { item: HiddenItem };
      items = [item, ...(items ?? []).filter((i) => keyOf(i) !== keyOf(item))];
      asking = null;
      if (action === 'hide') pasted = '';
      const name = isAccount(item) ? 'Account' : 'Post';
      done =
        action === 'hide'
          ? `${name} hidden. It can take about two minutes to reach everyone.`
          : `${name} is back. It can take about two minutes to reach everyone.`;
    } catch {
      error =
        action === 'hide'
          ? 'That didn’t save, so nothing was hidden. Try again.'
          : 'That didn’t save, so it’s still hidden. Try again.';
    } finally {
      busy = false;
    }
  }
</script>

<section>
  <h2>Hide everywhere</h2>
  <p class="hint">
    Hides a post or an account from everyone on the site. Only the two admins can add to this list,
    and nothing is added automatically. The person can still see their own posts.
  </p>

  <form on:submit|preventDefault={() => ask(pasted)}>
    <label for="hide-target">Link or ID of the post or account</label>
    <div class="row">
      <input
        id="hide-target"
        type="text"
        bind:value={pasted}
        placeholder="npub, note, nevent or naddr"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
      />
      <button type="submit" disabled={busy || !pasted.trim()}>Continue</button>
    </div>
  </form>

  <div bind:this={question} role="status">
    {#if asking}
      {@const target = asking}
      <div class="ask">
        <strong>Hide this {what(target)} from everyone?</strong>
        <div class="mono">{shownId(target)}</div>
        <p class="muted">
          {#if isAccount(target)}
            All of this account’s posts, recipes and comments disappear from the site, and so do
            reposts of them. You can undo this.
          {:else}
            The post disappears from the site, and so do reposts of it. You can undo this.
            {#if target.type === 'post'}
              If it’s a Bite, a recipe or an article, an edited version still shows. To hide that
              too, paste the ID that starts with naddr.
            {/if}
          {/if}
        </p>
        <div class="actions">
          <button class="danger" on:click={() => change('hide', target)} disabled={busy}>
            {busy ? 'Hiding…' : `Hide ${what(target)}`}
          </button>
          <button on:click={() => (asking = null)} disabled={busy}>Cancel</button>
        </div>
      </div>
    {/if}
    {#if error}<p class="error">{error}</p>{/if}
    {#if done}<p class="ok">{done}</p>{/if}
  </div>

  {#if loading}
    <p class="muted">Loading…</p>
  {:else if loadError}
    <p class="error">The hidden list couldn’t be loaded.</p>
    <button on:click={load}>Try again</button>
  {:else}
    <h3>Hidden now ({hidden.length})</h3>
    {#if hidden.length === 0}
      <p class="muted">None.</p>
    {:else}
      <ul>
        {#each hidden as item (keyOf(item))}
          <li>
            <strong>{isAccount(item) ? 'Account' : 'Post'}</strong>
            <div class="mono">{shownId(item)}</div>
            <div class="muted">Hidden by {who(item.by)}, {when(item.at)}</div>
            <div class="actions">
              <button on:click={() => change('undo', item)} disabled={busy}>Undo</button>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
    {#if undone.length > 0}
      <details>
        <summary>Undone ({undone.length})</summary>
        <ul>
          {#each undone as item (keyOf(item))}
            <li>
              <strong>{isAccount(item) ? 'Account' : 'Post'}</strong>
              <div class="mono">{shownId(item)}</div>
              <div class="muted">Hidden by {who(item.by)}, {when(item.at)}</div>
              {#if item.undone}
                <div class="muted">Undone by {who(item.undone.by)}, {when(item.undone.at)}</div>
              {/if}
            </li>
          {/each}
        </ul>
      </details>
    {/if}
  {/if}
</section>

<style>
  section {
    margin: 1.25rem 0;
  }
  h2 {
    font-size: 1rem;
    font-weight: 600;
    margin: 0 0 0.5rem;
  }
  h3 {
    font-size: 0.9rem;
    font-weight: 600;
    margin: 1rem 0 0.5rem;
  }
  .hint {
    color: var(--color-text-secondary);
    font-size: 0.9rem;
    margin: 0 0 1rem;
    line-height: 1.45;
  }
  label {
    display: block;
    font-size: 0.85rem;
    margin-bottom: 0.25rem;
  }
  .row,
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  input {
    flex: 1 1 14rem;
    min-width: 0;
    /* 16px: iPhones zoom in on anything smaller. */
    font-size: 1rem;
    padding: 0.5rem 0.75rem;
    border-radius: 0.5rem;
    border: 1px solid var(--color-input-border);
    background: var(--color-input-bg);
    color: var(--color-text-primary);
  }
  .ask,
  li {
    border: 1px solid var(--color-input-border);
    border-radius: 0.5rem;
    padding: 0.75rem 1rem;
    background: var(--color-bg-secondary);
    font-size: 0.85rem;
  }
  .ask {
    margin-top: 0.75rem;
    border-color: var(--color-danger);
  }
  .actions {
    margin-top: 0.5rem;
  }
  ul {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  details {
    margin-top: 1rem;
  }
  summary {
    cursor: pointer;
    font-size: 0.85rem;
    margin-bottom: 0.5rem;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.75rem;
    word-break: break-all;
    margin: 0.25rem 0;
  }
  .muted {
    color: var(--color-text-secondary);
    font-size: 0.8rem;
    margin: 0;
  }
  .error {
    color: var(--color-danger);
    font-size: 0.9rem;
    margin: 0.5rem 0;
  }
  .ok {
    color: var(--color-success);
    font-size: 0.9rem;
    margin: 0.5rem 0;
  }
  button {
    font-size: 0.85rem;
    min-height: 2.5rem;
    padding: 0.25rem 1rem;
    border-radius: 999px;
    border: 1px solid var(--color-input-border);
    background: transparent;
    cursor: pointer;
    color: inherit;
  }
  .danger {
    border-color: var(--color-danger);
    color: var(--color-danger);
    font-weight: 600;
  }
  button:disabled {
    opacity: 0.6;
    cursor: default;
  }
</style>
