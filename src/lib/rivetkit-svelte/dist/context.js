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
import { createContext, hasContext, setContext } from "svelte";
import { createRivetKit, createRivetKitWithClient, } from "./rivetkit.svelte.js";
export function createRivetContext(name = "RivetKit") {
    const tuple = createContext();
    const unsafeGetContext = tuple[0];
    const unsafeSetContext = tuple[1];
    const nativeHasContext = tuple.length >= 3 && typeof tuple[2] === "function" ? tuple[2] : null;
    const markerKey = nativeHasContext ? null : Symbol(name);
    function has() {
        if (nativeHasContext)
            return nativeHasContext();
        return hasContext(markerKey);
    }
    function get() {
        if (!has()) {
            throw new Error(`Context "${name}" not found. Create an app-local Rivet context and call ${name}.set(...) or ${name}.setup(...) in a parent layout.`);
        }
        return unsafeGetContext();
    }
    function set(rivet) {
        if (markerKey !== null)
            setContext(markerKey, true);
        return unsafeSetContext(rivet);
    }
    function setup(clientInput, opts) {
        return set(createRivetKit(clientInput, opts));
    }
    function setupWithClient(client, opts) {
        return set(createRivetKitWithClient(client, opts));
    }
    return {
        set,
        get,
        has,
        setup,
        setupWithClient,
    };
}
