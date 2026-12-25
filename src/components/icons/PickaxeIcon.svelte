<script lang="ts">
  /** Proof of work: Sidecar's pickaxe. Phosphor has none. */
  export let size: number | string = 24;
  export let weight: 'regular' | 'bold' | 'fill' = 'regular';
  let className = '';
  export { className as class };
</script>

<svg
  xmlns="http://www.w3.org/2000/svg"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={weight === 'regular' ? 1.75 : 2.25}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
  class={className}
>
  <path d="M12.5 3.2a9 9 0 0 1 8.3 8.3" />
  <line x1="18.2" y1="5.8" x2="3.5" y2="20.5" />
</svg>
