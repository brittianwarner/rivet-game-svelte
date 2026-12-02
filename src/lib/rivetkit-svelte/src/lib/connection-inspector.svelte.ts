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

import { createSubscriber } from "svelte/reactivity";
import type { ActorConnStatus } from "rivetkit/client";

/** Public snapshot fields. Anything else on a report is discarded. */
export const CONNECTION_INSPECTOR_SAMPLE_KEYS = [
  "name",
  "key",
  "hash",
  "connStatus",
  "hasConnection",
] as const;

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
export function normalizeActorKey(
  key: string | string[] | undefined,
): string[] {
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

/**
 * Fallback identity when framework-base has not assigned a hash yet.
 * Name + key only — never params.
 */
export function fallbackInspectorHash(name: string, key: string[]): string {
  return JSON.stringify({ name, key });
}

function keysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function copySample(
  sample: ConnectionInspectorSample,
): ConnectionInspectorSample {
  return {
    name: sample.name,
    key: sample.key.slice(),
    hash: sample.hash,
    connStatus: sample.connStatus,
    hasConnection: sample.hasConnection,
  };
}

type HashBucket = {
  owners: Set<string>;
  sample: ConnectionInspectorSample;
};

/**
 * Create an empty live connection registry.
 *
 * Production callers should only construct this when the factory option
 * is explicitly enabled. The default RivetKit path leaves the inspector
 * `null` so applyState stays a no-op.
 */
export function createConnectionInspector(): ConnectionInspector {
  const owners = new Map<string, string>();
  const byHash = new Map<string, HashBucket>();
  let _revision = 0;
  // Svelte's documented bridge for externally-mutated state
  // (svelte/reactivity): reading `revision` / `snapshot()` inside a
  // `$derived`/`$effect` registers that effect; `publish()` re-runs it.
  // The registry itself is in-memory, so `start` has no resource to
  // acquire — it only captures `update` for later publishes.
  let publish: (() => void) | undefined;
  const subscribe = createSubscriber((update) => {
    publish = update;
    return () => {
      publish = undefined;
    };
  });

  function bump(): void {
    // Reports arrive from applyState, which can run inside a Svelte
    // effect. The write below contains no reactive reads, so it cannot
    // loop that effect — only effects reading revision/snapshot re-run.
    _revision += 1;
    publish?.();
  }

  function dropOwnerFromHash(hash: string, ownerId: string): void {
    const bucket = byHash.get(hash);
    if (!bucket) return;
    bucket.owners.delete(ownerId);
    if (bucket.owners.size === 0) {
      byHash.delete(hash);
    }
  }

  function report(entry: ConnectionInspectorReport): void {
    const ownerId = entry.ownerId;
    const name = String(entry.name ?? "");
    if (!ownerId || !name) return;

    const key = normalizeActorKey(entry.key);
    const hash = entry.hash || fallbackInspectorHash(name, key);
    const connStatus = entry.connStatus;
    const hasConnection = Boolean(entry.hasConnection);

    const prevHash = owners.get(ownerId);
    if (prevHash !== undefined && prevHash !== hash) {
      dropOwnerFromHash(prevHash, ownerId);
    }

    let bucket = byHash.get(hash);
    if (!bucket) {
      // Copy only the public fields so a caller cannot stash params/tokens.
      bucket = {
        owners: new Set([ownerId]),
        sample: {
          name,
          key: key.slice(),
          hash,
          connStatus,
          hasConnection,
        },
      };
      byHash.set(hash, bucket);
    } else {
      const sample = bucket.sample;
      const same =
        sample.name === name &&
        sample.connStatus === connStatus &&
        sample.hasConnection === hasConnection &&
        sample.hash === hash &&
        keysEqual(sample.key, key);
      if (same && bucket.owners.has(ownerId)) {
        return;
      }
      if (!same) {
        bucket.sample = {
          name,
          key: key.slice(),
          hash,
          connStatus,
          hasConnection,
        };
      }
      bucket.owners.add(ownerId);
    }

    if (prevHash !== hash) {
      owners.set(ownerId, hash);
    }
    bump();
  }

  function unregister(ownerId: string): void {
    const prevHash = owners.get(ownerId);
    if (prevHash === undefined) return;
    owners.delete(ownerId);
    dropOwnerFromHash(prevHash, ownerId);
    bump();
  }

  return {
    enabled: true,
    get revision() {
      // Reactive when read inside `$derived` / `$effect` (createSubscriber
      // bridge); a plain read outside a reactive context just returns the
      // current number.
      subscribe();
      return _revision;
    },
    snapshot() {
      // Self-subscribing like `revision`: an overlay can re-snapshot by
      // reading `snapshot()` directly inside a `$derived`, without pairing
      // it with a revision read.
      subscribe();
      return [...byHash.values()].map((bucket) => copySample(bucket.sample));
    },
    connectedCount() {
      subscribe();
      let n = 0;
      for (const bucket of byHash.values()) {
        if (bucket.sample.connStatus === "connected") n++;
      }
      return n;
    },
    report,
    unregister,
  };
}
