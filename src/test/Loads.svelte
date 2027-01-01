<!-- Stands in for anything that fetches as soon as it's shown. -->
<script lang="ts">
  export let url = '';
  export let items: string[] = [];
  export let nostrString = '';
</script>

<i data-loads={url || nostrString || items.join(' ')} {...$$restProps}></i>
