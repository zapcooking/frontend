<script lang="ts">
  /**
   * NourishDimensionTile — one dimension rendered as a compact tile for
   * the 2-column grid in NourishResult.
   *
   * Design contract:
   *   - Botanical Herb green (--color-nourish / --color-nourish-mid) for
   *     present dimensions (score ≥ 4) and calm neutral gray
   *     (--color-caption / --color-text-secondary) for lightly-present
   *     dimensions (score ≤ 3), including expanded low-score tiles — still
   *     never amber, never red. The card reads as honest guidance without
   *     a report-card grade or a false green health halo on low scores.
   *   - Three tiers: strong (7–10), moderate (4–6), light (0–3). Strong
   *     gets the theme's Herb token; moderate gets --color-nourish-mid;
   *     light gets a neutral gray bar, muted label ("lightly present"),
   *     and neutral border/tint when expanded.
   *   - Tap expands in-place to show the per-dimension `reason` plus the
   *     numeric score (for users who want it). Other tiles in the grid
   *     stay put — CSS grid auto-rows handles the size change.
   *   - Flag affordance passes through when `flagDimension` is set. The
   *     four new v2 dimensions (antiInflammatory, bloodSugar,
   *     immuneSupportive, brainHealth) aren't in the flag-event type
   *     yet; callers pass `null` for those and the flag button is
   *     suppressed.
   */

  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import NourishFlagButton from './NourishFlagButton.svelte';
  import type { FlagTarget, NourishDimension } from '$lib/nourish/flagSubmit';

  export let icon: string = '🌱';
  export let label: string = '';
  export let score: number = 0;
  export let reason: string = '';

  /** When present, the expanded detail row renders a flag button. */
  export let flagTarget: FlagTarget | null = null;

  /**
   * Machine-readable dimension key for flag events. Must be one of the
   * NourishDimension values (gut / protein / realFood / overall).
   * Pass `null` for the v2 dimensions the flag type doesn't yet cover.
   */
  export let flagDimension: NourishDimension | null = null;

  /** PromptVersion snapshot for the flag event. */
  export let promptVersion: string = '';

  let expanded = false;

  // Native <button> handles Enter/Space → click synthesis on its own;
  // no explicit keydown handler needed. A custom handler here would
  // double-fire on Enter/Space across some browsers + ATs.
  function toggle() {
    if (reason) expanded = !expanded;
  }

  // Score tier drives saturation. Thresholds match the user-facing
  // language tiers: strong = "well represented," moderate = "some,"
  // light = "lightly present" (no numeric).
  $: tier = score >= 7 ? 'strong' : score >= 4 ? 'moderate' : 'light';

  // Fill width — min 12% when score > 0 so the track never looks empty
  // and "broken." Score 0 → 0% (flat faded track).
  $: fillWidth = score === 0 ? 0 : Math.max(12, score * 10);

  // Soft language for light scores — the spec's core emotional move.
  // "2/10" reads as a failing grade; "lightly present" says the same
  // thing without judgment.
  $: softLabel =
    score === 0
      ? 'Not a focus here'
      : score <= 2
        ? 'Lightly present'
        : '';

  $: canFlag = !!flagTarget && !!flagDimension && !!promptVersion;
</script>

<div
  class="tile"
  class:tile-light={tier === 'light'}
  class:tile-moderate={tier === 'moderate'}
  class:tile-strong={tier === 'strong'}
  class:expanded
>
  <button
    type="button"
    class="tile-head"
    class:expandable={!!reason}
    on:click={toggle}
    aria-expanded={reason ? expanded : undefined}
    aria-label="{label} — {reason ? 'tap to learn more' : ''}"
  >
    <span class="tile-icon" aria-hidden="true">{icon}</span>
    <span class="tile-label">{label}</span>
    {#if reason}
      <span class="tile-caret" class:rot={expanded}>
        <CaretDownIcon size={10} weight="bold" />
      </span>
    {/if}
  </button>

  <div class="tile-track" aria-hidden="true">
    <div class="tile-fill" style="width: {fillWidth}%;"></div>
  </div>

  {#if softLabel}
    <p class="tile-soft">{softLabel}</p>
  {/if}

  {#if expanded && reason}
    <div class="tile-detail">
      <p class="tile-reason">{reason}</p>
      <div class="tile-detail-foot">
        <span class="tile-score">{score}<span class="tile-score-max">/10</span></span>
        {#if canFlag && flagTarget && flagDimension}
          <NourishFlagButton
            target={flagTarget}
            dimension={flagDimension}
            {score}
            {promptVersion}
            iconSize={12}
            dimensionLabel={label.toLowerCase()}
          />
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  /* Approved Pattern A ("Ember + Herb") tiers: theme-aware Herb green for
     present dimensions (strong ≥7, moderate 4–6) and calm neutral gray for
     lightly-present dimensions (≤3, including expanded tiles) to avoid a
     false green health halo while still never reading as amber or red. */
  .tile {
    --tile-strong: var(--color-nourish);
    --tile-moderate: var(--color-nourish-mid);
    --tile-light-bar: var(--color-caption);
    --tile-track-bg: color-mix(in srgb, var(--color-text-primary) 10%, transparent);

    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding: 0.55rem 0.65rem 0.6rem;
    border-radius: 0.55rem;
    border: 1px solid var(--color-input-border);
    background: var(--color-input-bg);
    transition: background 150ms ease, border-color 150ms ease;
    min-width: 0;
  }
  .tile.expanded {
    background: color-mix(in srgb, var(--color-nourish) 6%, var(--color-input-bg));
    border-color: color-mix(in srgb, var(--color-nourish) 30%, transparent);
  }
  .tile.tile-light.expanded {
    background: color-mix(in srgb, var(--color-caption) 8%, var(--color-input-bg));
    border-color: var(--color-caption);
  }

  .tile-head {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0;
    margin: 0;
    border: none;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    width: 100%;
    cursor: default;
    border-radius: 0.25rem;
  }
  .tile-head.expandable {
    cursor: pointer;
  }
  .tile-head.expandable:hover {
    opacity: 0.85;
  }
  .tile-head:focus-visible {
    outline: 2px solid var(--color-nourish);
    outline-offset: 2px;
  }
  .tile-light .tile-head:focus-visible {
    outline-color: var(--color-caption);
  }

  .tile-icon {
    font-size: 0.9rem;
    flex-shrink: 0;
    line-height: 1;
  }

  .tile-label {
    font-size: 0.78rem;
    font-weight: 500;
    color: var(--color-text-primary);
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tile-caret {
    display: inline-flex;
    color: var(--color-text-secondary);
    opacity: 0.45;
    transition: transform 180ms ease, opacity 180ms ease;
    flex-shrink: 0;
  }
  .tile-caret.rot {
    transform: rotate(180deg);
    opacity: 0.8;
  }

  .tile-track {
    height: 5px;
    border-radius: 3px;
    background: var(--tile-track-bg);
    overflow: hidden;
  }
  .tile-fill {
    height: 100%;
    border-radius: 3px;
    transition: width 420ms ease-out, background 180ms ease;
  }

  /* Tier colors — strong uses full Herb; moderate steps to --color-nourish-mid;
     light (≤3) uses calm neutral gray so low scores never wear a green halo or
     read as a warning. */
  .tile-strong .tile-fill {
    background: var(--tile-strong);
    opacity: 1;
  }
  .tile-moderate .tile-fill {
    background: var(--tile-moderate);
    opacity: 1;
  }
  .tile-light .tile-fill {
    background: var(--tile-light-bar);
    opacity: 0.85;
  }

  .tile-soft {
    margin: 0;
    font-size: 0.68rem;
    color: var(--color-text-secondary);
    font-style: italic;
    opacity: 0.7;
    line-height: 1.2;
  }

  .tile-detail {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    margin-top: 0.1rem;
    animation: tile-expand 180ms ease-out;
  }
  @keyframes tile-expand {
    from { opacity: 0; transform: translateY(-2px); }
    to { opacity: 1; transform: translateY(0); }
  }

  .tile-reason {
    margin: 0;
    font-size: 0.72rem;
    line-height: 1.45;
    color: var(--color-text-secondary);
  }

  .tile-detail-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .tile-score {
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--tile-strong);
    line-height: 1.1;
  }
  .tile-score-max {
    font-size: 0.58rem;
    font-weight: 400;
    color: var(--color-text-secondary);
    margin-left: 0.05rem;
  }

  /* Light-tier (≤3) scores stay neutral gray so expanded tiles never show
     green on lightly-present dimensions; moderate scores keep --color-nourish
     to stay ≥4.5:1 AA on every theme surface. */
  .tile-light .tile-score {
    color: var(--color-text-secondary);
  }
</style>
