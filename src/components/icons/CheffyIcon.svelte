<script lang="ts" context="module">
  // Canonical type lives in $lib/cheffy; re-exported here so existing
  // consumers that import it from the icon keep working.
  import type { CheffyExpression } from '$lib/cheffy';
  export type { CheffyExpression };

  // ── Geometry (64×64) ─────────────────────────────────────────
  const HEAD =
    'M14 45.3 C14 37.84 20.04 31.8 27.5 31.8 H36.5 C43.96 31.8 50 37.84 50 45.3 V46.3 ' +
    'C50 53.76 43.96 59.8 36.5 59.8 H27.5 C20.04 59.8 14 53.76 14 46.3 Z';
  // White toque: a band, and a three-lobed crown that overhangs it.
  const BAND = 'M17 25.8 H47 V32.6 H17 Z';
  const CROWN =
    'M15.63 26.6 A8.4 8.4 0 0 1 22.43 11.29 A10 10 0 0 1 41.57 11.29 ' +
    'A8.4 8.4 0 0 1 48.37 26.6 Z';
  // Kept well clear of the eyes: any closer and they merge at 16–20px.
  const SMILE = 'M27.4 51 Q32 56 36.6 51';
  const FROWN = 'M27.4 54 Q32 49.4 36.6 54';
  const WINK = 'M36 43.8 Q39.6 39.8 43.2 43.8';

  // The Zap Cooking bolt from the brand mark (382×382 space), 24 units
  // tall and 15% wider than the logo so it stays readable at 16–20px.
  const BRAND_BOLT =
    'M256.47 170.22C255.44 168.04 253.31 166.69 250.9 166.69H208.99L208.79 166.43L225.04 103.91' +
    'C225.78 101.04 224.51 98.2101 221.87 96.8701C219.23 95.5301 216.2 96.1601 214.32 98.4501' +
    'L125.94 206.16C124.41 208.02 124.1 210.53 125.13 212.7C126.16 214.88 128.29 216.23 130.7 216.23' +
    'H172.61L172.81 216.49L156.56 279.01C155.82 281.88 157.09 284.71 159.73 286.05' +
    'C160.65 286.52 161.62 286.75 162.57 286.75C164.34 286.75 166.06 285.96 167.28 284.47' +
    'L255.66 176.76C257.19 174.9 257.5 172.39 256.47 170.22Z';
  const BOLT_TRANSFORM = 'translate(32 18.4) scale(0.1447 0.1258) translate(-190.8 -191.4)';

  // Mono glyph: the same drawing at a 4-unit stroke (1px at 16px) to sit
  // with Phosphor's regular-weight icons. The toque is solid with the bolt
  // cut out (evenodd), which holds up better at 16px than an outline.
  const MONO_HAT =
    'M18 31.5 V26 H16.26 A7.5 7.5 0 0 1 23.18 12.71 A9 9 0 0 1 40.82 12.71 ' +
    'A7.5 7.5 0 0 1 47.74 26 H46 V31.5 Z';
  const MONO_BOLT_CUTOUT =
    'M39.53 16.89C39.41 16.67 39.17 16.54 38.89 16.54H34.09L34.06 16.51L35.93 10.28' +
    'C36.01 9.99 35.87 9.71 35.56 9.58C35.26 9.44 34.91 9.5 34.7 9.73L24.56 20.47' +
    'C24.39 20.66 24.35 20.91 24.47 21.12C24.59 21.34 24.83 21.48 25.11 21.48H29.91' +
    'L29.94 21.5L28.07 27.73C27.99 28.02 28.13 28.3 28.44 28.44C28.54 28.48 28.65 28.51 28.76 28.51' +
    'C28.97 28.51 29.16 28.43 29.3 28.28L39.44 17.54C39.61 17.35 39.65 17.1 39.53 16.89Z';
  const MONO_HEAD =
    'M18.2 31.5 C16.6 34 15.6 37.4 15.6 41.6 V45 C15.6 52.6 21.4 58.2 28.6 58.2 H35.4 ' +
    'C42.6 58.2 48.4 52.6 48.4 45 V41.6 C48.4 37.4 47.4 34 45.8 31.5';
  const MONO_SMILE = 'M27.8 49 Q32 52.8 36.2 49';
  const MONO_WINK = 'M35.4 41.8 Q39 37.4 42.6 41.8';

  const INK = '#3A2415';
  const SKIN = '#F8CDA6';
  const HAT = '#FFFFFF';
  // Fixed Zap orange, not --color-primary: many themes' accents are too
  // pale to see on the white toque.
  const BOLT = '#EC4700';
</script>

<script lang="ts">
  /**
   * Cheffy — Zap Cooking's kitchen companion.
   *
   * A white toque with a big Zap bolt over a plain face: a dot, a wink
   * and a smile. It is one drawing at every size, so keep it simple — it's
   * mostly seen at 16–24px.
   *
   * `mono` renders a single-`currentColor` glyph for places where the icon
   * should inherit text colour.
   *
   * Accessibility: pass `title` for an accessible name (role="img" +
   * <title>); omit it and the SVG is aria-hidden (decorative).
   */
  export let size: number = 24;
  /** Every mood winks and smiles except `concerned`. */
  export let expression: CheffyExpression = 'neutral';
  /** Accessible label. When empty the icon is treated as decorative. */
  export let title: string = '';
  /** Monochrome glyph that inherits `currentColor`. */
  export let mono: boolean = false;
  let className = '';
  export { className as class };

  $: decorative = title.trim().length === 0;
  $: concerned = expression === 'concerned';
</script>

<svg
  xmlns="http://www.w3.org/2000/svg"
  viewBox="0 0 64 64"
  width={size}
  height={size}
  class={`cheffy-icon ${className}`}
  class:is-mono={mono}
  role={decorative ? undefined : 'img'}
  aria-hidden={decorative ? 'true' : undefined}
  aria-label={decorative ? undefined : title}
>
  {#if !decorative}<title>{title}</title>{/if}

  {#if mono}
    <g
      fill="none"
      stroke="currentColor"
      stroke-width="4"
      stroke-linejoin="round"
      stroke-linecap="round"
    >
      <path d={MONO_HAT} />
      <path d={MONO_HEAD} />
      <path d={MONO_SMILE} />
      <path d={MONO_WINK} />
    </g>
    <g fill="currentColor">
      <path d={`${MONO_HAT} ${MONO_BOLT_CUTOUT}`} fill-rule="evenodd" />
      <circle cx="24.6" cy="40.4" r="2.8" />
    </g>
  {:else}
    <!-- Outline (a stroke behind the fills), then flat fills -->
    <g fill={INK} stroke={INK} stroke-width="4.4" stroke-linejoin="round">
      <path d={HEAD} />
      <path d={BAND} />
      <path d={CROWN} />
    </g>
    <path d={HEAD} fill={SKIN} />
    <path d={CROWN} fill={HAT} />
    <path d={BAND} fill={HAT} />
    <!-- Brim: carries the 2.2-unit outline across between hat and face -->
    <path d="M17 33.7 H47" stroke={INK} stroke-width="2.2" />
    <path d={BRAND_BOLT} transform={BOLT_TRANSFORM} fill={BOLT} />

    <circle cx="24.4" cy="42.6" r="2.8" fill={INK} />
    {#if concerned}
      <circle cx="39.6" cy="42.6" r="2.8" fill={INK} />
    {/if}
    <path
      d={concerned ? FROWN : `${WINK} ${SMILE}`}
      fill="none"
      stroke={INK}
      stroke-width="2.8"
      stroke-linecap="round"
    />
  {/if}
</svg>

<style>
  .cheffy-icon {
    display: inline-block;
    flex-shrink: 0;
    vertical-align: middle;
  }
</style>
