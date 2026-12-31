<script lang="ts">
  /**
   * /support/survey — a short survey for signed-in Nostr users. The first
   * SURVEY_PLACES eligible people get a 1,000 sat zap, sent by hand.
   *
   * All wording and questions live in $lib/survey/questions.ts. The server
   * (/api/survey) decides open / full / already answered; this page only
   * shows what it said. Not in the menu or the sitemap, and noindex.
   *
   * Answers stay in memory on this page, never in storage: if sending fails
   * they are still in the form. After a send we remember, per account, only
   * that this browser already answered, so a revisit shows that instead of
   * an empty form.
   */
  import { onMount, tick } from 'svelte';
  import { browser } from '$app/environment';
  import { ndk, userPublickey } from '$lib/nostr';
  import { signNip98AuthHeader } from '$lib/nip98';
  import { COPY, MAX_ANSWER_LENGTH, QUESTIONS, SURVEY_ID } from '$lib/survey/questions';
  import { validateSubmission } from '$lib/survey/validate';

  const ENDPOINT = '/api/survey';
  /** How long to wait for the signer before giving up on this send. */
  const SIGN_TIMEOUT_MS = 60_000;
  const LOGIN_HREF = '/login?redirect=%2Fsupport%2Fsurvey';

  type View =
    | 'loading'
    | 'form'
    | 'sending'
    | 'sent'
    | 'already'
    | 'full'
    | 'closed';

  let view: View = 'loading';
  /** Shown above the Send button while the form is still on screen. */
  let formError = '';
  let missing = new Set<string>();

  const answers: Record<string, string> = Object.fromEntries(QUESTIONS.map((q) => [q.id, '']));
  let callOk = false;
  let messageEl: HTMLElement | undefined;

  const rememberKey = (pubkey: string) => `zc-survey:${SURVEY_ID}:${pubkey}`;

  function remembered(pubkey: string): 'sent' | 'already' | null {
    if (!browser || !pubkey) return null;
    try {
      const v = localStorage.getItem(rememberKey(pubkey));
      return v === 'sent' || v === 'already' ? v : null;
    } catch {
      return null;
    }
  }

  function remember(pubkey: string, v: 'sent' | 'already') {
    try {
      localStorage.setItem(rememberKey(pubkey), v);
    } catch {
      // Private mode: nothing to remember. The server still refuses a second answer.
    }
  }

  async function loadStatus() {
    view = 'loading';
    try {
      const res = await fetch(ENDPOINT);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const status: { open: boolean; places_left: boolean } = await res.json();
      view = !status.open ? 'closed' : !status.places_left ? 'full' : 'form';
    } catch {
      // Show the form anyway. Sending will say if it's closed or full.
      view = 'form';
    }
  }

  // The signer is attached to the NDK instance without a store update, and a
  // signing extension can take a few seconds to appear after the page loads.
  // Re-check for a while so the form replaces the "public key only" note.
  let hasSigner = false;
  onMount(() => {
    loadStatus();
    const started = Date.now();
    const timer = setInterval(() => {
      hasSigner = !!$ndk.signer;
      if (hasSigner || Date.now() - started > 10000) clearInterval(timer);
    }, 250);
    hasSigner = !!$ndk.signer;
    return () => clearInterval(timer);
  });
  $: if ($ndk.signer) hasSigner = true;

  // A revisit after sending, on this browser and account.
  $: past = remembered($userPublickey);

  async function show(next: View, error = '') {
    view = next;
    formError = error;
    await tick();
    messageEl?.focus();
  }

  /** Bumped on every send; a signature that belongs to an older send is thrown away. */
  let attempt = 0;

  /** The signer's answer, or a rejection after SIGN_TIMEOUT_MS. A later answer is ignored. */
  function signWithTimeout(bodyString: string): Promise<string> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('signer timed out')), SIGN_TIMEOUT_MS);
    });
    const signed = signNip98AuthHeader($ndk, {
      method: 'POST',
      url: `${location.origin}${ENDPOINT}`,
      bodyString
    });
    return Promise.race([signed, timeout]).finally(() => clearTimeout(timer));
  }

  async function submit() {
    formError = '';
    const checked = validateSubmission({ answers, call_ok: callOk });
    if (!checked.ok) {
      missing = new Set(
        QUESTIONS.filter((q) => !(q.type === 'text' && q.optional) && !answers[q.id]?.trim()).map(
          (q) => q.id
        )
      );
      formError = checked.error === 'too_long' ? COPY.tooLong : COPY.incomplete;
      await tick();
      const first = QUESTIONS.find((q) => missing.has(q.id));
      if (first) document.getElementById(`q-${first.id}`)?.focus();
      else messageEl?.focus();
      return;
    }
    missing = new Set();

    const pubkey = $userPublickey;
    const mine = ++attempt;
    view = 'sending';
    try {
      const bodyString = JSON.stringify({ answers: checked.answers, call_ok: checked.callOk });
      // A signer that never answers would leave every field locked. After the
      // timeout this send is over: the race has rejected, so nothing below runs
      // for it, even if the signature turns up later.
      const authorization = await signWithTimeout(bodyString);
      if (mine !== attempt) return;
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: bodyString
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 201) {
        remember(pubkey, 'sent');
        return show('sent');
      }
      if (data.error === 'already_answered') {
        remember(pubkey, 'already');
        return show('already');
      }
      if (data.error === 'full') return show('full');
      if (data.error === 'closed') return show('closed');
      if (res.status === 429) return show('form', COPY.rateLimited);
      throw new Error(`HTTP ${res.status}`);
    } catch {
      // Not logged: the error could carry nothing useful, and answers must never reach a log.
      if (mine !== attempt) return;
      return show('form', COPY.failed);
    }
  }

  $: sending = view === 'sending';
  // A field stops showing as missing as soon as it has an answer.
  $: if (missing.size && [...missing].some((id) => answers[id]?.trim())) {
    missing = new Set([...missing].filter((id) => !answers[id]?.trim()));
  }
</script>

<svelte:head>
  <title>Survey | Zap Cooking</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<article class="survey max-w-2xl mx-auto">
  <h1 class="text-3xl font-bold mb-4">{COPY.title}</h1>
  <p class="intro">{COPY.intro}</p>

  <div class="panel">
    {#if !$userPublickey}
      <p>
        <a href={LOGIN_HREF} class="link">{COPY.signInLink}</a>
        {COPY.signedOutAfterLink}
      </p>
    {:else if past === 'sent' || view === 'sent'}
      <p class="message" role="status" tabindex="-1" bind:this={messageEl}>{COPY.sent}</p>
    {:else if past === 'already' || view === 'already'}
      <p class="message" role="status" tabindex="-1" bind:this={messageEl}>{COPY.alreadyAnswered}</p>
    {:else if view === 'loading'}
      <p role="status">{COPY.loading}</p>
    {:else if view === 'closed'}
      <p class="message" role="status" tabindex="-1" bind:this={messageEl}>{COPY.closed}</p>
    {:else if view === 'full'}
      <p class="message" role="status" tabindex="-1" bind:this={messageEl}>{COPY.full}</p>
    {:else if !hasSigner}
      <p>
        {COPY.noSignerBeforeLink}
        <a href={LOGIN_HREF} class="link">{COPY.signInLink}</a>
        {COPY.noSignerAfterLink}
      </p>
    {:else}
      <form on:submit|preventDefault={submit} novalidate aria-busy={sending}>
        {#each QUESTIONS as q, i (q.id)}
          {#if q.type === 'text'}
            <div class="field">
              <label for="q-{q.id}" class="question">
                <span class="num">{i + 1}.</span>
                {q.label}
                {#if q.optional}<span class="optional">{COPY.optionalTag}</span>{/if}
              </label>
              <textarea
                id="q-{q.id}"
                class="input w-full"
                rows="4"
                maxlength={MAX_ANSWER_LENGTH}
                bind:value={answers[q.id]}
                disabled={sending}
                aria-invalid={missing.has(q.id) || undefined}
                aria-describedby="q-{q.id}-count{missing.has(q.id) ? ` q-${q.id}-error` : ''}"
              ></textarea>
              {#if missing.has(q.id)}
                <span id="q-{q.id}-error" class="field-error">{COPY.fieldMissing}</span>
              {/if}
              <span id="q-{q.id}-count" class="count">
                {answers[q.id].length} / {MAX_ANSWER_LENGTH}
                <span class="sr-only">characters</span>
              </span>
            </div>
          {:else}
            <fieldset class="field" class:invalid={missing.has(q.id)}>
              <legend class="question" id="q-{q.id}-legend">
                <span class="num">{i + 1}.</span>
                {q.label}
              </legend>
              <div
                class="choices"
                role="radiogroup"
                aria-labelledby="q-{q.id}-legend"
                aria-invalid={missing.has(q.id) || undefined}
                aria-describedby={missing.has(q.id) ? `q-${q.id}-error` : undefined}
              >
                {#each q.options as option, j (option.id)}
                  <label class="choice">
                    <input
                      type="radio"
                      name="q-{q.id}"
                      id={j === 0 ? `q-${q.id}` : undefined}
                      value={option.id}
                      bind:group={answers[q.id]}
                      disabled={sending}
                    />
                    <span>{option.label}</span>
                  </label>
                {/each}
              </div>
              {#if missing.has(q.id)}
                <span id="q-{q.id}-error" class="field-error">{COPY.fieldMissing}</span>
              {/if}
            </fieldset>
          {/if}
        {/each}

        <label class="choice call">
          <input type="checkbox" bind:checked={callOk} disabled={sending} />
          <span>{COPY.callLabel}</span>
        </label>

        <div class="terms" id="survey-terms">
          <h2 class="terms-title">Before you send</h2>
          <ul>
            {#each COPY.terms as line}
              <li>{line}</li>
            {/each}
          </ul>
          <p class="small">
            {COPY.privacyNote}
            <!-- A new tab, so going to read it doesn't lose what's typed: answers are never stored. -->
            <a href="/privacy" target="_blank" rel="noopener" class="link"
              >{COPY.privacyLink}<span class="sr-only"> {COPY.newTab}</span></a
            >.
          </p>
        </div>

        {#if formError}
          <p class="error" role="alert" tabindex="-1" bind:this={messageEl}>{formError}</p>
        {/if}

        <button type="submit" class="send" disabled={sending} aria-describedby="survey-terms">
          {sending ? COPY.sending : COPY.send}
        </button>
      </form>
    {/if}
  </div>
</article>

<style>
  .survey {
    color: var(--color-text-primary);
    padding-bottom: 3rem;
  }
  .intro {
    margin-bottom: 1.5rem;
    line-height: 1.6;
  }
  .panel {
    border: 1px solid var(--color-input-border);
    background: var(--color-bg-secondary);
    border-radius: 0.75rem;
    padding: 1.25rem;
    line-height: 1.6;
  }
  @media (min-width: 640px) {
    .panel {
      padding: 1.75rem;
    }
  }
  form {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    border: 0;
    margin: 0;
    padding: 0;
    min-width: 0;
  }
  .question {
    font-weight: 600;
    padding: 0;
  }
  .num {
    color: var(--color-caption);
    margin-right: 0.25rem;
  }
  textarea {
    border-width: 1px;
    resize: vertical;
    font-size: 1rem; /* 16px: iOS doesn't zoom in on focus */
  }
  textarea[aria-invalid='true'],
  fieldset.invalid .choices {
    border-color: var(--color-danger);
    box-shadow: inset 0 0 0 1px var(--color-danger);
  }
  .field-error {
    color: var(--color-danger);
    font-size: 0.875rem;
    font-weight: 500;
  }
  .optional {
    font-weight: 400;
    color: var(--color-caption);
    margin-left: 0.25rem;
  }
  .count {
    align-self: flex-end;
    font-size: 0.8125rem;
    color: var(--color-caption);
  }
  .choices {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    border: 1px solid transparent;
    border-radius: 0.75rem;
    margin-top: 0.5rem;
  }
  .choice {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-height: 44px; /* touch target */
    padding: 0 0.5rem;
    border-radius: 0.5rem;
    cursor: pointer;
  }
  .choice:hover {
    background: var(--color-input-bg);
  }
  .choice input {
    width: 1.25rem;
    height: 1.25rem;
    flex: none;
    /* The forms reset paints checked inputs with currentColor (blue by default). */
    color: var(--color-action);
    accent-color: var(--color-action);
  }
  .choice input:not(:checked) {
    border-color: var(--color-caption);
    background-color: var(--color-input-bg);
  }
  .choice input:checked {
    border-color: var(--color-action);
    background-color: var(--color-action);
  }
  .choice input:focus {
    --tw-ring-color: transparent;
    --tw-ring-shadow: 0 0 0 0 transparent;
    box-shadow: none;
  }
  .choice input:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
  .call {
    padding: 0.5rem;
    min-height: 44px;
  }
  .terms {
    border-top: 1px solid var(--color-input-border);
    padding-top: 1.25rem;
  }
  .terms-title {
    font-size: 1.0625rem;
    font-weight: 600;
    margin: 0 0 0.5rem;
  }
  .terms ul {
    list-style: disc;
    padding-left: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }
  .small {
    margin-top: 0.75rem;
    font-size: 0.875rem;
    color: var(--color-caption);
  }
  .link {
    color: var(--color-primary);
    font-weight: 500;
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .message {
    font-weight: 500;
  }
  .message:focus,
  .error:focus {
    outline: none;
  }
  .error {
    color: var(--color-danger);
    font-weight: 500;
  }
  .send {
    align-self: flex-start;
    min-height: 44px;
    padding: 0.625rem 1.75rem;
    border-radius: 0.75rem;
    font-weight: 600;
    background: var(--color-action);
    color: var(--color-on-action);
  }
  .send:hover:not(:disabled) {
    background: var(--color-action-hover);
  }
  .send:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
  .send:disabled {
    opacity: 0.6;
    cursor: progress;
  }
  @media (max-width: 639px) {
    .send {
      align-self: stretch;
    }
  }
</style>
