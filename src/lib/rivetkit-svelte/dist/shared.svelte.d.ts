/**
 * Shared RivetKit helpers for provider-level setup and mixed reactive/raw usage.
 *
 * These helpers codify the shared-client patterns common in SvelteKit apps:
 * one transport, one RivetKit wrapper, many reactive and raw consumers.
 *
 * @module
 */
import type { AnyActorRegistry } from "./internal/framework-base.js";
import type { ActorConn, ActorConnStatus, AnyActorDefinition, Client, ExtractActorsFromRegistry } from "rivetkit/client";
import { type RivetKit, type SvelteActorOptions, type SvelteRivetKitOptions } from "./rivetkit.svelte.js";
import type { MaybeGetter } from "./internal/types.js";
/** Return type of {@link createSharedRivetKit}: callable getter with concurrent-safe `.reset()`. */
export type SharedRivetKitGetter<Registry extends AnyActorRegistry> = (() => RivetKit<Registry>) & {
    /**
     * Synchronously detach the cached wrapper and dispose it asynchronously.
     * A concurrent call to the getter during teardown creates a fresh wrapper
     * from `getClient()`. Note that rotating the underlying raw `Client` belongs
     * to `getClient()`'s owner.
     */
    reset(): Promise<void>;
};
/**
 * Lazily create and reuse a single RivetKit wrapper for a shared client factory.
 *
 * SSR-safe: on the server (`!BROWSER`), never caches and never calls `getClient()`;
 * returns a fresh inert SSR facade per call.
 */
export declare function createSharedRivetKit<Registry extends AnyActorRegistry>(getClient: () => Client<Registry>, opts?: SvelteRivetKitOptions<Registry>): SharedRivetKitGetter<Registry>;
/**
 * Merge static actor options with static or reactive params.
 *
 * Useful for auth tokens and Svelte-derived params while keeping actor config
 * assembly declarative and easy to reuse.
 */
export declare function withActorParams<Registry extends AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string>(base: MaybeGetter<SvelteActorOptions<Registry, ActorName>>, params: MaybeGetter<Record<string, unknown> | undefined>): () => SvelteActorOptions<Registry, ActorName>;
export interface ReactiveConnectionSource {
    connect(): ActorConn<AnyActorDefinition>;
}
export interface ReactiveConnection {
    readonly connection: ActorConn<AnyActorDefinition> | null;
    readonly connStatus: ActorConnStatus;
    readonly error: Error | null;
    readonly isConnected: boolean;
    /** Open or return the current socket. Throws during SSR (`!BROWSER`). */
    connect(): ActorConn<AnyActorDefinition>;
    /** Disconnect the socket while retaining event registrations for reconnect. */
    disconnect(): Promise<void>;
    /**
     * Backward-compatible alias for {@link ReactiveConnection.disconnect}.
     * Event registrations remain available for a later `connect()` call.
     */
    dispose(): Promise<void>;
    onEvent(eventName: string, handler: (...args: unknown[]) => void): () => void;
    /**
     * Returns a promise that resolves to `true` when the connection is
     * established, or `false` if the timeout elapses first (or immediately
     * during SSR with zero timers).
     *
     * Resolves immediately if already connected.
     *
     * @param timeout - Maximum time to wait in milliseconds (default: 30000).
     */
    whenConnected(timeout?: number): Promise<boolean>;
}
/**
 * Create a reactive wrapper around an existing raw Rivet connection source.
 *
 * This is intended for low-level `handle.connect()` consumers that still want a
 * Svelte-friendly `connStatus` / `error` bridge without adopting `useActor`.
 *
 * Imperative methods (`connect`, `disconnect`, `onEvent`, `whenConnected`) read
 * non-reactive mirrors so calling them inside a Svelte 5 `$effect` never creates
 * a reactive self-dependency loop.
 */
export declare function createReactiveConnection(source: ReactiveConnectionSource): ReactiveConnection;
//# sourceMappingURL=shared.svelte.d.ts.map