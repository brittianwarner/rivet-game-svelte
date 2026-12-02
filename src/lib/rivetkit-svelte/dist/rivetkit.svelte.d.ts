/**
 * @rivetkit/svelte — Svelte 5 runes integration for RivetKit actors.
 *
 * Bridges Rivet actor state into Svelte 5 reactive primitives (`$state`,
 * `$effect`) through the package-local ref-counted framework core.
 *
 * @module
 */
import { type ActorOptions, type AnyActorRegistry, type CreateRivetKitOptions, type ParkReason, type RetryMode } from "./internal/framework-base.js";
import { type Client, createClient, type ExtractActorsFromRegistry, type ActorConn, type ActorHandle, type ActorConnStatus, type AnyActorDefinition } from "rivetkit/client";
import type { MaybeGetter } from "./internal/types.js";
import { type ConnectionInspector } from "./connection-inspector.svelte.js";
export { PARKED_RECREATE_BASE_MS, PARKED_RECREATE_MAX_MS, PARKED_RESET_STABILITY_MS, FLAP_GUARD_THRESHOLD, MAX_TIMEOUT_CHUNK_MS, MAX_MINT_ATTEMPTS, monotonicNow, type AccessDeniedPolicy, type ActorConnStatus, type ActorOptions, type AnyActorRegistry, type IdActorOptions, type KeyedActorOptions, type ParkReason, type RetryMode, } from "./internal/framework-base.js";
export { createClient } from "rivetkit/client";
/**
 * Options for warming an actor without establishing a WebSocket connection.
 *
 * Shared by both {@link RivetKit.warmUp | warmUp} (HTTP resolve, no WS) and
 * {@link RivetKit.preConnect | preConnect} (opens a real WS).
 */
export interface WarmUpActorOptions<Registry extends AnyActorRegistry = AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string = keyof ExtractActorsFromRegistry<Registry> & string> {
    /** Actor name in the registry. */
    name: ActorName;
    /** Compound key identifying the actor instance. */
    key: string | string[];
    /** If true, resolve only an existing actor and do not create it. */
    noCreate?: boolean;
    /**
     * Datacenter/region to create the actor in if it doesn't exist yet.
     * Existing actors stay in their current region; local dev drivers may ignore it.
     */
    createInRegion?: string;
    /** Optional initialization input (only used if actor doesn't exist yet). */
    createWithInput?: unknown;
}
/**
 * @deprecated Renamed to {@link WarmUpActorOptions}. Kept as an alias for
 * back-compat; will be removed in a future major.
 */
export type PreloadActorOptions<Registry extends AnyActorRegistry = AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string = keyof ExtractActorsFromRegistry<Registry> & string> = WarmUpActorOptions<Registry, ActorName>;
/**
 * Handle returned by {@link RivetKit.preConnect | preConnect}. The caller owns
 * the connection lifecycle — call {@link PreConnectHandle.dispose | dispose} to
 * tear down the WebSocket once it is no longer needed.
 */
export interface PreConnectHandle {
    /** Tear down the pre-opened WebSocket connection. Safe to call more than once. */
    dispose: () => Promise<void>;
}
/** Options for {@link RivetKit.dispose}. */
export interface DisposeRivetKitOptions {
    /**
     * Whether to also dispose the underlying raw `Client`.
     * Defaults to `true` when constructed via `createRivetKit()` (`ownsClient`)
     * and `false` when constructed via `createRivetKitWithClient()`.
     */
    disposeClient?: boolean;
    /**
     * Maximum time in ms to wait for graceful socket close promises before
     * resolving `dispose()`. Defaults to `2_000`.
     */
    timeoutMs?: number;
}
/**
 * Configuration for action call middleware.
 */
export interface ActionDefaults {
    /** Timeout in milliseconds for action calls. */
    timeout?: number;
    /** Finite positive per-action deadlines; invalid entries fall back to timeout. */
    timeoutByAction?: Readonly<Record<string, number>>;
    /**
     * Controls whether action errors reject the returned promise.
     * Defaults to `false` (captured to `lastActionError`, resolves `undefined`).
     */
    throwOnError?: boolean | ((error: Error, actionName: string) => boolean);
    /** Guard against calling actions while disconnected or disabled. Default: `true`. */
    guardConnection?: boolean;
    /** Called when any action call starts. */
    onActionStart?: (actionName: string, args: any[]) => void;
    /** Called when an action completes successfully. */
    onActionSuccess?: (actionName: string, data: unknown) => void;
    /** Called when an action fails (timeout, network, or actor error). */
    onActionError?: (error: Error, actionName: string) => void;
    /** Called after an action completes (success or failure). */
    onActionSettled?: (actionName: string) => void;
}
type ProxiedActorMethods = Record<string, (...args: any[]) => any>;
/** Reactive action tracking state, available when `actionDefaults` is configured. */
interface ActionTrackingState {
    /** `true` when any action call is in-flight. */
    readonly isMutating: boolean;
    /** Number of concurrent in-flight action calls. */
    readonly pendingActions: number;
    /** Most recent action error. Cleared on next successful action or {@link resetActionState}. */
    readonly lastActionError: Error | null;
    /** Name of the last action that was called. */
    readonly lastAction: string | null;
    /** Clear `lastActionError` and `lastAction` (return to clean state). */
    resetActionState(): void;
}
/**
 * Reactive actor state returned by {@link RivetKit.useActor | useActor}.
 */
export type ActorState<Registry extends AnyActorRegistry = AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string = keyof ExtractActorsFromRegistry<Registry> & string> = {
    /** The active WebSocket connection, or `null` when not connected. */
    readonly connection: ActorConn<AnyActorDefinition> | null;
    /** The actor handle used to create the connection. */
    readonly handle: ActorHandle<AnyActorDefinition> | null;
    /** Current connection lifecycle status. */
    readonly connStatus: ActorConnStatus;
    /** Most recent diagnostic connection error, or `null`. */
    readonly error: Error | null;
    /** Current non-connected open/close attempt error (isolated from standalone connected errors). */
    readonly attemptError: Error | null;
    /** Most recent non-null connection error observed for this actor. */
    readonly lastError: Error | null;
    /** Current bridge retry state (`"active"` | `"backoff"` | `"stopped"`). */
    readonly retryMode: RetryMode;
    /** Structured reason why the entry is currently parked/stopped, or `null`. */
    readonly parkReason: ParkReason | null;
    /** Monotonic timestamp (`performance.now()`, else `Date.now()`) before which retry will not dial, or `null`. */
    readonly retryAfterUntilMs: number | null;
    /** `true` when `connStatus === "connected"`. */
    readonly isConnected: boolean;
    /** `true` once this actor has connected successfully at least once. */
    readonly hasEverConnected: boolean;
    /** Opaque wrapper-namespaced diagnostic identifier (never contains params/tokens). */
    readonly hash: string;
    /**
     * Subscribe to a named event broadcast by the actor.
     *
     * Survives reconnects, is safe to call before the first connect, returns an
     * idempotent early-unsubscribe function, and is automatically cleaned up
     * when the component unmounts.
     */
    onEvent: (eventName: string, handler: (...args: any[]) => void) => () => void;
    /**
     * Force a brand-new connection for this actor entry when this owner is
     * live and enabled. Resets retry/park counters and deadlines.
     */
    reconnect: () => void;
    /**
     * Returns a promise that resolves to `true` when the actor connects,
     * or `false` if the timeout elapses first (or immediately on SSR).
     */
    whenConnected: (timeout?: number) => Promise<boolean>;
} & ActionTrackingState & ProxiedActorMethods;
/**
 * Reactive actor handle returned by {@link RivetKit.createReactiveActor | createReactiveActor}.
 */
export type ReactiveActorHandle<Registry extends AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string> = {
    /** The active WebSocket connection, or `null` when not connected. */
    readonly connection: ActorConn<AnyActorDefinition> | null;
    /** The actor handle used to create the connection. */
    readonly handle: ActorHandle<AnyActorDefinition> | null;
    /** Current connection lifecycle status. */
    readonly connStatus: ActorConnStatus;
    /** Most recent diagnostic connection error, or `null`. */
    readonly error: Error | null;
    /** Current non-connected open/close attempt error (isolated from standalone connected errors). */
    readonly attemptError: Error | null;
    /** Most recent non-null connection error observed for this actor. */
    readonly lastError: Error | null;
    /** Current bridge retry state (`"active"` | `"backoff"` | `"stopped"`). */
    readonly retryMode: RetryMode;
    /** Structured reason why the entry is currently parked/stopped, or `null`. */
    readonly parkReason: ParkReason | null;
    /** Monotonic timestamp (`performance.now()`, else `Date.now()`) before which retry will not dial, or `null`. */
    readonly retryAfterUntilMs: number | null;
    /** `true` when `connStatus === "connected"`. */
    readonly isConnected: boolean;
    /** `true` once this actor has connected successfully at least once. */
    readonly hasEverConnected: boolean;
    /** Opaque wrapper-namespaced diagnostic identifier (never contains params/tokens). */
    readonly hash: string;
    /** Start the connection lifecycle. Returns an idempotent unmount function. */
    mount(): () => void;
    /** Clean up all mounts, subscriptions, waiters, and event listeners. */
    dispose(): void;
    /**
     * Force a brand-new connection (replacing zombies or reviving stopped/backed-off
     * entries) when this handle has a live enabled mount.
     */
    reconnect(): void;
    /**
     * Subscribe to an actor broadcast event. Automatically re-binds on reconnect.
     */
    onEvent(eventName: string, handler: (...args: any[]) => void): () => void;
    /**
     * Returns a promise that resolves to `true` when the actor connects,
     * or `false` if the timeout elapses first (or immediately on SSR).
     */
    whenConnected(timeout?: number): Promise<boolean>;
} & ActionTrackingState & ProxiedActorMethods;
/**
 * The main RivetKit instance — returned by {@link createRivetKit} and
 * {@link createRivetKitWithClient}.
 */
export interface RivetKit<Registry extends AnyActorRegistry> {
    useActor: <ActorName extends keyof ExtractActorsFromRegistry<Registry> & string>(opts: MaybeGetter<SvelteActorOptions<Registry, ActorName>>) => ActorState<Registry, ActorName>;
    createReactiveActor: <ActorName extends keyof ExtractActorsFromRegistry<Registry> & string>(opts: SvelteActorOptions<Registry, ActorName>) => ReactiveActorHandle<Registry, ActorName>;
    warmUp: <ActorName extends keyof ExtractActorsFromRegistry<Registry> & string>(opts: WarmUpActorOptions<Registry, ActorName>) => void;
    /** @deprecated Renamed to {@link RivetKit.warmUp | warmUp}. */
    preloadActor: <ActorName extends keyof ExtractActorsFromRegistry<Registry> & string>(opts: WarmUpActorOptions<Registry, ActorName>) => void;
    preConnect: <ActorName extends keyof ExtractActorsFromRegistry<Registry> & string>(opts: SvelteActorOptions<Registry, ActorName>) => PreConnectHandle;
    /**
     * Promptly wake entries currently parked in `"backoff"` (e.g. on browser
     * `online` recovery) while strictly honoring any active `retryAfterUntilMs`
     * server floor and never waking `"stopped"` entries.
     */
    wakeParked: () => void;
    /**
     * Synchronously retire this wrapper (releasing all active leases, settling
     * pre-mount and in-flight waiters, blocking new mounts/actions/warm-ups)
     * and wait up to `timeoutMs` (default 2 s) for tracked socket closes.
     * Idempotent; concurrent calls return the same memoized promise.
     */
    dispose: (opts?: DisposeRivetKitOptions) => Promise<void>;
    /**
     * Live registry of package-managed sockets. Present when
     * {@link SvelteRivetKitOptions.connectionInspector} is `true` or a
     * {@link ConnectionInspector} instance; otherwise `null`.
     */
    connectionInspector: ConnectionInspector | null;
}
export interface SvelteRivetKitOptions<Registry extends AnyActorRegistry> extends CreateRivetKitOptions<Registry> {
    /** Default action middleware applied to all actors created by this instance. */
    actionDefaults?: ActionDefaults;
    /**
     * Opt-in live connection registry for local-dev overlays.
     * Pass `true` to create a dedicated inspector or pass an existing
     * {@link ConnectionInspector} instance to share one across wrappers.
     */
    connectionInspector?: boolean | ConnectionInspector;
}
export type SvelteActorOptions<Registry extends AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string> = ActorOptions<Registry, ActorName> & {
    actionDefaults?: ActionDefaults;
};
/**
 * Create a completely inert SSR `RivetKit` facade. Performs zero client
 * construction, zero `/metadata` fetches, zero WebSockets, and zero timers.
 *
 * @internal
 */
export declare function createSsrRivetKit<Registry extends AnyActorRegistry>(clientActionDefaults?: ActionDefaults): RivetKit<Registry>;
/**
 * Create a RivetKit instance with a new client.
 *
 * SSR-safe: on the server (`!BROWSER`), returns an inert SSR facade BEFORE
 * calling `createClient()`, guaranteeing zero `/metadata` HTTP lookups, zero
 * sockets, and zero timers.
 */
export declare function createRivetKit<Registry extends AnyActorRegistry>(clientInput?: Parameters<typeof createClient<Registry>>[0], opts?: SvelteRivetKitOptions<Registry>): RivetKit<Registry>;
/**
 * Create a RivetKit instance with a pre-existing client.
 *
 * SSR-safe: on the server (`!BROWSER`), returns an inert SSR facade without
 * caching or touching `client`.
 */
export declare function createRivetKitWithClient<Registry extends AnyActorRegistry>(client: Client<Registry>, opts?: SvelteRivetKitOptions<Registry>): RivetKit<Registry>;
//# sourceMappingURL=rivetkit.svelte.d.ts.map