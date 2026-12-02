/**
 * Package-local Rivet framework bridge.
 *
 * Derived from `@rivetkit/framework-base` 3.0.6 (Apache-2.0,
 * `rivetkit-typescript/packages/framework-base/src/mod.ts` at `v3.0.6`).
 *
 * Authoritative lifecycle & retry contract (LD-7 Phase 0):
 * 1. Per-mount `ActorOwner` registration (`mount()` -> `{ unmount, updateOwner, reconnect }`),
 *    with `effectiveEnabled` computed across active owners and an unconditional
 *    `dialGen`-bound forwarding `getParams` resolver that fences both fulfilled
 *    and rejected mints via `(dialGen, credSelectionRev)` across `MAX_MINT_ATTEMPTS`.
 * 2. Authoritative bridge retry/park reducer (`retryMode: "active" | "backoff" | "stopped"`,
 *    `parkReason`, `attemptError` isolated from diagnostic `error`, `retryAfterUntilMs`),
 *    15 s connected dwell stability heuristic (`PARKED_RESET_STABILITY_MS`),
 *    flap breaker (`FLAP_GUARD_THRESHOLD`), strict error classification precedence
 *    (`actor.destroyed` > `auth.forbidden` > `auth.invalid_token|token_expired`),
 *    and 32-bit-safe chunked deadline timers (`MAX_TIMEOUT_CHUNK_MS`).
 * 3. Consumes optional vendored `Symbol.for("@rivetkit/svelte.connHooks")` when
 *    present (proxy-safe on `createActorConnProxy`) so native open-attempt resets
 *    and close-reason-parse `retry_after_ms` deadlines stay synchronized without
 *    diagnostic-latency drift.
 * 4. Separates private cache identity (always prefixed with the concrete
 *    addressing tuple `["id", name, actorId]` or `["key", name, key, noCreate]`)
 *    from opaque wrapper-namespaced public `diagnosticId` (`rk_<wrapper>:e<seq>`),
 *    so connection params/tokens never leak into `actor.hash` or inspector rows.
 * 5. Tracks every detached socket `dispose()` in `pendingDisposals` with an
 *    immediate rejection observer for clean bounded wrapper teardown.
 */
import type { ActorDefinition, AnyActorDefinition, Registry } from "rivetkit";
import type { ActorConn, ActorConnStatus, ActorHandle, Client, ExtractActorsFromRegistry } from "rivetkit/client";
export type AnyActorRegistry = Registry<any>;
/**
 * Extract connection parameter type from an actor definition across both
 * RivetKit 2.2.x (`ActorDefinition<S, CP, ...>`) and 3.x (`{ params }`).
 */
type ActorConnParams<AD> = [AD] extends [never] ? unknown : AD extends {
    params: infer P;
} ? P : AD extends ActorDefinition<any, infer CP, any, any, any, any, any, any, any> ? CP : unknown;
export type { ActorConnStatus };
/** First parked re-create delay; doubles per consecutive park. */
export declare const PARKED_RECREATE_BASE_MS = 250;
/** Ceiling for one parked re-create delay (matches the client's ladder). */
export declare const PARKED_RECREATE_MAX_MS = 30000;
/** Heuristic client-connected dwell before consecutive backoff/flap counters reset. */
export declare const PARKED_RESET_STABILITY_MS = 15000;
/** Consecutive short-lived disconnects before the flap breaker parks the entry (0 disables flap counting only). */
export declare const FLAP_GUARD_THRESHOLD = 3;
/** Maximum single setTimeout chunk (32-bit signed int safe ceiling, prevents Node/Bun 1 ms wrap). */
export declare const MAX_TIMEOUT_CHUNK_MS = 2147483647;
/** Maximum total credential mint attempts under concurrent owner churn before throwing `ACTOR_CREDENTIAL_SUPERSEDED`. */
export declare const MAX_MINT_ATTEMPTS = 3;
export type RetryMode = "active" | "backoff" | "stopped";
export type ParkReason = "open_failed" | "create_failed" | "auth_token" | "subscription_forbidden" | "destroyed" | "flapping";
export type AccessDeniedPolicy = "backoff" | "stop";
/** Monotonic milliseconds (`performance.now()`, falling back to `Date.now()`). */
export declare function monotonicNow(): number;
interface ActorStateReference {
    /** Opaque wrapper-namespaced diagnostic identifier (never contains params/tokens). */
    hash: string;
    /** Current typed actor handle, when one has been resolved. */
    handle: ActorHandle<AnyActorDefinition> | null;
    /** Current realtime actor connection. */
    connection: ActorConn<AnyActorDefinition> | null;
    /** Current connection lifecycle status. */
    connStatus: ActorConnStatus;
    /** Most recent connection error (diagnostic — includes standalone connected errors). */
    error: Error | null;
    /** Current non-connected open/close attempt error (isolated from standalone connected errors). */
    attemptError: Error | null;
    /** Current bridge retry state (`"active"` | `"backoff"` | `"stopped"`). */
    retryMode: RetryMode;
    /** Structured reason why the entry is currently parked/stopped, or `null` when active. */
    parkReason: ParkReason | null;
    /** Monotonic timestamp (`performance.now()`, else `Date.now()`) before which retry will not dial, or `null`. */
    retryAfterUntilMs: number | null;
    /** Whether at least one mounted owner currently enables this entry. */
    effectiveEnabled: boolean;
    /** Addressing/creation dial options retained for reconnects (never retains owner callbacks or params). */
    opts: AnyActorOptions;
}
/** Shared fields for actor options managed by the framework bridge. */
interface ActorOptionsShared<Registry extends AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string> {
    /** Typesafe actor name from the registry. */
    name: ActorName;
    /** Static connection parameters. */
    params?: ActorConnParams<ExtractActorsFromRegistry<Registry>[ActorName]>;
    /**
     * Resolve parameters immediately before every connect or reconnect.
     * Prefer this for expiring credentials. When several enabled owners share
     * one actor entry, the most recently registered enabled owner's resolver
     * is used.
     */
    getParams?: () => Promise<unknown>;
    /** Whether this owner wants the actor entry to hold a live connection. */
    enabled?: boolean;
    /**
     * Optional synchronous observer invoked ONLY for current-attempt
     * non-connected connection errors (never for standalone errors emitted
     * while `connected`). Runs inside an isolated `try / catch`.
     */
    onConnectionError?: (error: Error) => void;
}
/** Key-addressed actor options (`client.get` / `client.getOrCreate`). */
export interface KeyedActorOptions<Registry extends AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string> extends ActorOptionsShared<Registry, ActorName> {
    /** Stable actor key. */
    key: string | string[];
    actorId?: undefined;
    /** Region used only when creating a missing actor. */
    createInRegion?: string;
    /** Input used only when creating a missing actor. */
    createWithInput?: unknown;
    /** Resolve an existing actor without creating it. */
    noCreate?: boolean;
}
/** ID-addressed actor options (`client.getForId` lookup only). */
export interface IdActorOptions<Registry extends AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string> extends ActorOptionsShared<Registry, ActorName> {
    /** Rivet actor ID for direct lookup via `client.getForId`. */
    actorId: string;
    /** Optional display key (ignored for routing when `actorId` is present). */
    key?: string | string[];
    createInRegion?: never;
    createWithInput?: never;
    noCreate?: never;
}
/** Options for one actor connection managed by the framework bridge. */
export type ActorOptions<Registry extends AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string> = KeyedActorOptions<Registry, ActorName> | IdActorOptions<Registry, ActorName>;
/**
 * Public snapshot shape consumed by the Svelte adapter — upstream's
 * `Derived` value. A fresh immutable object is produced on every write.
 */
export type ActorStateSnapshot<Registry extends AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string> = Omit<ActorStateReference, "handle" | "connection"> & {
    handle: ActorHandle<ExtractActorsFromRegistry<Registry>[ActorName]> | null;
    connection: ActorConn<ExtractActorsFromRegistry<Registry>[ActorName]> | null;
    /** @deprecated Use `connStatus === "connected"` instead. */
    isConnected: boolean;
};
/**
 * Reactive-state handle returned from {@link getOrCreateActor}. Mirrors the
 * upstream `Derived` surface the adapter was built against: read the current
 * snapshot from `.state`, observe pushes through `.subscribe`.
 */
export interface ActorStateHandle<Registry extends AnyActorRegistry, ActorName extends keyof ExtractActorsFromRegistry<Registry> & string> {
    /** Current actor snapshot. Fresh object identity after every write. */
    readonly state: ActorStateSnapshot<Registry, ActorName>;
    /**
     * Observe snapshot pushes. The listener receives `{ currentVal }` (upstream
     * `Derived.subscribe` payload shape). Notifications are synchronous with
     * the state write.
     */
    subscribe(listener: (payload: {
        currentVal: ActorStateSnapshot<Registry, ActorName>;
    }) => void): () => void;
}
/** Per-mount owner lease returned by `mount()`. */
export interface ActorOwnerLease {
    readonly ownerId: number;
    unmount(): void;
    updateOwner(nextOpts: AnyActorOptions): void;
    reconnect(): void;
}
export type AnyActorOptions = {
    name: string;
    key?: string | string[];
    actorId?: string;
    params?: unknown;
    getParams?: () => Promise<unknown>;
    createInRegion?: string;
    createWithInput?: unknown;
    enabled?: boolean;
    noCreate?: boolean;
    onConnectionError?: (error: Error) => void;
};
/** Framework bridge configuration. */
export interface CreateRivetKitOptions<Registry extends AnyActorRegistry> {
    /**
     * Optional custom identity suffix for keyed actor options.
     * Lifecycle-only `enabled` is stripped before invocation, and the concrete
     * addressing tuple (`["id", name, actorId]` or `["key", name, key, noCreate]`)
     * always prefixes the private cache key independently of this function.
     */
    hashFunction?: (opts: Omit<ActorOptions<Registry, any>, "enabled">) => string;
    /**
     * Policy when an actor closes with `auth.forbidden` (e.g. refused subscription).
     * Defaults to `"backoff"`. Pass `"stop"` to stop retrying until explicit
     * `reconnect()` or fresh entry after eviction.
     */
    onAccessDenied?: AccessDeniedPolicy;
    /**
     * Connected dwell duration in ms before backoff and flap counters reset.
     * Defaults to {@link PARKED_RESET_STABILITY_MS} (`15_000`). Set `0` to reset
     * immediately on `connected`.
     */
    parkedResetStabilityMs?: number;
    /**
     * Consecutive short-lived disconnects (< `parkedResetStabilityMs`) before the
     * flap breaker parks the entry. Defaults to {@link FLAP_GUARD_THRESHOLD} (`3`).
     * Set `0` to disable flap counting only (stability reset still runs).
     */
    flapGuardThreshold?: number;
    /**
     * Optional synchronous observer invoked ONLY for current-attempt
     * non-connected connection errors. Runs inside an isolated `try / catch`.
     */
    onConnectionError?: (error: Error) => void;
}
/** Create the ref-counted actor registry consumed by the Svelte adapter. */
export declare function createRivetKit<Registry extends AnyActorRegistry>(client: Client<Registry>, createOpts?: CreateRivetKitOptions<Registry>): {
    wrapperId: number;
    getOrCreateActor: <ActorName extends keyof ExtractActorsFromRegistry<Registry> & string>(actorOpts: ActorOptions<Registry, ActorName>) => {
        mount: (overrideOpts?: AnyActorOptions) => ActorOwnerLease;
        state: ActorStateHandle<Registry, ActorName>;
        key: string;
        diagnosticId: string;
    };
    wakeParked: () => void;
    getPendingDisposals: () => Promise<void>[];
    dispose: () => Promise<void>[];
};
//# sourceMappingURL=framework-base.d.ts.map