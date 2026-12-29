<script lang="ts">
  import LineIcon from './LineIcon.svelte';
</script>

<!-- No space between shapes: it would count as text beside a label. -->
<LineIcon {...$$props}
  ><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"
  /><path d="M13.73 21a2 2 0 0 1-3.46 0" /></LineIcon
>
