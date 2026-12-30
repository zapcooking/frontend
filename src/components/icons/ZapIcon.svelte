<script lang="ts">
  import LineIcon from './LineIcon.svelte';
</script>

<!-- No space between shapes: it would count as text beside a label. -->
<LineIcon {...$$props}
  ><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" /></LineIcon
>
