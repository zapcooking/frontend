<script lang="ts">
  /** My page → Your blog: shows how to connect a blog, and asks our server to look. */
  import { onDestroy, onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { getAuthManager } from '$lib/authManager';
  import { blogAddress, blogCode, codeHtml, linkHtml, siteOf } from '$lib/kitchenPage/blogAddress';
  import { signNip98AuthHeader } from '$lib/nip98';
  import { ndk, userPublickey } from '$lib/nostr';
  import { copyToClipboard } from '$lib/utils/share';

  export let pubkey: string;
  /** The zap.cooking name, if there is one and we could look it up. */
  export let name: string | null;

  const SIGN_MS = 60_000;
  const CHECK_MS = 40_000;

  let typed = '';
  /** The blog that's connected to their account. */
  let proven: string | null = null;
  let checking = false;
  let message = '';
  let problem = false;
  let copied = '';
  let gone = false;
  onDestroy(() => (gone = true));

  $: url = `/api/kitchen-page/${pubkey}/blog`;
  $: address = blogAddress(typed);
  $: site = address.ok ? address.site : '';

  let code = '';
  $: void showCode(site);
  async function showCode(forSite: string) {
    const made = forSite ? await blogCode(pubkey, forSite) : '';
    if (forSite === site) code = made;
  }

  onMount(async () => {
    try {
      const res = await fetch(url);
      if (res.ok) proven ??= (await res.json()).host;
    } catch (error) {
      console.warn('[my page] Could not look up the blog:', error);
    }
  });

  let messageEl: HTMLElement;
  function say(text: string, isProblem = true) {
    message = text;
    problem = isProblem;
    // On a phone, the bottom bar can be in the way.
    if (text) void tick().then(() => messageEl?.scrollIntoView({ block: 'nearest' }));
  }

  async function sign(bodyString: string): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await getAuthManager()?.ensureNip46SignerReady();
      return await Promise.race([
        signNip98AuthHeader(get(ndk), {
          method: 'POST',
          url: new URL(url, window.location.origin).toString(),
          bodyString
        }),
        new Promise<null>((done) => (timer = setTimeout(() => done(null), SIGN_MS)))
      ]);
    } catch (error) {
      console.warn('[my page] The check was not signed:', error);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function check() {
    if (checking) return;
    if (!address.ok) {
      say(
        address.reason === 'path'
          ? 'We can only check a blog that has its own address, like myblog.com. Blogs inside another website, like site.com/@name, aren’t supported yet.'
          : 'Enter your blog’s homepage address, like myblog.com.'
      );
      return;
    }
    const { host } = address;
    checking = true;
    say('', false);
    try {
      const body = JSON.stringify({ blog: typed });
      const Authorization = await sign(body);
      if (gone || get(userPublickey) !== pubkey) return;
      if (!Authorization) return say('We didn’t check, because the request wasn’t signed.');
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(CHECK_MS)
      });
      const answer = await res.json();
      if (!gone) show(answer, host);
    } catch (error) {
      console.error('[my page] Blog check failed:', error);
      if (!gone) say('We couldn’t finish the check. Try again.');
    } finally {
      checking = false;
    }
  }

  /** It sends visitors to another page of the same website, such as /en/. */
  const onSameSite = (to: string | undefined, host: string) =>
    !!to && siteOf(new URL(to).hostname) === siteOf(host);

  function show(answer: { state?: string; host?: string; to?: string }, host: string) {
    switch (answer.state) {
      case 'proven':
        proven = answer.host ?? host;
        return say(`Found it. ${proven} is connected to your account.`, false);
      case 'missing':
        if (proven && siteOf(proven) === siteOf(host)) {
          proven = null;
          return say(
            `We opened ${host} and didn’t find your link or code, so it’s no longer connected to your account. Put it back on the homepage, then try again. If your blog uses a cache, clear it first.`
          );
        }
        return say(
          `We opened ${host} and didn’t find your link or code. Check that it’s on the homepage, then try again. If your blog uses a cache, clear it first.`
        );
      case 'blocked':
        return say(
          `${host} doesn’t let our check in. Make sure your link or code is on the homepage, and someone at Zap Cooking will look for it by hand. If they find it, your blog will show here as connected.`
        );
      case 'taken':
        return say(
          `${host} is already connected to another Zap Cooking account. Someone at Zap Cooking will look into it.`
        );
      case 'moved':
        return say(
          onSameSite(answer.to, host)
            ? `${host} sends visitors to ${answer.to}. We can’t check a homepage that does that yet.`
            : `${host} sends visitors to ${answer.to}, so we couldn’t check it. If that’s your blog, enter its homepage address instead.`
        );
      case 'failed':
        return say(`We couldn’t load ${host}. Check the address, or try again later.`);
      case 'name-unknown':
        return say(
          'We couldn’t look up your zap.cooking name, so we can’t check the link. Try again.'
        );
      case 'member':
        return say('You need Cook+ to connect a blog.');
      case 'limit':
        return say('You’ve checked 10 times this hour. Try again in an hour.');
      default:
        return say('We couldn’t finish the check. Try again.');
    }
  }

  async function copy(what: string, text: string) {
    if (!(await copyToClipboard(text))) return say('Couldn’t copy that.');
    copied = what;
    setTimeout(() => (copied = ''), 3000);
  }
</script>

<section class="card" aria-labelledby="blog-heading">
  <h2 id="blog-heading" class="text-lg font-semibold">Your blog</h2>
  {#if proven}
    <p class="mt-1 text-sm">
      <strong class="break-all">{proven}</strong> is connected to your account.
    </p>
  {/if}
  <p class="mt-1 text-sm text-caption">
    Show that a blog is yours. Enter its address, add one of the lines we give you to its homepage,
    then tap Check. You can connect one blog at a time. Once we find the line, anyone can see that
    the blog is connected to your account.
  </p>

  <form class="mt-4 flex flex-col gap-4" on:submit|preventDefault={check} novalidate>
    <label class="flex flex-col gap-1 text-sm font-medium">
      Blog address
      <input
        type="text"
        inputmode="url"
        autocapitalize="none"
        autocomplete="url"
        spellcheck="false"
        placeholder="myblog.com"
        class="input"
        bind:value={typed}
        on:input={() => say('')}
        aria-describedby={message ? 'blog-message' : undefined}
      />
    </label>

    {#if site && code}
      {#if name}
        <div>
          <h3 class="!text-sm !font-medium">A link, anywhere on the homepage</h3>
          <code class="line">{linkHtml(name)}</code>
          <button
            type="button"
            class="pill"
            aria-label="Copy the link"
            on:click={() => copy('link', linkHtml(name ?? ''))}
            >{copied === 'link' ? 'Copied' : 'Copy'}</button
          >
        </div>
      {/if}
      <div>
        <h3 class="!text-sm !font-medium">
          {name ? 'Or a code' : 'A code'}, in the homepage’s <code>&lt;head&gt;</code> section
        </h3>
        <code class="line">{codeHtml(code)}</code>
        <button
          type="button"
          class="pill"
          aria-label="Copy the code"
          on:click={() => copy('code', codeHtml(code))}
          >{copied === 'code' ? 'Copied' : 'Copy'}</button
        >
      </div>
    {/if}

    <button type="submit" class="pill" aria-disabled={checking}
      >{checking ? 'Checking…' : 'Check'}</button
    >
  </form>
  <div role="status" class="message" bind:this={messageEl}>
    {#if message}<p id="blog-message" class="mt-3 text-sm" class:text-danger={problem}>{message}</p>
    {/if}
  </div>
</section>

<style>
  .card {
    padding: 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
  }
  .input {
    width: 100%;
    min-height: 2.75rem;
    /* Below 16px, iPhones zoom in when it's tapped. */
    font-size: 1rem;
    font-weight: 400;
  }
  .line {
    display: block;
    margin: 0.375rem 0 0.5rem;
    padding: 0.625rem 0.75rem;
    border-radius: 0.5rem;
    background: var(--color-input-bg);
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }
  .message {
    scroll-margin-bottom: 8rem;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    font-size: 0.875rem;
    font-weight: 500;
  }
  .pill[aria-disabled='true'] {
    opacity: 0.5;
  }
  .pill:focus-visible,
  .input:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
</style>
