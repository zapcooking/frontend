<script lang="ts">
  /**
   * /admin/survey — answers to the survey on /support/survey.
   *
   * For each answer: check the account (posts from before the survey opened,
   * a lightning address that can receive zaps), send 1,000 sats by hand from
   * your own wallet, then mark it paid. Declining frees the place. Every read
   * and change is checked on the server (/api/admin/survey, NIP-98 +
   * ADMIN_PUBKEYS); the isAdmin check here only decides what to render.
   */
  import { nip19 } from 'nostr-tools';
  import { ndk, userPublickey } from '$lib/nostr';
  import { isAdmin } from '$lib/adminAuth';
  import { signNip98AuthHeader } from '$lib/nip98';
  import { QUESTIONS, COPY } from '$lib/survey/questions';

  type Status = 'new' | 'paid' | 'declined';
  interface Response {
    pubkey: string;
    answers: Record<string, string>;
    call_ok: boolean;
    status: Status;
    created_at: number;
    updated_at: number;
  }

  $: authed = isAdmin($userPublickey);

  let responses: Response[] | null = null;
  let places = 0;
  let surveyId = '';
  let loading = false;
  let loadError = '';
  let actionError = '';
  let saving = '';
  let copied = '';

  $: if (authed && responses === null && !loading && !loadError) load();
  $: taken = (responses ?? []).filter((r) => r.status !== 'declined').length;

  // The public key is known from storage before sign-in finishes restoring (an
  // extension can take a few seconds to appear), and the signer is attached to
  // the NDK instance without a store update. Wait for it rather than fail.
  async function waitForSigner(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (!$ndk.signer && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async function signedFetch(method: 'GET' | 'POST', path: string, bodyString?: string) {
    await waitForSigner();
    const url = new URL(path, window.location.origin).toString();
    const auth = await signNip98AuthHeader($ndk, { method, url, bodyString });
    const headers: Record<string, string> = { Authorization: auth };
    if (bodyString !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(url, { method, headers, body: bodyString });
  }

  async function load() {
    loading = true;
    loadError = '';
    try {
      const res = await signedFetch('GET', '/api/admin/survey');
      if (!res.ok) throw new Error(res.status === 403 ? 'Forbidden' : `HTTP ${res.status}`);
      const data = await res.json();
      responses = data.responses;
      places = data.places;
      surveyId = data.survey_id;
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
    } finally {
      loading = false;
    }
  }

  async function setStatus(pubkey: string, status: Status) {
    saving = pubkey;
    actionError = '';
    try {
      const res = await signedFetch('POST', '/api/admin/survey', JSON.stringify({ pubkey, status }));
      if (res.status === 409) throw new Error('Every place is taken, so this answer stays declined.');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      responses = (responses ?? []).map((r) =>
        r.pubkey === pubkey ? { ...r, status, updated_at: Math.floor(Date.now() / 1000) } : r
      );
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      saving = '';
    }
  }

  const label = (questionId: string, value: string) => {
    const q = QUESTIONS.find((x) => x.id === questionId);
    if (q?.type === 'choice') return q.options.find((o) => o.id === value)?.label ?? value;
    return value || '(no answer)';
  };

  /** Every answer, with no public keys, profile links or dates. */
  function anonymousText(): string {
    return (responses ?? [])
      .map((r, i) =>
        [
          `Answer ${i + 1}`,
          ...QUESTIONS.map((q) => `${q.label}\n${label(q.id, r.answers[q.id] ?? '')}`),
          `Open to a call: ${r.call_ok ? 'yes' : 'no'}`
        ].join('\n\n')
      )
      .join('\n\n---\n\n');
  }

  async function copyAnonymous() {
    actionError = '';
    try {
      await navigator.clipboard.writeText(anonymousText());
      copied = 'Copied.';
      setTimeout(() => (copied = ''), 2500);
    } catch {
      actionError = "Couldn't copy to the clipboard.";
    }
  }

  const npub = (hex: string) => nip19.npubEncode(hex);
  const date = (s: number) => new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ');
</script>

<svelte:head>
  <title>Survey answers — Admin</title>
</svelte:head>

<div class="page">
  <a href="/admin" class="back">← Admin</a>
  <h1>Survey answers</h1>
  <p class="lede">
    “{COPY.title}”. For each answer, check the account has posts from before the survey opened and
    can receive zaps, send 1,000 sats from your own wallet, then mark it paid. Declining an answer
    frees its place for someone else.
  </p>

  {#if !authed}
    <div class="status">Sign in with the admin account to use this page.</div>
  {:else if loading}
    <div class="status">Loading…</div>
  {:else if loadError}
    <div class="status status-error">
      {loadError}
      <div><button class="btn retry" on:click={load}>Try again</button></div>
    </div>
  {:else if responses}
    <div class="toolbar">
      <span><strong>{taken}</strong> of {places} places taken · <code>{surveyId}</code></span>
      <span class="toolbar-actions">
        <span role="status" class="copied">{copied}</span>
        <button class="btn" on:click={copyAnonymous} disabled={responses.length === 0}>
          Copy answers without names
        </button>
      </span>
    </div>

    {#if actionError}<p class="status-error" role="alert">{actionError}</p>{/if}

    {#if responses.length === 0}
      <div class="status">No answers yet.</div>
    {:else}
      <ul class="list">
        {#each responses as r (r.pubkey)}
          <li class="card" class:declined={r.status === 'declined'}>
            <div class="row">
              <a class="npub" href="/user/{npub(r.pubkey)}" target="_blank" rel="noopener">
                {npub(r.pubkey)}
              </a>
              <span class="badge badge-{r.status}">{r.status}</span>
            </div>
            <div class="meta">
              Sent {date(r.created_at)} UTC · Open to a call: {r.call_ok ? 'yes' : 'no'}
            </div>
            <dl class="answers">
              {#each QUESTIONS as q (q.id)}
                <dt>{q.label}</dt>
                <dd>{label(q.id, r.answers[q.id] ?? '')}</dd>
              {/each}
            </dl>
            <div class="row actions">
              {#if r.status === 'new'}
                <button class="btn" disabled={saving === r.pubkey} on:click={() => setStatus(r.pubkey, 'paid')}>
                  Mark paid
                </button>
                <button class="btn" disabled={saving === r.pubkey} on:click={() => setStatus(r.pubkey, 'declined')}>
                  Decline
                </button>
              {:else}
                <button class="btn" disabled={saving === r.pubkey} on:click={() => setStatus(r.pubkey, 'new')}>
                  Undo {r.status === 'paid' ? 'paid' : 'decline'}
                </button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

<style>
  .page {
    max-width: 760px;
    margin: 0 auto;
    padding: 2rem 1.25rem 4rem;
    color: var(--color-text-primary);
  }
  .back {
    display: inline-block;
    margin-bottom: 0.75rem;
    font-size: 0.8125rem;
    color: var(--color-text-secondary);
    text-decoration: none;
  }
  h1 {
    font-size: 1.5rem;
    font-weight: 700;
    margin: 0 0 0.5rem;
  }
  .lede {
    color: var(--color-text-secondary);
    margin: 0 0 1.5rem;
    font-size: 0.875rem;
  }
  .status {
    padding: 2rem;
    text-align: center;
    color: var(--color-text-secondary);
  }
  .status-error {
    color: var(--color-danger);
  }
  .toolbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
    margin-bottom: 1rem;
    font-size: 0.875rem;
  }
  .toolbar-actions {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }
  .copied {
    color: var(--color-text-secondary);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .card {
    border: 1px solid var(--color-input-border);
    border-radius: 0.5rem;
    background: var(--color-bg-secondary);
    padding: 1rem 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .card.declined {
    opacity: 0.65;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
  }
  .actions {
    justify-content: flex-end;
  }
  .npub {
    font-family: ui-monospace, monospace;
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
    color: var(--color-primary);
  }
  .badge {
    padding: 0.125rem 0.5rem;
    border-radius: 999px;
    font-size: 0.75rem;
    font-weight: 600;
    border: 1px solid var(--color-input-border);
  }
  .badge-paid {
    background: #16a34a;
    border-color: #16a34a;
    color: #fff;
  }
  .badge-declined {
    color: var(--color-danger);
  }
  .meta {
    font-size: 0.8125rem;
    color: var(--color-text-secondary);
  }
  .answers {
    margin: 0.25rem 0 0;
    font-size: 0.875rem;
  }
  .answers dt {
    font-weight: 600;
    margin-top: 0.5rem;
  }
  .answers dd {
    margin: 0.125rem 0 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .btn {
    padding: 0.375rem 0.875rem;
    border-radius: 0.5rem;
    border: 1px solid var(--color-input-border);
    font-size: 0.875rem;
  }
.retry {
    margin-top: 0.75rem;
    color: var(--color-text-primary);
  }
  .btn:disabled {
    opacity: 0.5;
  }
</style>
