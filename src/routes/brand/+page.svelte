<!--
  Brand guidelines — the web edition of the "Zap Cooking — Brand" Figma
  file. Artwork in /static/brand is exported from that file's master
  components; the horizontal logo, wordmark and dark share card are the
  same files the app already ships at the root of /static.

  The tiles use fixed brand colors on purpose (a logo shown "on dark" is
  on Night in either theme); everything around them follows the theme.
-->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { copyToClipboard } from '$lib/clipboard';
  import { contrastRatio, contrastGrade } from './contrast';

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
      id: 'primary',
      title: 'Primary logo',
      desc: 'The stacked logo is the primary signature. Use it wherever there is room: splash screens, about pages, merch, presentations.',
      size: 'wide',
      variants: [
        { name: 'On light backgrounds', file: 'logo-stacked-black.svg', bg: 'paper', note: 'Black outline and wordmark' },
        { name: 'On dark backgrounds', file: 'logo-stacked-white.svg', bg: 'night', note: 'White outline and wordmark' }
      ]
    },
    {
      id: 'horizontal',
      title: 'Horizontal logo',
      desc: 'For headers, footers and wide spaces where height is limited.',
      size: 'wide',
      variants: [
        { name: 'On light backgrounds', file: 'logo-horizontal-black.svg', bg: 'paper', note: 'Black outline and wordmark' },
        { name: 'On dark backgrounds', file: 'logo-horizontal-white.svg', bg: 'night', note: 'White outline and wordmark' }
      ]
    },
    {
      id: 'wordmark',
      title: 'Wordmark',
      desc: 'The name on its own, as it appears in the app header. The orange dot is part of the name.',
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
        { name: 'Black outline', file: 'icon-black-outline.svg', bg: 'paper', note: 'Light backgrounds' },
        { name: 'Black outline, white sticker edge', file: 'icon-sticker.svg', bg: 'night', note: 'Any background' },
        { name: 'White outline', file: 'icon-white-outline.svg', bg: 'grape-deep', note: 'Color and dark backgrounds' }
      ]
    },
    {
      id: 'small',
      title: 'Round mark & compact lockup',
      desc: 'The round mark drops the handle for circular crops and very small sizes. The compact lockup tucks a small wordmark under the handle for square slots.',
      size: 'small',
      variants: [
        { name: 'Round mark, black', file: 'round-mark-black.svg', bg: 'paper', note: 'Light backgrounds' },
        { name: 'Round mark, white', file: 'round-mark-white.svg', bg: 'night', note: 'Dark backgrounds' },
        { name: 'Compact lockup, black', file: 'logo-compact-black.svg', bg: 'paper', note: 'Light backgrounds' },
        { name: 'Compact lockup, white', file: 'logo-compact-white.svg', bg: 'night', note: 'Dark backgrounds' }
      ]
    },
    {
      id: 'one-color',
      title: 'One-color',
      desc: 'For places where the gradient can’t reproduce: embroidery, stamps, single-color print, and overlays on photos.',
      size: 'square',
      variants: [
        { name: 'Bolt knocked out', file: 'icon-one-color.svg', bg: 'grape', note: 'White on color' },
        { name: 'Outline only', file: 'icon-one-color-outline.svg', bg: 'night', note: 'White on dark' }
      ]
    }
  ];

  type Swatch = { name: string; hex: string; role: string; css?: string };

  const brandColors: Swatch[] = [
    { name: 'Zap Red', hex: '#FF0C1C', role: 'Gradient start. Small accents only.' },
    { name: 'Zap Amber', hex: '#FFAA00', role: 'Gradient end. Small accents only.' },
    { name: 'Ink', hex: '#000000', role: 'Logo outline and wordmark on light.' },
    { name: 'Paper', hex: '#FFFFFF', role: 'Logo outline and wordmark on dark.' },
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
    { label: 'Paper on Zap Red', fg: '#FFFFFF', bg: '#FF0C1C' }
  ].map((p) => {
    const ratio = contrastRatio(p.fg, p.bg);
    return { ...p, ratio, grade: contrastGrade(ratio) };
  });

  const typeScale = [
    { name: 'Display XL', spec: 'Geologica Bold · 96 px · 100% · −2%', cls: 'ts-display-xl', sample: 'Zap it.' },
    { name: 'Display L', spec: 'Geologica Bold · 56 px · 105% · −1.5%', cls: 'ts-display-l', sample: 'Recipes from friends' },
    { name: 'Display M', spec: 'Geologica Bold · 32 px · 115% · −1%', cls: 'ts-display-m', sample: 'Weeknight shakshuka' },
    { name: 'Tagline', spec: 'Geologica Bold · 60 px · 110% · −1%', cls: 'ts-tagline', sample: 'Food is Open Source' },
    { name: 'Heading S', spec: 'Albert Sans Bold · 20 px · 130%', cls: 'ts-heading-s', sample: 'Ingredients' },
    { name: 'Body L', spec: 'Albert Sans Regular · 20 px · 150%', cls: 'ts-body-l', sample: 'Share recipes with friends, tip the cooks you love, and keep your kitchen notes yours.' },
    { name: 'Body M', spec: 'Albert Sans Regular · 16 px · 150%', cls: 'ts-body-m', sample: 'Warm the oil over medium heat, add the onions, and cook until soft and golden, about eight minutes.' },
    { name: 'Label', spec: 'Albert Sans SemiBold · 13 px · +8% · caps', cls: 'ts-label', sample: '25 min · Serves 4' }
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
  <title>Brand guidelines - zap.cooking</title>
  <meta
    name="description"
    content="The Zap Cooking logo, colors, typography and social assets, with downloads and guidance for using them."
  />
  <link rel="canonical" href="https://zap.cooking/brand" />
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
    <img class="hero-logo" src="/brand/logo-stacked-white.svg" alt="Zap Cooking" width="320" height="178" />
    <div class="hero-copy">
      <p class="eyebrow eyebrow-on-dark">Brand guidelines</p>
      <h1 id="brand-heading">Food. Friends. Freedom.</h1>
      <p class="lede">
        How to use the Zap Cooking logo, colors and type. Every file here can be downloaded and used
        to talk about Zap Cooking.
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
        The mark is a cast-iron pan holding a lightning bolt: cooking, powered by zaps. Use the
        black versions on light backgrounds and the white versions on dark ones.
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
              </div>
              <div class="card-meta">
                <div>
                  <p class="card-title">{v.name}</p>
                  <p class="card-note">{v.note}</p>
                </div>
                <a
                  class="dl"
                  href={`/brand/${v.file}`}
                  download
                  aria-label={`Download ${group.title}, ${v.name.toLowerCase()} (SVG)`}>SVG</a
                >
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
            <img src="/brand/logo-horizontal-black.svg" alt="Horizontal logo inside its clear-space zone" loading="lazy" />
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
            <dd>
              Horizontal logo: 120 px wide on screen, 30 mm in print. Wordmark: 96 px wide. App
              icon: 24 px. Below 24 px, use the round mark.
            </dd>
          </div>
          <div>
            <dt>Backgrounds</dt>
            <dd>
              On photos, place the logo over a calm, dark area or a Night scrim so the outline stays
              readable.
            </dd>
          </div>
        </dl>
      </div>
    </div>

    <div class="block">
      <h3>Don’ts</h3>
      <p class="block-desc">The logo only works when it is left alone.</p>
      <ul class="grid grid-small" role="list">
        <li class="card">
          <div class="tile tile-paper tile-small dont">
            <span class="dont-badge" aria-hidden="true">×</span>
            <img class="dont-rotate" src="/brand/logo-horizontal-black.svg" alt="" loading="lazy" />
          </div>
          <p class="card-title">Don’t rotate or skew it</p>
        </li>
        <li class="card">
          <div class="tile tile-night tile-small dont">
            <span class="dont-badge" aria-hidden="true">×</span>
            <img src="/brand/logo-horizontal-black.svg" alt="" loading="lazy" />
          </div>
          <p class="card-title">Don’t use black on dark or white on light</p>
        </li>
        <li class="card">
          <div class="tile tile-paper tile-small dont">
            <span class="dont-badge" aria-hidden="true">×</span>
            <img class="dont-effect" src="/brand/logo-horizontal-black.svg" alt="" loading="lazy" />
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
        <p class="flame-spec">Zap Red #FF0C1C → Zap Amber #FFAA00 · the fill of the pan and bolt</p>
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
            <p class="card-title">{c.name}</p>
            <p class="hex">{c.hex}</p>
            <p class="card-note">{c.role}</p>
          </li>
        {/each}
      </ul>
    </div>

    <div class="block">
      <h3>Social purples</h3>
      <p class="block-desc">Backgrounds for profile pictures and social posts. Not used in the app itself.</p>
      <ul class="swatches swatches-4" role="list">
        <li>
          <div class="chip chip-glow" role="img" aria-label="Grape glow radial gradient"></div>
          <p class="card-title">Grape glow</p>
          <p class="hex">Radial</p>
          <p class="card-note">Lilac → Grape, behind the avatar.</p>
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
            <p class="card-title">{c.name}</p>
            <p class="hex">{c.hex}</p>
            <p class="card-note">{c.role}</p>
          </li>
        {/each}
      </ul>
    </div>

    <div class="block">
      <h3>In the app</h3>
      <p class="block-desc">The colors the Zap Cooking app uses for buttons, links, text and surfaces.</p>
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
            <p class="card-title">{c.name}</p>
            <p class="hex">{c.hex}</p>
            <p class="card-note">{c.role}</p>
          </li>
        {/each}
      </ul>
    </div>

    <div class="block">
      <h3>Contrast</h3>
      <p class="block-desc">
        WCAG 2 contrast for the common pairings. AA needs 4.5:1 for body text and 3:1 for large text
        and icons.
      </p>
      <ul class="grid grid-square" role="list">
        {#each contrastPairs as p (p.label)}
          <li class="card">
            <div class="contrast-sample" style={`background:${p.bg};color:${p.fg}`}>Aa Zap it</div>
            <p class="card-title">{p.label}</p>
            <p class="hex">{p.ratio.toFixed(1)}:1 · {p.grade}</p>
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
        <li>Purples are for social backgrounds only, not the app.</li>
        <li>
          Don’t put white text on Zap Red or Zap Amber at body sizes. Use Ink on Amber, or move the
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
      <ul class="grid grid-square" role="list">
        <li class="face">
          <span class="face-aa face-geologica" aria-hidden="true">Aa</span>
          <p class="eyebrow">Display</p>
          <p class="face-name">Geologica</p>
          <p class="card-note">Headlines, taglines, share cards and banners. Bold (700), set tight.</p>
          <a class="face-link" href="https://fonts.google.com/specimen/Geologica" target="_blank" rel="noopener noreferrer">Google Fonts · OFL</a>
        </li>
        <li class="face">
          <span class="face-aa face-albert" aria-hidden="true">Aa</span>
          <p class="eyebrow">Text & UI</p>
          <p class="face-name">Albert Sans</p>
          <p class="card-note">The app’s interface and body copy, from 100 to 900 weight.</p>
          <a class="face-link" href="https://fonts.google.com/specimen/Albert+Sans" target="_blank" rel="noopener noreferrer">Google Fonts · OFL</a>
        </li>
        <li class="face">
          <span class="face-aa face-orbitron" aria-hidden="true">Aa</span>
          <p class="eyebrow">Timers only</p>
          <p class="face-name">Orbitron</p>
          <p class="card-note">Cooking timer displays in the app. Never for marketing or headlines.</p>
          <a class="face-link" href="https://fonts.google.com/specimen/Orbitron" target="_blank" rel="noopener noreferrer">Google Fonts · OFL</a>
        </li>
      </ul>
    </div>

    <div class="block">
      <h3>The wordmark is artwork</h3>
      <p class="block-desc">
        ZAP.COOKING is custom lettering, not a font. Always use the wordmark file. Never type it out.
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
      <h3>Taglines</h3>
      <p class="block-desc">Set in Geologica Bold. Keep the punctuation; the full stops are part of the rhythm.</p>
      <div class="grid grid-wide">
        <div class="tile tile-paper tagline-tile"><p class="ts-tagline">Food. Friends. Freedom.</p></div>
        <div class="tile tile-night tagline-tile"><p class="ts-tagline">Food is Open Source</p></div>
      </div>
    </div>
  </section>

  <!-- 04 Applications -->
  <section id="applications" class="chapter" aria-labelledby="apps-heading">
    <header class="chapter-head">
      <p class="eyebrow">04</p>
      <h2 id="apps-heading">Applications</h2>
      <p class="chapter-intro">
        The brand out in the world: profile pictures, link previews and banners.
      </p>
    </header>

    <div class="block">
      <h3>Profile pictures</h3>
      <p class="block-desc">
        Square 800 × 800 artwork. Most platforms crop to a circle, so the mark stays centered.
      </p>
      <ul class="grid grid-square" role="list">
        {#each avatars as a (a.file)}
          <li class="card">
            <img class="avatar" src={`/brand/${a.file}`} alt={`${a.name} profile picture`} width="800" height="800" loading="lazy" />
            <div class="card-meta">
              <div>
                <p class="card-title">{a.name}</p>
                <p class="card-note">800 × 800</p>
              </div>
              <a class="dl" href={`/brand/${a.file}`} download aria-label={`Download ${a.name} profile picture (PNG)`}>PNG</a>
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
          <img class="preview" src="/brand/share-card-dark.png" alt="Dark link preview: the wordmark over “Food is Open Source”" width="1200" height="675" loading="lazy" />
          <div class="card-meta">
            <div>
              <p class="card-title">Night</p>
              <p class="card-note">The card zap.cooking links show today</p>
            </div>
            <a class="dl" href="/brand/share-card-dark.png" download aria-label="Download the dark link preview (PNG)">PNG</a>
          </div>
        </li>
        <li class="card">
          <img class="preview" src="/brand/share-card-light.png" alt="Light link preview: the horizontal logo over “Food. Friends. Freedom.”" width="1200" height="675" loading="lazy" />
          <div class="card-meta">
            <div>
              <p class="card-title">Paper</p>
              <p class="card-note">Alternate</p>
            </div>
            <a class="dl" href="/brand/share-card-light.png" download aria-label="Download the light link preview (PNG)">PNG</a>
          </div>
        </li>
      </ul>
    </div>

    <div class="block">
      <h3>Profile banner</h3>
      <p class="block-desc">
        1500 × 500 header image for Nostr profiles and other social accounts. Avatars overlap the
        lower left on most clients, so keep that corner quiet.
      </p>
      <div class="card">
        <img class="preview" src="/brand/banner.jpg" alt="Banner: a collage of community recipes behind the wordmark and “Food is Open Source”" width="1500" height="500" loading="lazy" />
        <div class="card-meta">
          <div>
            <p class="card-title">Recipe collage</p>
            <p class="card-note">1500 × 500</p>
          </div>
          <a class="dl" href="/brand/banner.jpg" download aria-label="Download the profile banner (JPG)">JPG</a>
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
    --display: 'Geologica', 'Albert Sans', ui-sans-serif, system-ui, sans-serif;
    --hairline: var(--color-input-border);
    max-width: 1080px;
    margin: 0 auto;
    padding: 8px 0 48px;
    color: var(--color-text-primary);
    font-family: 'Albert Sans', ui-sans-serif, system-ui, sans-serif;
  }
  .brand p {
    margin: 0;
  }

  /* Hero */
  .hero {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 32px;
    padding: 40px 28px;
    border-radius: 24px;
    background: var(--night);
    color: var(--paper);
  }
  .hero-logo {
    width: min(260px, 70%);
    height: auto;
  }
  .hero h1 {
    /* app.css colors every h1 with the theme's text color; the hero is always Night. */
    color: var(--paper);
    margin: 8px 0 12px;
    font-family: var(--display);
    font-weight: 700;
    font-size: clamp(36px, 6vw, 64px);
    line-height: 1.02;
    letter-spacing: -0.02em;
  }
  .lede {
    max-width: 52ch;
    font-size: 18px;
    line-height: 1.5;
    opacity: 0.85;
  }
  @media (min-width: 900px) {
    .hero {
      flex-direction: row;
      align-items: center;
      gap: 56px;
      padding: 56px;
    }
    .hero-logo {
      width: 300px;
      flex: none;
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

  /* Contents */
  .toc {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin: 24px 0 8px;
  }
  .toc a {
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

  /* Chapters */
  .chapter {
    padding-top: 64px;
    scroll-margin-top: calc(var(--header-h) + 16px);
  }
  .chapter-head {
    padding-bottom: 24px;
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
    font-size: 18px;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }
  .block {
    margin-top: 48px;
  }
  .block h3 {
    margin: 0 0 6px;
    font-family: var(--display);
    font-weight: 700;
    font-size: 26px;
    letter-spacing: -0.01em;
  }
  .block-desc {
    max-width: 62ch;
    margin-bottom: 20px !important;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }
  .block h3 + .grid,
  .block h3 + .rules,
  .block h3 + .flame,
  .block h3 + .scale,
  .block h3 + .bullets {
    margin-top: 20px;
  }

  /* Grids */
  .grid {
    display: grid;
    gap: 20px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .grid-wide {
    grid-template-columns: 1fr;
  }
  .grid-square,
  .grid-small {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  @media (min-width: 700px) {
    .grid-wide {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .grid-square {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
    .grid-small {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }

  .card {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  .card-meta {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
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
  .dl {
    flex: none;
    padding: 4px 10px;
    border: 1px solid var(--hairline);
    border-radius: 999px;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.04em;
    color: var(--color-text-primary);
    text-decoration: none;
    transition: border-color 140ms ease, color 140ms ease;
  }
  .dl::before {
    content: '↓ ';
  }
  .dl:hover {
    border-color: var(--color-primary);
    color: var(--color-primary);
  }

  /* Tiles — fixed brand backgrounds in both themes */
  .tile {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 16px;
    overflow: hidden;
  }
  .tile-paper {
    background: var(--paper);
    box-shadow: inset 0 0 0 1px #e5e7eb;
  }
  .tile-night {
    background: var(--night);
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
    gap: 22px;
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
  .dont-badge {
    position: absolute;
    top: 12px;
    left: 12px;
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: #ff0c1c;
    color: #fff;
    font-weight: 700;
    font-size: 20px;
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
    min-height: 200px;
    padding: 28px;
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
  .swatches {
    display: grid;
    gap: 24px 16px;
    margin: 0;
    padding: 0;
    list-style: none;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  @media (min-width: 700px) {
    .swatches-4 {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
    .swatches-5 {
      grid-template-columns: repeat(5, minmax(0, 1fr));
    }
  }
  .swatches li {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .chip {
    position: relative;
    display: flex;
    align-items: flex-end;
    justify-content: flex-end;
    width: 100%;
    height: 112px;
    margin-bottom: 8px;
    padding: 8px;
    border: 0;
    border-radius: 12px;
    box-shadow: inset 0 0 0 1px rgba(17, 24, 39, 0.12);
    cursor: pointer;
    font: inherit;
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
    padding: 0 24px;
    height: 120px;
    border-radius: 12px;
    box-shadow: inset 0 0 0 1px rgba(17, 24, 39, 0.12);
    font-family: var(--display);
    font-weight: 700;
    font-size: 28px;
  }
  .bullets {
    display: grid;
    gap: 12px;
    max-width: 70ch;
    margin: 0;
    padding-left: 1.2em;
    font-size: 17px;
    line-height: 1.55;
  }

  /* Typography */
  .face {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 24px;
    border-radius: 16px;
    background: var(--color-bg-secondary);
    box-shadow: inset 0 0 0 1px var(--hairline);
  }
  .face-aa {
    font-size: 88px;
    line-height: 1.05;
    margin-bottom: 8px;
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
    font-size: 24px;
  }
  .face-link {
    margin-top: auto;
    padding-top: 8px;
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
    padding: 48px 24px;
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
    gap: 10px;
    padding: 22px 0;
    border-bottom: 1px solid var(--hairline);
  }
  @media (min-width: 800px) {
    .scale li {
      grid-template-columns: 240px minmax(0, 1fr);
      align-items: center;
      gap: 40px;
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
    font-size: clamp(44px, 8vw, 96px);
    line-height: 1;
    letter-spacing: -0.02em;
  }
  .ts-display-l {
    font-size: clamp(34px, 5vw, 56px);
    line-height: 1.05;
    letter-spacing: -0.015em;
  }
  .ts-display-m {
    font-size: 32px;
    line-height: 1.15;
    letter-spacing: -0.01em;
  }
  .ts-tagline {
    font-size: clamp(32px, 5vw, 60px);
    line-height: 1.1;
    letter-spacing: -0.01em;
  }
  .ts-heading-s {
    font-weight: 700;
    font-size: 20px;
    line-height: 1.3;
  }
  .ts-body-l {
    font-size: 20px;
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
    aspect-ratio: 584 / 300;
    padding: 24px;
    text-align: center;
  }
  .tagline-tile .ts-tagline {
    font-size: clamp(28px, 4vw, 48px);
    max-width: 11ch;
  }
  .tile-paper .ts-tagline {
    color: #000;
  }
  .tile-night .ts-tagline {
    color: #fff;
  }

  /* Applications */
  .avatar {
    width: 100%;
    height: auto;
    border-radius: 50%;
  }
  .preview {
    width: 100%;
    height: auto;
    border-radius: 16px;
    box-shadow: 0 0 0 1px var(--hairline), 0 8px 24px rgba(17, 24, 39, 0.1);
  }
</style>
