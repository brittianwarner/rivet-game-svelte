/**
 * Shared RivetKit helpers for provider-level setup and mixed reactive/raw usage.
 *
 * These helpers codify the shared-client patterns common in SvelteKit apps:
 * one transport, one RivetKit wrapper, many reactive and raw consumers.
 *
 * @module
 */
import { BROWSER } from "esm-env";
import { createRivetKitWithClient, createSsrRivetKit, } from "./rivetkit.svelte.js";
import { extract } from "./internal/extract.js";
import { normalizeActorError } from "./errors.js";
/**
 * Lazily create and reuse a single RivetKit wrapper for a shared client factory.
 *
 * SSR-safe: on the server (`!BROWSER`), never caches and never calls `getClient()`;
 * returns a fresh inert SSR facade per call.
 */
export function createSharedRivetKit(getClient, opts) {
    let rivet;
    const getter = () => {
        if (!BROWSER) {
            return createSsrRivetKit();
        }
        if (!rivet) {
            rivet = createRivetKitWithClient(getClient(), opts);
        }
        return rivet;
    };
    getter.reset = () => {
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
export function withActorParams(base, params) {
    return () => {
        const resolvedBase = extract(base);
        const resolvedParams = extract(params);
        const mergedParams = {
            ...(resolvedBase.params ?? {}),
            ...(resolvedParams ?? {}),
        };
        return {
            ...resolvedBase,
            ...(Object.keys(mergedParams).length > 0 ? { params: mergedParams } : {}),
        };
    };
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
export function createReactiveConnection(source) {
    let _connection = $state.raw(null);
    let _connStatus = $state.raw("idle");
    let _error = $state.raw(null);
    // Memoize boolean connectivity so non-connected status churn does not
    // re-run downstream effects reading only `isConnected` (F19).
    const _isConnected = $derived(_connStatus === "connected");
    // Non-reactive mirrors so imperative methods never subscribe calling `$effect`s.
    let connectionValue = null;
    let connStatusValue = "idle";
    const listeners = new Set();
    const _onConnectedCallbacks = new Set();
    /** Cancel all pending whenConnected promises, resolving each with the given value. */
    function cancelPendingConnections(connected) {
        if (_onConnectedCallbacks.size === 0)
            return;
        const snapshot = [..._onConnectedCallbacks];
        _onConnectedCallbacks.clear();
        for (const cb of snapshot)
            cb(connected);
    }
    let cleanupStatus = null;
    let cleanupError = null;
    let disconnectPromise = null;
    function subscribeOnConnection(conn, eventName, handler) {
        // Preserve receiver (`conn.on(...)`, not detached function extraction) so
        // raw `ActorConnRaw` and custom `this`-bound `ReactiveConnectionSource`
        // implementations work reliably.
        return conn.on(eventName, handler);
    }
    function bindConnection(conn) {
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
            if (connectionValue !== conn)
                return;
            connStatusValue = status;
            _connStatus = status;
            if (status === "connected") {
                _error = null;
                cancelPendingConnections(true);
            }
        });
        cleanupError = conn.onError((error) => {
            if (connectionValue !== conn)
                return;
            _error = normalizeActorError(error);
        });
        for (const listener of listeners) {
            listener.unsubscribe?.();
            listener.unsubscribe = subscribeOnConnection(conn, listener.eventName, listener.handler);
        }
    }
    function connect() {
        if (!BROWSER) {
            throw new Error("[@rivetkit/svelte] createReactiveConnection.connect() cannot be called during SSR");
        }
        if (connectionValue)
            return connectionValue;
        const conn = source.connect();
        bindConnection(conn);
        return conn;
    }
    function disconnect() {
        const conn = connectionValue;
        // A waiter may be registered before connect() is called. Disconnect still
        // settles that waiter even when there is no active transport yet.
        cancelPendingConnections(false);
        if (!conn)
            return disconnectPromise ?? Promise.resolve();
        // Detach synchronously before running cleanup or awaiting transport
        // teardown. A slow, rejected, or unexpectedly throwing close path must
        // never leave this socket reusable by a concurrent caller.
        connectionValue = null;
        connStatusValue = "disconnected";
        _connection = null;
        _connStatus = "disconnected";
        _error = null;
        const teardownTasks = [];
        const synchronousErrors = [];
        const runTeardown = (callback) => {
            if (!callback)
                return;
            try {
                teardownTasks.push(Promise.resolve(callback()));
            }
            catch (error) {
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
            if (synchronousErrors.length > 0)
                throw synchronousErrors[0];
            const failed = settlements.find((settlement) => settlement.status === "rejected");
            if (failed)
                throw failed.reason;
        });
        const pending = result.finally(() => {
            if (disconnectPromise === pending)
                disconnectPromise = null;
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
        whenConnected(timeout = 30_000) {
            if (!BROWSER)
                return Promise.resolve(false);
            if (connStatusValue === "connected")
                return Promise.resolve(true);
            return new Promise((resolve) => {
                let settled = false;
                const cb = (connected) => {
                    if (settled)
                        return;
                    settled = true;
                    clearTimeout(timeoutId);
                    _onConnectedCallbacks.delete(cb);
                    resolve(connected);
                };
                _onConnectedCallbacks.add(cb);
                const timeoutId = setTimeout(() => {
                    if (settled)
                        return;
                    settled = true;
                    _onConnectedCallbacks.delete(cb);
                    resolve(false);
                }, timeout);
            });
        },
        onEvent(eventName, handler) {
            const listener = { eventName, handler };
            listeners.add(listener);
            const conn = connectionValue;
            if (conn) {
                listener.unsubscribe = subscribeOnConnection(conn, eventName, handler);
            }
            let removed = false;
            return () => {
                if (removed)
                    return;
                removed = true;
                listener.unsubscribe?.();
                listener.unsubscribe = undefined;
                listeners.delete(listener);
            };
        },
    };
}
