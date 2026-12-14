<!--
  Brand guidelines — the web edition of the "Zap Cooking — Brand" Figma
  file. Artwork in /static/brand is exported from that file's master
  components; the wordmark started as the files the app ships at the root of
  /static. The 2023–2026 lockups (pan inside or above the name) are retired
  and live only on the Figma file's Archive page. The collage tiles are live: recent #foodstr
  posts and recipe covers fetched from relays on each visit, the same way the
  mobile apps' start screen fills its grid. Until they arrive (or if every
  relay fails) the tiles show 28 saved community photos, enough that no tile
  repeats.

  The tiles use fixed brand colors on purpose (a logo shown "on dark" is
  on Night in either theme); everything around them follows the theme.
-->
<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { page } from '$app/stores';
  import FoodTile from './FoodTile.svelte';
  import {
    cascadeStep,
    dealDeck,
    fetchFoodPhotos,
    readCachedPhotos,
    swapOne,
    writeCachedPhotos,
    type Deck
  } from './foodPhotos';
  import { copyToClipboard } from '$lib/clipboard';
  import { contrastRatio, contrastGrade } from './contrast';

  const TAGLINE = 'Food is Open Source';

  // This page's own link preview. The layout skips its generic tags for /brand
  // (see hasCustomOgTags) so these are the only ones scrapers see. The image is
  // served from whichever host rendered the page, so previews work on the fork's
  // deployment as well as on zap.cooking.
  const META_TITLE = 'Brand guidelines - Zap Cooking';
  const META_DESCRIPTION =
    'The Zap Cooking logo, colors, typography and community collage, with downloads and guidance for using them.';
  const CANONICAL = 'https://zap.cooking/brand';
  $: ogImage = `${$page.url.origin}/brand/og-brand.jpg`;

  type Bg = 'paper' | 'night' | 'grape' | 'grape-deep';
  type Variant = { name: string; file: string; bg: Bg; note: string };
  type LogoGroup = {
    id: string;
    title: string;
    desc: string;
    size: 'wide' | 'square' | 'small';
    variants: Variant[];
  };

  const logoGroups: LogoGroup[] = [
    {
      id: 'wordmark',
      title: 'Wordmark',
      desc: 'The primary logo. Use it wherever the name appears: the app header, splash screens, about pages, merch and presentations. The orange dot is part of the name.',
      size: 'wide',
      variants: [
        { name: 'On light backgrounds', file: 'wordmark-black.svg', bg: 'paper', note: 'Black letters' },
        { name: 'On dark backgrounds', file: 'wordmark-white.svg', bg: 'night', note: 'White letters' }
      ]
    },
    {
      id: 'icon',
      title: 'App icon',
      desc: 'The pan on its own. Use it for app icons, favicons, and anywhere the name is already visible nearby.',
      size: 'square',
      variants: [
        { name: 'Black outline', file: 'icon-black-outline.svg', bg: 'paper', note: 'White inside the ring, so it works on any background' },
        { name: 'White outline', file: 'icon-white-outline.svg', bg: 'grape-deep', note: 'Color and dark backgrounds' }
      ]
    },
    {
      id: 'round',
      title: 'Round mark',
      desc: 'The round mark drops the handle for circular crops and very small sizes.',
      size: 'small',
      variants: [
        { name: 'Round mark, black', file: 'round-mark-black.svg', bg: 'paper', note: 'Light backgrounds' },
        { name: 'Round mark, white', file: 'round-mark-white.svg', bg: 'night', note: 'Dark backgrounds' }
      ]
    },
    {
      id: 'one-color',
      title: 'One-color',
      desc: 'For places where the gradient can’t reproduce: embroidery, stamps, single-color print, and overlays on photos. White ring, white bolt, nothing else.',
      size: 'square',
      variants: [{ name: 'One-color', file: 'icon-one-color-outline.svg', bg: 'night', note: 'White on dark or on photos' }]
    }
  ];

  type Swatch = { name: string; hex: string; role: string; css?: string };

  const brandColors: Swatch[] = [
    { name: 'Chili', hex: '#FF0C1C', role: 'Gradient start. Small accents only.' },
    { name: 'Zap Amber', hex: '#FFAA00', role: 'Gradient end. Small accents only.' },
    { name: 'Ink', hex: '#000000', role: 'Logo outline and wordmark on light.' },
    { name: 'Paper', hex: '#FFFFFF', role: 'Logo outline and wordmark on dark, the bolt, and the pan’s inside.' },
    { name: 'Night', hex: '#131827', role: 'Primary dark background.' }
  ];

  const socialColors: Swatch[] = [
    { name: 'Grape', hex: '#9E00FF', role: 'Avatar background, outer edge.' },
    { name: 'Grape Deep', hex: '#6803A5', role: 'Deep purple background.' },
    { name: 'Lilac', hex: '#CDA5FF', role: 'Glow center.' }
  ];

  const productColors: Swatch[] = [
    { name: 'Action', hex: '#BD3C0B', role: 'Filled buttons.', css: '--color-action' },
    { name: 'Accent, light theme', hex: '#A73108', role: 'Links and accent text.', css: '--color-primary' },
    { name: 'Accent, dark theme', hex: '#FFB18B', role: 'Links and accent text.', css: '--color-primary' },
    { name: 'Text', hex: '#111827', role: 'Primary text; dark-theme background.', css: '--color-text-primary' },
    { name: 'Text secondary', hex: '#4B5563', role: 'Secondary text and captions.', css: '--color-text-secondary' },
    { name: 'Surface', hex: '#F9FAFB', role: 'Secondary background.', css: '--color-bg-secondary' },
    { name: 'Border', hex: '#E5E7EB', role: 'Inputs and dividers.', css: '--color-input-border' }
  ];

  const contrastPairs = [
    { label: 'Paper on Action', fg: '#FFFFFF', bg: '#BD3C0B' },
    { label: 'Accent on Paper', fg: '#A73108', bg: '#FFFFFF' },
    { label: 'Accent on Text (dark theme)', fg: '#FFB18B', bg: '#111827' },
    { label: 'Paper on Night', fg: '#FFFFFF', bg: '#131827' },
    { label: 'Ink on Zap Amber', fg: '#000000', bg: '#FFAA00' },
    { label: 'Paper on Chili', fg: '#FFFFFF', bg: '#FF0C1C' }
  ].map((p) => {
    const ratio = contrastRatio(p.fg, p.bg);
    return { ...p, ratio, grade: contrastGrade(ratio) };
  });

  const typeScale = [
    { name: 'Display XL', spec: 'Geologica Bold · 96 px · 100% · −2%', cls: 'ts-display-xl', sample: 'Cook it. Zap it.' },
    { name: 'Display L', spec: 'Geologica Bold · 56 px · 105% · −1.5%', cls: 'ts-display-l', sample: 'Recipes from friends' },
    { name: 'Display M', spec: 'Geologica Bold · 32 px · 115% · −1%', cls: 'ts-display-m', sample: 'Weeknight shakshuka' },
    { name: 'Tagline', spec: 'Geologica Bold · 60 px · 110% · −1%', cls: 'ts-tagline', sample: TAGLINE },
    { name: 'Heading S', spec: 'Albert Sans Bold · 20 px · 130%', cls: 'ts-heading-s', sample: 'Ingredients' },
    { name: 'Body L', spec: 'Albert Sans Regular · 20 px · 150%', cls: 'ts-body-l', sample: 'Share recipes with friends, tip the cooks you love, and keep your kitchen notes yours.' },
    { name: 'Body M', spec: 'Albert Sans Regular · 16 px · 150%', cls: 'ts-body-m', sample: 'Warm the oil over medium heat, add the onions, and cook until soft and golden, about eight minutes.' },
    { name: 'Label', spec: 'Albert Sans SemiBold · 13 px · 130% · +8% · caps', cls: 'ts-label', sample: '25 min · Serves 4' }
  ];

  // 28 recent #foodstr posts from cooks on Nostr, saved so the grid starts
  // full: shown until the live photos arrive, and kept if no relay answers.
  // There are more of them than collage tiles, so no photo shows twice.
  const savedPhotos = Array.from({ length: 28 }, (_, i) => `/brand/collage/tile-${String(i + 1).padStart(2, '0')}.jpg`);
  // Three clear rows plus a fourth that fades under the wordmark: six columns on
  // wider screens, four on phones (CSS hides the extras).
  const COLLAGE_COLS = 6;
  const COLLAGE_TILES = COLLAGE_COLS * 4;
  const PHONE_COLS = 3;
  const PHONE_TILES = PHONE_COLS * 4;
  // The intro opens on the same live grid: eight columns by three rows behind
  // the title (four columns on phones, CSS hides the extras).
  const HERO_TILES = 8 * 3;

  let pool = savedPhotos;
  let collageDeck: Deck = dealDeck(pool, COLLAGE_TILES, 0);
  let phoneDeck: Deck = dealDeck(pool, PHONE_TILES, 5);
  let heroDeck: Deck = dealDeck(pool, HERO_TILES, 12);
  let liveState: 'loading' | 'live' | 'cached' | 'saved' = 'loading';

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };
  const randomSlot = (n: number) => Math.floor(Math.random() * n);

  // A new photo set cascades in one tile after another, never showing a photo
  // twice on the way (see cascadeStep). Each cascade cancels the one before it
  // (the cached set and the fresh one can arrive close together) and ends by
  // setting the full dealt deck. The swap ticker waits until it's done so it
  // can't drop in a photo the cascade is about to place elsewhere.
  const CASCADE_STEP = 90;
  let generation = 0;
  let cascadeEnds = 0;

  function cascade(target: Deck, get: () => Deck, set: (d: Deck) => void, gen: number) {
    target.slots.forEach((_, i) =>
      later(() => {
        if (gen !== generation) return;
        set({ slots: cascadeStep(get().slots, target.slots, i), cursor: target.cursor });
      }, i * CASCADE_STEP)
    );
    later(() => {
      if (gen === generation) set({ slots: target.slots.slice(), cursor: target.cursor });
    }, target.slots.length * CASCADE_STEP);
  }

  function usePool(next: string[]) {
    pool = next;
    const gen = ++generation;
    cascadeEnds = Date.now() + Math.max(COLLAGE_TILES, HERO_TILES) * CASCADE_STEP + 200;
    cascade(dealDeck(next, COLLAGE_TILES, 0), () => collageDeck, (d) => (collageDeck = d), gen);
    cascade(dealDeck(next, PHONE_TILES, COLLAGE_TILES), () => phoneDeck, (d) => (phoneDeck = d), gen);
    cascade(dealDeck(next, HERO_TILES, COLLAGE_TILES + PHONE_TILES), () => heroDeck, (d) => (heroDeck = d), gen);
  }

  /** A photo that won't load leaves the pool, and its tile gets the next one. */
  function dropPhoto(which: 'collage' | 'phone' | 'hero', slot: number, url: string) {
    pool = pool.filter((u) => u !== url);
    if (which === 'collage') collageDeck = swapOne(collageDeck, pool, () => slot);
    else if (which === 'hero') heroDeck = swapOne(heroDeck, pool, () => slot);
    else phoneDeck = swapOne(phoneDeck, pool, () => slot);
  }

  onMount(() => {
    const cached = readCachedPhotos(localStorage);
    // A set smaller than the grid would repeat tiles, so it isn't used.
    if (cached.length > COLLAGE_TILES) usePool(cached);

    // One tile at a time, never the whole grid: the rule this page sets out.
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let tick = 0;
    const ticker = reduceMotion
      ? undefined
      : setInterval(() => {
          if (document.hidden || Date.now() < cascadeEnds) return;
          tick++;
          collageDeck = swapOne(collageDeck, pool, randomSlot);
          if (tick % 2 === 0) phoneDeck = swapOne(phoneDeck, pool, randomSlot);
          else heroDeck = swapOne(heroDeck, pool, randomSlot);
        }, 1200);

    fetchFoodPhotos()
      .catch(() => [])
      .then((fresh) => {
        if (fresh.length > COLLAGE_TILES) {
          writeCachedPhotos(localStorage, fresh);
          usePool(fresh);
          liveState = 'live';
        } else {
          liveState = cached.length > COLLAGE_TILES ? 'cached' : 'saved';
        }
      });

    return () => clearInterval(ticker);
  });
  onDestroy(() => timers.forEach((t) => clearTimeout(t)));

  const photoRules = [
    {
      title: 'Real cooks',
      body: 'Every tile is a post from a person on Nostr: their kitchen, their table, their market. Never stock photography, never AI-generated food.'
    },
    {
      title: 'Right now',
      body: 'Pick recent posts. The collage should feel like tonight’s dinner around the world, not a catalog. When fresher posts arrive, swap them in.'
    },
    {
      title: 'Around the world',
      body: 'Mix cuisines, countries and settings: home stoves, street stalls, market crates, feasts and snacks. If every tile looks alike, look further.'
    },
    {
      title: 'As it was served',
      body: 'No heavy filters or color grading. Hands, crumbs and mismatched plates are welcome; they are what make it real.'
    },
    {
      title: 'Credit the cook',
      body: 'Link each tile back to its post where the medium allows. Ask before using a photo in print or merch, and zap the cooks whose food you feature.'
    }
  ];

  const avatars = [
    { name: 'Purple glow', file: 'avatar-purple-glow.png' },
    { name: 'Night', file: 'avatar-night.png' },
    { name: 'Deep purple', file: 'avatar-deep-purple.png' }
  ];

  const sections = [
    ['logo', 'Logo'],
    ['color', 'Color'],
    ['typography', 'Typography'],
    ['community', 'Community'],
    ['applications', 'Applications']
  ];

  // Copy a hex value; the shared helper toasts success or failure, and the
  // swatch itself shows "Copied" briefly.
  let copied = '';
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  async function copyHex(hex: string) {
    const ok = await copyToClipboard(hex, 'the hex value is printed under the swatch');
    clearTimeout(copyTimer);
    copied = ok ? hex : '';
    if (ok) copyTimer = setTimeout(() => (copied = ''), 1600);
  }
  onDestroy(() => clearTimeout(copyTimer));

  const isLight = (hex: string) => contrastRatio(hex, '#000000') > contrastRatio(hex, '#FFFFFF');
</script>

<svelte:head>
  <title>{META_TITLE}</title>
  <meta name="description" content={META_DESCRIPTION} />
  <link rel="canonical" href={CANONICAL} />
  <meta property="og:title" content={META_TITLE} />
  <meta property="og:description" content={META_DESCRIPTION} />
  <meta property="og:type" content="website" />
  <meta property="og:url" content={CANONICAL} />
  <meta property="og:image" content={ogImage} />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:image:alt" content="Zap Cooking brand: the wordmark over a collage of community food photos" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content={META_TITLE} />
  <meta name="twitter:description" content={META_DESCRIPTION} />
  <meta name="twitter:image" content={ogImage} />
  <link
    rel="preload"
    href="/fonts/geologica-700-latin.woff2"
    as="font"
    type="font/woff2"
    crossorigin="anonymous"
  />
</svelte:head>

<main class="brand" aria-labelledby="brand-heading">
  <header class="hero">
    <ul class="hero-tiles" role="list" aria-hidden="true">
      {#each Array(HERO_TILES) as _, i (i)}
        <li>
          <FoodTile src={heroDeck.slots[i]} on:failed={(e) => dropPhoto('hero', i, e.detail)} />
        </li>
      {/each}
    </ul>
    <img class="hero-logo" src="/brand/wordmark-white.svg" alt="Zap Cooking" width="917" height="123" />
    <div class="hero-copy">
      <p class="eyebrow eyebrow-on-dark">Brand guidelines</p>
      <h1 id="brand-heading">{TAGLINE}</h1>
      <p class="lede">
        Zap Cooking is a kitchen shared by cooks all over the world on Nostr. Here is how to use
        the logo, colors, type and community collage. Every file can be downloaded and used to talk
        about Zap Cooking.
      </p>
    </div>
  </header>

  <nav class="toc" aria-label="On this page">
    {#each sections as [id, label], i (id)}
      <a href={`#${id}`}><span class="toc-num">0{i + 1}</span>{label}</a>
    {/each}
  </nav>

  <!-- 01 Logo -->
  <section id="logo" class="chapter" aria-labelledby="logo-heading">
    <header class="chapter-head">
      <p class="eyebrow">01</p>
      <h2 id="logo-heading">Logo</h2>
      <p class="chapter-intro">
        The Zap Cooking mark is a cast-iron pan holding a lightning bolt: cooking, powered by zaps.
        The wordmark is the primary logo; the pan stands alone as the app icon and round mark. The
        2023–2026 lockups that set the pan inside or above the name are phased out for new work from
        2027. The bolt is always white, and when the ring is black the inside of the pan is white too.
      </p>
    </header>

    {#each logoGroups as group (group.id)}
      <div class="block">
        <h3>{group.title}</h3>
        <p class="block-desc">{group.desc}</p>
        <ul class={`grid grid-${group.size}`} role="list">
          {#each group.variants as v (v.file)}
            <li class="card">
              <div class={`tile tile-${v.bg} tile-${group.size}`}>
                <img src={`/brand/${v.file}`} alt={`${group.title}, ${v.name.toLowerCase()}`} loading="lazy" />
                <a
                  class="dl"
                  href={`/brand/${v.file}`}
                  download
                  aria-label={`Download ${group.title}, ${v.name.toLowerCase()} (SVG)`}>SVG</a
                >
              </div>
              <div class="card-meta">
                <p class="card-title">{v.name}</p>
                <p class="card-note">{v.note}</p>
              </div>
            </li>
          {/each}
        </ul>
      </div>
    {/each}

    <div class="block">
      <h3>Clear space & minimum size</h3>
      <div class="rules">
        <div class="tile tile-paper clear-space-tile">
          <div class="clear-space-zone">
            <img src="/brand/wordmark-black.svg" alt="Wordmark inside its clear-space zone" loading="lazy" />
          </div>
        </div>
        <dl class="rule-list">
          <div>
            <dt>Clear space</dt>
            <dd>
              Keep empty space around the logo equal to half its height on every side (the dashed
              zone). Text, edges and other logos stay outside it.
            </dd>
          </div>
          <div>
            <dt>Minimum size</dt>
            <dd>Wordmark: 96 px wide. App icon: 24 px. Below 24 px, use the round mark.</dd>
          </div>
          <div>
            <dt>Backgrounds</dt>
            <dd>
              Black versions on light backgrounds, white versions on dark ones. On photos, place the
              logo over a calm, dark area or a Night scrim.
            </dd>
          </div>
        </dl>
      </div>
    </div>

    <div class="block">
      <h3>Don’ts</h3>
      <p class="block-desc">The logo only works when it is left alone.</p>
      <ul class="grid grid-donts" role="list">
        <li class="card">
          <div class="tile tile-paper tile-small dont">
            <span class="dont-badge" aria-hidden="true">×</span>
            <img class="dont-small" src="/brand/donts/black-bolt.svg" alt="" loading="lazy" />
          </div>
          <p class="card-title">Don’t make the bolt black</p>
        </li>
        <li class="card">
          <div class="tile tile-grape tile-small dont">
            <span class="dont-badge" aria-hidden="true">×</span>
            <img class="dont-small" src="/brand/donts/see-through-pan.svg" alt="" loading="lazy" />
          </div>
          <p class="card-title">Don’t leave a black-ring pan see-through</p>
        </li>
        <li class="card">
          <div class="tile tile-paper tile-small dont">
            <span class="dont-badge" aria-hidden="true">×</span>
            <img class="dont-rotate" src="/brand/wordmark-black.svg" alt="" loading="lazy" />
          </div>
          <p class="card-title">Don’t rotate or skew it</p>
        </li>
        <li class="card">
          <div class="tile tile-night tile-small dont">
            <span class="dont-badge" aria-hidden="true">×</span>
            <img src="/brand/wordmark-black.svg" alt="" loading="lazy" />
          </div>
          <p class="card-title">Don’t use black on dark or white on light</p>
        </li>
        <li class="card">
          <div class="tile tile-paper tile-small dont">
            <span class="dont-badge" aria-hidden="true">×</span>
            <img class="dont-effect" src="/brand/wordmark-black.svg" alt="" loading="lazy" />
          </div>
          <p class="card-title">Don’t add shadows, outlines or effects</p>
        </li>
        <li class="card">
          <div class="tile tile-paper tile-small dont">
            <span class="dont-badge" aria-hidden="true">×</span>
            <span class="dont-retype">
              <img src="/brand/icon-black-outline.svg" alt="" width="36" height="36" loading="lazy" />
              <span>Zap Cooking</span>
            </span>
          </div>
          <p class="card-title">Don’t retype the wordmark in a font</p>
        </li>
      </ul>
    </div>
  </section>

  <!-- 02 Color -->
  <section id="color" class="chapter" aria-labelledby="color-heading">
    <header class="chapter-head">
      <p class="eyebrow">02</p>
      <h2 id="color-heading">Color</h2>
      <p class="chapter-intro">
        Fire on a dark stove. The flame gradient lives in the mark, Ink, Paper and Night carry the
        layouts, and purple belongs to social.
      </p>
    </header>

    <div class="block">
      <h3>Brand colors</h3>
      <div class="flame">
        <p class="flame-name">Flame gradient</p>
        <p class="flame-spec">Chili #FF0C1C → Zap Amber #FFAA00 · the fill inside the pan</p>
      </div>
      <ul class="swatches swatches-5" role="list">
        {#each brandColors as c (c.name)}
          <li>
            <button
              type="button"
              class="chip"
              class:chip-light={isLight(c.hex)}
              style={`background:${c.hex}`}
              on:click={() => copyHex(c.hex)}
              aria-label={`Copy ${c.name} ${c.hex}`}
            >
              <span class="chip-copy">{copied === c.hex ? 'Copied' : 'Copy'}</span>
            </button>
            <div class="swatch-text">
              <p class="card-title">{c.name}</p>
              <p class="hex">{c.hex}</p>
              <p class="card-note">{c.role}</p>
            </div>
          </li>
        {/each}
      </ul>
    </div>

    <div class="block">
      <h3>Social purples</h3>
      <p class="block-desc">Backgrounds for profile pictures and social posts. Not used in the product UI.</p>
      <ul class="swatches swatches-4" role="list">
        <li>
          <div class="chip chip-glow" role="img" aria-label="Grape glow radial gradient"></div>
          <div class="swatch-text">
            <p class="card-title">Grape glow</p>
            <p class="hex">Radial</p>
            <p class="card-note">Lilac → Grape, behind the avatar.</p>
          </div>
        </li>
        {#each socialColors as c (c.name)}
          <li>
            <button
              type="button"
              class="chip"
              class:chip-light={isLight(c.hex)}
              style={`background:${c.hex}`}
              on:click={() => copyHex(c.hex)}
              aria-label={`Copy ${c.name} ${c.hex}`}
            >
              <span class="chip-copy">{copied === c.hex ? 'Copied' : 'Copy'}</span>
            </button>
            <div class="swatch-text">
              <p class="card-title">{c.name}</p>
              <p class="hex">{c.hex}</p>
              <p class="card-note">{c.role}</p>
            </div>
          </li>
        {/each}
      </ul>
    </div>

    <div class="block">
      <h3>Product UI</h3>
      <p class="block-desc">
        The app’s own tokens, mirrored from <code>src/lib/themes/palettes.css</code>. Change them in
        code first, then update this guide to match.
      </p>
      <ul class="swatches swatches-4" role="list">
        {#each productColors as c (c.name)}
          <li>
            <button
              type="button"
              class="chip"
              class:chip-light={isLight(c.hex)}
              style={`background:${c.hex}`}
              on:click={() => copyHex(c.hex)}
              aria-label={`Copy ${c.name} ${c.hex}`}
            >
              <span class="chip-copy">{copied === c.hex ? 'Copied' : 'Copy'}</span>
            </button>
            <div class="swatch-text">
              <p class="card-title">{c.name}</p>
              <p class="hex">{c.hex}</p>
              <p class="card-note">{c.role}</p>
            </div>
          </li>
        {/each}
      </ul>
    </div>

    <div class="block">
      <h3>Contrast</h3>
      <p class="block-desc">
        WCAG 2 contrast, calculated from the hex values. AA needs 4.5:1 for body text and 3:1 for
        large text and icons.
      </p>
      <ul class="grid grid-square" role="list">
        {#each contrastPairs as p (p.label)}
          <li class="card">
            <div class="contrast-sample" style={`background:${p.bg};color:${p.fg}`}>Aa Zap it</div>
            <div class="card-meta">
              <p class="card-title">{p.label}</p>
              <p class="hex">{p.ratio.toFixed(1)}:1 · {p.grade}</p>
            </div>
          </li>
        {/each}
      </ul>
    </div>

    <div class="block">
      <h3>Usage</h3>
      <ul class="bullets">
        <li>
          Ink, Paper and Night carry most layouts. The flame gradient is for the mark and small
          accents, never large backgrounds or body text.
        </li>
        <li>Purples are for social backgrounds only, not the product UI.</li>
        <li>
          Don’t put Paper text on Chili or Zap Amber at body sizes. Use Ink on Amber, or move the
          text onto Night.
        </li>
      </ul>
    </div>
  </section>

  <!-- 03 Typography -->
  <section id="typography" class="chapter" aria-labelledby="type-heading">
    <header class="chapter-head">
      <p class="eyebrow">03</p>
      <h2 id="type-heading">Typography</h2>
      <p class="chapter-intro">
        Two typefaces do the work: Geologica for loud, short lines and Albert Sans for everything
        you read. The wordmark is neither. It is artwork.
      </p>
    </header>

    <div class="block">
      <h3>Typefaces</h3>
      <ul class="faces" role="list">
        <li class="face">
          <span class="face-aa face-geologica" aria-hidden="true">Aa</span>
          <div class="face-text">
            <p class="eyebrow">Display</p>
            <p class="face-name">Geologica</p>
            <p class="card-note">Headlines, taglines, share cards and banners. Bold (700), set tight.</p>
            <a class="face-link" href="https://fonts.google.com/specimen/Geologica" target="_blank" rel="noopener noreferrer">Google Fonts · OFL</a>
          </div>
        </li>
        <li class="face">
          <span class="face-aa face-albert" aria-hidden="true">Aa</span>
          <div class="face-text">
            <p class="eyebrow">Text & UI</p>
            <p class="face-name">Albert Sans</p>
            <p class="card-note">Product UI and body copy. Self-hosted as a variable font (100–900) in the app.</p>
            <a class="face-link" href="https://fonts.google.com/specimen/Albert+Sans" target="_blank" rel="noopener noreferrer">Google Fonts · OFL</a>
          </div>
        </li>
        <li class="face">
          <span class="face-aa face-orbitron" aria-hidden="true">Aa</span>
          <div class="face-text">
            <p class="eyebrow">Timers only</p>
            <p class="face-name">Orbitron</p>
            <p class="card-note">Cooking timer displays in the app. Never for marketing or headlines.</p>
            <a class="face-link" href="https://fonts.google.com/specimen/Orbitron" target="_blank" rel="noopener noreferrer">Google Fonts · OFL</a>
          </div>
        </li>
      </ul>
    </div>

    <div class="block">
      <h3>The wordmark is artwork</h3>
      <p class="block-desc">
        ZAP.COOKING is lettered in
        <a href="https://blambot.com/products/whoopass" target="_blank" rel="noopener noreferrer">Whoopass</a>
        by Blambot, used under a Blambot basic commercial license. Always use the wordmark file.
        Never type it out.
      </p>
      <div class="tile tile-night wordmark-tile">
        <img src="/brand/wordmark-white.svg" alt="The Zap Cooking wordmark" loading="lazy" />
      </div>
    </div>

    <div class="block">
      <h3>Type scale</h3>
      <ul class="scale" role="list">
        {#each typeScale as t (t.name)}
          <li>
            <div class="scale-spec">
              <p class="card-title">{t.name}</p>
              <p class="card-note">{t.spec}</p>
            </div>
            <p class={`scale-sample ${t.cls}`}>{t.sample}</p>
          </li>
        {/each}
      </ul>
    </div>

    <div class="block">
      <h3>Tagline</h3>
      <p class="block-desc">
        Set in Geologica Bold. “{TAGLINE}” replaced “Food. Friends. Freedom.” in December 2026.
      </p>
      <div class="grid grid-wide">
        <div class="tile tile-paper tagline-tile"><p class="ts-tagline">{TAGLINE}</p></div>
        <div class="tile tile-night tagline-tile"><p class="ts-tagline">{TAGLINE}</p></div>
      </div>
    </div>
  </section>

  <!-- 04 Community -->
  <section id="community" class="chapter" aria-labelledby="community-heading">
    <header class="chapter-head">
      <p class="eyebrow">04</p>
      <h2 id="community-heading">Community</h2>
      <p class="chapter-intro">
        The best thing about Zap Cooking is the people cooking on it. Every day, cooks around the
        world post what they are making, eating and enjoying, and every plate is a reason to try
        something new. The brand’s job is to show them.
      </p>
    </header>

    <div class="block">
      <h3>The collage</h3>
      <p class="block-desc">
        A grid of real dishes from real cooks on Nostr, set on Night. It is the face of the
        community: on the profile banner, in the app, and anywhere Zap Cooking introduces itself.
        The tiles below are live, pulled from recent posts the way the app’s start screen is.
      </p>
      <div class="collage">
        <ul class="collage-grid" role="list">
          {#each Array(COLLAGE_TILES) as _, i (i)}
            <li>
              <FoodTile src={collageDeck.slots[i]} on:failed={(e) => dropPhoto('collage', i, e.detail)} />
            </li>
          {/each}
        </ul>
        <div class="collage-lockup">
          <img src="/brand/wordmark-white.svg" alt="Zap Cooking" />
          <p>{TAGLINE}</p>
        </div>
      </div>
      <p class="live-status" aria-live="polite">
        <span class="live-dot" class:live-dot-off={liveState !== 'live'} aria-hidden="true"></span>
        {#if liveState === 'live'}
          Live from Nostr: recent #foodstr posts and recipe covers, {pool.length} photos from cooks
          around the world.
        {:else if liveState === 'loading'}
          Fetching recent posts from Nostr…
        {:else if liveState === 'cached'}
          Relays didn’t answer, so these are the photos from your last visit.
        {:else}
          Relays didn’t answer, so these are saved photos from cooks on Nostr.
        {/if}
      </p>
    </div>

    <div class="block">
      <h3>A tile, not a picture</h3>
      <p class="block-desc">
        The collage is built from tiles, so it can be as big as a banner or as small as a card on a
        phone. The same tile shows up across the app wherever cooking is happening.
      </p>
      <div class="tile-system">
        <div class="phone" aria-label="Example: the collage as a card in the mobile app" role="img">
          <div class="phone-card">
            <p class="phone-eyebrow"><span class="live-dot" aria-hidden="true"></span>Cooking now</p>
            <p class="phone-title">Around the world on Nostr</p>
            <div class="phone-grid">
              {#each Array(PHONE_TILES) as _, i (i)}
                <FoodTile src={phoneDeck.slots[i]} on:failed={(e) => dropPhoto('phone', i, e.detail)} />
              {/each}
            </div>
          </div>
        </div>
        <dl class="rule-list">
          <div>
            <dt>The tile</dt>
            <dd>
              A square photo that fills its frame. Corners round at about 8% of the tile’s width,
              and tiles sit about 3% apart on Night.
            </dd>
          </div>
          <div>
            <dt>Sizes</dt>
            <dd>
              Three or four columns on a phone, with tiles no smaller than 88 px. On wider screens,
              as many columns as fit at 120 to 180 px. Tiles crop to square; they never stretch.
            </dd>
          </div>
          <div>
            <dt>Type on the collage</dt>
            <dd>
              Fade the tiles into Night wherever the wordmark or text sits. Type never goes on a raw
              photo.
            </dd>
          </div>
          <div>
            <dt>Where it lives</dt>
            <dd>
              Profile banners, the home feed, onboarding, empty states, recipe packs and share cards.
            </dd>
          </div>
          <div>
            <dt>Live</dt>
            <dd>
              Tiles come straight from recent posts, like the ones on this page. Swap in new ones
              one at a time with a gentle crossfade, never by reshuffling the whole grid.
            </dd>
          </div>
        </dl>
      </div>
    </div>

    <div class="block">
      <h3>Choosing photos</h3>
      <p class="block-desc">What goes in the collage says who Zap Cooking is for: everyone who cooks.</p>
      <ol class="principles" role="list">
        {#each photoRules as r, i (r.title)}
          <li>
            <span class="principle-num" aria-hidden="true">{i + 1}</span>
            <div>
              <p class="card-title">{r.title}</p>
              <p class="card-note">{r.body}</p>
            </div>
          </li>
        {/each}
      </ol>
    </div>
  </section>

  <!-- 05 Applications -->
  <section id="applications" class="chapter" aria-labelledby="apps-heading">
    <header class="chapter-head">
      <p class="eyebrow">05</p>
      <h2 id="apps-heading">Applications</h2>
      <p class="chapter-intro">
        The brand out in the world: profile pictures, link previews and banners.
      </p>
    </header>

    <div class="block">
      <h3>Profile pictures</h3>
      <p class="block-desc">
        Square 800 × 800 artwork. Most platforms crop to a circle, so the mark stays centered with room around the handle.
      </p>
      <ul class="grid grid-avatars" role="list">
        {#each avatars as a (a.file)}
          <li class="card">
            <div class="media">
              <img class="avatar" src={`/brand/${a.file}`} alt={`${a.name} profile picture`} width="800" height="800" loading="lazy" />
              <a class="dl" href={`/brand/${a.file}`} download aria-label={`Download ${a.name} profile picture (PNG)`}>PNG</a>
            </div>
            <div class="card-meta">
              <p class="card-title">{a.name}</p>
              <p class="card-note">800 × 800</p>
            </div>
          </li>
        {/each}
      </ul>
    </div>

    <div class="block">
      <h3>Link previews</h3>
      <p class="block-desc">
        Open Graph and X/Twitter card images, 1200 × 675. Keep the logo and tagline inside the center
        two-thirds; some apps crop the edges.
      </p>
      <ul class="grid grid-wide" role="list">
        <li class="card">
          <div class="media">
            <img class="preview" src="/brand/share-card-dark.png" alt={`Link preview: the wordmark over “${TAGLINE}”`} width="1200" height="675" loading="lazy" />
            <a class="dl" href="/brand/share-card-dark.png" download aria-label="Download the link preview (PNG)">PNG</a>
          </div>
          <div class="card-meta">
            <p class="card-title">Night (current)</p>
            <p class="card-note">Ships as static/social-share.png</p>
          </div>
        </li>
      </ul>
    </div>

    <div class="block">
      <h3>Profile banner</h3>
      <p class="block-desc">
        Header image for Nostr profiles and other social accounts, 1500 × 500, built from the
        community collage. Avatars overlap the lower left on most clients, so keep that corner quiet.
      </p>
      <div class="card">
        <div class="media">
          <img class="preview" src="/brand/banner.jpg" alt="Banner: the community collage behind the wordmark and tagline" width="1500" height="500" loading="lazy" />
          <a class="dl" href="/brand/banner.jpg" download aria-label="Download the profile banner (JPG)">JPG</a>
        </div>
        <div class="card-meta">
          <p class="card-title">Recipe collage banner</p>
          <p class="card-note">1500 × 500</p>
        </div>
      </div>
    </div>
  </section>
</main>

<style>
  @font-face {
    font-family: 'Geologica';
    font-style: normal;
    font-weight: 700;
    font-display: swap;
    src: url('/fonts/geologica-700-latin.woff2') format('woff2');
    unicode-range:
      U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329,
      U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;
  }

  .brand {
    --night: #131827;
    --paper: #ffffff;
    /* Night panels in the light theme. In the dark theme the app's own background
       is a near-identical navy, so the panels take the page color instead of
       sitting beside it as a second, almost-matching blue. */
    --ground: var(--night);
    --display: 'Geologica', 'Albert Sans', ui-sans-serif, system-ui, sans-serif;
    --hairline: var(--color-input-border);
    max-width: 1080px;
    margin: 0 auto;
    padding: 8px 0 48px;
    color: var(--color-text-primary);
    font-family: 'Albert Sans', ui-sans-serif, system-ui, sans-serif;
  }
  :global(html.dark) .brand {
    --ground: var(--color-bg-primary);
  }
  .brand p {
    margin: 0;
  }

  /* Hero: the intro opens on the live collage, faded into Night under the title. */
  .hero {
    position: relative;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 20px;
    padding: 0 20px 36px;
    border-radius: 20px;
    background: var(--ground);
    color: var(--paper);
    text-align: center;
  }
  .hero-tiles {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 5px;
    width: calc(100% + 40px);
    margin: 0 -20px -34%;
    padding: 0;
    list-style: none;
  }
  /* Phones: four columns by three rows. */
  .hero-tiles li:nth-child(n + 13) {
    display: none;
  }
  .hero::before {
    /* Fade the lower rows into Night so the title reads. */
    content: '';
    position: absolute;
    inset: 0;
    z-index: 1;
    background: linear-gradient(
      to bottom,
      transparent 0%,
      transparent 18%,
      color-mix(in srgb, var(--ground) 70%, transparent) 38%,
      color-mix(in srgb, var(--ground) 94%, transparent) 54%,
      var(--ground) 66%
    );
    pointer-events: none;
  }
  .hero-logo,
  .hero-copy {
    position: relative;
    z-index: 2;
  }
  .hero-logo {
    width: min(300px, 76%);
    height: auto;
    filter: drop-shadow(0 2px 14px rgba(19, 24, 39, 0.7));
  }
  .hero-copy {
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .hero h1 {
    /* app.css colors every h1 with the theme's text color; the hero is always Night. */
    color: var(--paper);
    margin: 8px 0 12px;
    font-family: var(--display);
    font-weight: 700;
    font-size: clamp(38px, 6vw, 64px);
    line-height: 1.02;
    letter-spacing: -0.02em;
    text-wrap: balance;
  }
  .lede {
    max-width: 52ch;
    font-size: 17px;
    line-height: 1.5;
    opacity: 0.85;
  }
  @media (min-width: 700px) {
    .hero-tiles {
      grid-template-columns: repeat(8, minmax(0, 1fr));
      gap: 6px;
      margin-bottom: -17%;
    }
    .hero-tiles li:nth-child(n + 13) {
      display: block;
    }
  }
  @media (min-width: 900px) {
    .hero {
      gap: 24px;
      padding: 0 56px 56px;
      border-radius: 24px;
    }
    .hero-tiles {
      width: calc(100% + 112px);
      margin-left: -56px;
      margin-right: -56px;
    }
    .hero-logo {
      width: 420px;
    }
    .lede {
      font-size: 18px;
    }
  }

  .eyebrow {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-primary);
  }
  .eyebrow-on-dark {
    color: #ffb18b;
  }

  /* Contents: one scrolling row on phones, wrapping pills on wider screens */
  .toc {
    display: flex;
    gap: 8px;
    margin: 20px 0 8px;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .toc::-webkit-scrollbar {
    display: none;
  }
  .toc a {
    flex: none;
    display: inline-flex;
    align-items: baseline;
    gap: 8px;
    padding: 8px 14px;
    border: 1px solid var(--hairline);
    border-radius: 999px;
    font-weight: 600;
    font-size: 15px;
    color: var(--color-text-primary);
    text-decoration: none;
    transition: border-color 140ms ease, background-color 140ms ease;
  }
  .toc a:hover {
    border-color: var(--color-primary);
    background: var(--color-hover-bg);
  }
  .toc-num {
    font-size: 12px;
    color: var(--color-text-secondary);
  }
  @media (min-width: 700px) {
    .toc {
      flex-wrap: wrap;
      overflow: visible;
    }
  }

  /* Chapters */
  .chapter {
    padding-top: 48px;
    scroll-margin-top: calc(var(--header-h) + 16px);
  }
  .chapter-head {
    padding-bottom: 20px;
    border-bottom: 1px solid var(--hairline);
  }
  .chapter-head h2 {
    margin: 6px 0 12px;
    font-family: var(--display);
    font-weight: 700;
    font-size: clamp(40px, 6vw, 64px);
    line-height: 1;
    letter-spacing: -0.02em;
  }
  .chapter-intro {
    max-width: 60ch;
    font-size: 17px;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }
  .block {
    margin-top: 36px;
  }
  @media (min-width: 700px) {
    .chapter {
      padding-top: 64px;
    }
    .chapter-head {
      padding-bottom: 24px;
    }
    .chapter-intro {
      font-size: 18px;
    }
    .block {
      margin-top: 48px;
    }
  }
  .block h3 {
    margin: 0 0 6px;
    font-family: var(--display);
    font-weight: 700;
    font-size: 24px;
    letter-spacing: -0.01em;
  }
  .block-desc {
    max-width: 62ch;
    margin-bottom: 20px !important;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }
  .block-desc a {
    color: var(--color-text-primary);
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .block-desc a:hover {
    color: var(--color-primary);
  }
  .block h3 + .rules,
  .block h3 + .flame,
  .block h3 + .scale,
  .block h3 + .faces,
  .block h3 + .bullets {
    margin-top: 20px;
  }

  /* Grids */
  .grid {
    display: grid;
    gap: 20px 14px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .grid-wide {
    grid-template-columns: 1fr;
  }
  .grid-square,
  .grid-small,
  .grid-donts {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .grid-avatars {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  @media (min-width: 700px) {
    .grid {
      gap: 20px;
    }
    .grid-wide {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .grid-square,
    .grid-donts {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
    .grid-small {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }

  .card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .card-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .card-title {
    font-weight: 700;
    font-size: 15px;
    line-height: 1.3;
  }
  .card-note {
    font-size: 14px;
    line-height: 1.45;
    color: var(--color-text-secondary);
  }

  /* Download pill, pinned to the artwork's corner so the caption gets the full width */
  .media {
    position: relative;
  }
  .dl {
    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 1;
    padding: 4px 9px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.94);
    box-shadow: 0 0 0 1px rgba(17, 24, 39, 0.12), 0 1px 3px rgba(17, 24, 39, 0.18);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.04em;
    color: #111827;
    text-decoration: none;
    transition: background-color 140ms ease, color 140ms ease;
  }
  .dl::before {
    content: '↓ ';
  }
  .dl:hover,
  .dl:focus-visible {
    background: #111827;
    color: #fff;
  }

  /* Tiles — fixed brand backgrounds in both themes */
  .tile {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 14px;
    overflow: hidden;
  }
  .tile-paper {
    background: var(--paper);
    box-shadow: inset 0 0 0 1px #e5e7eb;
  }
  .tile-night {
    background: var(--ground);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14);
  }
  .tile-grape {
    background: #9e00ff;
  }
  .tile-grape-deep {
    background: #6803a5;
  }
  .tile-wide {
    aspect-ratio: 584 / 340;
    padding: 12%;
  }
  .tile-wide img {
    width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  .tile-square {
    aspect-ratio: 1 / 0.85;
  }
  .tile-square img {
    width: 55%;
  }
  .tile-small {
    aspect-ratio: 1 / 0.9;
  }
  .tile-small img {
    width: 62%;
  }

  /* Clear space */
  .rules {
    display: grid;
    gap: 28px;
  }
  @media (min-width: 800px) {
    .rules {
      grid-template-columns: 1fr 1fr;
      align-items: center;
      gap: 48px;
    }
  }
  .clear-space-tile {
    aspect-ratio: 584 / 340;
  }
  .clear-space-zone {
    /* The zone's padding is half the logo's height (logo is 290 / 1080 of its width). */
    --logo-w: min(260px, 56vw);
    padding: calc(var(--logo-w) * 290 / 1080 / 2);
    border: 1.5px dashed #ff0c1c;
    background: rgba(255, 12, 28, 0.06);
  }
  .clear-space-zone img {
    display: block;
    width: var(--logo-w);
  }
  .rule-list {
    display: grid;
    gap: 20px;
    margin: 0;
  }
  .rule-list dt {
    font-weight: 700;
    margin-bottom: 4px;
  }
  .rule-list dd {
    margin: 0;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }

  /* Don'ts */
  .dont img {
    width: 78%;
  }
  .dont .dont-small {
    width: 46%;
  }
  .dont-badge {
    position: absolute;
    top: 10px;
    left: 10px;
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: #ff0c1c;
    color: #fff;
    font-weight: 700;
    font-size: 19px;
    line-height: 1;
  }
  .dont-rotate {
    transform: rotate(-12deg);
  }
  .dont-effect {
    filter: drop-shadow(4px 4px 0 rgba(158, 0, 255, 0.9));
  }
  .dont-retype {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-family: var(--display);
    font-weight: 700;
    font-size: clamp(15px, 2vw, 22px);
    color: #111827;
  }
  .dont-retype img {
    width: 30px;
  }

  /* Color */
  .flame {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    gap: 4px;
    min-height: 160px;
    padding: 24px;
    margin-bottom: 20px;
    border-radius: 16px;
    background: linear-gradient(to top, #ff0c1c, #ffaa00);
    color: #fff;
  }
  .flame-name {
    font-family: var(--display);
    font-weight: 700;
    font-size: 28px;
  }
  .flame-spec {
    font-size: 14px;
  }
  /* Phones: one swatch per row, chip beside its text. Wider: a grid of chips. */
  .swatches {
    display: grid;
    gap: 12px;
    margin: 0;
    padding: 0;
    list-style: none;
    grid-template-columns: 1fr;
  }
  .swatches li {
    display: grid;
    grid-template-columns: 76px minmax(0, 1fr);
    align-items: center;
    gap: 14px;
    min-width: 0;
  }
  .swatch-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .chip {
    position: relative;
    display: flex;
    align-items: flex-end;
    justify-content: flex-end;
    width: 100%;
    height: 76px;
    padding: 6px;
    border: 0;
    border-radius: 12px;
    box-shadow: inset 0 0 0 1px rgba(127, 127, 127, 0.3);
    cursor: pointer;
    font: inherit;
  }
  @media (min-width: 700px) {
    .swatches {
      gap: 24px 16px;
    }
    .swatches-4 {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
    .swatches-5 {
      grid-template-columns: repeat(5, minmax(0, 1fr));
    }
    .swatches li {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
    }
    .chip {
      height: 112px;
      padding: 8px;
    }
  }
  .chip-copy {
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: rgba(255, 255, 255, 0.92);
    color: #111827;
    opacity: 0;
    transition: opacity 140ms ease;
  }
  .chip:hover .chip-copy,
  .chip:focus-visible .chip-copy {
    opacity: 1;
  }
  .chip-light .chip-copy {
    background: rgba(17, 24, 39, 0.88);
    color: #fff;
  }
  @media (hover: none) {
    .chip-copy {
      opacity: 1;
    }
  }
  .chip-glow {
    cursor: default;
    background: radial-gradient(circle at 50% 50%, #cda5ff 0%, #cc9cf5 30%, #9e00ff 100%);
  }
  .hex {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--color-text-secondary);
  }
  .contrast-sample {
    display: flex;
    align-items: center;
    padding: 0 16px;
    height: 96px;
    border-radius: 12px;
    box-shadow: inset 0 0 0 1px rgba(127, 127, 127, 0.3);
    font-family: var(--display);
    font-weight: 700;
    font-size: 22px;
    white-space: nowrap;
  }
  @media (min-width: 700px) {
    .contrast-sample {
      padding: 0 24px;
      height: 120px;
      font-size: 28px;
    }
  }
  .bullets {
    display: grid;
    gap: 12px;
    max-width: 70ch;
    margin: 0;
    padding-left: 1.2em;
    font-size: 16px;
    line-height: 1.55;
  }

  /* Typography */
  .faces {
    display: grid;
    gap: 12px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .face {
    display: grid;
    grid-template-columns: 84px minmax(0, 1fr);
    align-items: center;
    gap: 16px;
    padding: 18px;
    border-radius: 16px;
    background: var(--color-bg-secondary);
    box-shadow: inset 0 0 0 1px var(--hairline);
  }
  .face-text {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .face-aa {
    font-size: 56px;
    line-height: 1;
    text-align: center;
  }
  @media (min-width: 700px) {
    .faces {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 20px;
    }
    .face {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
      padding: 24px;
    }
    .face-aa {
      font-size: 88px;
      line-height: 1.05;
      margin-bottom: 8px;
      text-align: left;
    }
    .face-text {
      flex: 1;
      gap: 8px;
    }
  }
  .face-geologica {
    font-family: var(--display);
    font-weight: 700;
  }
  .face-albert {
    font-family: 'Albert Sans', sans-serif;
    font-weight: 400;
  }
  .face-orbitron {
    font-family: 'Orbitron', sans-serif;
    font-weight: 700;
  }
  .face-name {
    font-family: var(--display);
    font-weight: 700;
    font-size: 22px;
  }
  .face-link {
    margin-top: auto;
    padding-top: 4px;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-text-secondary);
    text-decoration: none;
  }
  .face-link:hover {
    color: var(--color-primary);
  }
  .wordmark-tile {
    padding: 40px 24px;
  }
  .wordmark-tile img {
    width: min(560px, 90%);
  }
  .scale {
    margin: 0;
    padding: 0;
    list-style: none;
    border-top: 1px solid var(--hairline);
  }
  .scale li {
    display: grid;
    gap: 8px;
    padding: 18px 0;
    border-bottom: 1px solid var(--hairline);
  }
  @media (min-width: 800px) {
    .scale li {
      grid-template-columns: 240px minmax(0, 1fr);
      align-items: center;
      gap: 40px;
      padding: 22px 0;
    }
  }
  .scale-sample {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .ts-display-xl,
  .ts-display-l,
  .ts-display-m,
  .ts-tagline {
    font-family: var(--display);
    font-weight: 700;
  }
  .ts-display-xl {
    font-size: clamp(40px, 6.4vw, 80px);
    line-height: 1;
    letter-spacing: -0.02em;
  }
  .ts-display-l {
    font-size: clamp(32px, 5vw, 56px);
    line-height: 1.05;
    letter-spacing: -0.015em;
  }
  .ts-display-m {
    font-size: clamp(26px, 4vw, 32px);
    line-height: 1.15;
    letter-spacing: -0.01em;
  }
  .ts-tagline {
    font-size: clamp(30px, 5vw, 60px);
    line-height: 1.1;
    letter-spacing: -0.01em;
  }
  .ts-heading-s {
    font-weight: 700;
    font-size: 20px;
    line-height: 1.3;
  }
  .ts-body-l {
    font-size: clamp(18px, 2.2vw, 20px);
    line-height: 1.5;
  }
  .ts-body-m {
    font-size: 16px;
    line-height: 1.5;
  }
  .ts-label {
    font-weight: 600;
    font-size: 13px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .tagline-tile {
    aspect-ratio: 584 / 260;
    padding: 24px;
    text-align: center;
  }
  .tagline-tile .ts-tagline {
    font-size: clamp(28px, 4vw, 44px);
    text-wrap: balance;
  }
  .tile-paper .ts-tagline {
    color: #000;
  }
  .tile-night .ts-tagline {
    color: #fff;
  }

  /* Community — the collage. Tiles: square, ~8% corner radius, ~3% gutter, on Night. */
  .collage {
    position: relative;
    overflow: hidden;
    padding: 8px;
    border-radius: 18px;
    background: var(--ground);
  }
  :global(html.dark) .collage {
    padding: 0;
    border-radius: 0;
  }
  .collage-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 5px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  /* Phones show four columns, so four rows is the first sixteen tiles. */
  .collage-grid li:nth-child(n + 17) {
    display: none;
  }
  .collage::after {
    /* Fade the lower rows into Night so the lockup reads. */
    content: '';
    position: absolute;
    inset: 66% 0 0 0;
    background: linear-gradient(
      to bottom,
      transparent 0%,
      color-mix(in srgb, var(--ground) 86%, transparent) 45%,
      var(--ground) 100%
    );
    pointer-events: none;
  }
  .collage-lockup {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 5%;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
  }
  .collage-lockup img {
    width: min(70%, 460px);
  }
  .collage-lockup p {
    font-weight: 700;
    font-size: clamp(14px, 2.4vw, 24px);
    color: #fff;
  }
  @media (min-width: 700px) {
    .collage {
      padding: 10px;
    }
    .collage-grid {
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 6px;
    }
    .collage-grid li:nth-child(n + 17) {
      display: block;
    }
  }
  .live-status {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 12px !important;
    font-size: 14px;
    line-height: 1.4;
    color: var(--color-text-secondary);
  }
  .live-dot-off {
    background: var(--color-text-secondary) !important;
    box-shadow: none !important;
  }

  .tile-system {
    display: grid;
    gap: 28px;
    align-items: center;
  }
  @media (min-width: 800px) {
    .tile-system {
      grid-template-columns: minmax(0, 340px) minmax(0, 1fr);
      gap: 48px;
    }
  }
  .phone {
    justify-self: center;
    width: min(100%, 320px);
    padding: 14px;
    border-radius: 36px;
    background: #000;
    box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.12), 0 12px 32px rgba(17, 24, 39, 0.25);
  }
  .phone-card {
    padding: 16px 14px 14px;
    border-radius: 24px;
    background: var(--night);
    color: #fff;
  }
  .phone-eyebrow {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #ffb18b;
  }
  .live-dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: linear-gradient(to top, #ff0c1c, #ffaa00);
    box-shadow: 0 0 0 3px rgba(255, 12, 28, 0.25);
  }
  .phone-title {
    margin: 4px 0 12px !important;
    font-family: var(--display);
    font-weight: 700;
    font-size: 20px;
    line-height: 1.2;
  }
  .phone-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 4px;
  }

  .principles {
    display: grid;
    gap: 12px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  @media (min-width: 700px) {
    .principles {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
    }
    .principles li:last-child:nth-child(odd) {
      grid-column: 1 / -1;
    }
  }
  .principles li {
    display: grid;
    grid-template-columns: 32px minmax(0, 1fr);
    gap: 12px;
    padding: 16px;
    border-radius: 14px;
    background: var(--color-bg-secondary);
    box-shadow: inset 0 0 0 1px var(--hairline);
  }
  .principles li > div {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .principle-num {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    background: var(--color-text-primary);
    color: var(--color-bg-primary);
    font-family: var(--display);
    font-weight: 700;
    font-size: 15px;
  }

  /* Applications */
  .avatar {
    display: block;
    width: 100%;
    height: auto;
    border-radius: 50%;
  }
  .preview {
    display: block;
    width: 100%;
    height: auto;
    border-radius: 14px;
    box-shadow: 0 0 0 1px var(--hairline), 0 8px 24px rgba(17, 24, 39, 0.1);
  }
</style>
