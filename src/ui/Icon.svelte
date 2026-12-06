<script lang="ts">
  import { ICONS, type IconName } from './icons'

  let { name, size = 18, stroke = 1.75 }: { name: IconName; size?: number; stroke?: number } = $props()
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={stroke}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
  class="icon"
>
  {#each ICONS[name] as node, i (i)}
    <svelte:element this={node.tag} xmlns="http://www.w3.org/2000/svg" {...node.attrs} />
  {/each}
</svg>
