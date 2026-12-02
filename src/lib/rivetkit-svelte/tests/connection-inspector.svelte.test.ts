/**
 * Compiled Svelte 5 tests for ConnectionInspector (`F9`, `F15`):
 * - Reactive `connectedCount()` via `subscribe()` (`F9`)
 * - Wrapper-namespaced opaque `diagnosticId` & `ownerId` with zero credential leakage (`F15`)
 * - Concrete addressing tuple (`["id", name, actorId]`) preventing custom-hasher aliasing (`F15`)
 * - Multi-wrapper shared inspector isolation (`F15`)
 */

import { flushSync } from "svelte";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  CONNECTION_INSPECTOR_SAMPLE_KEYS,
  createConnectionInspector,
  fallbackInspectorHash,
  normalizeActorKey,
} from "../src/lib/connection-inspector.svelte.js";
import { createRivetKitWithClient } from "../src/lib/rivetkit.svelte.js";
import { testWithEffect } from "../src/lib/testing/index.js";

function makeFakeClient() {
  const conns: Array<{
    status: "idle" | "connecting" | "connected" | "disconnected";
    setStatus: (s: "idle" | "connecting" | "connected" | "disconnected") => void;
    disposed: boolean;
  }> = [];

  const makeHandle = () => ({
    connect() {
      let status: "idle" | "connecting" | "connected" | "disconnected" = "connecting";
      const listeners = new Set<(s: typeof status) => void>();
      const rec = {
        get status() {
          return status;
        },
        setStatus(next: typeof status) {
          status = next;
          for (const cb of [...listeners]) cb(next);
        },
        disposed: false,
      };
      conns.push(rec);
      return {
        get connStatus() {
          return status;
        },
        onStatusChange(cb: (s: typeof status) => void) {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        onError: () => () => {},
        on: () => () => {},
        async dispose() {
          rec.disposed = true;
        },
      };
    },
  });

  return {
    conns,
    client: {
      get: vi.fn(makeHandle),
      getOrCreate: vi.fn(makeHandle),
      getForId: vi.fn(makeHandle),
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("normalizeActorKey / fallbackInspectorHash", () => {
  test("normalizes string and array keys without allocating when already strings (F26)", () => {
    expect(normalizeActorKey("room-1")).toEqual(["room-1"]);
    const stringArr = ["org", "page"];
    expect(normalizeActorKey(stringArr)).toBe(stringArr);
    expect(normalizeActorKey(["org", 42 as unknown as string])).toEqual([
      "org",
      "42",
    ]);
    expect(normalizeActorKey(undefined)).toEqual([]);
    expect(normalizeActorKey("")).toEqual([]);
  });

  test("no-op report does not bump revision and stored snapshot is isolated from caller key mutations (F26)", () => {
    const inspector = createConnectionInspector();
    const key = ["org-1", "page-1"];
    inspector.report({
      ownerId: "o1",
      name: "page",
      key,
      hash: "rk_1:e1",
      connStatus: "connected",
      hasConnection: true,
    });
    expect(inspector.revision).toBe(1);

    // Repeating an identical report is a no-op (no revision bump).
    inspector.report({
      ownerId: "o1",
      name: "page",
      key,
      hash: "rk_1:e1",
      connStatus: "connected",
      hasConnection: true,
    });
    expect(inspector.revision).toBe(1);

    // Mutating the caller's array after report does not mutate the stored sample.
    key[0] = "mutated";
    expect(inspector.snapshot()[0]!.key).toEqual(["org-1", "page-1"]);
  });

  test("fallback hash is name + key only", () => {
    expect(fallbackInspectorHash("page", ["p1"])).toBe(
      JSON.stringify({ name: "page", key: ["p1"] }),
    );
  });
});

describe("createConnectionInspector reactivity (F9)", () => {
  testWithEffect("$derived(inspector.connectedCount()) updates reactively on connect/disconnect/unregister", () => {
    const inspector = createConnectionInspector();
    const derivedCount = $derived(inspector.connectedCount());
    const observed: number[] = [];

    $effect(() => {
      observed.push(derivedCount);
    });
    flushSync();
    expect(observed).toEqual([0]);

    inspector.report({
      ownerId: "o1",
      name: "page",
      key: ["p1"],
      hash: "rk_1:e1",
      connStatus: "connecting",
      hasConnection: true,
    });
    flushSync();
    expect(observed).toEqual([0]);

    inspector.report({
      ownerId: "o1",
      name: "page",
      key: ["p1"],
      hash: "rk_1:e1",
      connStatus: "connected",
      hasConnection: true,
    });
    flushSync();
    expect(observed).toEqual([0, 1]);

    inspector.report({
      ownerId: "o1",
      name: "page",
      key: ["p1"],
      hash: "rk_1:e1",
      connStatus: "disconnected",
      hasConnection: true,
    });
    flushSync();
    expect(observed).toEqual([0, 1, 0]);

    inspector.report({
      ownerId: "o1",
      name: "page",
      key: ["p1"],
      hash: "rk_1:e1",
      connStatus: "connected",
      hasConnection: true,
    });
    flushSync();
    expect(observed).toEqual([0, 1, 0, 1]);

    inspector.unregister("o1");
    flushSync();
    expect(observed).toEqual([0, 1, 0, 1, 0]);
  });

  test("discards params, tokens, and extra fields from snapshots", () => {
    const inspector = createConnectionInspector();
    inspector.report({
      ownerId: "h1",
      name: "user",
      key: ["user@example.com"],
      hash: "rk_1:e1",
      connStatus: "connected",
      hasConnection: true,
      params: { authToken: "secret-jwt" },
      payload: { email: "user@example.com" },
    } as never);

    const [row] = inspector.snapshot();
    expect(row).toBeDefined();
    expect(Object.keys(row!).sort()).toEqual(
      [...CONNECTION_INSPECTOR_SAMPLE_KEYS].sort(),
    );
    expect(JSON.stringify(row)).not.toContain("secret");
    expect(JSON.stringify(row)).not.toContain("authToken");
  });
});

describe("F15 privacy, opaque diagnosticId, multi-wrapper isolation & actorId addressing", () => {
  test("never leaks params or secrets into actor.hash or inspector snapshot even with a secret-bearing custom hasher", () => {
    const { client, conns } = makeFakeClient();
    const rivet = createRivetKitWithClient(client as never, {
      connectionInspector: true,
      hashFunction: (opts) =>
        `SECRET_HASH:${JSON.stringify((opts as { params?: unknown }).params)}`,
    });

    const actor = rivet.createReactiveActor({
      name: "chat" as never,
      key: ["room-secret"],
      params: { authToken: "top-secret-jwt-999" },
    });
    actor.mount();
    conns[0]!.setStatus("connected");

    expect(actor.hash).toMatch(/^rk_\d+:e\d+$/);
    expect(actor.hash).not.toContain("top-secret-jwt-999");
    expect(actor.hash).not.toContain("SECRET_HASH");

    const rows = rivet.connectionInspector!.snapshot();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.hash).toBe(actor.hash);
    expect(JSON.stringify(rows)).not.toContain("top-secret-jwt-999");
    expect(JSON.stringify(rows)).not.toContain("SECRET_HASH");

    actor.dispose();
  });

  test("two distinct actorIds stay separate under a constant hasher AND under apps/web's actorIdentityHash", () => {
    const actorIdentityHash = (opts: {
      name: string;
      key?: string | string[];
      noCreate?: boolean;
    }) =>
      JSON.stringify({
        name: opts.name,
        key: opts.key,
        noCreate: opts.noCreate,
      });

    for (const hashFunction of [() => "constant", actorIdentityHash]) {
      const { client, conns } = makeFakeClient();
      const rivet = createRivetKitWithClient(client as never, {
        connectionInspector: true,
        hashFunction: hashFunction as never,
      });

      const a = rivet.createReactiveActor({
        name: "game" as never,
        actorId: "actor-id-1",
      });
      const b = rivet.createReactiveActor({
        name: "game" as never,
        actorId: "actor-id-2",
      });
      a.mount();
      b.mount();

      expect(client.getForId).toHaveBeenCalledTimes(2);
      expect(conns).toHaveLength(2);
      expect(a.hash).not.toBe(b.hash);
      expect(rivet.connectionInspector!.snapshot()).toHaveLength(2);

      a.dispose();
      b.dispose();
    }
  });

  test("two wrappers sharing one ConnectionInspector never collide on ownerId or diagnosticId", () => {
    const sharedInspector = createConnectionInspector();
    const h1 = makeFakeClient();
    const h2 = makeFakeClient();

    const rivet1 = createRivetKitWithClient(h1.client as never, {
      connectionInspector: sharedInspector,
    });
    const rivet2 = createRivetKitWithClient(h2.client as never, {
      connectionInspector: sharedInspector,
    });

    const a1 = rivet1.createReactiveActor({
      name: "chat" as never,
      key: ["room-1"],
    });
    const a2 = rivet2.createReactiveActor({
      name: "chat" as never,
      key: ["room-1"],
    });

    a1.mount();
    a2.mount();
    h1.conns[0]!.setStatus("connected");
    h2.conns[0]!.setStatus("connected");

    expect(a1.hash).not.toBe(a2.hash);
    expect(sharedInspector.snapshot()).toHaveLength(2);
    expect(sharedInspector.connectedCount()).toBe(2);

    // Disposing Wrapper 1's actor MUST NOT drop Wrapper 2's row!
    a1.dispose();
    expect(sharedInspector.snapshot()).toHaveLength(1);
    expect(sharedInspector.snapshot()[0]!.hash).toBe(a2.hash);
    expect(sharedInspector.connectedCount()).toBe(1);

    a2.dispose();
    expect(sharedInspector.snapshot()).toEqual([]);
    expect(sharedInspector.connectedCount()).toBe(0);
  });
});
