<script lang="ts">
  /**
   * The frame of the post and refresh icons, whose shapes are Sidecar's (Feather, MIT).
   * Takes what a Phosphor icon takes. Hollow, and solid with `weight="fill"`, which is
   * for what the reader has done or what a notification reports. One with no inside
   * (`solid={false}`) gets a heavier line instead.
   */
  export let size: number | string = '1em';
  export let weight: 'regular' | 'bold' | 'fill' = 'regular';
  export let color = 'currentColor';
  export let solid = true;
</script>

<svg
  xmlns="http://www.w3.org/2000/svg"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill={solid && weight === 'fill' ? color : 'none'}
  stroke={color}
  stroke-width={weight === 'regular' || (solid && weight === 'fill') ? 2 : 2.5}
  stroke-linecap="round"
  stroke-linejoin="round"
  {...$$restProps}
><slot /></svg
>
