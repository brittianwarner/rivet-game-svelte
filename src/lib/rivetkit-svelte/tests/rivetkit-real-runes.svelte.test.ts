/**
 * Real Svelte 5 runes + real `framework-base` integration tests (`F6`, `F17`, `F18`):
 * - Connected state does not re-trigger `useActor` lifecycle `$effect`
 * - In-place nested `$state` mutations (`params.token`) tracked via `readReactiveValue`
 *   call `updateOwner()` without `1 -> 0 -> 1` unmount dips and retain action waiters
 * - Key changes settle pending initial-connection actions with `ACTOR_IDENTITY_CHANGED`
 * - Destroyed / key-switched `useActor` Owner A receives 0 callbacks & 0 inspector
 *   reports when Owner B shares the entry and pushes updates (`F18`)
 * - `useActor.onEvent(): () => void` survives reconnects, works before first connect,
 *   and supports idempotent early unsubscribe (`F17`)
 */

import { flushSync } from "svelte";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BROWSER } from "esm-env";
import {
  createConnectionInspector,
  createRivetKitWithClient,
} from "../src/lib/index.js";
import { testWithEffect } from "../src/lib/testing/index.js";

type Status = "idle" | "connecting" | "connected" | "disconnected";

interface TestConn {
  id: number;
  disposed: boolean;
  connStatus: Status;
  getParams?: () => Promise<unknown>;
  setStatus(next: Status): void;
  emit(event: string, ...args: unknown[]): void;
  increment(amount: number): Promise<number>;
  onStatusChange(cb: (s: Status) => void): () => void;
  onError(cb: (e: Error) => void): () => void;
  on(event: string, cb: (...args: unknown[]) => void): () => void;
  dispose(): Promise<void>;
}

function makeClient(initialStatus: Status = "connecting") {
  const conns: TestConn[] = [];

  function makeConn(getParams?: () => Promise<unknown>): TestConn {
    let status: Status = initialStatus;
    const statusListeners = new Set<(s: Status) => void>();
    const errorListeners = new Set<(e: Error) => void>();
    const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();

    const conn: TestConn = {
      id: conns.length,
      disposed: false,
      getParams,
      get connStatus() {
        return status;
      },
      setStatus(next) {
        status = next;
        for (const cb of [...statusListeners]) cb(next);
      },
      emit(event, ...args) {
        for (const cb of eventListeners.get(event) ?? []) cb(...args);
      },
      increment: vi.fn(async (amount: number) => amount + 1),
      onStatusChange(cb) {
        statusListeners.add(cb);
        if (status === "connected") cb("connected");
        return () => statusListeners.delete(cb);
      },
      onError(cb) {
        errorListeners.add(cb);
        return () => errorListeners.delete(cb);
      },
      on(event, cb) {
        let set = eventListeners.get(event);
        if (!set) {
          set = new Set();
          eventListeners.set(event, set);
        }
        set.add(cb);
        return () => set!.delete(cb);
      },
      async dispose() {
        conn.disposed = true;
      },
    };
    conns.push(conn);
    return conn;
  }

  const handleFor = (opts?: { getParams?: () => Promise<unknown> }) => ({
    connect: () => makeConn(opts?.getParams),
  });

  return {
    conns,
    client: {
      get: vi.fn((_n: string, _k: unknown, o: never) => handleFor(o)),
      getOrCreate: vi.fn((_n: string, _k: unknown, o: never) => handleFor(o)),
      getForId: vi.fn((_n: string, _id: string, o: never) => handleFor(o)),
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useActor with real Svelte 5 runes + real framework-base", () => {
  test("client Vitest project resolves BROWSER === true", () => {
    expect(BROWSER).toBe(true);
  });

  testWithEffect("connected state does not feed the lifecycle effect back into itself", () => {
    const { client, conns } = makeClient("connected");
    const rivet = createRivetKitWithClient(client as never, {
      hashFunction: ({ name, key }) => JSON.stringify({ name, key }),
    });

    const actor = rivet.useActor(() => ({
      name: "chat" as never,
      key: ["room-1"],
      actionDefaults: {},
    }));
    flushSync();

    expect(client.getOrCreate).toHaveBeenCalledTimes(1);
    expect(conns).toHaveLength(1);
    expect(actor.isConnected).toBe(true);
    expect(actor.hasEverConnected).toBe(true);
  });

  testWithEffect("nested in-place $state mutation updates owner without unmount dip and retains pending action waiter", async () => {
    const { client, conns } = makeClient("connecting");
    const nestedParams = $state({ auth: { token: "token-1" } });

    const rivet = createRivetKitWithClient(client as never, {
      hashFunction: ({ name, key }) => JSON.stringify({ name, key }),
    });

    const actor = rivet.useActor(() => ({
      name: "chat" as never,
      key: ["room-nested"],
      params: nestedParams,
      actionDefaults: {},
    }));
    flushSync();
    expect(conns).toHaveLength(1);

    const pending = actor.increment(1);
    expect(actor.pendingActions).toBe(1);

    // Mutate deeply nested $state property in place!
    nestedParams.auth.token = "token-2";
    flushSync();

    // Still the exact same socket (no unmount/remount dip), waiter preserved,
    // and forwarded getParams resolves the updated nested params!
    expect(conns).toHaveLength(1);
    expect(conns[0]!.disposed).toBe(false);
    expect(actor.pendingActions).toBe(1);
    await expect(conns[0]!.getParams!()).resolves.toEqual({
      auth: { token: "token-2" },
    });

    conns[0]!.setStatus("connected");
    await expect(pending).resolves.toBe(2);
    expect(actor.pendingActions).toBe(0);
  });

  testWithEffect("key change settles pending initial-connection action with ACTOR_IDENTITY_CHANGED", async () => {
    const { client, conns } = makeClient("connecting");
    let roomId = $state("room-1");
    const onError = vi.fn();

    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.useActor(() => ({
      name: "chat" as never,
      key: [roomId],
      actionDefaults: { onActionError: onError, throwOnError: false },
    }));
    flushSync();

    const pending = actor.increment(1);
    expect(actor.pendingActions).toBe(1);

    roomId = "room-2";
    flushSync();

    await expect(pending).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "ACTOR_IDENTITY_CHANGED" }),
      "increment",
    );
    expect(actor.pendingActions).toBe(0);
    expect(conns).toHaveLength(2);
  });

  test("F18: destroyed useActor Owner A receives 0 callbacks and 0 inspector reports from shared Owner B updates", () => {
    const { client, conns } = makeClient("connecting");
    const inspector = createConnectionInspector();
    const reportSpy = vi.spyOn(inspector, "report");
    const rivet = createRivetKitWithClient(client as never, {
      connectionInspector: inspector,
    });

    // Mount Owner B via createReactiveActor on the same key
    const ownerB = rivet.createReactiveActor({
      name: "chat" as never,
      key: ["shared-f18"],
    });
    ownerB.mount();

    // Mount Owner A via useActor inside its own $effect.root
    const observedByA: string[] = [];
    const destroyA = $effect.root(() => {
      const ownerA = rivet.useActor({
        name: "chat" as never,
        key: ["shared-f18"],
      });
      $effect(() => {
        observedByA.push(ownerA.connStatus);
      });
    });
    flushSync();
    expect(conns).toHaveLength(1);
    expect(observedByA).toEqual(["connecting"]);

    // Destroy Owner A completely while Owner B remains mounted!
    destroyA();
    reportSpy.mockClear();
    observedByA.length = 0;

    // Now push status updates on the shared socket owned by B:
    conns[0]!.setStatus("connected");
    flushSync();
    conns[0]!.setStatus("disconnected");
    flushSync();

    // Owner A received ZERO reactive callbacks!
    expect(observedByA).toEqual([]);
    // Only Owner B reported to the inspector (never Owner A's ownerId)!
    const ownerIdsReported = new Set(
      reportSpy.mock.calls.map(([entry]) => entry.ownerId),
    );
    expect(ownerIdsReported.size).toBe(1);
    expect(inspector.snapshot()).toHaveLength(1);

    ownerB.dispose();
  });

  testWithEffect("F17: useActor.onEvent() returns idempotent early-unsubscribe, works before first connect, and survives reconnects", () => {
    const { client, conns } = makeClient("connecting");
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.useActor({
      name: "chat" as never,
      key: ["events-room"],
    });

    // Register BEFORE first $effect flush / connect!
    const receivedA: string[] = [];
    const receivedB: string[] = [];
    const offA = actor.onEvent("msg", (v: string) => receivedA.push(v));
    const offB = actor.onEvent("msg", (v: string) => receivedB.push(v));

    flushSync();
    expect(conns).toHaveLength(1);
    conns[0]!.emit("msg", "first");
    expect(receivedA).toEqual(["first"]);
    expect(receivedB).toEqual(["first"]);

    // Early unsubscribe A (idempotent)
    offA();
    offA();
    conns[0]!.emit("msg", "second");
    expect(receivedA).toEqual(["first"]);
    expect(receivedB).toEqual(["first", "second"]);

    // Reconnect: B survives and rebinds; A stays unsubscribed!
    actor.reconnect();
    expect(conns).toHaveLength(2);
    conns[1]!.emit("msg", "third");
    expect(receivedA).toEqual(["first"]);
    expect(receivedB).toEqual(["first", "second", "third"]);

    offB();
    conns[1]!.emit("msg", "fourth");
    expect(receivedB).toEqual(["first", "second", "third"]);
  });

  testWithEffect(
    "F19: memoized isConnected runs downstream $effect exactly 3 times across 9 status transitions (down from 10 baseline)",
    () => {
      const { client, conns } = makeClient("idle");
      const rivet = createRivetKitWithClient(client as never);
      const actor = rivet.createReactiveActor({
        name: "chat" as never,
        key: ["f19-is-connected"],
      });

      let isConnectedRuns = 0;
      let connStatusRuns = 0;
      const observedConnected: boolean[] = [];

      $effect(() => {
        observedConnected.push(actor.isConnected);
        isConnectedRuns += 1;
      });
      $effect(() => {
        void actor.connStatus;
        connStatusRuns += 1;
      });
      flushSync();

      expect(isConnectedRuns).toBe(1);
      expect(connStatusRuns).toBe(1);

      // Mount transitions idle -> connecting (transition 1), then drive 8 more
      // transitions (total 9 status transitions, 1 false->true->false cycle).
      actor.mount();
      flushSync();
      const conn = conns[0]!;
      const transitions: Status[] = [
        "disconnected",
        "connecting",
        "connected",
        "disconnected",
        "connecting",
        "disconnected",
        "connecting",
        "disconnected",
      ];
      for (const next of transitions) {
        conn.setStatus(next);
        flushSync();
      }

      expect(connStatusRuns).toBe(10);
      expect(isConnectedRuns).toBe(3);
      expect(observedConnected).toEqual([false, true, false]);

      actor.dispose();
    },
  );

  testWithEffect(
    "F19: useActor memoized isConnected also runs downstream $effect exactly 3 times across 9 status transitions",
    () => {
      const { client, conns } = makeClient("idle");
      const rivet = createRivetKitWithClient(client as never);
      const actor = rivet.useActor({
        name: "chat" as never,
        key: ["f19-use-actor"],
      });

      let isConnectedRuns = 0;
      let connStatusRuns = 0;
      const observedConnected: boolean[] = [];

      $effect(() => {
        observedConnected.push(actor.isConnected);
        isConnectedRuns += 1;
      });
      $effect(() => {
        void actor.connStatus;
        connStatusRuns += 1;
      });
      flushSync();

      // useActor's lifecycle effect mounted and dialed synchronously in the
      // initial flush (idle -> connecting). Drive 8 more status transitions
      // (9 total transitions, 1 false->true->false cycle).
      const conn = conns[0]!;
      const transitions: Status[] = [
        "disconnected",
        "connecting",
        "connected",
        "disconnected",
        "connecting",
        "disconnected",
        "connecting",
        "disconnected",
      ];
      for (const next of transitions) {
        conn.setStatus(next);
        flushSync();
      }

      expect(connStatusRuns).toBeGreaterThanOrEqual(9);
      expect(isConnectedRuns).toBe(3);
      expect(observedConnected).toEqual([false, true, false]);
    },
  );
});
