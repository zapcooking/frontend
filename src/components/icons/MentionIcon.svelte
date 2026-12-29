<script lang="ts">
  import LineIcon from './LineIcon.svelte';
</script>

<!-- No space between shapes: it would count as text beside a label. -->
<LineIcon {...$$props} solid={false}
  ><circle cx="12" cy="12" r="4"
  /><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" /></LineIcon
>
