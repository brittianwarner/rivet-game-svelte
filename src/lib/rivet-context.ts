import { createRivetContext } from "@rivetkit/svelte";
import type { registry } from "$lib/actors/registry.js";

/**
 * App-local typed RivetKit context.
 * Initialized once in `src/routes/+layout.svelte` via `rivetContext.setup(...)`.
 */
export const rivetContext = createRivetContext<typeof registry>("RivetKit");
