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
import type { AnyActorRegistry } from "./internal/framework-base.js";
import {
  type RivetKit,
  type SvelteRivetKitOptions,
  createRivetKit,
  createRivetKitWithClient,
  createClient,
} from "./rivetkit.svelte.js";
import type { Client } from "rivetkit/client";

export interface RivetContext<Registry extends AnyActorRegistry> {
  set(rivet: RivetKit<Registry>): RivetKit<Registry>;
  get(): RivetKit<Registry>;
  has(): boolean;
  setup(
    clientInput?: Parameters<typeof createClient<Registry>>[0],
    opts?: SvelteRivetKitOptions<Registry>,
  ): RivetKit<Registry>;
  setupWithClient(
    client: Client<Registry>,
    opts?: SvelteRivetKitOptions<Registry>,
  ): RivetKit<Registry>;
}

export function createRivetContext<Registry extends AnyActorRegistry>(
  name = "RivetKit",
): RivetContext<Registry> {
  const tuple = createContext<RivetKit<Registry>>() as unknown as readonly [
    () => RivetKit<Registry>,
    (value: RivetKit<Registry>) => RivetKit<Registry>,
    (() => boolean)?,
  ];
  const unsafeGetContext = tuple[0];
  const unsafeSetContext = tuple[1];
  const nativeHasContext =
    tuple.length >= 3 && typeof tuple[2] === "function" ? tuple[2] : null;
  const markerKey = nativeHasContext ? null : Symbol(name);

  function has(): boolean {
    if (nativeHasContext) return nativeHasContext();
    return hasContext(markerKey!);
  }

  function get(): RivetKit<Registry> {
    if (!has()) {
      throw new Error(
        `Context "${name}" not found. Create an app-local Rivet context and call ${name}.set(...) or ${name}.setup(...) in a parent layout.`,
      );
    }

    return unsafeGetContext();
  }

  function set(rivet: RivetKit<Registry>): RivetKit<Registry> {
    if (markerKey !== null) setContext(markerKey, true);
    return unsafeSetContext(rivet);
  }

  function setup(
    clientInput?: Parameters<typeof createClient<Registry>>[0],
    opts?: SvelteRivetKitOptions<Registry>,
  ): RivetKit<Registry> {
    return set(createRivetKit<Registry>(clientInput, opts));
  }

  function setupWithClient(
    client: Client<Registry>,
    opts?: SvelteRivetKitOptions<Registry>,
  ): RivetKit<Registry> {
    return set(createRivetKitWithClient<Registry>(client, opts));
  }

  return {
    set,
    get,
    has,
    setup,
    setupWithClient,
  };
}
