<script lang="ts">
	import { rivetContext } from "$lib/rivet-context";
	import "../app.css";

	rivetContext.setup(`${window.location.origin}/api/rivet`);

	let { children } = $props();
</script>

<div class="h-screen w-screen overflow-hidden">
	{@render children()}
</div>
