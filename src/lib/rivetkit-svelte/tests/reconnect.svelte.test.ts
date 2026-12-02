/**
 * Compiled Svelte 5 tests for `reconnect()` (`F7`):
 * - Replaces half-open zombie connections directly via enabled-owner-bound `reconnect()`
 * - Rebinds `onEvent` listeners
 * - Preserves shared Owner B when Owner A calls `reconnect()` then `dispose()`
 * - Ignores `reconnect()` from a disabled owner
 * - Exposes `reconnect()` on both `createReactiveActor` and `useActor`
 */

import { flushSync } from "svelte";
import { describe, expect, test } from "vitest";
import { createRivetKitWithClient } from "../src/lib/rivetkit.svelte.js";
import { testWithEffect } from "../src/lib/testing/index.js";

interface ZombieConn {
  id: number;
  disposed: boolean;
  connStatus: "connected";
  onStatusChange: (cb: (status: string) => void) => () => void;
  onError: (cb: (err: Error) => void) => () => void;
  on: (event: string, handler: (...args: unknown[]) => void) => () => void;
  emit: (event: string, ...args: unknown[]) => void;
  dispose: () => Promise<void>;
}

function makeZombieClient(): { client: unknown; conns: ZombieConn[] } {
  const conns: ZombieConn[] = [];

  function makeConn(): ZombieConn {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const conn: ZombieConn = {
      id: conns.length,
      disposed: false,
      connStatus: "connected",
      onStatusChange: (cb) => {
        cb("connected");
        return () => {};
      },
      onError: () => () => {},
      on(event, handler) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(handler);
        return () => set!.delete(handler);
      },
      emit(event, ...args) {
        listeners.get(event)?.forEach((handler) => handler(...args));
      },
      async dispose() {
        this.disposed = true;
      },
    };
    conns.push(conn);
    return conn;
  }

  const handle = { connect: () => makeConn() };
  return {
    client: {
      get: () => handle,
      getOrCreate: () => handle,
      getForId: () => handle,
    },
    conns,
  };
}

describe("reconnect() — direct owner-bound socket replacement (F7)", () => {
  test("disposes the zombie connection and opens a brand-new socket synchronously", () => {
    const { client, conns } = makeZombieClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({
      name: "wsV2" as never,
      key: ["wsV2", "agent-1"],
    });
    actor.mount();

    expect(conns).toHaveLength(1);
    expect(conns[0]!.disposed).toBe(false);

    actor.reconnect();
    expect(conns[0]!.disposed).toBe(true);
    expect(conns).toHaveLength(2);
    expect(conns[1]!.disposed).toBe(false);
    actor.dispose();
  });

  test("control: WITHOUT reconnect() the zombie persists", () => {
    const { client, conns } = makeZombieClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({
      name: "wsV2" as never,
      key: ["wsV2", "agent-1"],
    });
    actor.mount();
    expect(conns).toHaveLength(1);
    expect(conns[0]!.disposed).toBe(false);
    actor.dispose();
  });

  test("rebinds onEvent listeners onto the fresh connection", () => {
    const { client, conns } = makeZombieClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({
      name: "wsV2" as never,
      key: ["wsV2", "agent-1"],
    });
    actor.mount();

    let calls = 0;
    actor.onEvent("ping", () => {
      calls += 1;
    });

    actor.reconnect();
    expect(conns).toHaveLength(2);

    conns[1]!.emit("ping");
    expect(calls).toBe(1);
    conns[0]!.emit("ping");
    expect(calls).toBe(1);
    actor.dispose();
  });

  test("is a no-op before mount or when owner is disabled", () => {
    const { client, conns } = makeZombieClient();
    const rivet = createRivetKitWithClient(client as never);
    const unmounted = rivet.createReactiveActor({
      name: "wsV2" as never,
      key: ["wsV2", "agent-unmounted"],
    });
    expect(() => unmounted.reconnect()).not.toThrow();
    expect(conns).toHaveLength(0);

    const disabled = rivet.createReactiveActor({
      name: "wsV2" as never,
      key: ["wsV2", "agent-disabled"],
      enabled: false,
    });
    disabled.mount();
    disabled.reconnect();
    expect(conns).toHaveLength(0);
    disabled.dispose();
  });

  test("F7 shared entry: Owner A calling reconnect() then dispose() NEVER leaves Owner B stuck disabled", () => {
    const { client, conns } = makeZombieClient();
    const rivet = createRivetKitWithClient(client as never);
    const ownerA = rivet.createReactiveActor({
      name: "wsV2" as never,
      key: ["wsV2", "shared-1"],
    });
    const ownerB = rivet.createReactiveActor({
      name: "wsV2" as never,
      key: ["wsV2", "shared-1"],
    });
    ownerA.mount();
    ownerB.mount();
    expect(conns).toHaveLength(1);

    ownerA.reconnect();
    ownerA.dispose();

    // Owner B MUST remain connected on the fresh replacement socket!
    expect(conns).toHaveLength(2);
    expect(conns[1]!.disposed).toBe(false);
    expect(ownerB.connStatus).toBe("connected");
    expect(ownerB.connection).toBe(conns[1]);
    ownerB.dispose();
  });

  test("keeps lifecycle-only enabled out of custom identity hashes", () => {
    const { client, conns } = makeZombieClient();
    const hashInputs: Array<Record<string, unknown>> = [];
    const rivet = createRivetKitWithClient(client as never, {
      hashFunction: (opts) => {
        hashInputs.push(opts as Record<string, unknown>);
        return JSON.stringify({ name: opts.name, key: opts.key });
      },
    });
    const actor = rivet.createReactiveActor({
      name: "wsV2" as never,
      key: ["wsV2", "agent-hash"],
      enabled: true,
    });
    actor.mount();
    actor.reconnect();

    expect(conns).toHaveLength(2);
    expect(hashInputs.length).toBeGreaterThanOrEqual(1);
    expect(hashInputs.every((opts) => !("enabled" in opts))).toBe(true);
    actor.dispose();
  });

  testWithEffect("useActor exposes reconnect() for live enabled owners", () => {
    const { client, conns } = makeZombieClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.useActor({
      name: "wsV2" as never,
      key: ["wsV2", "use-actor-reconnect"],
    });
    flushSync();
    expect(conns).toHaveLength(1);

    actor.reconnect();
    expect(conns).toHaveLength(2);
    expect(conns[0]!.disposed).toBe(true);
    expect(actor.connection).toBe(conns[1]);
  });
});
