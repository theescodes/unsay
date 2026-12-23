<script lang="ts">
	interface Props {
		text: string | null;
	}

	let { text }: Props = $props();
</script>

{#if text}
	<details class="mt-4 text-xs text-muted">
		<summary class="cursor-pointer">Technical details</summary>
		<pre class="mt-2 font-mono whitespace-pre-wrap">{text}</pre>
	</details>
{/if}
