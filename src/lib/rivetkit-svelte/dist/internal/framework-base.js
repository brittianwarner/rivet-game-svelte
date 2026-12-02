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
import { isActorDestroyedError, isAuthForbiddenError, isAuthTokenError, normalizeActorError, } from "../errors.js";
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
/** Well-known symbol for optional vendored `ActorConnRaw` lifecycle hooks (proxy-safe). */
const ACTOR_CONN_HOOKS_SYMBOL = Symbol.for("@rivetkit/svelte.connHooks");
/** Monotonic milliseconds (`performance.now()`, falling back to `Date.now()`). */
export function monotonicNow() {
    return typeof performance !== "undefined" &&
        typeof performance.now === "function"
        ? performance.now()
        : Date.now();
}
function getConnHooks(conn) {
    if (conn !== null &&
        (typeof conn === "object" || typeof conn === "function") &&
        ACTOR_CONN_HOOKS_SYMBOL in conn) {
        const candidate = conn[ACTOR_CONN_HOOKS_SYMBOL];
        if (candidate !== null &&
            typeof candidate === "object" &&
            typeof candidate.onOpenAttempt === "function" &&
            typeof candidate.onRetryDeadlineChange ===
                "function" &&
            typeof candidate.getRetryAfterUntilMs === "function") {
            return candidate;
        }
    }
    return null;
}
const CLOSE_PRECEDENCE = {
    destroyed: 3,
    subscription_forbidden: 2,
    auth_token: 1,
    flapping: 0,
    open_failed: 0,
    create_failed: 0,
};
let nextWrapperId = 0;
function normalizeKeyTuple(key) {
    if (Array.isArray(key)) {
        for (let i = 0; i < key.length; i++) {
            if (typeof key[i] !== "string") {
                return key.map(String);
            }
        }
        return key;
    }
    if (key == null || key === "")
        return [];
    return [String(key)];
}
function safeParamsSuffix(params) {
    if (params === undefined)
        return "";
    try {
        const serialized = JSON.stringify(params);
        return serialized === undefined ? "" : serialized;
    }
    catch {
        return String(params);
    }
}
function isIdAddressed(opts) {
    return typeof opts.actorId === "string" && opts.actorId.length > 0;
}
/**
 * Strip owner-scoped callbacks (`getParams`, `onConnectionError`) and static
 * `params` so shared `entry.state.opts` retains only addressing/creation dial
 * config and never pins unmounted owner closures in memory.
 */
function stripOwnerCallbacks(opts) {
    const shared = {
        name: opts.name,
        enabled: opts.enabled ?? true,
    };
    if (opts.key !== undefined)
        shared.key = opts.key;
    if (opts.actorId !== undefined)
        shared.actorId = opts.actorId;
    if (opts.createInRegion !== undefined) {
        shared.createInRegion = opts.createInRegion;
    }
    if (opts.createWithInput !== undefined) {
        shared.createWithInput = opts.createWithInput;
    }
    if (opts.noCreate !== undefined)
        shared.noCreate = opts.noCreate;
    return shared;
}
/** Read a positive finite `retry_after_ms` hint from a structured Rivet error. */
function retryAfterHintMs(error) {
    const metadata = error?.metadata;
    if (typeof metadata !== "object" || metadata === null)
        return 0;
    const hint = metadata.retry_after_ms;
    return typeof hint === "number" && Number.isFinite(hint) && hint > 0
        ? hint
        : 0;
}
function classifyError(error, onAccessDenied) {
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
function createNoopLease() {
    return {
        ownerId: -1,
        unmount() { },
        updateOwner() { },
        reconnect() { },
    };
}
/** Create the ref-counted actor registry consumed by the Svelte adapter. */
export function createRivetKit(client, createOpts = {}) {
    const wrapperId = ++nextWrapperId;
    let entrySeq = 0;
    let disposed = false;
    const cache = new Map();
    const pendingDisposals = new Set();
    const bridgeClient = client;
    const onAccessDenied = createOpts.onAccessDenied ?? "backoff";
    const stabilityMs = typeof createOpts.parkedResetStabilityMs === "number" &&
        Number.isFinite(createOpts.parkedResetStabilityMs) &&
        createOpts.parkedResetStabilityMs >= 0
        ? createOpts.parkedResetStabilityMs
        : PARKED_RESET_STABILITY_MS;
    const flapThreshold = typeof createOpts.flapGuardThreshold === "number" &&
        Number.isFinite(createOpts.flapGuardThreshold) &&
        createOpts.flapGuardThreshold >= 0
        ? createOpts.flapGuardThreshold
        : FLAP_GUARD_THRESHOLD;
    function trackDisposal(maybePromise) {
        const settled = Promise.resolve(maybePromise).then(() => {
            pendingDisposals.delete(settled);
        }, () => {
            pendingDisposals.delete(settled);
        });
        pendingDisposals.add(settled);
        return settled;
    }
    function disposeTracked(conn) {
        try {
            return trackDisposal(conn.dispose());
        }
        catch {
            return Promise.resolve();
        }
    }
    function clearStabilityTimer(entry) {
        if (entry.stabilityTimer === null)
            return;
        clearTimeout(entry.stabilityTimer);
        entry.stabilityTimer = null;
    }
    function clearRecreateTimer(entry) {
        if (entry.recreateTimer === null)
            return;
        clearTimeout(entry.recreateTimer);
        entry.recreateTimer = null;
    }
    function clearCleanupTimeout(entry) {
        if (entry.cleanupTimeout === null)
            return;
        clearTimeout(entry.cleanupTimeout);
        entry.cleanupTimeout = null;
    }
    function clearEntryTimers(entry) {
        clearStabilityTimer(entry);
        clearRecreateTimer(entry);
    }
    function releaseConnectionHandlers(entry) {
        const cleanup = entry.connectionCleanup;
        entry.connectionCleanup = null;
        cleanup?.();
    }
    function hasEnabledOwner(entry) {
        for (const owner of entry.owners.values()) {
            if (owner.enabled)
                return true;
        }
        return false;
    }
    function selectEnabledCredentialOwner(entry) {
        let latestWithFn = null;
        let latestEnabled = null;
        for (const owner of entry.owners.values()) {
            if (!owner.enabled)
                continue;
            latestEnabled = owner;
            if (owner.getParams)
                latestWithFn = owner;
        }
        return latestWithFn ?? latestEnabled;
    }
    function invokeConnectionErrorObservers(entry, error) {
        if (createOpts.onConnectionError) {
            try {
                createOpts.onConnectionError(error);
            }
            catch (observerError) {
                console.error("[@rivetkit/svelte] onConnectionError observer threw", observerError);
            }
        }
        for (const owner of [...entry.owners.values()]) {
            if (!owner.onConnectionError)
                continue;
            try {
                owner.onConnectionError(error);
            }
            catch (observerError) {
                console.error("[@rivetkit/svelte] onConnectionError observer threw", observerError);
            }
        }
    }
    function commitState(entry, updates) {
        const next = { ...entry.state, ...updates };
        next.isConnected = next.connStatus === "connected";
        entry.state = next;
        entry.commitVersion += 1;
        // Guard re-entrant commitState (F22): nested writes advance commitVersion
        // and defer notification until the active commit settles so listeners fire
        // once per settled transition.
        if (entry.commitDepth > 0)
            return;
        entry.commitDepth += 1;
        try {
            let deliveredVersion = -1;
            while (deliveredVersion !== entry.commitVersion) {
                deliveredVersion = entry.commitVersion;
                if (entry.listeners.size === 0)
                    break;
                const snapshot = entry.state;
                const only = entry.singleListener;
                if (only !== null) {
                    only({ currentVal: snapshot });
                }
                else {
                    for (const listener of [...entry.listeners]) {
                        if (!entry.listeners.has(listener))
                            continue;
                        listener({ currentVal: snapshot });
                        // If a listener triggered a re-entrant commitState, restart the
                        // outer loop immediately so remaining listeners receive the
                        // settled snapshot instead of a stale intermediate one.
                        if (entry.commitVersion !== deliveredVersion)
                            break;
                    }
                }
            }
        }
        finally {
            entry.commitDepth -= 1;
        }
    }
    function armRetryTimer(entry, gen) {
        clearRecreateTimer(entry);
        const targetMs = Math.max(entry.nextRetryAtMs, entry.earliestRetryAtMs);
        const remaining = Math.max(0, targetMs - monotonicNow());
        const chunk = Math.min(remaining, MAX_TIMEOUT_CHUNK_MS);
        entry.recreateTimer = setTimeout(() => {
            entry.recreateTimer = null;
            if (disposed ||
                gen !== entry.connGen ||
                cache.get(entry.key) !== entry ||
                entry.owners.size === 0 ||
                !hasEnabledOwner(entry)) {
                return;
            }
            if (entry.state.retryMode !== "backoff" &&
                !(entry.state.retryMode === "active" && entry.state.connection === null)) {
                return;
            }
            const left = Math.max(entry.nextRetryAtMs, entry.earliestRetryAtMs) - monotonicNow();
            if (left > 0) {
                armRetryTimer(entry, gen);
                return;
            }
            const dialReason = entry.state.retryMode === "backoff" ? "parked" : "explicit";
            entry.nextRetryAtMs = 0;
            entry.earliestRetryAtMs = 0;
            createConnection(entry, dialReason);
        }, chunk);
    }
    function parkEntry(entry, classified) {
        entry.connGen += 1;
        const gen = entry.connGen;
        clearEntryTimers(entry);
        releaseConnectionHandlers(entry);
        const oldConn = entry.state.connection;
        const finalError = classified.error ?? entry.attemptError ?? null;
        try {
            if (classified.mode === "backoff") {
                const exponent = Math.min(entry.parkedAttempts, 16);
                const base = Math.min(PARKED_RECREATE_MAX_MS, PARKED_RECREATE_BASE_MS * 2 ** exponent);
                const jittered = Math.min(PARKED_RECREATE_MAX_MS, base * (1 + Math.random()));
                // Only compute fallback deadline from error hint when no native deadline
                // hook published one at close-reason parse time.
                if (!entry.hasNativeDeadlineHook && entry.earliestRetryAtMs === 0) {
                    const hint = retryAfterHintMs(finalError);
                    if (hint > 0) {
                        entry.earliestRetryAtMs = monotonicNow() + hint;
                    }
                }
                entry.nextRetryAtMs = Math.max(monotonicNow() + jittered, entry.earliestRetryAtMs);
                entry.parkedAttempts += 1;
            }
            else {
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
                retryAfterUntilMs: entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
            });
            if (classified.mode === "backoff" &&
                !disposed &&
                entry.connGen === gen &&
                cache.get(entry.key) === entry &&
                entry.owners.size > 0 &&
                hasEnabledOwner(entry)) {
                armRetryTimer(entry, gen);
            }
        }
        finally {
            if (oldConn)
                disposeTracked(oldConn);
        }
    }
    function disableEntry(entry) {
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
                retryAfterUntilMs: entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
                opts: { ...entry.state.opts, enabled: false },
            });
        }
        finally {
            if (oldConn)
                disposeTracked(oldConn);
        }
    }
    function enableEntry(entry) {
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
        if (entry.state.retryMode === "backoff" ||
            (entry.state.retryMode === "active" &&
                entry.earliestRetryAtMs > monotonicNow())) {
            armRetryTimer(entry, entry.connGen);
            return;
        }
        if (entry.state.retryMode === "active" &&
            entry.state.connection === null) {
            const gen = entry.connGen;
            queueMicrotask(() => {
                if (disposed ||
                    gen !== entry.connGen ||
                    cache.get(entry.key) !== entry ||
                    entry.owners.size === 0 ||
                    !hasEnabledOwner(entry) ||
                    entry.state.retryMode !== "active" ||
                    entry.state.connection !== null) {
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
    function evictEntry(entry) {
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
        if (conn)
            disposeTracked(conn);
    }
    function createConnection(entry, reason) {
        if (disposed || cache.get(entry.key) !== entry)
            return;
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
        const forwardedGetParams = async () => {
            for (let attempt = 1; attempt <= MAX_MINT_ATTEMPTS; attempt++) {
                if (disposed ||
                    cache.get(entry.key) !== entry ||
                    entry.connGen !== dialGen ||
                    !hasEnabledOwner(entry)) {
                    throw Object.assign(new Error("Actor credential resolution cancelled: connection is no longer active"), { code: "ACTOR_CREDENTIAL_STALE" });
                }
                const selected = selectEnabledCredentialOwner(entry);
                if (!selected) {
                    throw Object.assign(new Error("Actor credential resolution cancelled: no enabled owner"), { code: "ACTOR_CREDENTIAL_STALE" });
                }
                const callRev = entry.credSelectionRev;
                try {
                    let resolved;
                    if (selected.getParams) {
                        const pending = selected.getParams();
                        if (disposed ||
                            cache.get(entry.key) !== entry ||
                            entry.connGen !== dialGen ||
                            !hasEnabledOwner(entry)) {
                            // Suppress unhandled rejection if caller returned a rejecting
                            // promise after synchronously superseding this dial (e.g. reconnect).
                            Promise.resolve(pending).catch(() => { });
                            throw Object.assign(new Error("Actor credential resolution cancelled: connection is no longer active"), { code: "ACTOR_CREDENTIAL_STALE" });
                        }
                        if (entry.credSelectionRev !== callRev) {
                            Promise.resolve(pending).catch(() => { });
                            continue;
                        }
                        resolved = await pending;
                    }
                    else {
                        resolved = selected.params;
                    }
                    if (disposed ||
                        cache.get(entry.key) !== entry ||
                        entry.connGen !== dialGen ||
                        !hasEnabledOwner(entry)) {
                        throw Object.assign(new Error("Actor credential resolution cancelled: connection is no longer active"), { code: "ACTOR_CREDENTIAL_STALE" });
                    }
                    if (entry.credSelectionRev !== callRev) {
                        continue;
                    }
                    return resolved;
                }
                catch (err) {
                    if (err &&
                        typeof err === "object" &&
                        err.code === "ACTOR_CREDENTIAL_STALE") {
                        throw err;
                    }
                    if (disposed ||
                        cache.get(entry.key) !== entry ||
                        entry.connGen !== dialGen ||
                        !hasEnabledOwner(entry)) {
                        throw Object.assign(new Error("Actor credential resolution cancelled: connection is no longer active"), { code: "ACTOR_CREDENTIAL_STALE" });
                    }
                    if (entry.credSelectionRev !== callRev) {
                        continue;
                    }
                    throw err;
                }
            }
            throw Object.assign(new Error("Actor credential resolution superseded after maximum attempts"), { code: "ACTOR_CREDENTIAL_SUPERSEDED" });
        };
        const opts = entry.state.opts;
        let connection = null;
        let offOpenAttempt = null;
        let offRetryDeadline = null;
        let offStatus = null;
        let offError = null;
        const unsubscribeLocal = () => {
            offOpenAttempt?.();
            offOpenAttempt = null;
            offRetryDeadline?.();
            offRetryDeadline = null;
            offStatus?.();
            offStatus = null;
            offError?.();
            offError = null;
        };
        const isDialOwned = () => !disposed && gen === entry.connGen && cache.get(entry.key) === entry;
        let dialCleanupWait = null;
        let releaseDialBarrier = () => { };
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
                    ? bridgeClient.get(opts.name, opts.key, {
                        getParams: forwardedGetParams,
                    })
                    : bridgeClient.getOrCreate(opts.name, opts.key, {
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
            let resolveDialBarrier;
            const dialBarrier = new Promise((resolve) => {
                resolveDialBarrier = resolve;
            });
            pendingDisposals.add(dialBarrier);
            let dialBarrierReleased = false;
            releaseDialBarrier = (waitFor) => {
                if (dialBarrierReleased)
                    return;
                dialBarrierReleased = true;
                if (waitFor) {
                    void waitFor.finally(() => {
                        pendingDisposals.delete(dialBarrier);
                        resolveDialBarrier();
                    });
                }
                else {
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
            const isCurrent = () => isDialOwned() && entry.state.connection === dialedConn;
            const hooks = getConnHooks(dialedConn);
            entry.hasNativeDeadlineHook = hooks !== null;
            if (hooks) {
                const initialDeadline = hooks.getRetryAfterUntilMs();
                if (typeof initialDeadline === "number" &&
                    Number.isFinite(initialDeadline) &&
                    initialDeadline > entry.earliestRetryAtMs) {
                    entry.earliestRetryAtMs = initialDeadline;
                }
            }
            commitState(entry, {
                handle: handle,
                connection: dialedConn,
                connStatus: "connecting",
                error: null,
                attemptError: null,
                retryMode: "active",
                parkReason: null,
                retryAfterUntilMs: entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
            });
            // Fence handler registration & cleanup assignment against re-entrant
            // reconnect / disable / eviction / disposal triggered during publish.
            if (!isCurrent()) {
                dialCleanupWait = disposeTracked(dialedConn);
                return;
            }
            if (hooks) {
                offOpenAttempt = hooks.onOpenAttempt(() => {
                    if (!isCurrent())
                        return;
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
                    if (!isCurrent())
                        return;
                    if (typeof deadlineMs === "number" &&
                        Number.isFinite(deadlineMs) &&
                        deadlineMs > 0) {
                        entry.earliestRetryAtMs = Math.max(entry.earliestRetryAtMs, deadlineMs);
                        commitState(entry, { retryAfterUntilMs: entry.earliestRetryAtMs });
                    }
                    else if (deadlineMs === null &&
                        entry.state.connStatus === "connected") {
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
                if (!isCurrent())
                    return;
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
                    }
                    else {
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
                    if (flapThreshold > 0 &&
                        stabilityMs > 0 &&
                        wasConnected &&
                        entry.connectedAtMs !== null &&
                        monotonicNow() - entry.connectedAtMs < stabilityMs) {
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
                    const reduced = entry.classifiedClose ??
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
                    if ((entry.classifiedClose &&
                        (entry.classifiedClose.reason === "destroyed" ||
                            entry.classifiedClose.reason === "subscription_forbidden")) ||
                        entry.pendingFlapClose) {
                        const reduced = entry.classifiedClose ?? {
                            reason: "flapping",
                            error: entry.attemptError ??
                                Object.assign(new Error("Actor connection flapped repeatedly and was parked"), { code: "ACTOR_FLAPPING" }),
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
                if (!isCurrent())
                    return;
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
                if (nextClass !== null &&
                    (!entry.classifiedClose ||
                        CLOSE_PRECEDENCE[nextClass.reason] >=
                            CLOSE_PRECEDENCE[entry.classifiedClose.reason])) {
                    entry.classifiedClose = nextClass;
                }
                commitState(entry, {
                    error,
                    attemptError: error,
                    retryAfterUntilMs: entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
                });
                if (!isCurrent())
                    return;
                invokeConnectionErrorObservers(entry, error);
                if (!isCurrent())
                    return;
                const classified = entry.classifiedClose;
                if (classified &&
                    (classified.reason === "destroyed" ||
                        classified.reason === "subscription_forbidden")) {
                    queueMicrotask(() => {
                        if (!isCurrent() ||
                            entry.owners.size === 0 ||
                            !hasEnabledOwner(entry)) {
                            return;
                        }
                        if (dialedConn.connStatus !== "connected") {
                            parkEntry(entry, entry.classifiedClose ?? classified);
                        }
                    });
                }
                else if (classified?.reason === "auth_token" &&
                    entry.closeFollowedConnected) {
                    // Strictly post-Init established close; pre-Init stays disconnected
                    // during successful token refresh and moves to `idle` on failure.
                    queueMicrotask(() => {
                        if (!isCurrent() ||
                            entry.owners.size === 0 ||
                            !hasEnabledOwner(entry)) {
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
        }
        catch (rawError) {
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
                retryAfterUntilMs: entry.earliestRetryAtMs > 0 ? entry.earliestRetryAtMs : null,
            });
            if (failedConn) {
                dialCleanupWait = disposeTracked(failedConn);
            }
        }
        finally {
            const previousWait = previous && previous !== entry.state.connection
                ? disposeTracked(previous)
                : null;
            if (dialCleanupWait && previousWait) {
                releaseDialBarrier(Promise.all([dialCleanupWait, previousWait]).then(() => undefined));
            }
            else {
                releaseDialBarrier(dialCleanupWait ?? previousWait);
            }
        }
    }
    function createStateHandle(entry) {
        return {
            get state() {
                return entry.state;
            },
            subscribe(listener) {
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
    function mountOwner(entry, rawOpts) {
        // Cache-boundary stale-mount guard (F3): reject before mutating owners!
        if (disposed || cache.get(entry.key) !== entry) {
            return createNoopLease();
        }
        const ownerOpts = {
            ...rawOpts,
            enabled: rawOpts.enabled ?? true,
        };
        const wasZeroOwners = entry.owners.size === 0;
        const wasEffectiveEnabled = hasEnabledOwner(entry);
        clearCleanupTimeout(entry);
        const owner = {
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
                }
                else if (entry.state.effectiveEnabled) {
                    commitState(entry, {
                        effectiveEnabled: false,
                        opts: { ...entry.state.opts, enabled: false },
                    });
                }
                else {
                    entry.state = {
                        ...entry.state,
                        effectiveEnabled: false,
                        opts: { ...entry.state.opts, enabled: false },
                    };
                }
            }
            else {
                if (!entry.state.effectiveEnabled) {
                    commitState(entry, {
                        effectiveEnabled: true,
                        opts: { ...entry.state.opts, enabled: true },
                    });
                }
                else {
                    entry.state = {
                        ...entry.state,
                        effectiveEnabled: true,
                        opts: { ...entry.state.opts, enabled: true },
                    };
                }
                const state = entry.state;
                const canReuseRetainedSocket = state.connection !== null &&
                    (state.connStatus === "connected" ||
                        state.connStatus === "connecting" ||
                        (state.connStatus === "disconnected" &&
                            entry.earliestRetryAtMs > monotonicNow()));
                if (canReuseRetainedSocket) {
                    // Preserve healthy sockets and active native retry_after_ms waits.
                }
                else if (state.retryMode === "stopped") {
                    // Terminal stop stays stopped until explicit reconnect() or eviction.
                }
                else if (state.retryMode === "backoff" ||
                    (state.retryMode === "active" &&
                        state.connection === null &&
                        entry.earliestRetryAtMs > monotonicNow())) {
                    armRetryTimer(entry, entry.connGen);
                }
                else {
                    createConnection(entry, "explicit");
                }
            }
        }
        else if (!wasEffectiveEnabled && isEffectiveEnabled) {
            enableEntry(entry);
        }
        let mounted = true;
        return {
            ownerId: owner.id,
            unmount() {
                if (!mounted)
                    return;
                mounted = false;
                // Cache-boundary guard: never mutate/evict a replacement entry!
                if (cache.get(entry.key) !== entry)
                    return;
                const removed = entry.owners.get(owner.id);
                if (!removed)
                    return;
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
                    if (cache.get(entry.key) !== entry || entry.owners.size > 0)
                        return;
                    evictEntry(entry);
                }, 0);
            },
            updateOwner(nextRawOpts) {
                if (!mounted || disposed || cache.get(entry.key) !== entry)
                    return;
                const current = entry.owners.get(owner.id);
                if (!current)
                    return;
                const prevEnabled = current.enabled;
                const prevEffective = hasEnabledOwner(entry);
                const nextEnabled = Boolean(nextRawOpts.enabled ?? true);
                const credChanged = prevEnabled !== nextEnabled ||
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
                }
                else if (!prevEffective && nextEffective) {
                    enableEntry(entry);
                }
                else if (entry.state.opts.enabled !== nextEffective) {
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
            reconnect() {
                if (!mounted ||
                    disposed ||
                    cache.get(entry.key) !== entry ||
                    entry.owners.get(owner.id)?.enabled !== true) {
                    return;
                }
                createConnection(entry, "explicit");
            },
        };
    }
    function computePrivateKey(opts) {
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
            const { enabled: _enabled, onConnectionError: _onErr, ...identityOpts } = opts;
            const customSuffix = createOpts.hashFunction(identityOpts);
            return `${prefix}\0${customSuffix}`;
        }
        const paramsSuffix = safeParamsSuffix(opts.params);
        return paramsSuffix ? `${prefix}\0${paramsSuffix}` : prefix;
    }
    function getOrCreateActorInternal(actorOpts) {
        const normalizedOpts = {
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
                stateHandle: undefined,
            };
            entry.stateHandle = createStateHandle(entry);
            cache.set(key, entry);
        }
        const capturedEntry = entry;
        const mount = (overrideOpts) => mountOwner(capturedEntry, overrideOpts ?? normalizedOpts);
        return {
            mount,
            state: capturedEntry.stateHandle,
            key,
            diagnosticId: capturedEntry.diagnosticId,
        };
    }
    function wakeParked() {
        if (disposed)
            return;
        for (const entry of [...cache.values()]) {
            if (entry.state.retryMode !== "backoff" ||
                entry.owners.size === 0 ||
                !hasEnabledOwner(entry)) {
                continue;
            }
            const remainingFloor = entry.earliestRetryAtMs - monotonicNow();
            if (remainingFloor > 0) {
                entry.nextRetryAtMs = entry.earliestRetryAtMs;
                armRetryTimer(entry, entry.connGen);
            }
            else {
                entry.nextRetryAtMs = 0;
                entry.earliestRetryAtMs = 0;
                createConnection(entry, "parked");
            }
        }
    }
    function getPendingDisposals() {
        return [...pendingDisposals];
    }
    function dispose() {
        disposed = true;
        for (const entry of [...cache.values()]) {
            evictEntry(entry);
        }
        cache.clear();
        return [...pendingDisposals];
    }
    return {
        wrapperId,
        getOrCreateActor: (actorOpts) => getOrCreateActorInternal(actorOpts),
        wakeParked,
        getPendingDisposals,
        dispose,
    };
}
