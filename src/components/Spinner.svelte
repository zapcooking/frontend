<script lang="ts">
  /** A turning arc for something that is on its way, the same one Sidecar shows. */
  export let size = '14px';
  /** Say what is awaited when no text beside it does. */
  export let label = '';
</script>

<span
  class="spinner"
  style="width: {size}; height: {size};"
  role={label ? 'img' : undefined}
  aria-label={label || undefined}
  aria-hidden={label ? undefined : 'true'}
></span>

<style>
  .spinner {
    display: inline-block;
    flex-shrink: 0;
    box-sizing: border-box;
    border-radius: 50%;
    border: 2px solid color-mix(in srgb, currentColor 18%, transparent);
    border-top-color: var(--color-primary);
    animation: turn 0.8s linear infinite;
  }
  @keyframes turn {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
      opacity: 0.5;
    }
  }
</style>
