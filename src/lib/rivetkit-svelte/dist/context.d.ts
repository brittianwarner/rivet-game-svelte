/**
 * Svelte context helpers for sharing a RivetKit instance through the
 * component tree.
 *
 * Follows the type-safe context pattern established by runed and bits-ui.
 * Uses Svelte 5.57+'s native 3-tuple `[get, set, has]` from `createContext()`
 * when available, with an automatic fallback to a marker Symbol for Svelte
 * 5.55–5.56.
 *
 * @module
 */
import type { AnyActorRegistry } from "./internal/framework-base.js";
import { type RivetKit, type SvelteRivetKitOptions, createClient } from "./rivetkit.svelte.js";
import type { Client } from "rivetkit/client";
export interface RivetContext<Registry extends AnyActorRegistry> {
    set(rivet: RivetKit<Registry>): RivetKit<Registry>;
    get(): RivetKit<Registry>;
    has(): boolean;
    setup(clientInput?: Parameters<typeof createClient<Registry>>[0], opts?: SvelteRivetKitOptions<Registry>): RivetKit<Registry>;
    setupWithClient(client: Client<Registry>, opts?: SvelteRivetKitOptions<Registry>): RivetKit<Registry>;
}
export declare function createRivetContext<Registry extends AnyActorRegistry>(name?: string): RivetContext<Registry>;
//# sourceMappingURL=context.d.ts.map