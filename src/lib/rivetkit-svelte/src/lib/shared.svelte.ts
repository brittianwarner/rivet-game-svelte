/**
 * Shared RivetKit helpers for provider-level setup and mixed reactive/raw usage.
 *
 * These helpers codify the shared-client patterns common in SvelteKit apps:
 * one transport, one RivetKit wrapper, many reactive and raw consumers.
 *
 * @module
 */

import { BROWSER } from "esm-env";
import type { AnyActorRegistry } from "./internal/framework-base.js";
import type {
  ActorConn,
  ActorConnStatus,
  AnyActorDefinition,
  Client,
  ExtractActorsFromRegistry,
} from "rivetkit/client";
import {
  createRivetKitWithClient,
  createSsrRivetKit,
  type RivetKit,
  type SvelteActorOptions,
  type SvelteRivetKitOptions,
} from "./rivetkit.svelte.js";
import type { MaybeGetter } from "./internal/types.js";
import { extract } from "./internal/extract.js";
import { normalizeActorError } from "./errors.js";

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
export function createSharedRivetKit<Registry extends AnyActorRegistry>(
  getClient: () => Client<Registry>,
  opts?: SvelteRivetKitOptions<Registry>,
): SharedRivetKitGetter<Registry> {
  let rivet: RivetKit<Registry> | undefined;

  const getter = (): RivetKit<Registry> => {
    if (!BROWSER) {
      return createSsrRivetKit<Registry>();
    }
    if (!rivet) {
      rivet = createRivetKitWithClient<Registry>(
        getClient(),
        opts,
      ) as RivetKit<Registry>;
    }
    return rivet!;
  };

  getter.reset = (): Promise<void> => {
    const prev = rivet;
    rivet = undefined;
    return prev ? prev.dispose() : Promise.resolve();
  };

  return getter;
}

/**
 * Merge static actor options with static or reactive params.
 *
 * Useful for auth tokens and Svelte-derived params while keeping actor config
 * assembly declarative and easy to reuse.
 */
export function withActorParams<
  Registry extends AnyActorRegistry,
  ActorName extends keyof ExtractActorsFromRegistry<Registry> & string,
>(
  base: MaybeGetter<SvelteActorOptions<Registry, ActorName>>,
  params: MaybeGetter<Record<string, unknown> | undefined>,
): () => SvelteActorOptions<Registry, ActorName> {
  return () => {
    const resolvedBase = extract(base);
    const resolvedParams = extract(params);
    const mergedParams = {
      ...((resolvedBase.params as Record<string, unknown> | undefined) ?? {}),
      ...(resolvedParams ?? {}),
    };

    return {
      ...resolvedBase,
      ...(Object.keys(mergedParams).length > 0 ? { params: mergedParams } : {}),
    } as SvelteActorOptions<Registry, ActorName>;
  };
}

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
export function createReactiveConnection(
  source: ReactiveConnectionSource,
): ReactiveConnection {
  let _connection = $state.raw<ActorConn<AnyActorDefinition> | null>(null);
  let _connStatus = $state.raw<ActorConnStatus>("idle");
  let _error = $state.raw<Error | null>(null);
  // Memoize boolean connectivity so non-connected status churn does not
  // re-run downstream effects reading only `isConnected` (F19).
  const _isConnected = $derived(_connStatus === "connected");

  // Non-reactive mirrors so imperative methods never subscribe calling `$effect`s.
  let connectionValue: ActorConn<AnyActorDefinition> | null = null;
  let connStatusValue: ActorConnStatus = "idle";

  const listeners = new Set<{
    eventName: string;
    handler: (...args: unknown[]) => void;
    unsubscribe?: () => void | Promise<unknown>;
  }>();

  const _onConnectedCallbacks = new Set<(connected: boolean) => void>();

  /** Cancel all pending whenConnected promises, resolving each with the given value. */
  function cancelPendingConnections(connected: boolean): void {
    if (_onConnectedCallbacks.size === 0) return;
    const snapshot = [..._onConnectedCallbacks];
    _onConnectedCallbacks.clear();
    for (const cb of snapshot) cb(connected);
  }

  let cleanupStatus: (() => void) | null = null;
  let cleanupError: (() => void) | null = null;
  let disconnectPromise: Promise<void> | null = null;

  function subscribeOnConnection(
    conn: ActorConn<AnyActorDefinition>,
    eventName: string,
    handler: (...args: unknown[]) => void,
  ): () => void | Promise<unknown> {
    // Preserve receiver (`conn.on(...)`, not detached function extraction) so
    // raw `ActorConnRaw` and custom `this`-bound `ReactiveConnectionSource`
    // implementations work reliably.
    return (
      conn as unknown as {
        on: (
          e: string,
          h: (...args: unknown[]) => void,
        ) => () => void | Promise<unknown>;
      }
    ).on(eventName, handler);
  }

  function bindConnection(conn: ActorConn<AnyActorDefinition>): void {
    cleanupStatus?.();
    cleanupError?.();

    connectionValue = conn;
    connStatusValue = conn.connStatus;
    _connection = conn;
    _connStatus = connStatusValue;
    _error = null;
    if (connStatusValue === "connected") {
      cancelPendingConnections(true);
    }

    cleanupStatus = conn.onStatusChange((status) => {
      if (connectionValue !== conn) return;
      connStatusValue = status;
      _connStatus = status;
      if (status === "connected") {
        _error = null;
        cancelPendingConnections(true);
      }
    });

    cleanupError = conn.onError((error) => {
      if (connectionValue !== conn) return;
      _error = normalizeActorError(error);
    });

    for (const listener of listeners) {
      listener.unsubscribe?.();
      listener.unsubscribe = subscribeOnConnection(
        conn,
        listener.eventName,
        listener.handler,
      );
    }
  }

  function connect(): ActorConn<AnyActorDefinition> {
    if (!BROWSER) {
      throw new Error(
        "[@rivetkit/svelte] createReactiveConnection.connect() cannot be called during SSR",
      );
    }
    if (connectionValue) return connectionValue;
    const conn = source.connect();
    bindConnection(conn);
    return conn;
  }

  function disconnect(): Promise<void> {
    const conn = connectionValue;

    // A waiter may be registered before connect() is called. Disconnect still
    // settles that waiter even when there is no active transport yet.
    cancelPendingConnections(false);
    if (!conn) return disconnectPromise ?? Promise.resolve();

    // Detach synchronously before running cleanup or awaiting transport
    // teardown. A slow, rejected, or unexpectedly throwing close path must
    // never leave this socket reusable by a concurrent caller.
    connectionValue = null;
    connStatusValue = "disconnected";
    _connection = null;
    _connStatus = "disconnected";
    _error = null;

    const teardownTasks: Promise<unknown>[] = [];
    const synchronousErrors: unknown[] = [];
    const runTeardown = (callback: (() => unknown) | null): void => {
      if (!callback) return;
      try {
        teardownTasks.push(Promise.resolve(callback()));
      } catch (error) {
        synchronousErrors.push(error);
      }
    };

    runTeardown(cleanupStatus);
    cleanupStatus = null;
    runTeardown(cleanupError);
    cleanupError = null;

    for (const listener of listeners) {
      runTeardown(listener.unsubscribe ?? null);
      listener.unsubscribe = undefined;
    }

    runTeardown(() => conn.dispose());

    const result = Promise.allSettled(teardownTasks).then((settlements) => {
      if (synchronousErrors.length > 0) throw synchronousErrors[0];
      const failed = settlements.find(
        (settlement): settlement is PromiseRejectedResult =>
          settlement.status === "rejected",
      );
      if (failed) throw failed.reason;
    });
    const pending = result.finally(() => {
      if (disconnectPromise === pending) disconnectPromise = null;
    });
    disconnectPromise = pending;
    return pending;
  }

  return {
    get connection() {
      return _connection;
    },
    get connStatus() {
      return _connStatus;
    },
    get error() {
      return _error;
    },
    get isConnected() {
      return _isConnected;
    },
    connect,
    disconnect,
    dispose: disconnect,
    whenConnected(timeout = 30_000): Promise<boolean> {
      if (!BROWSER) return Promise.resolve(false);
      if (connStatusValue === "connected") return Promise.resolve(true);

      return new Promise<boolean>((resolve) => {
        let settled = false;

        const cb = (connected: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          _onConnectedCallbacks.delete(cb);
          resolve(connected);
        };

        _onConnectedCallbacks.add(cb);

        const timeoutId = setTimeout(() => {
          if (settled) return;
          settled = true;
          _onConnectedCallbacks.delete(cb);
          resolve(false);
        }, timeout);
      });
    },
    onEvent(
      eventName: string,
      handler: (...args: unknown[]) => void,
    ): () => void {
      const listener: {
        eventName: string;
        handler: (...args: unknown[]) => void;
        unsubscribe?: () => void | Promise<unknown>;
      } = { eventName, handler };
      listeners.add(listener);

      const conn = connectionValue;
      if (conn) {
        listener.unsubscribe = subscribeOnConnection(conn, eventName, handler);
      }

      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        listener.unsubscribe?.();
        listener.unsubscribe = undefined;
        listeners.delete(listener);
      };
    },
  };
}
