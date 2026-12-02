/**
 * Suite 4 — Deterministic 2,000-cycle fast leak-check gate.
 *
 * Exercises all primary lifecycle paths under compiled Svelte 5 (`$effect.root`
 * + `flushSync`) and real `framework-base`:
 * - `createReactiveActor` mount/unmount + `onEvent` sub/unsub + `reconnect()`
 * - `useActor` reactive key switch + `onEvent` + component teardown
 * - `createReactiveConnection` connect + `onEvent` + disconnect
 *
 * Asserts exact ZERO leaked sockets, ZERO status/error/event listeners, and
 * ZERO active timers after settling.
 */

import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createConnectionInspector,
  createReactiveConnection,
  createRivetKitWithClient,
} from "../src/lib/index.js";

type Status = "idle" | "connecting" | "connected" | "disconnected";

function createLeakTrackedDriver() {
  let liveSockets = 0;
  let totalCreated = 0;
  let totalDisposed = 0;
  let activeStatusListeners = 0;
  let activeErrorListeners = 0;
  let activeEventListeners = 0;

  function makeConn() {
    let status: Status = "connecting";
    let disposed = false;
    liveSockets += 1;
    totalCreated += 1;

    const statusListeners = new Set<(s: Status) => void>();
    const errorListeners = new Set<(e: Error) => void>();
    const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();

    return {
      get connStatus() {
        return status;
      },
      setStatus(next: Status) {
        status = next;
        for (const cb of [...statusListeners]) cb(next);
      },
      onStatusChange(cb: (s: Status) => void) {
        statusListeners.add(cb);
        activeStatusListeners += 1;
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          statusListeners.delete(cb);
          activeStatusListeners -= 1;
        };
      },
      onError(cb: (e: Error) => void) {
        errorListeners.add(cb);
        activeErrorListeners += 1;
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          errorListeners.delete(cb);
          activeErrorListeners -= 1;
        };
      },
      on(event: string, cb: (...args: unknown[]) => void) {
        let bucket = eventListeners.get(event);
        if (!bucket) {
          bucket = new Set();
          eventListeners.set(event, bucket);
        }
        bucket.add(cb);
        activeEventListeners += 1;
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          bucket!.delete(cb);
          activeEventListeners -= 1;
        };
      },
      async dispose() {
        if (disposed) return;
        disposed = true;
        liveSockets -= 1;
        totalDisposed += 1;
      },
    };
  }

  const handleFor = () => ({
    connect: () => makeConn(),
  });

  return {
    client: {
      get: handleFor,
      getOrCreate: handleFor,
      getForId: handleFor,
    },
    makeConn,
    counts: () => ({
      liveSockets,
      totalCreated,
      totalDisposed,
      activeStatusListeners,
      activeErrorListeners,
      activeEventListeners,
    }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Suite 4 — 2,000-cycle deterministic soak & leak gate", () => {
  test("2,000 cycles across mount/unmount, onEvent, reconnect, useActor key switch, and createReactiveConnection leave exact 0 leaks", async () => {
    const CYCLES = 2_000;
    const driver = createLeakTrackedDriver();
    const inspector = createConnectionInspector();
    const rivet = createRivetKitWithClient(driver.client as never, {
      connectionInspector: inspector,
    });

    for (let i = 0; i < CYCLES; i++) {
      const mode = i % 4;

      if (mode === 0) {
        // createReactiveActor: mount + onEvent sub/unsub + reconnect + unmount + dispose
        const actor = rivet.createReactiveActor({
          name: "chat" as never,
          key: [`soak-reactive-${i}`],
        });
        const off = actor.onEvent("msg", () => {});
        const unmount = actor.mount();
        actor.reconnect();
        off();
        unmount();
        actor.dispose();
      } else if (mode === 1) {
        // createReactiveActor: shared key mount/unmount cycle (exercises grace + eviction)
        const actor = rivet.createReactiveActor({
          name: "chat" as never,
          key: [`soak-shared-${i >> 2}`],
        });
        const unmount = actor.mount();
        unmount();
        actor.dispose();
      } else if (mode === 2) {
        // useActor: reactive key switch + onEvent + full $effect.root teardown
        const destroy = $effect.root(() => {
          let roomId = $state(`room-a-${i}`);
          const actor = rivet.useActor(() => ({
            name: "chat" as never,
            key: [roomId],
          }));
          const off = actor.onEvent("tick", () => {});
          flushSync();
          roomId = `room-b-${i}`;
          flushSync();
          off();
        });
        destroy();
      } else {
        // createReactiveConnection: connect + onEvent + disconnect
        const rc = createReactiveConnection({
          connect: () => driver.makeConn() as never,
        });
        const off = rc.onEvent("ping", () => {});
        rc.connect();
        off();
        await rc.disconnect();
      }
    }

    // Drain all pending setTimeout(0) eviction grace timers.
    await vi.runAllTimersAsync();
    await rivet.dispose();

    const stats = driver.counts();
    expect(stats.totalCreated).toBeGreaterThanOrEqual(CYCLES);
    expect(stats.totalDisposed).toBe(stats.totalCreated);
    expect(stats.liveSockets).toBe(0);
    expect(stats.activeStatusListeners).toBe(0);
    expect(stats.activeErrorListeners).toBe(0);
    expect(stats.activeEventListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(inspector.snapshot()).toEqual([]);
    expect(inspector.connectedCount()).toBe(0);
  }, 15_000);
});
