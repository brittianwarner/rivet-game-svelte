/**
 * Opt-in registry of package-managed Rivet actor connections.
 *
 * Distinct sockets are keyed by the framework hash (actor name + key, never
 * params or tokens). Multiple consumers of the same hash share one snapshot
 * row; unregistering one owner cannot drop another owner's row.
 *
 * Disabled by default — create a registry only when
 * `SvelteRivetKitOptions.connectionInspector` is true.
 *
 * @module
 */
import type { ActorConnStatus } from "rivetkit/client";
/** Public snapshot fields. Anything else on a report is discarded. */
export declare const CONNECTION_INSPECTOR_SAMPLE_KEYS: readonly ["name", "key", "hash", "connStatus", "hasConnection"];
/** One distinct package-managed actor socket. */
export interface ConnectionInspectorSample {
    /** Registry actor name (`page`, `workspaceV2`, …). */
    name: string;
    /** Normalized compound key identifying the actor instance. */
    key: string[];
    /** Framework-base identity hash. Safe to use as a list key. */
    hash: string;
    /** Last observed connection status. */
    connStatus: ActorConnStatus;
    /** Whether a connection object is currently bound (not necessarily live). */
    hasConnection: boolean;
}
/**
 * Per-handle report written from `applyState`.
 *
 * Extra properties (params, tokens, payloads) are ignored — only the
 * documented fields are copied into the registry.
 */
export interface ConnectionInspectorReport {
    /** Stable id for this `useActor` / `createReactiveActor` handle. */
    ownerId: string;
    name: string;
    key: string | string[];
    hash: string;
    connStatus: ActorConnStatus;
    hasConnection: boolean;
}
/** Live connection registry returned on a RivetKit instance when opted in. */
export interface ConnectionInspector {
    /** Always `true` for a created inspector. Absent / `null` when disabled. */
    readonly enabled: boolean;
    /**
     * Reactive revision. Read inside `$derived` / `$effect` so an overlay
     * can re-snapshot without polling. Bumped on report/unregister only.
     */
    readonly revision: number;
    /** Distinct sockets currently owned by at least one handle. */
    snapshot(): ConnectionInspectorSample[];
    /** Count of distinct sockets whose status is `"connected"`. */
    connectedCount(): number;
    /** Upsert this handle's row. Safe to call from the applyState hot path. */
    report(entry: ConnectionInspectorReport): void;
    /** Drop this handle. The row stays if another handle still owns the hash. */
    unregister(ownerId: string): void;
}
/** Normalize a Rivet actor key to a string array without allocating when all elements are strings. */
export declare function normalizeActorKey(key: string | string[] | undefined): string[];
/**
 * Fallback identity when framework-base has not assigned a hash yet.
 * Name + key only — never params.
 */
export declare function fallbackInspectorHash(name: string, key: string[]): string;
/**
 * Create an empty live connection registry.
 *
 * Production callers should only construct this when the factory option
 * is explicitly enabled. The default RivetKit path leaves the inspector
 * `null` so applyState stays a no-op.
 */
export declare function createConnectionInspector(): ConnectionInspector;
//# sourceMappingURL=connection-inspector.svelte.d.ts.map