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

import equal from "fast-deep-equal";
import type { ActorDefinition, AnyActorDefinition, Registry } from "rivetkit";
import type {
  ActorConn,
  ActorConnStatus,
  ActorHandle,
  Client,
  ExtractActorsFromRegistry,
} from "rivetkit/client";
import {
  isActorDestroyedError,
  isAuthForbiddenError,
  isAuthTokenError,
  normalizeActorError,
} from "../errors.js";

export type AnyActorRegistry = Registry<any>;

/**
 * Extract connection parameter type from an actor definition across both
 * RivetKit 2.2.x (`ActorDefinition<S, CP, ...>`) and 3.x (`{ params }`).
 */
type ActorConnParams<AD> = [AD] extends [never]
  ? unknown
  : AD extends { params: infer P }
    ? P
    : AD extends ActorDefinition<
          any,
          infer CP,
          any,
          any,
          any,
          any,
          any,
          any,
          any
        >
      ? CP
      : unknown;

export type { ActorConnStatus };

/** First parked re-create delay; doubles per consecutive park. */
export const PARKED_RECREATE_BASE_MS = 250;
/** Ceiling for one parked re-create delay (matches the client's ladder). */
export const PARKED_RECREATE_MAX_MS = 30_000;
/** Heuristic client-connected dwell before consecutive backoff/flap counters reset. */
export const PARKED_RESET_STABILITY_MS = 15_000;
/** Consecutive short-lived disconnects before the flap breaker parks the entry (0 disables flap counting only). */
export const FLAP_GUARD_THRESHOLD = 3;
/** Maximum single setTimeout chunk (32-bit signed int safe ceiling, prevents Node/Bun 1 ms wrap). */
export const MAX_TIMEOUT_CHUNK_MS = 2_147_483_647;
/** Maximum total credential mint attempts under concurrent owner churn before throwing `ACTOR_CREDENTIAL_SUPERSEDED`. */
export const MAX_MINT_ATTEMPTS = 3;

export type RetryMode = "active" | "backoff" | "stopped";

export type ParkReason =
  | "open_failed"
  | "create_failed"
  | "auth_token"
  | "subscription_forbidden"
  | "destroyed"
  | "flapping";

export type AccessDeniedPolicy = "backoff" | "stop";

/** Well-known symbol for optional vendored `ActorConnRaw` lifecycle hooks (proxy-safe). */
const ACTOR_CONN_HOOKS_SYMBOL = Symbol.for("@rivetkit/svelte.connHooks");

interface ActorConnHooks {
  onOpenAttempt(callback: () => void): () => void;
  onRetryDeadlineChange(
    callback: (deadlineMs: number | null) => void,
  ): () => void;
  getRetryAfterUntilMs(): number | null;
}

/** Monotonic milliseconds (`performance.now()`, falling back to `Date.now()`). */
export function monotonicNow(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function getConnHooks(conn: unknown): ActorConnHooks | null {
  if (
    conn !== null &&
    (typeof conn === "object" || typeof conn === "function") &&
    ACTOR_CONN_HOOKS_SYMBOL in conn
  ) {
    const candidate = (conn as Record<symbol, unknown>)[
      ACTOR_CONN_HOOKS_SYMBOL
    ];
    if (
      candidate !== null &&
      typeof candidate === "object" &&
      typeof (candidate as ActorConnHooks).onOpenAttempt === "function" &&
      typeof (candidate as ActorConnHooks).onRetryDeadlineChange ===
        "function" &&
      typeof (candidate as ActorConnHooks).getRetryAfterUntilMs === "function"
    ) {
      return candidate as ActorConnHooks;
    }
  }
  return null;
}

const CLOSE_PRECEDENCE: Record<ParkReason, number> = {
  destroyed: 3,
  subscription_forbidden: 2,
  auth_token: 1,
  flapping: 0,
  open_failed: 0,
  create_failed: 0,
};

interface ClassifiedClose {
  reason: ParkReason;
  error: Error | null;
  mode: "backoff" | "stopped";
}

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
interface ActorOptionsShared<
  Registry extends AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
> {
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
export interface KeyedActorOptions<
  Registry extends AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
> extends ActorOptionsShared<Registry, ActorName> {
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
export interface IdActorOptions<
  Registry extends AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
> extends ActorOptionsShared<Registry, ActorName> {
  /** Rivet actor ID for direct lookup via `client.getForId`. */
  actorId: string;
  /** Optional display key (ignored for routing when `actorId` is present). */
  key?: string | string[];
  createInRegion?: never;
  createWithInput?: never;
  noCreate?: never;
}

/** Options for one actor connection managed by the framework bridge. */
export type ActorOptions<
  Registry extends AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
> =
  | KeyedActorOptions<Registry, ActorName>
  | IdActorOptions<Registry, ActorName>;

/**
 * Public snapshot shape consumed by the Svelte adapter — upstream's
 * `Derived` value. A fresh immutable object is produced on every write.
 */
export type ActorStateSnapshot<
  Registry extends AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
> = Omit<ActorStateReference, "handle" | "connection"> & {
  handle: ActorHandle<ExtractActorsFromRegistry<Registry>[ActorName]> | null;
  connection: ActorConn<
    ExtractActorsFromRegistry<Registry>[ActorName]
  > | null;
  /** @deprecated Use `connStatus === "connected"` instead. */
  isConnected: boolean;
};

/**
 * Reactive-state handle returned from {@link getOrCreateActor}. Mirrors the
 * upstream `Derived` surface the adapter was built against: read the current
 * snapshot from `.state`, observe pushes through `.subscribe`.
 */
export interface ActorStateHandle<
  Registry extends AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
> {
  /** Current actor snapshot. Fresh object identity after every write. */
  readonly state: ActorStateSnapshot<Registry, ActorName>;
  /**
   * Observe snapshot pushes. The listener receives `{ currentVal }` (upstream
   * `Derived.subscribe` payload shape). Notifications are synchronous with
   * the state write.
   */
  subscribe(
    listener: (payload: {
      currentVal: ActorStateSnapshot<Registry, ActorName>;
    }) => void,
  ): () => void;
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

type ComputedActorState = ActorStateReference & {
  /** @deprecated Use `connStatus === "connected"` instead. */
  isConnected: boolean;
};

type StateListener = (payload: { currentVal: ComputedActorState }) => void;

type ErasedStateHandle = {
  readonly state: ComputedActorState;
  subscribe(listener: StateListener): () => void;
};

type BridgeClient = {
  get(
    name: string,
    key: string | string[],
    opts: {
      params?: unknown;
      getParams?: () => Promise<unknown>;
    },
  ): { connect(): ActorConn<AnyActorDefinition> };
  getOrCreate(
    name: string,
    key: string | string[],
    opts: {
      params?: unknown;
      getParams?: () => Promise<unknown>;
      createInRegion?: string;
      createWithInput?: unknown;
    },
  ): { connect(): ActorConn<AnyActorDefinition> };
  getForId(
    name: string,
    actorId: string,
    opts?: {
      params?: unknown;
      getParams?: () => Promise<unknown>;
    },
  ): { connect(): ActorConn<AnyActorDefinition> };
};

interface ActorOwner {
  readonly id: number;
  enabled: boolean;
  params: unknown;
  getParams: (() => Promise<unknown>) | undefined;
  onConnectionError: ((error: Error) => void) | undefined;
}

type ActorEntry = {
  /** Private cache key (never exposed publicly). */
  key: string;
  /** Opaque public diagnostic identifier (`rk_<wrapperId>:e<seq>`). */
  diagnosticId: string;
  /** Current public snapshot. Replaced (never mutated) on every write. */
  state: ComputedActorState;
  /** Adapter-side push listeners (`useActor` / `createReactiveActor`). */
  listeners: Set<StateListener>;
  /** Direct single-listener fast path to avoid Set iteration/array spread when size === 1 (F26). */
  singleListener: StateListener | null;
  /** Insertion-ordered active mount owners. */
  owners: Map<number, ActorOwner>;
  nextOwnerId: number;
  /** Incremented whenever enabled-owner credential selection changes. */
  credSelectionRev: number;
  /** Monotonic connection/lifecycle generation; fences every async callback and timer. */
  connGen: number;
  connectedGen: number | null;
  connectedAtMs: number | null;
  parkedAttempts: number;
  rapidDisconnectCount: number;
  nextRetryAtMs: number;
  earliestRetryAtMs: number;
  attemptError: Error | null;
  closeFollowedConnected: boolean;
  pendingFlapClose: boolean;
  classifiedClose: ClassifiedClose | null;
  hasNativeDeadlineHook: boolean;
  cleanupTimeout: ReturnType<typeof setTimeout> | null;
  stabilityTimer: ReturnType<typeof setTimeout> | null;
  recreateTimer: ReturnType<typeof setTimeout> | null;
  connectionCleanup: (() => void) | null;
  commitDepth: number;
  commitVersion: number;
  stateHandle: ErasedStateHandle;
};

let nextWrapperId = 0;

function normalizeKeyTuple(key: string | string[] | undefined): string[] {
  if (Array.isArray(key)) {
    for (let i = 0; i < key.length; i++) {
      if (typeof key[i] !== "string") {
        return key.map(String);
      }
    }
    return key;
  }
  if (key == null || key === "") return [];
  return [String(key)];
}

function safeParamsSuffix(params: unknown): string {
  if (params === undefined) return "";
  try {
    const serialized = JSON.stringify(params);
    return serialized === undefined ? "" : serialized;
  } catch {
    return String(params);
  }
}

function isIdAddressed(opts: AnyActorOptions): opts is AnyActorOptions & { actorId: string } {
  return typeof opts.actorId === "string" && opts.actorId.length > 0;
}

/**
 * Strip owner-scoped callbacks (`getParams`, `onConnectionError`) and static
 * `params` so shared `entry.state.opts` retains only addressing/creation dial
 * config and never pins unmounted owner closures in memory.
 */
function stripOwnerCallbacks(opts: AnyActorOptions): AnyActorOptions {
  const shared: AnyActorOptions = {
    name: opts.name,
    enabled: opts.enabled ?? true,
  };
  if (opts.key !== undefined) shared.key = opts.key;
  if (opts.actorId !== undefined) shared.actorId = opts.actorId;
  if (opts.createInRegion !== undefined) {
    shared.createInRegion = opts.createInRegion;
  }
  if (opts.createWithInput !== undefined) {
    shared.createWithInput = opts.createWithInput;
  }
  if (opts.noCreate !== undefined) shared.noCreate = opts.noCreate;
  return shared;
}

/** Read a positive finite `retry_after_ms` hint from a structured Rivet error. */
function retryAfterHintMs(error: Error | null): number {
  const metadata = (error as { metadata?: unknown } | null)?.metadata;
  if (typeof metadata !== "object" || metadata === null) return 0;
  const hint = (metadata as { retry_after_ms?: unknown }).retry_after_ms;
  return typeof hint === "number" && Number.isFinite(hint) && hint > 0
    ? hint
    : 0;
}

function classifyError(
  error: Error,
  onAccessDenied: AccessDeniedPolicy,
): ClassifiedClose | null {
  if (isActorDestroyedError(error)) {
    return { reason: "destroyed", error, mode: "stopped" };
  }
  if (isAuthForbiddenError(error)) {
    return {
      reason: "subscription_forbidden",
      error,
      mode: onAccessDenied === "stop" ? "stopped" : "backoff",
    };
  }
  if (isAuthTokenError(error)) {
    return { reason: "auth_token", error, mode: "backoff" };
  }
  return null;
}

function createNoopLease(): ActorOwnerLease {
  return {
    ownerId: -1,
    unmount() {},
    updateOwner() {},
    reconnect() {},
  };
}

/** Create the ref-counted actor registry consumed by the Svelte adapter. */
export function createRivetKit<Registry extends AnyActorRegistry>(
  client: Client<Registry>,
  createOpts: CreateRivetKitOptions<Registry> = {},
) {
  const wrapperId = ++nextWrapperId;
  let entrySeq = 0;
  let disposed = false;
  const cache = new Map<string, ActorEntry>();
  const pendingDisposals = new Set<Promise<void>>();
  const bridgeClient = client as unknown as BridgeClient;

  const onAccessDenied: AccessDeniedPolicy =
    createOpts.onAccessDenied ?? "backoff";
  const stabilityMs =
    typeof createOpts.parkedResetStabilityMs === "number" &&
    Number.isFinite(createOpts.parkedResetStabilityMs) &&
    createOpts.parkedResetStabilityMs >= 0
      ? createOpts.parkedResetStabilityMs
      : PARKED_RESET_STABILITY_MS;
  const flapThreshold =
    typeof createOpts.flapGuardThreshold === "number" &&
    Number.isFinite(createOpts.flapGuardThreshold) &&
    createOpts.flapGuardThreshold >= 0
      ? createOpts.flapGuardThreshold
      : FLAP_GUARD_THRESHOLD;

  function trackDisposal(maybePromise: unknown): Promise<void> {
    const settled: Promise<void> = Promise.resolve(maybePromise).then(
      () => {
        pendingDisposals.delete(settled);
      },
      () => {
        pendingDisposals.delete(settled);
      },
    );
    pendingDisposals.add(settled);
    return settled;
  }

  function disposeTracked(conn: ActorConn<AnyActorDefinition>): Promise<void> {
    try {
      return trackDisposal(conn.dispose());
    } catch {
      return Promise.resolve();
    }
  }

  function clearStabilityTimer(entry: ActorEntry): void {
    if (entry.stabilityTimer === null) return;
    clearTimeout(entry.stabilityTimer);
    entry.stabilityTimer = null;
  }

  function clearRecreateTimer(entry: ActorEntry): void {
    if (entry.recreateTimer === null) return;
    clearTimeout(entry.recreateTimer);
    entry.recreateTimer = null;
  }

  function clearCleanupTimeout(entry: ActorEntry): void {
    if (entry.cleanupTimeout === null) return;
    clearTimeout(entry.cleanupTimeout);
    entry.cleanupTimeout = null;
  }

  function clearEntryTimers(entry: ActorEntry): void {
    clearStabilityTimer(entry);
    clearRecreateTimer(entry);
  }

  function releaseConnectionHandlers(entry: ActorEntry): void {
    const cleanup = entry.connectionCleanup;
    entry.connectionCleanup = null;
    cleanup?.();
  }

  function hasEnabledOwner(entry: ActorEntry): boolean {
    for (const owner of entry.owners.values()) {
      if (owner.enabled) return true;
    }
    return false;
  }

  function selectEnabledCredentialOwner(entry: ActorEntry): ActorOwner | null {
    let latestWithFn: ActorOwner | null = null;
    let latestEnabled: ActorOwner | null = null;
    for (const owner of entry.owners.values()) {
      if (!owner.enabled) continue;
      latestEnabled = owner;
      if (owner.getParams) latestWithFn = owner;
    }
    return latestWithFn ?? latestEnabled;
  }

  function invokeConnectionErrorObservers(
    entry: ActorEntry,
    error: Error,
  ): void {
    if (createOpts.onConnectionError) {
      try {
        createOpts.onConnectionError(error);
      } catch (observerError) {
        console.error(
          "[@rivetkit/svelte] onConnectionError observer threw",
          observerError,
        );
      }
    }
    for (const owner of [...entry.owners.values()]) {
      if (!owner.onConnectionError) continue;
      try {
        owner.onConnectionError(error);
      } catch (observerError) {
        console.error(
          "[@rivetkit/svelte] onConnectionError observer threw",
          observerError,
        );
      }
    }
  }

  function commitState(
    entry: ActorEntry,
    updates: Partial<ActorStateReference>,
  ): void {
    const next: ComputedActorState = { ...entry.state, ...updates };
    next.isConnected = next.connStatus === "connected";
    entry.state = next;
    entry.commitVersion += 1;
    // Guard re-entrant commitState (F22): nested writes advance commitVersion
    // and defer notification until the active commit settles so listeners fire
    // once per settled transition.
    if (entry.commitDepth > 0) return;
    entry.commitDepth += 1;
    try {
      let deliveredVersion = -1;
      while (deliveredVersion !== entry.commitVersion) {
        deliveredVersion = entry.commitVersion;
        if (entry.listeners.size === 0) break;
        const snapshot = entry.state;
        const only = entry.singleListener;
        if (only !== null) {
          only({ currentVal: snapshot });
        } else {
          for (const listener of [...entry.listeners]) {
            if (!entry.listeners.has(listener)) continue;
            listener({ currentVal: snapshot });
            // If a listener triggered a re-entrant commitState, restart the
            // outer loop immediately so remaining listeners receive the
            // settled snapshot instead of a stale intermediate one.
            if (entry.commitVersion !== deliveredVersion) break;
          }
        }
      }
    } finally {
      entry.commitDepth -= 1;
    }
  }

  function armRetryTimer(entry: ActorEntry, gen: number): void {
    clearRecreateTimer(entry);
    const targetMs = Math.max(entry.nextRetryAtMs, entry.earliestRetryAtMs);
    const remaining = Math.max(0, targetMs - monotonicNow());
    const chunk = Math.min(remaining, MAX_TIMEOUT_CHUNK_MS);
    entry.recreateTimer = setTimeout(() => {
      entry.recreateTimer = null;
      if (
        disposed ||
        gen !== entry.connGen ||
        cache.get(entry.key) !== entry ||
        entry.owners.size === 0 ||
        !hasEnabledOwner(entry)
      ) {
        return;
      }
      if (
        entry.state.retryMode !== "backoff" &&
        !(entry.state.retryMode === "active" && entry.state.connection === null)
      ) {
        return;
      }
      const left =
        Math.max(entry.nextRetryAtMs, entry.earliestRetryAtMs) - monotonicNow();
      if (left > 0) {
        armRetryTimer(entry, gen);
        return;
      }
      const dialReason =
        entry.state.retryMode === "backoff" ? "parked" : "explicit";
      entry.nextRetryAtMs = 0;
      entry.earliestRetryAtMs = 0;
      createConnection(entry, dialReason);
    }, chunk);
  }

  function parkEntry(entry: ActorEntry, classified: ClassifiedClose): void {
    entry.connGen += 1;
    const gen = entry.connGen;
    clearEntryTimers(entry);
    releaseConnectionHandlers(entry);
    const oldConn = entry.state.connection;
    const finalError = classified.error ?? entry.attemptError ?? null;

    try {
      if (classified.mode === "backoff") {
        const exponent = Math.min(entry.parkedAttempts, 16);
        const base = Math.min(
          PARKED_RECREATE_MAX_MS,
          PARKED_RECREATE_BASE_MS * 2 ** exponent,
        );
        const jittered = Math.min(
          PARKED_RECREATE_MAX_MS,
          base * (1 + Math.random()),
        );
        // Only compute fallback deadline from error hint when no native deadline
        // hook published one at close-reason parse time.
        if (!entry.hasNativeDeadlineHook && entry.earliestRetryAtMs === 0) {
          const hint = retryAfterHintMs(finalError);
          if (hint > 0) {
            entry.earliestRetryAtMs = monotonicNow() + hint;
          }
        }
        entry.nextRetryAtMs = Math.max(
          monotonicNow() + jittered,
          entry.earliestRetryAtMs,
        );
        entry.parkedAttempts += 1;
      } else {
        entry.nextRetryAtMs = 0;
      }

      entry.connectedAtMs = null;
      entry.connectedGen = null;
      entry.closeFollowedConnected = false;
      entry.pendingFlapClose = false;
      entry.classifiedClose = null;
      entry.attemptError = finalError;
      entry.hasNativeDeadlineHook = false;

      commitState(entry, {
        connection: null,
        handle: null,
        connStatus: "idle",
        error: finalError,
        attemptError: finalError,
        parkReason: classified.reason,
        retryMode: classified.mode,
        retryAfterUntilMs:
          entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
      });

      if (
        classified.mode === "backoff" &&
        !disposed &&
        entry.connGen === gen &&
        cache.get(entry.key) === entry &&
        entry.owners.size > 0 &&
        hasEnabledOwner(entry)
      ) {
        armRetryTimer(entry, gen);
      }
    } finally {
      if (oldConn) disposeTracked(oldConn);
    }
  }

  function disableEntry(entry: ActorEntry): void {
    entry.connGen += 1;
    clearEntryTimers(entry);
    releaseConnectionHandlers(entry);
    const oldConn = entry.state.connection;

    entry.connectedAtMs = null;
    entry.connectedGen = null;
    entry.attemptError = null;
    entry.closeFollowedConnected = false;
    entry.pendingFlapClose = false;
    entry.classifiedClose = null;
    entry.hasNativeDeadlineHook = false;

    try {
      commitState(entry, {
        connection: null,
        handle: null,
        connStatus: "idle",
        error: null,
        attemptError: null,
        effectiveEnabled: false,
        retryAfterUntilMs:
          entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
        opts: { ...entry.state.opts, enabled: false },
      });
    } finally {
      if (oldConn) disposeTracked(oldConn);
    }
  }

  function enableEntry(entry: ActorEntry): void {
    commitState(entry, {
      effectiveEnabled: true,
      opts: { ...entry.state.opts, enabled: true },
    });

    if (disposed || cache.get(entry.key) !== entry || entry.owners.size === 0) {
      return;
    }

    if (entry.state.retryMode === "stopped") {
      // Terminal stop requires explicit reconnect() or fresh entry after eviction.
      return;
    }

    if (
      entry.state.retryMode === "backoff" ||
      (entry.state.retryMode === "active" &&
        entry.earliestRetryAtMs > monotonicNow())
    ) {
      armRetryTimer(entry, entry.connGen);
      return;
    }

    if (
      entry.state.retryMode === "active" &&
      entry.state.connection === null
    ) {
      const gen = entry.connGen;
      queueMicrotask(() => {
        if (
          disposed ||
          gen !== entry.connGen ||
          cache.get(entry.key) !== entry ||
          entry.owners.size === 0 ||
          !hasEnabledOwner(entry) ||
          entry.state.retryMode !== "active" ||
          entry.state.connection !== null
        ) {
          return;
        }
        if (entry.earliestRetryAtMs > monotonicNow()) {
          armRetryTimer(entry, entry.connGen);
          return;
        }
        createConnection(entry, "explicit");
      });
    }
  }

  function evictEntry(entry: ActorEntry): void {
    entry.connGen += 1;
    clearCleanupTimeout(entry);
    clearEntryTimers(entry);
    releaseConnectionHandlers(entry);
    const conn = entry.state.connection;
    entry.listeners.clear();
    entry.singleListener = null;
    entry.owners.clear();
    if (cache.get(entry.key) === entry) {
      cache.delete(entry.key);
    }
    if (conn) disposeTracked(conn);
  }

  function createConnection(
    entry: ActorEntry,
    reason: "explicit" | "parked",
  ): void {
    if (disposed || cache.get(entry.key) !== entry) return;

    entry.connGen += 1;
    const gen = entry.connGen;
    const previous = entry.state.connection;

    clearEntryTimers(entry);
    releaseConnectionHandlers(entry);
    entry.connectedAtMs = null;
    entry.connectedGen = null;
    entry.attemptError = null;
    entry.closeFollowedConnected = false;
    entry.pendingFlapClose = false;
    entry.classifiedClose = null;
    entry.hasNativeDeadlineHook = false;

    if (reason === "explicit") {
      entry.parkedAttempts = 0;
      entry.rapidDisconnectCount = 0;
      entry.nextRetryAtMs = 0;
      entry.earliestRetryAtMs = 0;
    }

    const dialGen = gen;
    const forwardedGetParams = async (): Promise<unknown> => {
      for (let attempt = 1; attempt <= MAX_MINT_ATTEMPTS; attempt++) {
        if (
          disposed ||
          cache.get(entry.key) !== entry ||
          entry.connGen !== dialGen ||
          !hasEnabledOwner(entry)
        ) {
          throw Object.assign(
            new Error(
              "Actor credential resolution cancelled: connection is no longer active",
            ),
            { code: "ACTOR_CREDENTIAL_STALE" },
          );
        }
        const selected = selectEnabledCredentialOwner(entry);
        if (!selected) {
          throw Object.assign(
            new Error(
              "Actor credential resolution cancelled: no enabled owner",
            ),
            { code: "ACTOR_CREDENTIAL_STALE" },
          );
        }
        const callRev = entry.credSelectionRev;
        try {
          let resolved: unknown;
          if (selected.getParams) {
            const pending = selected.getParams();
            if (
              disposed ||
              cache.get(entry.key) !== entry ||
              entry.connGen !== dialGen ||
              !hasEnabledOwner(entry)
            ) {
              // Suppress unhandled rejection if caller returned a rejecting
              // promise after synchronously superseding this dial (e.g. reconnect).
              Promise.resolve(pending).catch(() => {});
              throw Object.assign(
                new Error(
                  "Actor credential resolution cancelled: connection is no longer active",
                ),
                { code: "ACTOR_CREDENTIAL_STALE" },
              );
            }
            if (entry.credSelectionRev !== callRev) {
              Promise.resolve(pending).catch(() => {});
              continue;
            }
            resolved = await pending;
          } else {
            resolved = selected.params;
          }
          if (
            disposed ||
            cache.get(entry.key) !== entry ||
            entry.connGen !== dialGen ||
            !hasEnabledOwner(entry)
          ) {
            throw Object.assign(
              new Error(
                "Actor credential resolution cancelled: connection is no longer active",
              ),
              { code: "ACTOR_CREDENTIAL_STALE" },
            );
          }
          if (entry.credSelectionRev !== callRev) {
            continue;
          }
          return resolved;
        } catch (err) {
          if (
            err &&
            typeof err === "object" &&
            (err as { code?: unknown }).code === "ACTOR_CREDENTIAL_STALE"
          ) {
            throw err;
          }
          if (
            disposed ||
            cache.get(entry.key) !== entry ||
            entry.connGen !== dialGen ||
            !hasEnabledOwner(entry)
          ) {
            throw Object.assign(
              new Error(
                "Actor credential resolution cancelled: connection is no longer active",
              ),
              { code: "ACTOR_CREDENTIAL_STALE" },
            );
          }
          if (entry.credSelectionRev !== callRev) {
            continue;
          }
          throw err;
        }
      }
      throw Object.assign(
        new Error(
          "Actor credential resolution superseded after maximum attempts",
        ),
        { code: "ACTOR_CREDENTIAL_SUPERSEDED" },
      );
    };

    const opts = entry.state.opts;

    let connection: ActorConn<AnyActorDefinition> | null = null;
    let offOpenAttempt: (() => void) | null = null;
    let offRetryDeadline: (() => void) | null = null;
    let offStatus: (() => void) | null = null;
    let offError: (() => void) | null = null;

    const unsubscribeLocal = (): void => {
      offOpenAttempt?.();
      offOpenAttempt = null;
      offRetryDeadline?.();
      offRetryDeadline = null;
      offStatus?.();
      offStatus = null;
      offError?.();
      offError = null;
    };

    const isDialOwned = (): boolean =>
      !disposed && gen === entry.connGen && cache.get(entry.key) === entry;

    let dialCleanupWait: Promise<void> | null = null;
    let releaseDialBarrier: (waitFor?: Promise<void> | null) => void = () => {};

    try {
      // Never pass static `params` onto the SDK handle — `forwardedGetParams`
      // resolves both dynamic `getParams` and static `params` dynamically from
      // the live LIFO enabled owner lease so an unmounted owner's static params
      // are never retained on the cached handle or reused on later dials.
      const handle = isIdAddressed(opts)
        ? bridgeClient.getForId(opts.name, opts.actorId, {
            getParams: forwardedGetParams,
          })
        : opts.noCreate
          ? bridgeClient.get(opts.name, opts.key!, {
              getParams: forwardedGetParams,
            })
          : bridgeClient.getOrCreate(opts.name, opts.key!, {
              getParams: forwardedGetParams,
              createInRegion: opts.createInRegion,
              createWithInput: opts.createWithInput,
            });

      if (!isDialOwned()) {
        return;
      }

      // Register an in-progress dial barrier BEFORE entering `handle.connect()`
      // so a re-entrant `dispose()` called synchronously from `getParams()` /
      // `connect()` awaits this dial's exit and any superseded `dialedConn.dispose()`.
      let resolveDialBarrier!: () => void;
      const dialBarrier = new Promise<void>((resolve) => {
        resolveDialBarrier = resolve;
      });
      pendingDisposals.add(dialBarrier);
      let dialBarrierReleased = false;
      releaseDialBarrier = (waitFor?: Promise<void> | null): void => {
        if (dialBarrierReleased) return;
        dialBarrierReleased = true;
        if (waitFor) {
          void waitFor.finally(() => {
            pendingDisposals.delete(dialBarrier);
            resolveDialBarrier();
          });
        } else {
          pendingDisposals.delete(dialBarrier);
          resolveDialBarrier();
        }
      };

      const dialedConn = handle.connect();
      connection = dialedConn;

      // Fence BEFORE reading hooks, mutating retry state, or publishing
      // `dialedConn`: synchronous `getParams()` invoked inside `connect()` may
      // have already called `reconnect()`, `unmount()`, `updateOwner({ enabled: false })`,
      // or `dispose()`.
      if (!isDialOwned()) {
        dialCleanupWait = disposeTracked(dialedConn);
        return;
      }

      const isCurrent = (): boolean =>
        isDialOwned() && entry.state.connection === dialedConn;

      const hooks = getConnHooks(dialedConn);
      entry.hasNativeDeadlineHook = hooks !== null;
      if (hooks) {
        const initialDeadline = hooks.getRetryAfterUntilMs();
        if (
          typeof initialDeadline === "number" &&
          Number.isFinite(initialDeadline) &&
          initialDeadline > entry.earliestRetryAtMs
        ) {
          entry.earliestRetryAtMs = initialDeadline;
        }
      }

      commitState(entry, {
        handle: handle as ActorHandle<AnyActorDefinition>,
        connection: dialedConn as ActorConn<AnyActorDefinition>,
        connStatus: "connecting",
        error: null,
        attemptError: null,
        retryMode: "active",
        parkReason: null,
        retryAfterUntilMs:
          entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
      });

      // Fence handler registration & cleanup assignment against re-entrant
      // reconnect / disable / eviction / disposal triggered during publish.
      if (!isCurrent()) {
        dialCleanupWait = disposeTracked(dialedConn);
        return;
      }

      if (hooks) {
        offOpenAttempt = hooks.onOpenAttempt(() => {
          if (!isCurrent()) return;
          entry.attemptError = null;
          entry.classifiedClose = null;
          entry.pendingFlapClose = false;
          commitState(entry, { attemptError: null });
        });
        if (!isCurrent()) {
          unsubscribeLocal();
          dialCleanupWait = disposeTracked(dialedConn);
          return;
        }
        offRetryDeadline = hooks.onRetryDeadlineChange((deadlineMs) => {
          if (!isCurrent()) return;
          if (
            typeof deadlineMs === "number" &&
            Number.isFinite(deadlineMs) &&
            deadlineMs > 0
          ) {
            entry.earliestRetryAtMs = Math.max(
              entry.earliestRetryAtMs,
              deadlineMs,
            );
            commitState(entry, { retryAfterUntilMs: entry.earliestRetryAtMs });
          } else if (
            deadlineMs === null &&
            entry.state.connStatus === "connected"
          ) {
            entry.earliestRetryAtMs = 0;
            commitState(entry, { retryAfterUntilMs: null });
          }
        });
        if (!isCurrent()) {
          unsubscribeLocal();
          dialCleanupWait = disposeTracked(dialedConn);
          return;
        }
      }

      offStatus = dialedConn.onStatusChange((status) => {
        if (!isCurrent()) return;

        if (status === "connected") {
          clearStabilityTimer(entry);
          clearRecreateTimer(entry);
          entry.attemptError = null;
          entry.closeFollowedConnected = false;
          entry.classifiedClose = null;
          entry.pendingFlapClose = false;
          entry.earliestRetryAtMs = 0;
          entry.nextRetryAtMs = 0;
          entry.connectedGen = gen;
          entry.connectedAtMs = monotonicNow();

          if (stabilityMs === 0) {
            entry.parkedAttempts = 0;
            entry.rapidDisconnectCount = 0;
          } else {
            entry.stabilityTimer = setTimeout(() => {
              entry.stabilityTimer = null;
              if (!isCurrent() || entry.state.connStatus !== "connected") {
                return;
              }
              entry.parkedAttempts = 0;
              entry.rapidDisconnectCount = 0;
            }, stabilityMs);
          }

          commitState(entry, {
            connStatus: "connected",
            error: null,
            attemptError: null,
            retryMode: "active",
            parkReason: null,
            retryAfterUntilMs: null,
          });
          return;
        }

        if (status === "disconnected") {
          clearStabilityTimer(entry);
          entry.attemptError = null;
          const wasConnected = entry.connectedGen === gen;
          entry.closeFollowedConnected = wasConnected;
          if (
            flapThreshold > 0 &&
            stabilityMs > 0 &&
            wasConnected &&
            entry.connectedAtMs !== null &&
            monotonicNow() - entry.connectedAtMs < stabilityMs
          ) {
            entry.rapidDisconnectCount += 1;
            if (entry.rapidDisconnectCount >= flapThreshold) {
              entry.pendingFlapClose = true;
            }
          }
          entry.connectedAtMs = null;
          entry.connectedGen = null;

          commitState(entry, {
            connStatus: "disconnected",
            attemptError: null,
          });
          return;
        }

        if (status === "idle") {
          const attemptErr = entry.attemptError;
          const reduced: ClassifiedClose =
            entry.classifiedClose ??
            (attemptErr ? classifyError(attemptErr, onAccessDenied) : null) ?? {
              reason: "open_failed",
              error: attemptErr,
              mode: "backoff",
            };
          parkEntry(entry, reduced);
          return;
        }

        if (status === "connecting") {
          // Explicit auth_token + connecting native-retry pass-through:
          // delayed token refresh succeeded and started native recovery.
          if (entry.classifiedClose?.reason === "auth_token") {
            entry.attemptError = null;
            entry.closeFollowedConnected = false;
            entry.classifiedClose = null;
            entry.pendingFlapClose = false;
            commitState(entry, {
              connStatus: "connecting",
              attemptError: null,
            });
            return;
          }

          if (
            (entry.classifiedClose &&
              (entry.classifiedClose.reason === "destroyed" ||
                entry.classifiedClose.reason === "subscription_forbidden")) ||
            entry.pendingFlapClose
          ) {
            const reduced: ClassifiedClose = entry.classifiedClose ?? {
              reason: "flapping",
              error:
                entry.attemptError ??
                Object.assign(
                  new Error(
                    "Actor connection flapped repeatedly and was parked",
                  ),
                  { code: "ACTOR_FLAPPING" },
                ),
              mode: "backoff",
            };
            parkEntry(entry, reduced);
            return;
          }

          commitState(entry, { connStatus: "connecting" });
        }
      });
      if (!isCurrent()) {
        unsubscribeLocal();
        dialCleanupWait = disposeTracked(dialedConn);
        return;
      }

      offError = dialedConn.onError((rawError) => {
        if (!isCurrent()) return;
        const error = normalizeActorError(rawError);

        // Standalone connected error frames are strictly diagnostic:
        // never poison attemptError, classifiedClose, earliestRetryAtMs,
        // or current-attempt recovery observers.
        if (entry.state.connStatus === "connected") {
          commitState(entry, { error });
          return;
        }

        entry.attemptError = error;

        if (!entry.hasNativeDeadlineHook && entry.earliestRetryAtMs === 0) {
          const hint = retryAfterHintMs(error);
          if (hint > 0) {
            entry.earliestRetryAtMs = monotonicNow() + hint;
          }
        }

        const nextClass = classifyError(error, onAccessDenied);
        if (
          nextClass !== null &&
          (!entry.classifiedClose ||
            CLOSE_PRECEDENCE[nextClass.reason] >=
              CLOSE_PRECEDENCE[entry.classifiedClose.reason])
        ) {
          entry.classifiedClose = nextClass;
        }

        commitState(entry, {
          error,
          attemptError: error,
          retryAfterUntilMs:
            entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
        });

        if (!isCurrent()) return;
        invokeConnectionErrorObservers(entry, error);
        if (!isCurrent()) return;

        const classified = entry.classifiedClose;
        if (
          classified &&
          (classified.reason === "destroyed" ||
            classified.reason === "subscription_forbidden")
        ) {
          queueMicrotask(() => {
            if (
              !isCurrent() ||
              entry.owners.size === 0 ||
              !hasEnabledOwner(entry)
            ) {
              return;
            }
            if (dialedConn.connStatus !== "connected") {
              parkEntry(entry, entry.classifiedClose ?? classified);
            }
          });
        } else if (
          classified?.reason === "auth_token" &&
          entry.closeFollowedConnected
        ) {
          // Strictly post-Init established close; pre-Init stays disconnected
          // during successful token refresh and moves to `idle` on failure.
          queueMicrotask(() => {
            if (
              !isCurrent() ||
              entry.owners.size === 0 ||
              !hasEnabledOwner(entry)
            ) {
              return;
            }
            if (dialedConn.connStatus === "disconnected") {
              parkEntry(entry, entry.classifiedClose ?? classified);
            }
          });
        }
      });
      if (!isCurrent()) {
        unsubscribeLocal();
        dialCleanupWait = disposeTracked(dialedConn);
        return;
      }

      entry.connectionCleanup = unsubscribeLocal;
    } catch (rawError) {
      unsubscribeLocal();
      if (disposed || gen !== entry.connGen || cache.get(entry.key) !== entry) {
        if (connection && connection !== entry.state.connection) {
          dialCleanupWait = disposeTracked(connection);
        }
        return;
      }
      const failedConn = connection;
      const error = normalizeActorError(rawError);
      console.error("Failed to create actor connection", error);
      entry.connGen += 1;
      clearEntryTimers(entry);
      releaseConnectionHandlers(entry);
      entry.attemptError = error;
      entry.connectedAtMs = null;
      entry.connectedGen = null;
      entry.closeFollowedConnected = false;
      entry.pendingFlapClose = false;
      entry.classifiedClose = null;
      entry.hasNativeDeadlineHook = false;
      commitState(entry, {
        connection: null,
        handle: null,
        connStatus: "disconnected",
        error,
        attemptError: error,
        parkReason: "create_failed",
        retryMode: "stopped",
        retryAfterUntilMs:
          entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
      });
      if (failedConn) {
        dialCleanupWait = disposeTracked(failedConn);
      }
    } finally {
      const previousWait =
        previous && previous !== entry.state.connection
          ? disposeTracked(previous)
          : null;
      if (dialCleanupWait && previousWait) {
        releaseDialBarrier(
          Promise.all([dialCleanupWait, previousWait]).then(() => undefined),
        );
      } else {
        releaseDialBarrier(dialCleanupWait ?? previousWait);
      }
    }
  }

  function createStateHandle(entry: ActorEntry): ErasedStateHandle {
    return {
      get state() {
        return entry.state;
      },
      subscribe(listener: StateListener): () => void {
        entry.listeners.add(listener);
        entry.singleListener = entry.listeners.size === 1 ? listener : null;
        return () => {
          entry.listeners.delete(listener);
          entry.singleListener =
            entry.listeners.size === 1
              ? (entry.listeners.values().next().value ?? null)
              : null;
        };
      },
    };
  }

  function mountOwner(
    entry: ActorEntry,
    rawOpts: AnyActorOptions,
  ): ActorOwnerLease {
    // Cache-boundary stale-mount guard (F3): reject before mutating owners!
    if (disposed || cache.get(entry.key) !== entry) {
      return createNoopLease();
    }

    const ownerOpts: AnyActorOptions = {
      ...rawOpts,
      enabled: rawOpts.enabled ?? true,
    };

    const wasZeroOwners = entry.owners.size === 0;
    const wasEffectiveEnabled = hasEnabledOwner(entry);
    clearCleanupTimeout(entry);

    const owner: ActorOwner = {
      id: ++entry.nextOwnerId,
      enabled: Boolean(ownerOpts.enabled),
      params: ownerOpts.params,
      getParams: ownerOpts.getParams,
      onConnectionError: ownerOpts.onConnectionError,
    };
    entry.owners.set(owner.id, owner);
    if (owner.enabled) {
      entry.credSelectionRev += 1;
    }

    const isEffectiveEnabled = hasEnabledOwner(entry);

    if (wasZeroOwners) {
      if (!isEffectiveEnabled) {
        if (entry.state.connection !== null) {
          // Disabled same-tick remount during grace: dispose retained socket
          // immediately while preserving stopped/backoff/deadlines!
          disableEntry(entry);
        } else if (entry.state.effectiveEnabled) {
          commitState(entry, {
            effectiveEnabled: false,
            opts: { ...entry.state.opts, enabled: false },
          });
        } else {
          entry.state = {
            ...entry.state,
            effectiveEnabled: false,
            opts: { ...entry.state.opts, enabled: false },
          };
        }
      } else {
        if (!entry.state.effectiveEnabled) {
          commitState(entry, {
            effectiveEnabled: true,
            opts: { ...entry.state.opts, enabled: true },
          });
        } else {
          entry.state = {
            ...entry.state,
            effectiveEnabled: true,
            opts: { ...entry.state.opts, enabled: true },
          };
        }
        const state = entry.state;
        const canReuseRetainedSocket =
          state.connection !== null &&
          (state.connStatus === "connected" ||
            state.connStatus === "connecting" ||
            (state.connStatus === "disconnected" &&
              entry.earliestRetryAtMs > monotonicNow()));

        if (canReuseRetainedSocket) {
          // Preserve healthy sockets and active native retry_after_ms waits.
        } else if (state.retryMode === "stopped") {
          // Terminal stop stays stopped until explicit reconnect() or eviction.
        } else if (
          state.retryMode === "backoff" ||
          (state.retryMode === "active" &&
            state.connection === null &&
            entry.earliestRetryAtMs > monotonicNow())
        ) {
          armRetryTimer(entry, entry.connGen);
        } else {
          createConnection(entry, "explicit");
        }
      }
    } else if (!wasEffectiveEnabled && isEffectiveEnabled) {
      enableEntry(entry);
    }

    let mounted = true;

    return {
      ownerId: owner.id,
      unmount(): void {
        if (!mounted) return;
        mounted = false;
        // Cache-boundary guard: never mutate/evict a replacement entry!
        if (cache.get(entry.key) !== entry) return;
        const removed = entry.owners.get(owner.id);
        if (!removed) return;

        const prevEffective = hasEnabledOwner(entry);
        entry.owners.delete(owner.id);
        if (removed.enabled) {
          entry.credSelectionRev += 1;
        }

        if (entry.owners.size > 0) {
          const nextEffective = hasEnabledOwner(entry);
          if (prevEffective && !nextEffective) {
            disableEntry(entry);
          }
          return;
        }

        // Zero-owner grace period (distinct from disable):
        // suspend new dials while preserving nextRetryAtMs/earliestRetryAtMs
        // and retaining any live socket until setTimeout(0) eviction fires.
        clearRecreateTimer(entry);
        entry.cleanupTimeout = setTimeout(() => {
          entry.cleanupTimeout = null;
          if (cache.get(entry.key) !== entry || entry.owners.size > 0) return;
          evictEntry(entry);
        }, 0);
      },
      updateOwner(nextRawOpts: AnyActorOptions): void {
        if (!mounted || disposed || cache.get(entry.key) !== entry) return;
        const current = entry.owners.get(owner.id);
        if (!current) return;

        const prevEnabled = current.enabled;
        const prevEffective = hasEnabledOwner(entry);
        const nextEnabled = Boolean(nextRawOpts.enabled ?? true);

        const credChanged =
          prevEnabled !== nextEnabled ||
          (nextEnabled &&
            (current.getParams !== nextRawOpts.getParams ||
              !equal(current.params, nextRawOpts.params)));

        current.enabled = nextEnabled;
        current.params = nextRawOpts.params;
        current.getParams = nextRawOpts.getParams;
        current.onConnectionError = nextRawOpts.onConnectionError;

        if (credChanged) {
          entry.credSelectionRev += 1;
        }

        const nextEffective = hasEnabledOwner(entry);
        if (prevEffective && !nextEffective) {
          disableEntry(entry);
        } else if (!prevEffective && nextEffective) {
          enableEntry(entry);
        } else if (entry.state.opts.enabled !== nextEffective) {
          // Keep stored dial opts updated without triggering spurious state publishes.
          entry.state = {
            ...entry.state,
            opts: {
              ...entry.state.opts,
              enabled: nextEffective,
            },
          };
        }
      },
      reconnect(): void {
        if (
          !mounted ||
          disposed ||
          cache.get(entry.key) !== entry ||
          entry.owners.get(owner.id)?.enabled !== true
        ) {
          return;
        }
        createConnection(entry, "explicit");
      },
    };
  }

  function computePrivateKey(opts: AnyActorOptions): string {
    if (isIdAddressed(opts)) {
      // Concrete ID addressing always defines private cache identity independently
      // of any custom hashFunction (F15, F17).
      return JSON.stringify(["id", opts.name, opts.actorId]);
    }
    const keyTuple = normalizeKeyTuple(opts.key);
    const prefix = JSON.stringify([
      "key",
      opts.name,
      keyTuple,
      opts.noCreate ? 1 : 0,
    ]);
    if (createOpts.hashFunction) {
      const {
        enabled: _enabled,
        onConnectionError: _onErr,
        ...identityOpts
      } = opts;
      const customSuffix = createOpts.hashFunction(
        identityOpts as Omit<ActorOptions<Registry, any>, "enabled">,
      );
      return `${prefix}\0${customSuffix}`;
    }
    const paramsSuffix = safeParamsSuffix(opts.params);
    return paramsSuffix ? `${prefix}\0${paramsSuffix}` : prefix;
  }

  function getOrCreateActorInternal(actorOpts: AnyActorOptions): {
    mount: (overrideOpts?: AnyActorOptions) => ActorOwnerLease;
    state: ErasedStateHandle;
    key: string;
    diagnosticId: string;
  } {
    const normalizedOpts: AnyActorOptions = {
      ...actorOpts,
      enabled: actorOpts.enabled ?? true,
    };
    const key = computePrivateKey(normalizedOpts);
    let entry = cache.get(key);

    if (!entry) {
      const diagnosticId = `rk_${wrapperId}:e${++entrySeq}`;
      entry = {
        key,
        diagnosticId,
        state: {
          hash: diagnosticId,
          connStatus: "idle",
          connection: null,
          handle: null,
          error: null,
          attemptError: null,
          retryMode: "active",
          parkReason: null,
          retryAfterUntilMs: null,
          effectiveEnabled: Boolean(normalizedOpts.enabled),
          opts: stripOwnerCallbacks(normalizedOpts),
          isConnected: false,
        },
        listeners: new Set(),
        singleListener: null,
        owners: new Map(),
        nextOwnerId: 0,
        credSelectionRev: 0,
        connGen: 0,
        connectedGen: null,
        connectedAtMs: null,
        parkedAttempts: 0,
        rapidDisconnectCount: 0,
        nextRetryAtMs: 0,
        earliestRetryAtMs: 0,
        attemptError: null,
        closeFollowedConnected: false,
        pendingFlapClose: false,
        classifiedClose: null,
        hasNativeDeadlineHook: false,
        cleanupTimeout: null,
        stabilityTimer: null,
        recreateTimer: null,
        connectionCleanup: null,
        commitDepth: 0,
        commitVersion: 0,
        stateHandle: undefined as unknown as ErasedStateHandle,
      };
      entry.stateHandle = createStateHandle(entry);
      cache.set(key, entry);
    }

    const capturedEntry = entry;
    const mount = (overrideOpts?: AnyActorOptions): ActorOwnerLease =>
      mountOwner(capturedEntry, overrideOpts ?? normalizedOpts);

    return {
      mount,
      state: capturedEntry.stateHandle,
      key,
      diagnosticId: capturedEntry.diagnosticId,
    };
  }

  function wakeParked(): void {
    if (disposed) return;
    for (const entry of [...cache.values()]) {
      if (
        entry.state.retryMode !== "backoff" ||
        entry.owners.size === 0 ||
        !hasEnabledOwner(entry)
      ) {
        continue;
      }
      const remainingFloor = entry.earliestRetryAtMs - monotonicNow();
      if (remainingFloor > 0) {
        entry.nextRetryAtMs = entry.earliestRetryAtMs;
        armRetryTimer(entry, entry.connGen);
      } else {
        entry.nextRetryAtMs = 0;
        entry.earliestRetryAtMs = 0;
        createConnection(entry, "parked");
      }
    }
  }

  function getPendingDisposals(): Promise<void>[] {
    return [...pendingDisposals];
  }

  function dispose(): Promise<void>[] {
    disposed = true;
    for (const entry of [...cache.values()]) {
      evictEntry(entry);
    }
    cache.clear();
    return [...pendingDisposals];
  }

  return {
    wrapperId,
    getOrCreateActor: <
      ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
    >(
      actorOpts: ActorOptions<Registry, ActorName>,
    ): {
      mount: (overrideOpts?: AnyActorOptions) => ActorOwnerLease;
      state: ActorStateHandle<Registry, ActorName>;
      key: string;
      diagnosticId: string;
    } =>
      getOrCreateActorInternal(actorOpts as AnyActorOptions) as {
        mount: (overrideOpts?: AnyActorOptions) => ActorOwnerLease;
        state: ActorStateHandle<Registry, ActorName>;
        key: string;
        diagnosticId: string;
      },
    wakeParked,
    getPendingDisposals,
    dispose,
  };
}
