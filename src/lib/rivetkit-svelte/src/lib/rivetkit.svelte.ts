/**
 * @rivetkit/svelte — Svelte 5 runes integration for RivetKit actors.
 *
 * Bridges Rivet actor state into Svelte 5 reactive primitives (`$state`,
 * `$effect`) through the package-local ref-counted framework core.
 *
 * @module
 */

import { untrack } from "svelte";
import {
  createRivetKit as createVanillaRivetKit,
  type ActorOptions,
  type ActorOwnerLease,
  type AnyActorOptions,
  type AnyActorRegistry,
  type CreateRivetKitOptions,
  type ParkReason,
  type RetryMode,
} from "./internal/framework-base.js";
import {
  type Client,
  createClient,
  type ExtractActorsFromRegistry,
  type ActorConn,
  type ActorHandle,
  type ActorConnStatus,
  type AnyActorDefinition,
} from "rivetkit/client";
import { BROWSER, DEV } from "esm-env";
import type { MaybeGetter } from "./internal/types.js";
import { extract } from "./internal/extract.js";
import { normalizeActorError } from "./errors.js";
import {
  createConnectionInspector,
  type ConnectionInspector,
} from "./connection-inspector.svelte.js";

export {
  PARKED_RECREATE_BASE_MS,
  PARKED_RECREATE_MAX_MS,
  PARKED_RESET_STABILITY_MS,
  FLAP_GUARD_THRESHOLD,
  MAX_TIMEOUT_CHUNK_MS,
  MAX_MINT_ATTEMPTS,
  monotonicNow,
  type AccessDeniedPolicy,
  type ActorConnStatus,
  type ActorOptions,
  type AnyActorRegistry,
  type IdActorOptions,
  type KeyedActorOptions,
  type ParkReason,
  type RetryMode,
} from "./internal/framework-base.js";
export { createClient } from "rivetkit/client";

// ---------------------------------------------------------------------------
// Warm-up & disposal types
// ---------------------------------------------------------------------------

/**
 * Options for warming an actor without establishing a WebSocket connection.
 *
 * Shared by both {@link RivetKit.warmUp | warmUp} (HTTP resolve, no WS) and
 * {@link RivetKit.preConnect | preConnect} (opens a real WS).
 */
export interface WarmUpActorOptions<
  Registry extends AnyActorRegistry = AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string =
    keyof ExtractActorsFromRegistry<Registry> & string,
> {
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
export type PreloadActorOptions<
  Registry extends AnyActorRegistry = AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string =
    keyof ExtractActorsFromRegistry<Registry> & string,
> = WarmUpActorOptions<Registry, ActorName>;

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

// Precomputed, immutable consumer-own knownProps Sets.
const USE_ACTOR_OWN_PROPS: ReadonlySet<string> = new Set<string>([
  "onEvent",
  "reconnect",
]);
const REACTIVE_ACTOR_OWN_PROPS: ReadonlySet<string> = new Set<string>([
  "mount",
  "dispose",
  "onEvent",
  "reconnect",
]);

// Public `ActorConnRaw` members in RivetKit 3.0.6.
const RAW_CONNECTION_MEMBERS: ReadonlySet<string> = new Set<string>([
  "action",
  "send",
  "on",
  "once",
  "onError",
  "onOpen",
  "onClose",
  "onStatusChange",
  "ready",
  "actorId",
  "connId",
  "connectionId",
]);

// Names that coercion, serialization and devtools read off any object.
const OBJECT_PROTOTYPE_MEMBERS: ReadonlySet<string> = new Set<string>([
  "constructor",
  "toString",
  "toLocaleString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
]);

interface ConnectionGuardErrorParams {
  actionName: string;
  connStatus: ActorConnStatus;
  retryMode: RetryMode;
  effectiveEnabled: boolean;
  attemptError: Error | null;
  error: Error | null;
}

/**
 * Guard error for an action dispatched without an eligible live socket.
 *
 * Precedence:
 * 1. `!effectiveEnabled` -> `ACTOR_DISABLED` (always wins over backoff/stopped)
 * 2. `retryMode === "backoff" || retryMode === "stopped"` -> `ACTOR_CONNECT_FAILED`
 *    (with `attemptError ?? error` as `cause`, including `create_failed`)
 * 3. `connStatus === "idle" || connStatus === "connecting"` -> `ACTOR_NOT_YET_CONNECTED`
 * 4. otherwise -> `ACTOR_DISCONNECTED`
 *
 * No guard error carries a `group` property: it is not an actor answer.
 */
function connectionGuardError({
  actionName,
  connStatus,
  retryMode,
  effectiveEnabled,
  attemptError,
  error,
}: ConnectionGuardErrorParams): Error {
  if (!effectiveEnabled) {
    return Object.assign(
      new Error(`Action "${actionName}" called while the actor is disabled`),
      { code: "ACTOR_DISABLED", connStatus },
    );
  }
  if (retryMode === "backoff" || retryMode === "stopped") {
    const cause = attemptError ?? error;
    const msg = cause
      ? `Action "${actionName}" called after the connection failed to open: ${cause.message}`
      : `Action "${actionName}" called while the connection is parked (${retryMode})`;
    return Object.assign(
      cause ? new Error(msg, { cause }) : new Error(msg),
      { code: "ACTOR_CONNECT_FAILED", connStatus },
    );
  }
  const notYet = connStatus === "idle" || connStatus === "connecting";
  return Object.assign(
    new Error(
      `Action "${actionName}" called while ${notYet ? "not yet connected" : "disconnected"}`,
    ),
    {
      code: notYet ? "ACTOR_NOT_YET_CONNECTED" : "ACTOR_DISCONNECTED",
      connStatus,
    },
  );
}

function actorDisposedError(actionName: string): Error {
  return Object.assign(
    new Error(`Action "${actionName}" called after RivetKit was disposed`),
    { code: "ACTOR_DISPOSED" },
  );
}

// ---------------------------------------------------------------------------
// Hoisted stateless action-middleware helpers (F26)
// ---------------------------------------------------------------------------

function toError(error: unknown): Error {
  return normalizeActorError(error);
}

function runCallback1<A>(
  callback: ((a: A) => void) | undefined,
  a: A,
  previousError: Error | null,
): Error | null {
  if (!callback) return previousError;
  try {
    callback(a);
    return previousError;
  } catch (error) {
    return previousError ?? toError(error);
  }
}

function runCallback2<A, B>(
  callback: ((a: A, b: B) => void) | undefined,
  a: A,
  b: B,
  previousError: Error | null,
): Error | null {
  if (!callback) return previousError;
  try {
    callback(a, b);
    return previousError;
  } catch (error) {
    return previousError ?? toError(error);
  }
}

function evaluateThrowPolicy(
  throwMode: ActionDefaults["throwOnError"],
  throwIsFn: boolean,
  err: Error,
  actionName: string,
  callbackError: Error | null,
): { reject: boolean; value: unknown } {
  if (callbackError) return { reject: true, value: callbackError };
  let shouldThrow: boolean;
  try {
    shouldThrow = throwIsFn
      ? (throwMode as (e: Error, n: string) => boolean)(err, actionName)
      : throwMode === true;
  } catch (error) {
    return { reject: true, value: toError(error) };
  }
  return shouldThrow
    ? { reject: true, value: err }
    : { reject: false, value: undefined };
}

// ---------------------------------------------------------------------------
// Cycle-safe reactive value snapshotter (F18)
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Traverse plain objects and arrays recursively inside a tracked Svelte 5
 * `$effect` region so in-place nested `$state` mutations register as
 * dependencies before entering `untrack()`. Non-plain objects (Dates, Maps,
 * class instances, functions) are read and preserved by reference.
 */
function readReactiveValue<T>(
  value: T,
  seen: WeakSet<object> = new WeakSet(),
): T {
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return value;
  if (Array.isArray(value)) {
    seen.add(value);
    const copy = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      copy[i] = readReactiveValue(value[i], seen);
    }
    return copy as unknown as T;
  }
  if (isPlainObject(value)) {
    seen.add(value);
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      copy[key] = readReactiveValue(value[key], seen);
    }
    return copy as T;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Action middleware types
// ---------------------------------------------------------------------------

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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onActionStart?: (actionName: string, args: any[]) => void;
  /** Called when an action completes successfully. */
  onActionSuccess?: (actionName: string, data: unknown) => void;
  /** Called when an action fails (timeout, network, or actor error). */
  onActionError?: (error: Error, actionName: string) => void;
  /** Called after an action completes (success or failure). */
  onActionSettled?: (actionName: string) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ActionInterceptor = (
  actionName: string,
  args: any[],
  invokeFallback: (...callArgs: unknown[]) => unknown,
) => Promise<any>;

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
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
export type ActorState<
  Registry extends AnyActorRegistry = AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string =
    keyof ExtractActorsFromRegistry<Registry> & string,
> = {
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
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
} & ActionTrackingState &
  ProxiedActorMethods;

/**
 * Reactive actor handle returned by {@link RivetKit.createReactiveActor | createReactiveActor}.
 */
export type ReactiveActorHandle<
  Registry extends AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
> = {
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onEvent(eventName: string, handler: (...args: any[]) => void): () => void;
  /**
   * Returns a promise that resolves to `true` when the actor connects,
   * or `false` if the timeout elapses first (or immediately on SSR).
   */
  whenConnected(timeout?: number): Promise<boolean>;
} & ActionTrackingState &
  ProxiedActorMethods;

// ---------------------------------------------------------------------------
// Action defaults merge helper
// ---------------------------------------------------------------------------

/**
 * Shallow-merge client-level and actor-level action defaults.
 * Actor-level values override client-level. Explicit `undefined` keys on
 * `actorLevel` are omitted so they do NOT overwrite a client-level value.
 */
function mergeActionDefaults(
  clientLevel: ActionDefaults | undefined,
  actorLevel: ActionDefaults | undefined,
): ActionDefaults | undefined {
  if (!clientLevel && !actorLevel) return undefined;
  if (!clientLevel) return actorLevel;
  if (!actorLevel) return clientLevel;
  const merged: ActionDefaults = { ...clientLevel };
  for (const key of Object.keys(actorLevel) as Array<keyof ActionDefaults>) {
    const val = actorLevel[key];
    if (val !== undefined) {
      (merged as Record<string, unknown>)[key] = val;
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

/**
 * The main RivetKit instance — returned by {@link createRivetKit} and
 * {@link createRivetKitWithClient}.
 */
export interface RivetKit<Registry extends AnyActorRegistry> {
  useActor: <
    ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
  >(
    opts: MaybeGetter<SvelteActorOptions<Registry, ActorName>>,
  ) => ActorState<Registry, ActorName>;

  createReactiveActor: <
    ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
  >(
    opts: SvelteActorOptions<Registry, ActorName>,
  ) => ReactiveActorHandle<Registry, ActorName>;

  warmUp: <
    ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
  >(
    opts: WarmUpActorOptions<Registry, ActorName>,
  ) => void;

  /** @deprecated Renamed to {@link RivetKit.warmUp | warmUp}. */
  preloadActor: <
    ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
  >(
    opts: WarmUpActorOptions<Registry, ActorName>,
  ) => void;

  preConnect: <
    ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
  >(
    opts: SvelteActorOptions<Registry, ActorName>,
  ) => PreConnectHandle;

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

// ---------------------------------------------------------------------------
// Factory options
// ---------------------------------------------------------------------------

export interface SvelteRivetKitOptions<
  Registry extends AnyActorRegistry,
> extends CreateRivetKitOptions<Registry> {
  /** Default action middleware applied to all actors created by this instance. */
  actionDefaults?: ActionDefaults;
  /**
   * Opt-in live connection registry for local-dev overlays.
   * Pass `true` to create a dedicated inspector or pass an existing
   * {@link ConnectionInspector} instance to share one across wrappers.
   */
  connectionInspector?: boolean | ConnectionInspector;
}

export type SvelteActorOptions<
  Registry extends AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
> = ActorOptions<Registry, ActorName> & {
  actionDefaults?: ActionDefaults;
};

// ---------------------------------------------------------------------------
// Inert SSR facade (F5)
// ---------------------------------------------------------------------------

function createSsrActorHandle(
  kind: "useActor" | "createReactiveActor",
  actionDefaults?: ActionDefaults,
): unknown {
  const cachedMethods = new Map<string, unknown>();
  const ownProps =
    kind === "useActor" ? USE_ACTOR_OWN_PROPS : REACTIVE_ACTOR_OWN_PROPS;
  const noop = () => {};
  const noopUnsub = () => () => {};
  const resolvedWhenConnected = () => Promise.resolve(false);

  const inner: Record<string, unknown> =
    kind === "useActor"
      ? {
          onEvent: noopUnsub,
          reconnect: noop,
        }
      : {
          mount: () => {
            if (DEV && !BROWSER) {
              console.warn(
                "[@rivetkit/svelte] createReactiveActor.mount() called during SSR. " +
                  "Mount should only be called in browser lifecycle (onMount, $effect, etc.).",
              );
            }
            return noop;
          },
          dispose: noop,
          reconnect: noop,
          onEvent: noopUnsub,
        };

  function getActionStub(actionName: string): unknown {
    const cached = cachedMethods.get(actionName);
    if (cached !== undefined) return cached;
    const callable = (): Promise<unknown> => {
      const err = connectionGuardError({
        actionName,
        connStatus: "idle",
        retryMode: "active",
        effectiveEnabled: true,
        attemptError: null,
        error: null,
      });
      if (actionDefaults) {
        const mode = actionDefaults.throwOnError;
        const shouldThrow =
          typeof mode === "function" ? mode(err, actionName) : mode === true;
        return shouldThrow ? Promise.reject(err) : Promise.resolve(undefined);
      }
      return Promise.reject(err);
    };
    const proxy = new Proxy(callable, {
      get(target, prop, receiver) {
        if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
        if (prop === "then") return undefined;
        return getActionStub(`${actionName}.${prop}`);
      },
    });
    cachedMethods.set(actionName, proxy);
    return proxy;
  }

  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
      switch (prop) {
        case "then":
          return undefined;
        case "connStatus":
          return "idle";
        case "isConnected":
          return false;
        case "connection":
          return null;
        case "handle":
          return null;
        case "error":
          return null;
        case "attemptError":
          return null;
        case "lastError":
          return null;
        case "retryMode":
          return "active";
        case "parkReason":
          return null;
        case "retryAfterUntilMs":
          return null;
        case "hasEverConnected":
          return false;
        case "hash":
          return "";
        case "isMutating":
          return false;
        case "pendingActions":
          return 0;
        case "lastActionError":
          return null;
        case "lastAction":
          return null;
        case "resetActionState":
          return noop;
        case "whenConnected":
          return resolvedWhenConnected;
      }
      if (ownProps.has(prop)) return target[prop];
      if (prop === "dispose" || prop === "toJSON") return undefined;
      if (RAW_CONNECTION_MEMBERS.has(prop)) return undefined;
      if (OBJECT_PROTOTYPE_MEMBERS.has(prop)) {
        return Reflect.get(target, prop, receiver);
      }
      return getActionStub(prop);
    },
  });
}

/**
 * Create a completely inert SSR `RivetKit` facade. Performs zero client
 * construction, zero `/metadata` fetches, zero WebSockets, and zero timers.
 *
 * @internal
 */
export function createSsrRivetKit<Registry extends AnyActorRegistry>(
  clientActionDefaults?: ActionDefaults,
): RivetKit<Registry> {
  const noop = () => {};
  const noopDispose = async () => {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return {
    useActor: (optsOrGetter: MaybeGetter<any>) => {
      const initial = extract(optsOrGetter);
      return createSsrActorHandle(
        "useActor",
        mergeActionDefaults(clientActionDefaults, initial?.actionDefaults),
      );
    },
    createReactiveActor: (actorOpts: any) =>
      createSsrActorHandle(
        "createReactiveActor",
        mergeActionDefaults(clientActionDefaults, actorOpts?.actionDefaults),
      ),
    warmUp: noop,
    preloadActor: noop,
    preConnect: () => ({ dispose: noopDispose }),
    wakeParked: noop,
    dispose: noopDispose,
    connectionInspector: null,
  } as unknown as RivetKit<Registry>;
}

// ---------------------------------------------------------------------------
// Factory functions
// ---------------------------------------------------------------------------

/**
 * Create a RivetKit instance with a new client.
 *
 * SSR-safe: on the server (`!BROWSER`), returns an inert SSR facade BEFORE
 * calling `createClient()`, guaranteeing zero `/metadata` HTTP lookups, zero
 * sockets, and zero timers.
 */
export function createRivetKit<Registry extends AnyActorRegistry>(
  clientInput?: Parameters<typeof createClient<Registry>>[0],
  opts?: SvelteRivetKitOptions<Registry>,
): RivetKit<Registry> {
  if (!BROWSER) {
    return createSsrRivetKit<Registry>(opts?.actionDefaults);
  }
  return createRivetKitInternal<Registry>(
    createClient<Registry>(clientInput),
    opts ?? {},
    true,
  );
}

/**
 * Create a RivetKit instance with a pre-existing client.
 *
 * SSR-safe: on the server (`!BROWSER`), returns an inert SSR facade without
 * caching or touching `client`.
 */
export function createRivetKitWithClient<Registry extends AnyActorRegistry>(
  client: Client<Registry>,
  opts: SvelteRivetKitOptions<Registry> = {},
): RivetKit<Registry> {
  if (!BROWSER) {
    return createSsrRivetKit<Registry>(opts.actionDefaults);
  }
  return createRivetKitInternal<Registry>(client, opts, false);
}

function createRivetKitInternal<Registry extends AnyActorRegistry>(
  client: Client<Registry>,
  opts: SvelteRivetKitOptions<Registry>,
  ownsClient: boolean,
): RivetKit<Registry> {
  const {
    actionDefaults: clientActionDefaults,
    connectionInspector: inspectorOption = false,
    hashFunction: customHashFunction,
    ...baseFrameworkOpts
  } = opts;

  const frameworkOpts: CreateRivetKitOptions<Registry> = customHashFunction
    ? {
        ...baseFrameworkOpts,
        hashFunction: (actorOpts) => {
          const { enabled: _enabled, ...identityOpts } = actorOpts as AnyActorOptions;
          return customHashFunction(
            identityOpts as Omit<ActorOptions<Registry, any>, "enabled">,
          );
        },
      }
    : baseFrameworkOpts;

  const inspector: ConnectionInspector | null =
    inspectorOption === true
      ? createConnectionInspector()
      : inspectorOption && typeof inspectorOption === "object"
        ? inspectorOption
        : null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const framework = createVanillaRivetKit<Registry>(
    client,
    frameworkOpts,
  ) as unknown as {
    wrapperId: number;
    getOrCreateActor: (actorOpts: any) => {
      key: string;
      diagnosticId: string;
      mount: (overrideOpts?: AnyActorOptions) => ActorOwnerLease;
      state: any;
    };
    wakeParked: () => void;
    getPendingDisposals: () => Promise<void>[];
    dispose: () => Promise<void>[];
  };

  let inspectorOwnerSeq = 0;
  function nextInspectorOwnerId(): string {
    inspectorOwnerSeq += 1;
    return `rk_${framework.wrapperId}:o${inspectorOwnerSeq}`;
  }

  let wrapperDisposed = false;
  let disposePromise: Promise<void> | null = null;
  const activeLeases = new Set<() => void>();
  const retirementWaiters = new Set<() => void>();

  type InspectorBridge = {
    inspector: ConnectionInspector;
    ownerId: string;
    getIdentity: () => { name: string; key: string | string[] };
    isActive: () => boolean;
  };

  function createActorCoreState(
    actorActionDefaults: ActionDefaults | undefined,
    initialEnabled: boolean,
    onConnectionChange?: (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      prevConn: ActorConn<any> | null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      newConn: ActorConn<any> | null,
    ) => void,
    inspectorBridge?: InspectorBridge | null,
  ) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let _connection = $state.raw<ActorConn<any> | null>(null);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let _handle = $state.raw<ActorHandle<any> | null>(null);
    let _connStatus = $state.raw<ActorConnStatus>("idle" as ActorConnStatus);
    // Memoize boolean connectivity so non-connected status churn does not
    // re-run downstream effects reading only `isConnected` (F19).
    const _isConnected = $derived(_connStatus === "connected");
    let _error = $state.raw<Error | null>(null);
    let _attemptError = $state.raw<Error | null>(null);
    let _lastError = $state.raw<Error | null>(null);
    let _retryMode = $state.raw<RetryMode>("active");
    let _parkReason = $state.raw<ParkReason | null>(null);
    let _retryAfterUntilMs = $state.raw<number | null>(null);
    let _hasEverConnected = $state.raw(false);
    let _hash = $state.raw("");

    // Action tracking state (active when actionDefaults is configured).
    // Derive `_isMutating` lazily from `_pendingActions` so hot action calls
    // perform one fewer reactive signal write on start and completion (F26).
    let _pendingActions = $state.raw(0);
    const _isMutating = $derived(_pendingActions > 0);
    let _lastActionError = $state.raw<Error | null>(null);
    let _lastAction = $state.raw<string | null>(null);

    // Non-reactive mirrors for imperative/effect hot paths.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let connectionValue: ActorConn<any> | null = null;
    let connStatusValue: ActorConnStatus = "idle" as ActorConnStatus;
    let errorValue: Error | null = null;
    let attemptErrorValue: Error | null = null;
    let retryModeValue: RetryMode = "active";
    let effectiveEnabledValue: boolean = initialEnabled;
    let hasEverConnectedValue = false;
    let hashValue = "";
    let pendingActionsValue = 0;
    let lastActionErrorValue: Error | null = null;
    let lastActionValue: string | null = null;
    let stateGeneration = 0;

    const activeActionCancellers = new Set<() => void>();
    // Reusable per-owner lifecycle AbortController (lazily allocated once per
    // mount/epoch). Both default-proxy actions (without actionDefaults) and
    // untimed intercepted actions share its `.signal` with zero per-call
    // allocations so detach/identity-change/disposal still scrubs queued SDK
    // ActionRequest frames on shared connecting sockets.
    let lifecycleAbortController: AbortController | null = null;
    function getLifecycleSignal(): AbortSignal {
      if (lifecycleAbortController === null) {
        lifecycleAbortController = new AbortController();
      }
      return lifecycleAbortController.signal;
    }
    let actionInvocationSequence = 0;
    let latestActionInvocation = 0;
    let updateProxyConnection:
      | ((connection: ActorConn<any> | null) => void)
      | undefined;

    interface ConnectWaiter {
      readonly settle: (connected: boolean) => void;
      readonly failOnPark: boolean;
    }
    const _onConnectedCallbacks = new Set<ConnectWaiter>();
    let parkWaiters = 0;

    const resolvedDefaults = mergeActionDefaults(
      clientActionDefaults,
      actorActionDefaults,
    );

    let interceptAction: ActionInterceptor | undefined;
    if (resolvedDefaults) {
      const defaults = resolvedDefaults;
      const guardOn = defaults.guardConnection !== false;
      const onStart = defaults.onActionStart;
      const onSuccess = defaults.onActionSuccess;
      const onError = defaults.onActionError;
      const onSettled = defaults.onActionSettled;
      const throwMode = defaults.throwOnError;
      const throwIsFn = typeof throwMode === "function";
      const timeoutByAction = defaults.timeoutByAction;
      const defaultTimeoutMs =
        typeof defaults.timeout === "number" &&
        Number.isFinite(defaults.timeout) &&
        defaults.timeout > 0
          ? defaults.timeout
          : 0;

      const finishPending = (
        actionGeneration: number,
        timeoutId?: ReturnType<typeof setTimeout>,
        controller?: AbortController,
        callSettled?: boolean,
        cleanupLifecycle?: () => void,
      ): void => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        cleanupLifecycle?.();
        if (controller && !callSettled) controller.abort();
        if (actionGeneration !== stateGeneration) return;
        const newPending = Math.max(0, pendingActionsValue - 1);
        pendingActionsValue = newPending;
        _pendingActions = newPending;
      };

      const settleFailureSync = (
        actionName: string,
        actionGeneration: number,
        actionInvocation: number,
        error: unknown,
        timeoutId?: ReturnType<typeof setTimeout>,
        controller?: AbortController,
        callSettled?: boolean,
        cleanupLifecycle?: () => void,
      ): Promise<unknown> => {
        const err = toError(error);
        if (
          actionGeneration === stateGeneration &&
          actionInvocation === latestActionInvocation
        ) {
          lastActionErrorValue = err;
          _lastActionError = err;
        }
        finishPending(
          actionGeneration,
          timeoutId,
          controller,
          callSettled,
          cleanupLifecycle,
        );
        let callbackError = onError
          ? runCallback2(onError, err, actionName, null)
          : null;
        callbackError = onSettled
          ? runCallback1(onSettled, actionName, callbackError)
          : callbackError;
        const outcome = evaluateThrowPolicy(
          throwMode,
          throwIsFn,
          err,
          actionName,
          callbackError,
        );
        return outcome.reject
          ? Promise.reject(outcome.value)
          : Promise.resolve(outcome.value);
      };

      const failGuard = (
        actionName: string,
        actionGeneration: number,
        actionInvocation: number,
      ): Promise<unknown> => {
        const err = wrapperDisposed
          ? actorDisposedError(actionName)
          : connectionGuardError({
              actionName,
              connStatus: connStatusValue,
              retryMode: retryModeValue,
              effectiveEnabled: effectiveEnabledValue,
              attemptError: attemptErrorValue,
              error: errorValue,
            });
        if (
          actionGeneration === stateGeneration &&
          actionInvocation === latestActionInvocation
        ) {
          lastActionErrorValue = err;
          _lastActionError = err;
          if (lastActionValue !== actionName) {
            lastActionValue = actionName;
            _lastAction = actionName;
          }
        }
        finishPending(actionGeneration);
        let callbackError = onError
          ? runCallback2(onError, err, actionName, null)
          : null;
        callbackError = onSettled
          ? runCallback1(onSettled, actionName, callbackError)
          : callbackError;
        const outcome = evaluateThrowPolicy(
          throwMode,
          throwIsFn,
          err,
          actionName,
          callbackError,
        );
        return outcome.reject
          ? Promise.reject(outcome.value)
          : Promise.resolve(outcome.value);
      };

      const finishActionSuccess = (
        actionName: string,
        actionGeneration: number,
        actionInvocation: number,
        result: unknown,
        timeoutId: ReturnType<typeof setTimeout> | undefined,
        controller: AbortController | undefined,
        cleanupLifecycle: (() => void) | undefined,
        resolve: (value: unknown) => void,
        reject: (reason?: unknown) => void,
      ): void => {
        if (
          lastActionErrorValue !== null &&
          actionGeneration === stateGeneration &&
          actionInvocation === latestActionInvocation
        ) {
          lastActionErrorValue = null;
          _lastActionError = null;
        }
        finishPending(
          actionGeneration,
          timeoutId,
          controller,
          true,
          cleanupLifecycle,
        );
        let callbackError = onSuccess
          ? runCallback2(onSuccess, actionName, result, null)
          : null;
        callbackError = onSettled
          ? runCallback1(onSettled, actionName, callbackError)
          : callbackError;
        if (callbackError) {
          if (
            actionGeneration === stateGeneration &&
            actionInvocation === latestActionInvocation
          ) {
            lastActionErrorValue = callbackError;
            _lastActionError = callbackError;
          }
          reject(callbackError);
          return;
        }
        resolve(result);
      };

      const finishActionFailure = (
        actionName: string,
        actionGeneration: number,
        actionInvocation: number,
        error: unknown,
        timeoutId: ReturnType<typeof setTimeout> | undefined,
        controller: AbortController | undefined,
        callSettled: boolean,
        cleanupLifecycle: (() => void) | undefined,
        resolve: (value: unknown) => void,
        reject: (reason?: unknown) => void,
      ): void => {
        const err = toError(error);
        if (
          actionGeneration === stateGeneration &&
          actionInvocation === latestActionInvocation
        ) {
          lastActionErrorValue = err;
          _lastActionError = err;
        }
        finishPending(
          actionGeneration,
          timeoutId,
          controller,
          callSettled,
          cleanupLifecycle,
        );
        let callbackError = onError
          ? runCallback2(onError, err, actionName, null)
          : null;
        callbackError = onSettled
          ? runCallback1(onSettled, actionName, callbackError)
          : callbackError;
        const outcome = evaluateThrowPolicy(
          throwMode,
          throwIsFn,
          err,
          actionName,
          callbackError,
        );
        if (outcome.reject) reject(outcome.value);
        else resolve(outcome.value);
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dispatchCall = (
        actionName: string,
        args: any[],
        invokeFallback: (...callArgs: unknown[]) => unknown,
        actionGeneration: number,
        actionInvocation: number,
        hasTimeout: boolean,
        timeoutMs: number,
        deadline: number,
      ): Promise<unknown> => {
        if (wrapperDisposed) {
          return failGuard(actionName, actionGeneration, actionInvocation);
        }
        if (hasTimeout && deadline <= Date.now()) {
          return settleFailureSync(
            actionName,
            actionGeneration,
            actionInvocation,
            new Error(`Action "${actionName}" timed out after ${timeoutMs}ms`),
          );
        }

        // Untimed actions reuse one lazily-allocated per-owner lifecycle signal
        // (zero per-action AbortController allocation) so detach/disposal still
        // scrubs queued SDK frames. Timed actions allocate a per-call controller
        // linked to the lifecycle signal so timeout aborts only that call.
        const lifecycleSignal = getLifecycleSignal();
        let controller: AbortController | undefined;
        let cleanupLifecycle: (() => void) | undefined;
        let signal: AbortSignal;
        if (hasTimeout) {
          controller = new AbortController();
          const onLifecycleAbort = (): void => {
            controller!.abort();
          };
          if (lifecycleSignal.aborted) {
            controller.abort();
          } else {
            lifecycleSignal.addEventListener("abort", onLifecycleAbort, {
              once: true,
            });
            cleanupLifecycle = () => {
              lifecycleSignal.removeEventListener("abort", onLifecycleAbort);
            };
          }
          signal = controller.signal;
        } else {
          signal = lifecycleSignal;
        }

        let returned: unknown;
        try {
          const conn = connectionValue;
          if (conn && typeof conn.action === "function") {
            returned = conn.action({ name: actionName, args, signal });
          } else {
            returned = invokeFallback(...args);
          }
        } catch (error) {
          return settleFailureSync(
            actionName,
            actionGeneration,
            actionInvocation,
            error,
            undefined,
            controller,
            true,
            cleanupLifecycle,
          );
        }

        if (actionGeneration !== stateGeneration) {
          Promise.resolve(returned).catch(() => {});
          return settleFailureSync(
            actionName,
            actionGeneration,
            actionInvocation,
            new Error("Actor action cancelled"),
            undefined,
            controller,
            false,
            cleanupLifecycle,
          );
        }

        return new Promise<unknown>((resolve, reject) => {
          let settled = false;
          let timeoutId: ReturnType<typeof setTimeout> | undefined;

          const cancel = (): void => {
            if (settled) return;
            settled = true;
            activeActionCancellers.delete(cancel);
            finishActionFailure(
              actionName,
              actionGeneration,
              actionInvocation,
              new Error("Actor action cancelled"),
              timeoutId,
              controller,
              false,
              cleanupLifecycle,
              resolve,
              reject,
            );
          };
          activeActionCancellers.add(cancel);

          if (hasTimeout) {
            const remainingMs = Math.max(0, deadline - Date.now());
            timeoutId = setTimeout(() => {
              if (settled) return;
              settled = true;
              activeActionCancellers.delete(cancel);
              finishActionFailure(
                actionName,
                actionGeneration,
                actionInvocation,
                new Error(
                  `Action "${actionName}" timed out after ${timeoutMs}ms`,
                ),
                timeoutId,
                controller,
                false,
                cleanupLifecycle,
                resolve,
                reject,
              );
            }, remainingMs);
          }

          Promise.resolve(returned).then(
            (result) => {
              if (settled) return;
              settled = true;
              activeActionCancellers.delete(cancel);
              finishActionSuccess(
                actionName,
                actionGeneration,
                actionInvocation,
                result,
                timeoutId,
                controller,
                cleanupLifecycle,
                resolve,
                reject,
              );
            },
            (error) => {
              if (settled) return;
              settled = true;
              activeActionCancellers.delete(cancel);
              finishActionFailure(
                actionName,
                actionGeneration,
                actionInvocation,
                error,
                timeoutId,
                controller,
                true,
                cleanupLifecycle,
                resolve,
                reject,
              );
            },
          );
        });
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      interceptAction = (
        actionName: string,
        args: any[],
        invokeFallback: (...callArgs: unknown[]) => unknown,
      ) => {
        const actionGeneration = stateGeneration;
        const actionInvocation = ++actionInvocationSequence;
        latestActionInvocation = actionInvocation;
        const override = timeoutByAction ? timeoutByAction[actionName] : undefined;
        const timeoutMs =
          typeof override === "number" &&
          Number.isFinite(override) &&
          override > 0
            ? override
            : defaultTimeoutMs;
        const hasTimeout = timeoutMs > 0;
        const deadline = hasTimeout ? Date.now() + timeoutMs : 0;

        pendingActionsValue += 1;
        _pendingActions = pendingActionsValue;
        if (lastActionValue !== actionName) {
          lastActionValue = actionName;
          _lastAction = actionName;
        }
        if (onStart) {
          const startError = runCallback2(onStart, actionName, args, null);
          if (startError) {
            if (
              actionGeneration === stateGeneration &&
              actionInvocation === latestActionInvocation
            ) {
              lastActionErrorValue = startError;
              _lastActionError = startError;
            }
            finishPending(actionGeneration);
            const callbackError = onSettled
              ? runCallback1(onSettled, actionName, startError)
              : startError;
            return Promise.reject(callbackError);
          }
        }

        if (wrapperDisposed) {
          return failGuard(actionName, actionGeneration, actionInvocation);
        }

        // Unified effectiveEnabled / retryMode action-guard admission (§3.2):
        // Admit into waitForConnection ONLY when effectiveEnabled === true AND
        // retryMode === "active" AND ((idle && attemptError == null) || connecting).
        if (guardOn && (!connectionValue || connStatusValue !== "connected")) {
          const canWait =
            effectiveEnabledValue === true &&
            retryModeValue === "active" &&
            ((connStatusValue === "idle" && attemptErrorValue == null) ||
              connStatusValue === "connecting");
          if (!canWait) {
            return failGuard(actionName, actionGeneration, actionInvocation);
          }
          const waitMs = hasTimeout
            ? Math.min(Math.max(0, deadline - Date.now()), 30_000)
            : 30_000;
          return waitForConnection(waitMs, true).then((ok) => {
            if (wrapperDisposed) {
              return failGuard(actionName, actionGeneration, actionInvocation);
            }
            if (actionGeneration !== stateGeneration) {
              const err = Object.assign(
                new Error(
                  `Action "${actionName}" was cancelled because the actor identity changed`,
                ),
                { code: "ACTOR_IDENTITY_CHANGED" },
              );
              return settleFailureSync(
                actionName,
                actionGeneration,
                actionInvocation,
                err,
              );
            }
            if (!ok || !connectionValue || connStatusValue !== "connected") {
              return failGuard(actionName, actionGeneration, actionInvocation);
            }
            return dispatchCall(
              actionName,
              args,
              invokeFallback,
              actionGeneration,
              actionInvocation,
              hasTimeout,
              timeoutMs,
              deadline,
            );
          });
        }

        return dispatchCall(
          actionName,
          args,
          invokeFallback,
          actionGeneration,
          actionInvocation,
          hasTimeout,
          timeoutMs,
          deadline,
        );
      };
    }

    const watchConnChange = onConnectionChange !== undefined;

    function syncInspector(): void {
      if (!inspectorBridge || !inspectorBridge.isActive() || wrapperDisposed) {
        return;
      }
      const identity = inspectorBridge.getIdentity();
      const name = String(identity.name ?? "");
      if (!name) return;
      inspectorBridge.inspector.report({
        ownerId: inspectorBridge.ownerId,
        name,
        key: identity.key,
        hash: hashValue,
        connStatus: connStatusValue,
        hasConnection: connectionValue != null,
      });
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function applyState(val: any): void {
      if (!val) return;
      const prevConn = connectionValue;
      const nextConn = val.connection ?? null;
      const nextStatus: ActorConnStatus = val.connStatus;
      const nextError: Error | null = val.error ?? null;
      const nextAttemptError: Error | null =
        "attemptError" in val
          ? (val.attemptError ?? null)
          : nextStatus === "connected"
            ? null
            : nextError;
      const nextRetryMode: RetryMode =
        val.retryMode ??
        (nextStatus === "idle" && nextAttemptError != null
          ? "backoff"
          : "active");
      const nextParkReason: ParkReason | null = val.parkReason ?? null;
      const nextRetryAfterUntilMs: number | null =
        typeof val.retryAfterUntilMs === "number"
          ? val.retryAfterUntilMs
          : null;
      const nextEffectiveEnabled: boolean =
        "effectiveEnabled" in val
          ? Boolean(val.effectiveEnabled)
          : val.opts?.enabled !== false;

      connectionValue = nextConn;
      connStatusValue = nextStatus;
      errorValue = nextError;
      attemptErrorValue = nextAttemptError;
      retryModeValue = nextRetryMode;
      effectiveEnabledValue = nextEffectiveEnabled;

      _connection = nextConn;
      _handle = val.handle ?? null;
      _connStatus = nextStatus;
      _error = nextError;
      _attemptError = nextAttemptError;
      _retryMode = nextRetryMode;
      _parkReason = nextParkReason;
      _retryAfterUntilMs = nextRetryAfterUntilMs;

      if (prevConn !== nextConn) {
        updateProxyConnection?.(nextConn);
      }

      if (nextError != null) _lastError = nextError;

      if (!hasEverConnectedValue && nextStatus === "connected") {
        hasEverConnectedValue = true;
        _hasEverConnected = true;
      }

      hashValue = val.hash != null ? val.hash : "";
      _hash = hashValue;

      if (watchConnChange && prevConn !== nextConn) {
        onConnectionChange!(prevConn, nextConn);
      }

      // Settle pending whenConnected / action-guard waiters.
      if (_onConnectedCallbacks.size > 0) {
        if (nextStatus === "connected") {
          const snapshot = [..._onConnectedCallbacks];
          _onConnectedCallbacks.clear();
          for (const waiter of snapshot) waiter.settle(true);
        } else if (
          parkWaiters > 0 &&
          (!nextEffectiveEnabled ||
            nextRetryMode === "backoff" ||
            nextRetryMode === "stopped")
        ) {
          for (const waiter of [..._onConnectedCallbacks]) {
            if (waiter.failOnPark) waiter.settle(false);
          }
        }
      }

      syncInspector();
    }

    function whenConnected(timeout = 30_000): Promise<boolean> {
      return waitForConnection(timeout, false);
    }

    function waitForConnection(
      timeout: number,
      failOnPark: boolean,
    ): Promise<boolean> {
      if (!BROWSER || wrapperDisposed) return Promise.resolve(false);
      if (connStatusValue === "connected") return Promise.resolve(true);

      return new Promise<boolean>((resolve) => {
        let settled = false;
        // eslint-disable-next-line prefer-const
        let timeoutId: ReturnType<typeof setTimeout>;
        const onWrapperRetire = () => finish(false);

        const finish = (connected: boolean): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          _onConnectedCallbacks.delete(waiter);
          retirementWaiters.delete(onWrapperRetire);
          if (failOnPark) parkWaiters -= 1;
          resolve(connected);
        };
        const waiter: ConnectWaiter = { settle: finish, failOnPark };

        _onConnectedCallbacks.add(waiter);
        retirementWaiters.add(onWrapperRetire);
        if (failOnPark) parkWaiters += 1;

        timeoutId = setTimeout(() => finish(false), timeout);
      });
    }

    function cancelPendingConnections(): void {
      if (_onConnectedCallbacks.size === 0) return;
      const snapshot = [..._onConnectedCallbacks];
      _onConnectedCallbacks.clear();
      for (const waiter of snapshot) waiter.settle(false);
    }

    function detach(): void {
      const prevConn = connectionValue;
      stateGeneration += 1;
      const prevLifecycle = lifecycleAbortController;
      lifecycleAbortController = null;
      if (prevLifecycle && !prevLifecycle.signal.aborted) {
        prevLifecycle.abort();
      }
      const inFlight = [...activeActionCancellers];
      activeActionCancellers.clear();
      for (const cancel of inFlight) {
        cancel();
      }
      connectionValue = null;
      connStatusValue = "idle" as ActorConnStatus;
      errorValue = null;
      attemptErrorValue = null;
      retryModeValue = "active";
      effectiveEnabledValue = initialEnabled;
      hasEverConnectedValue = false;
      hashValue = "";
      pendingActionsValue = 0;
      lastActionErrorValue = null;
      lastActionValue = null;

      _connection = null;
      _handle = null;
      _connStatus = "idle" as ActorConnStatus;
      _error = null;
      _attemptError = null;
      _lastError = null;
      _retryMode = "active";
      _parkReason = null;
      _retryAfterUntilMs = null;
      _hasEverConnected = false;
      _hash = "";
      _pendingActions = 0;
      _lastActionError = null;
      _lastAction = null;

      updateProxyConnection?.(null);
      if (watchConnChange && prevConn) {
        onConnectionChange!(prevConn, null);
      }
    }

    function resetActionState(): void {
      lastActionErrorValue = null;
      lastActionValue = null;
      _lastActionError = null;
      _lastAction = null;
    }

    function createProxy<T extends object>(
      inner: T,
      ownKnownProps: ReadonlySet<string>,
    ): T {
      const cachedMethods = new Map<string, unknown>();
      const connectionBinders = new Set<
        (connection: ActorConn<any> | null) => void
      >();

      updateProxyConnection = (connection) => {
        for (const bindConnection of connectionBinders) {
          bindConnection(connection);
        }
      };

      function getActionProxy(path: string[], actionName: string): unknown {
        const cached = cachedMethods.get(actionName);
        if (cached !== undefined) return cached;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let resolvedInvoke: ((...args: any[]) => unknown) | null = null;

        const bindConnection = (conn: ActorConn<any> | null): void => {
          if (!conn) {
            resolvedInvoke = null;
            return;
          }

          let value: unknown = conn;
          for (const segment of path) {
            if (
              value == null ||
              (typeof value !== "object" && typeof value !== "function")
            ) {
              resolvedInvoke = null;
              return;
            }
            value = (value as Record<string, unknown>)[segment];
          }
          resolvedInvoke =
            typeof value === "function"
              ? (value as (...callArgs: unknown[]) => unknown)
              : null;
        };
        connectionBinders.add(bindConnection);
        bindConnection(connectionValue);

        const invokeCurrent = (...args: unknown[]): unknown => {
          if (wrapperDisposed) {
            return Promise.reject(actorDisposedError(actionName));
          }
          const conn = connectionValue;
          if (!conn) {
            return Promise.reject(
              connectionGuardError({
                actionName,
                connStatus: connStatusValue,
                retryMode: retryModeValue,
                effectiveEnabled: effectiveEnabledValue,
                attemptError: attemptErrorValue,
                error: errorValue,
              }),
            );
          }

          if (typeof conn.action === "function") {
            // Preserve TypeError when a pre-mount action reference resolves to
            // an explicit non-function own property on a mock connection.
            if (
              resolvedInvoke === null &&
              path.length === 1 &&
              path[0]! in conn
            ) {
              return Promise.reject(
                new TypeError(`Actor action "${actionName}" is not callable`),
              );
            }
            return conn.action({
              name: actionName,
              args,
              signal: getLifecycleSignal(),
            });
          }

          const invoke = resolvedInvoke;
          if (!invoke) {
            return Promise.reject(
              new TypeError(`Actor action "${actionName}" is not callable`),
            );
          }

          return invoke(...args);
        };

        const callable = interceptAction
          ? (...args: unknown[]): unknown =>
              interceptAction(actionName, args, invokeCurrent)
          : invokeCurrent;

        const actionProxy = new Proxy(callable, {
          get(target, prop, receiver) {
            if (typeof prop !== "string") {
              return Reflect.get(target, prop, receiver);
            }
            if (prop === "then") return undefined;
            const nestedName = `${actionName}.${prop}`;
            return getActionProxy([...path, prop], nestedName);
          },
        });
        cachedMethods.set(actionName, actionProxy);
        return actionProxy;
      }

      return new Proxy(inner, {
        get(target, prop, receiver) {
          if (typeof prop !== "string") {
            return Reflect.get(target, prop, receiver);
          }

          switch (prop) {
            case "then":
              return undefined;
            case "connStatus":
              return _connStatus;
            case "isConnected":
              return _isConnected;
            case "connection":
              return _connection;
            case "isMutating":
              return _isMutating;
            case "error":
              return _error;
            case "attemptError":
              return _attemptError;
            case "lastError":
              return _lastError;
            case "retryMode":
              return _retryMode;
            case "parkReason":
              return _parkReason;
            case "retryAfterUntilMs":
              return _retryAfterUntilMs;
            case "handle":
              return _handle;
            case "hasEverConnected":
              return _hasEverConnected;
            case "hash":
              return _hash;
            case "pendingActions":
              return _pendingActions;
            case "lastActionError":
              return _lastActionError;
            case "lastAction":
              return _lastAction;
            case "resetActionState":
              return resetActionState;
            case "whenConnected":
              return whenConnected;
          }

          if (ownKnownProps.has(prop)) {
            return (target as Record<string, unknown>)[prop];
          }

          const cachedAction = cachedMethods.get(prop);
          if (cachedAction !== undefined) return cachedAction;

          if (prop === "dispose") return undefined;
          if (RAW_CONNECTION_MEMBERS.has(prop)) {
            const conn = connectionValue;
            return conn
              ? (conn as unknown as Record<string, unknown>)[prop]
              : undefined;
          }
          if (prop === "toJSON") return undefined;
          if (OBJECT_PROTOTYPE_MEMBERS.has(prop)) {
            return Reflect.get(target, prop, receiver);
          }

          const conn = connectionValue;
          if (conn) {
            const val = (conn as unknown as Record<string, unknown>)[prop];
            if (typeof val !== "function") return val;
          }
          return getActionProxy([prop], prop);
        },
      });
    }

    return {
      applyState,
      syncInspector,
      cancelPendingConnections,
      detach,
      getConnection: () => _connection,
      getConnectionRaw: () => connectionValue,
      createProxy,
    };
  }

  // -------------------------------------------------------------------
  // Shared event listener binding helper (receiver-preserving)
  // -------------------------------------------------------------------

  type EventListenerRecord = {
    event: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (...args: any[]) => void;
    unsubscribe?: () => void;
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function bindEventOnConn(
    conn: ActorConn<any>,
    eventName: string,
    handler: (...args: any[]) => void,
  ): () => void {
    return (
      conn as unknown as {
        on: (e: string, h: (...args: unknown[]) => void) => () => void;
      }
    ).on(eventName, handler);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function rebindListeners(
    listeners: Set<EventListenerRecord>,
    newConn: ActorConn<any> | null,
  ): void {
    for (const listener of listeners) {
      if (listener.unsubscribe) listener.unsubscribe();
      listener.unsubscribe = undefined;
      if (newConn) {
        listener.unsubscribe = bindEventOnConn(
          newConn,
          listener.event,
          listener.handler,
        );
      }
    }
  }

  // -------------------------------------------------------------------
  // useActor — component-scoped, separated reactive refresh + teardown (F18)
  // -------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function useActor(optsOrGetter: MaybeGetter<any>): any {
    const initialOpts = untrack(() => extract(optsOrGetter));
    const inspectorOwnerId = inspector ? nextInspectorOwnerId() : "";
    const identity = {
      name: String(initialOpts?.name ?? ""),
      key:
        initialOpts?.actorId != null && initialOpts.actorId !== ""
          ? [String(initialOpts.actorId)]
          : ((initialOpts?.key ?? []) as string | string[]),
    };

    const _eventListeners = new Set<EventListenerRecord>();
    let destroyed = false;

    interface UseActorLease {
      readonly frameworkKey: string;
      updateOwner(nextOpts: AnyActorOptions): void;
      reconnect(): void;
      release(): void;
    }

    let activeLease: UseActorLease | null = null;

    const core = createActorCoreState(
      initialOpts?.actionDefaults,
      initialOpts?.enabled ?? true,
      (_prevConn, newConn) => rebindListeners(_eventListeners, newConn),
      inspector
        ? {
            inspector,
            ownerId: inspectorOwnerId,
            getIdentity: () => identity,
            isActive: () =>
              activeLease !== null && !destroyed && !wrapperDisposed,
          }
        : null,
    );

    function snapshotTracked(): AnyActorOptions {
      const raw = extract(optsOrGetter);
      if (!raw) return { name: "" };
      return {
        name: raw.name,
        key: raw.key !== undefined ? readReactiveValue(raw.key) : undefined,
        actorId: raw.actorId,
        params:
          raw.params !== undefined ? readReactiveValue(raw.params) : undefined,
        getParams: raw.getParams,
        createInRegion: raw.createInRegion,
        createWithInput:
          raw.createWithInput !== undefined
            ? readReactiveValue(raw.createWithInput)
            : undefined,
        enabled: raw.enabled,
        noCreate: raw.noCreate,
        onConnectionError: raw.onConnectionError,
      };
    }

    function acquireLease(baseOpts: AnyActorOptions): UseActorLease | null {
      if (wrapperDisposed || destroyed) return null;
      const {
        key: frameworkKey,
        mount,
        state: derived,
      } = framework.getOrCreateActor(baseOpts);
      const ownerLease = mount(baseOpts);
      if (wrapperDisposed || destroyed) {
        ownerLease.unmount();
        core.cancelPendingConnections();
        core.detach();
        inspector?.unregister(inspectorOwnerId);
        return null;
      }
      let released = false;

      const unsubscribeDerived = derived.subscribe(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ({ currentVal }: { currentVal: any }) => {
          if (released || destroyed || wrapperDisposed) return;
          core.applyState(currentVal);
        },
      );

      const release = (): void => {
        if (released) return;
        released = true;
        activeLeases.delete(retireLease);
        unsubscribeDerived();
        ownerLease.unmount();
      };

      const retireLease = (): void => {
        if (activeLease === lease) activeLease = null;
        release();
        core.cancelPendingConnections();
        core.detach();
        inspector?.unregister(inspectorOwnerId);
      };

      const lease: UseActorLease = {
        frameworkKey,
        updateOwner(nextOpts: AnyActorOptions): void {
          if (released || destroyed || wrapperDisposed) return;
          ownerLease.updateOwner(nextOpts);
        },
        reconnect(): void {
          if (released || destroyed || wrapperDisposed) return;
          ownerLease.reconnect();
        },
        release,
      };

      activeLease = lease;
      activeLeases.add(retireLease);
      core.applyState(derived.state);
      return lease;
    }

    // Reactive refresh effect: reads tracked inputs, then updates or replaces
    // the lease inside untrack() without returning a cleanup (no 1->0->1 dip
    // on same-key option refreshes).
    $effect(() => {
      const snap = snapshotTracked();
      untrack(() => {
        if (wrapperDisposed || destroyed) return;
        identity.name = String(snap.name ?? "");
        identity.key =
          snap.actorId != null && snap.actorId !== ""
            ? [snap.actorId]
            : ((snap.key ?? []) as string | string[]);

        const probe = framework.getOrCreateActor(snap);
        if (activeLease && activeLease.frameworkKey === probe.key) {
          activeLease.updateOwner(snap);
          return;
        }

        if (activeLease) {
          activeLease.release();
          activeLease = null;
          core.cancelPendingConnections();
          core.detach();
          inspector?.unregister(inspectorOwnerId);
        }

        acquireLease(snap);
        core.syncInspector();
      });
    });

    // Zero-dependency component-lifetime teardown effect: runs once on destroy.
    $effect(() => {
      return () => {
        destroyed = true;
        activeLease?.release();
        activeLease = null;
        core.cancelPendingConnections();
        core.detach();
        inspector?.unregister(inspectorOwnerId);
        for (const listener of _eventListeners) {
          if (listener.unsubscribe) listener.unsubscribe();
          listener.unsubscribe = undefined;
        }
        _eventListeners.clear();
      };
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function onEvent(
      eventName: string,
      handler: (...args: any[]) => void,
    ): () => void {
      const listener: EventListenerRecord = { event: eventName, handler };
      if (!destroyed && !wrapperDisposed) {
        const conn = core.getConnectionRaw();
        if (conn) {
          listener.unsubscribe = bindEventOnConn(conn, eventName, handler);
        }
        _eventListeners.add(listener);
      }

      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        if (listener.unsubscribe) listener.unsubscribe();
        listener.unsubscribe = undefined;
        _eventListeners.delete(listener);
      };
    }

    function reconnect(): void {
      if (destroyed || wrapperDisposed) return;
      activeLease?.reconnect();
    }

    const inner = { onEvent, reconnect };
    return core.createProxy<object>(inner, USE_ACTOR_OWN_PROPS);
  }

  // -------------------------------------------------------------------
  // warmUp — fire-and-forget actor warm-up via resolve()
  // -------------------------------------------------------------------

  const _warming = new Set<string>();
  const _warmInputRefs = new WeakMap<object, number>();
  let _warmInputRefSeq = 0;

  function warmUpInputHash(value: unknown): string {
    try {
      const serialized = JSON.stringify(value);
      if (serialized !== undefined) return `json:${serialized}`;
    } catch {
      // Cyclic and BigInt-containing values fall back to an identity-safe hash.
    }

    if (
      (typeof value === "object" && value !== null) ||
      typeof value === "function"
    ) {
      const reference = value as object;
      let id = _warmInputRefs.get(reference);
      if (id === undefined) {
        id = ++_warmInputRefSeq;
        _warmInputRefs.set(reference, id);
      }
      return `ref:${id}`;
    }

    return `${typeof value}:${String(value)}`;
  }

  function warmUpHash(
    name: string,
    keyArray: string[],
    noCreate: boolean | undefined,
    createInRegion: string | undefined,
    createWithInput: unknown,
  ): string {
    let hash = `${name.length}:${name}`;
    for (const part of keyArray) {
      hash += `|${part.length}:${part}`;
    }
    if (noCreate) hash += "|noCreate";
    if (createInRegion !== undefined) {
      hash += `|region:${createInRegion.length}:${createInRegion}`;
    }
    return createWithInput === undefined
      ? hash
      : `${hash}|input:${warmUpInputHash(createWithInput)}`;
  }

  function warmUp(opts: WarmUpActorOptions): void {
    if (!BROWSER || wrapperDisposed) return;

    const keyArray = Array.isArray(opts.key) ? opts.key : [opts.key];
    let hash: string | undefined;
    try {
      hash = warmUpHash(
        opts.name as string,
        keyArray,
        opts.noCreate,
        opts.createInRegion,
        opts.createWithInput,
      );
      if (_warming.has(hash)) return;
      _warming.add(hash);

      const accessor = (client as Record<string, unknown>)[
        opts.name as string
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any;

      const handle = opts.noCreate
        ? accessor.get(keyArray)
        : accessor.getOrCreate(keyArray, {
            ...(opts.createInRegion !== undefined
              ? { createInRegion: opts.createInRegion }
              : {}),
            ...(opts.createWithInput !== undefined
              ? { createWithInput: opts.createWithInput }
              : {}),
          });

      void Promise.resolve(handle.resolve()).then(
        () => _warming.delete(hash!),
        () => _warming.delete(hash!),
      );
    } catch {
      if (hash !== undefined) _warming.delete(hash);
    }
  }

  // -------------------------------------------------------------------
  // createReactiveActor — manual lifecycle, Proxy-forwarded methods
  // -------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function createReactiveActor(actorOpts: any): any {
    const _eventListeners = new Set<EventListenerRecord>();

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { actionDefaults: _ad, ...baseOpts } = actorOpts ?? {};
    let frameworkMount: ((overrideOpts?: AnyActorOptions) => ActorOwnerLease) | null =
      null;
    let unsubscribeDerived: (() => void) | null = null;
    let disposeEpoch = 0;
    const activeUnmounts = new Set<() => void>();
    const activeOwnerLeases = new Set<ActorOwnerLease>();
    const inspectorOwnerId = inspector ? nextInspectorOwnerId() : "";

    const core = createActorCoreState(
      actorOpts?.actionDefaults,
      baseOpts.enabled ?? true,
      (_prevConn, newConn) => rebindListeners(_eventListeners, newConn),
      inspector
        ? {
            inspector,
            ownerId: inspectorOwnerId,
            getIdentity: () => ({
              name: String(actorOpts?.name ?? ""),
              key:
                actorOpts?.actorId != null && actorOpts.actorId !== ""
                  ? [String(actorOpts.actorId)]
                  : ((actorOpts?.key ?? []) as string | string[]),
            }),
            isActive: () => activeUnmounts.size > 0 && !wrapperDisposed,
          }
        : null,
    );

    function ensureFrameworkActor(): void {
      if (frameworkMount) return;
      const subEpoch = disposeEpoch;
      const { mount, state: derived } = framework.getOrCreateActor(baseOpts);
      if (wrapperDisposed || disposeEpoch !== subEpoch) return;
      frameworkMount = mount;
      core.applyState(derived.state);
      unsubscribeDerived = derived.subscribe(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ({ currentVal }: { currentVal: any }) => {
          if (wrapperDisposed || disposeEpoch !== subEpoch) return;
          core.applyState(currentVal);
        },
      );
    }

    function detachFrameworkSubscription(): void {
      unsubscribeDerived?.();
      unsubscribeDerived = null;
      frameworkMount = null;
      core.cancelPendingConnections();
      core.detach();
      inspector?.unregister(inspectorOwnerId);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inner: Record<string, any> = {};

    inner.mount = () => {
      if (!BROWSER) {
        if (DEV) {
          console.warn(
            "[@rivetkit/svelte] createReactiveActor.mount() called during SSR. " +
              "Mount should only be called in browser lifecycle (onMount, $effect, etc.).",
          );
        }
        return () => {};
      }
      if (wrapperDisposed) {
        return () => {};
      }

      const mountEpoch = disposeEpoch;
      ensureFrameworkActor();
      if (wrapperDisposed || disposeEpoch !== mountEpoch || !frameworkMount) {
        if (activeUnmounts.size === 0) {
          detachFrameworkSubscription();
        }
        return () => {};
      }
      const ownerLease = frameworkMount(baseOpts);
      let called = false;
      const release = () => {
        if (called) return;
        called = true;
        activeUnmounts.delete(release);
        activeOwnerLeases.delete(ownerLease);
        activeLeases.delete(release);
        ownerLease.unmount();
        // F3 handle-boundary cleanup: release derived subscription, clear
        // frameworkMount, cancel waiters, detach core, and unregister inspector
        // while preserving _eventListeners for a future remount!
        if (activeUnmounts.size === 0) {
          detachFrameworkSubscription();
        }
      };
      // Guard synchronous re-entrant disposal from first `getParams()` /
      // `connect()` before `release` was registered in `activeUnmounts`.
      if (wrapperDisposed || disposeEpoch !== mountEpoch) {
        release();
        return () => {};
      }
      activeUnmounts.add(release);
      activeOwnerLeases.add(ownerLease);
      activeLeases.add(release);
      // Re-sync after mount() in case mount() synchronously dialed or changed
      // effectiveEnabled before this lease was added to activeUnmounts.
      core.syncInspector();
      return release;
    };

    inner.dispose = () => {
      disposeEpoch += 1;
      const unmounts = [...activeUnmounts];
      activeUnmounts.clear();
      for (const unmount of unmounts) unmount();
      // Ensure detachment even if dispose() is called without prior mount().
      if (frameworkMount !== null || unsubscribeDerived !== null) {
        detachFrameworkSubscription();
      } else {
        core.cancelPendingConnections();
        core.detach();
        inspector?.unregister(inspectorOwnerId);
      }
      for (const listener of _eventListeners) {
        if (listener.unsubscribe) listener.unsubscribe();
        listener.unsubscribe = undefined;
      }
      _eventListeners.clear();
    };

    inner.reconnect = (): void => {
      if (wrapperDisposed || activeOwnerLeases.size === 0) return;
      // Delegate directly to the latest live owner lease (F7).
      let latestLease: ActorOwnerLease | undefined;
      for (const lease of activeOwnerLeases) {
        latestLease = lease;
      }
      latestLease?.reconnect();
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inner.onEvent = (
      eventName: string,
      handler: (...args: any[]) => void,
    ): (() => void) => {
      const listener: EventListenerRecord = { event: eventName, handler };
      // F8: Read non-reactive raw mirror so calling onEvent inside an $effect
      // never subscribes that effect to reactive connection churn.
      const conn = core.getConnectionRaw();
      if (conn) {
        listener.unsubscribe = bindEventOnConn(conn, eventName, handler);
      }
      _eventListeners.add(listener);

      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        if (listener.unsubscribe) listener.unsubscribe();
        listener.unsubscribe = undefined;
        _eventListeners.delete(listener);
      };
    };

    return core.createProxy<object>(inner, REACTIVE_ACTOR_OWN_PROPS);
  }

  // -------------------------------------------------------------------
  // preConnect — open a real WebSocket ahead of time (caller-disposed)
  // -------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function preConnect(actorOpts: any): PreConnectHandle {
    if (!BROWSER || wrapperDisposed) return { dispose: async () => {} };

    const handle = createReactiveActor({ ...actorOpts, enabled: true });
    const unmount = handle.mount();
    let disposed = false;

    return {
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        unmount();
        handle.dispose();
      },
    };
  }

  // -------------------------------------------------------------------
  // wakeParked & terminal dispose (F20, F23, §3.4)
  // -------------------------------------------------------------------

  function wakeParked(): void {
    if (!BROWSER || wrapperDisposed) return;
    framework.wakeParked();
  }

  function dispose(disposeOpts: DisposeRivetKitOptions = {}): Promise<void> {
    if (disposePromise) return disposePromise;
    wrapperDisposed = true;

    const shouldDisposeClient = disposeOpts.disposeClient ?? ownsClient;
    const timeoutMs =
      typeof disposeOpts.timeoutMs === "number" &&
      Number.isFinite(disposeOpts.timeoutMs) &&
      disposeOpts.timeoutMs >= 0
        ? disposeOpts.timeoutMs
        : 2_000;

    // Memoize BEFORE releasing leases so re-entrant dispose() calls return
    // the exact same promise.
    let resolveDispose!: () => void;
    disposePromise = new Promise<void>((resolve) => {
      resolveDispose = resolve;
    });

    _warming.clear();

    // Settle all pre-mount and post-mount whenConnected() waiters immediately.
    const waiters = [...retirementWaiters];
    retirementWaiters.clear();
    for (const retire of waiters) {
      try {
        retire();
      } catch {
        // Never allow one waiter cleanup to block wrapper teardown.
      }
    }

    // Release all active leases synchronously.
    const leases = [...activeLeases];
    activeLeases.clear();
    for (const releaseLease of leases) {
      try {
        releaseLease();
      } catch {
        // Never allow one lease cleanup to block wrapper teardown.
      }
    }

    const initialDisposals = framework.dispose();
    const teardownTasks: Promise<void>[] = [...initialDisposals];

    if (
      shouldDisposeClient &&
      typeof (client as { dispose?: () => unknown })?.dispose === "function"
    ) {
      const clientClose = Promise.resolve()
        .then(() => (client as { dispose: () => unknown }).dispose())
        .then(
          () => undefined,
          () => undefined,
        );
      teardownTasks.push(clientClose);
    }

    if (teardownTasks.length === 0) {
      resolveDispose();
      return disposePromise;
    }

    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (!done) {
        done = true;
        resolveDispose();
      }
    }, timeoutMs);

    const drainTeardown = async (): Promise<void> => {
      await Promise.allSettled(teardownTasks);
      while (!done) {
        const more = framework.getPendingDisposals();
        if (more.length === 0) break;
        await Promise.allSettled(more);
      }
    };

    void drainTeardown().then(
      () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (!done) {
          done = true;
          resolveDispose();
        }
      },
      () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (!done) {
          done = true;
          resolveDispose();
        }
      },
    );

    return disposePromise;
  }

  return {
    useActor,
    createReactiveActor,
    warmUp,
    preloadActor: warmUp,
    preConnect,
    wakeParked,
    dispose,
    connectionInspector: inspector,
  } as unknown as RivetKit<Registry>;
}
