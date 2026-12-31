<script lang="ts">
  import LineIcon from './LineIcon.svelte';
</script>

<!-- No space between shapes: it would count as text beside a label. -->
<LineIcon {...$$props} solid={false}
  ><polyline points="17 1 21 5 17 9"
  /><path d="M3 11V9a4 4 0 0 1 4-4h14"
  /><polyline points="7 23 3 19 7 15"
  /><path d="M21 13v2a4 4 0 0 1-4 4H3" /></LineIcon
>
