/**
 * Compiled Svelte 5 tests for `createReactiveActor`, `preConnect`, `F3`
 * remount-after-eviction handle cleanup, `F8` `onEvent()` raw-mirror effect
 * stability, `F17` `actorId`/`getForId`, and `F20` `RivetKit.dispose()`.
 * Runs against REAL `framework-base` + REAL Svelte 5 runes.
 */

import { flushSync } from "svelte";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createRivetKitWithClient } from "../src/lib/rivetkit.svelte.js";
import { testWithEffect } from "../src/lib/testing/index.js";

type Status = "idle" | "connecting" | "connected" | "disconnected";

interface TestConn {
  id: number;
  disposed: boolean;
  connStatus: Status;
  onSubCalls: number;
  onUnsubCalls: number;
  setStatus(next: Status): void;
  emitError(err: Error): void;
  emit(event: string, ...args: unknown[]): void;
  ping(): string;
  admin: { ping(): string };
  onStatusChange(cb: (s: Status) => void): () => void;
  onError(cb: (e: Error) => void): () => void;
  on(event: string, cb: (...args: unknown[]) => void): () => void;
  dispose(): Promise<void>;
}

function makeClient(opts: { silentDispose?: boolean } = {}) {
  const conns: TestConn[] = [];

  function makeConn(): TestConn {
    const id = conns.length;
    let status: Status = "connecting";
    const statusListeners = new Set<(s: Status) => void>();
    const errorListeners = new Set<(e: Error) => void>();
    const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>();

    const conn: TestConn = {
      id,
      disposed: false,
      onSubCalls: 0,
      onUnsubCalls: 0,
      get connStatus() {
        return status;
      },
      setStatus(next) {
        status = next;
        for (const cb of [...statusListeners]) cb(next);
      },
      emitError(err) {
        for (const cb of [...errorListeners]) cb(err);
      },
      emit(event, ...args) {
        for (const cb of eventListeners.get(event) ?? []) cb(...args);
      },
      ping: () => `pong:${id}`,
      admin: { ping: () => `admin-pong:${id}` },
      onStatusChange(cb) {
        statusListeners.add(cb);
        return () => statusListeners.delete(cb);
      },
      onError(cb) {
        errorListeners.add(cb);
        return () => errorListeners.delete(cb);
      },
      on(event, cb) {
        conn.onSubCalls += 1;
        let set = eventListeners.get(event);
        if (!set) {
          set = new Set();
          eventListeners.set(event, set);
        }
        set.add(cb);
        let removed = false;
        return () => {
          if (removed) return;
          removed = true;
          conn.onUnsubCalls += 1;
          set!.delete(cb);
        };
      },
      dispose() {
        conn.disposed = true;
        if (opts.silentDispose) {
          return new Promise<void>(() => {});
        }
        return Promise.resolve();
      },
    };
    conns.push(conn);
    return conn;
  }

  const makeHandle = () => ({ connect: () => makeConn() });
  return {
    conns,
    client: {
      get: vi.fn(makeHandle),
      getOrCreate: vi.fn(makeHandle),
      getForId: vi.fn(makeHandle),
      dispose: vi.fn(async () => {}),
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createReactiveActor (real bridge + compiled Svelte 5)", () => {
  test("defers framework mount, keeps proxy methods stable across reconnects, and is non-thenable", async () => {
    const { client, conns } = makeClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({ name: "chat" as never, key: ["r1"] });

    expect(client.getOrCreate).not.toHaveBeenCalled();
    const ping = actor.ping;
    const adminPing = (actor as unknown as { admin: { ping: () => string } }).admin.ping;
    await expect(Promise.resolve(actor)).resolves.toBe(actor);

    actor.mount();
    expect(conns).toHaveLength(1);
    expect(ping()).toBe("pong:0");
    expect(adminPing()).toBe("admin-pong:0");

    actor.reconnect();
    expect(conns).toHaveLength(2);
    expect(actor.ping).toBe(ping);
    expect(ping()).toBe("pong:1");
    expect(adminPing()).toBe("admin-pong:1");

    actor.dispose();
    expect(actor.connection).toBeNull();
    expect(actor.connStatus).toBe("idle");
    await expect(ping()).rejects.toMatchObject({ code: "ACTOR_NOT_YET_CONNECTED" });
  });

  test("F3: remount-after-eviction on same handle re-acquires cleanly, preserves onEvent listeners, and never corrupts Owner B", async () => {
    vi.useFakeTimers();
    const { client, conns } = makeClient();
    const rivet = createRivetKitWithClient(client as never);

    const handleA = rivet.createReactiveActor({ name: "chat" as never, key: ["f3-room"] });
    const receivedA: string[] = [];
    handleA.onEvent("msg", (v: string) => receivedA.push(v));

    const unmountA1 = handleA.mount();
    expect(conns).toHaveLength(1);
    conns[0]!.emit("msg", "first");
    expect(receivedA).toEqual(["first"]);

    // Release WITHOUT calling dispose(), let grace evict entry 0!
    unmountA1();
    await vi.advanceTimersByTimeAsync(0);
    expect(conns[0]!.disposed).toBe(true);

    // Owner B mounts same key -> fresh entry 1
    const handleB = rivet.createReactiveActor({ name: "chat" as never, key: ["f3-room"] });
    const unmountB = handleB.mount();
    expect(conns).toHaveLength(2);
    conns[1]!.setStatus("connected");

    // Handle A remounts -> acquires live entry 1 (sharing with B), rebinds its preserved onEvent!
    const unmountA2 = handleA.mount();
    expect(conns).toHaveLength(2);
    conns[1]!.emit("msg", "second");
    expect(receivedA).toEqual(["first", "second"]);

    // Handle A releases again -> Owner B's live entry 1 stays untouched, Owner C shares entry 1!
    unmountA2();
    await vi.advanceTimersByTimeAsync(10);
    expect(conns[1]!.disposed).toBe(false);

    const handleC = rivet.createReactiveActor({ name: "chat" as never, key: ["f3-room"] });
    const unmountC = handleC.mount();
    expect(conns).toHaveLength(2);
    expect(handleC.connection).toBe(conns[1]);

    unmountC();
    unmountB();
    handleA.dispose();
    handleB.dispose();
    handleC.dispose();
  });

  testWithEffect("F8: createReactiveActor.onEvent() inside $effect runs effect once and tracks exact sub/unsub counts across reconnect", () => {
    const { client, conns } = makeClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({ name: "chat" as never, key: ["f8-room"] });
    actor.mount();

    let effectRuns = 0;
    const received: string[] = [];

    $effect(() => {
      effectRuns += 1;
      return actor.onEvent("ping", (val: string) => received.push(val));
    });

    flushSync();
    expect(effectRuns).toBe(1);
    expect(conns[0]!.onSubCalls).toBe(1);
    expect(conns[0]!.onUnsubCalls).toBe(0);

    conns[0]!.emit("ping", "c0");
    expect(received).toEqual(["c0"]);

    // Reconnect replaces connection: effect MUST NOT re-run; old conn unsubscribed once, new conn subscribed once!
    actor.reconnect();
    flushSync();
    expect(effectRuns).toBe(1);
    expect(conns[0]!.onUnsubCalls).toBe(1);
    expect(conns[1]!.onSubCalls).toBe(1);
    expect(conns[1]!.onUnsubCalls).toBe(0);

    conns[1]!.emit("ping", "c1");
    expect(received).toEqual(["c0", "c1"]);

    actor.dispose();
    expect(conns[1]!.onUnsubCalls).toBe(1);
  });

  test("F17: actorId routes through client.getForId", () => {
    const { client, conns } = makeClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({
      name: "game" as never,
      actorId: "actor-xyz",
    });
    actor.mount();
    expect(client.getForId).toHaveBeenCalledWith(
      "game",
      "actor-xyz",
      expect.objectContaining({ getParams: expect.any(Function) }),
    );
    expect(conns).toHaveLength(1);
    actor.dispose();
  });

  test("preConnect mounts eagerly with enabled: true and disposes idempotently", async () => {
    const { client, conns } = makeClient();
    const rivet = createRivetKitWithClient(client as never);
    const handle = rivet.preConnect({
      name: "chat" as never,
      key: ["pre-1"],
      enabled: false,
    });
    expect(conns).toHaveLength(1);
    await handle.dispose();
    await handle.dispose();
  });

  test("F20: RivetKit.dispose() settles pre-mount whenConnected waiters, memoizes promise, and bounds silent socket close", async () => {
    vi.useFakeTimers();
    const { client, conns } = makeClient({ silentDispose: true });
    const rivet = createRivetKitWithClient(client as never);

    // Pre-mount whenConnected registered BEFORE any mount/lease exists!
    const preMountActor = rivet.createReactiveActor({
      name: "chat" as never,
      key: ["pre-wait"],
    });
    const preMountWaiter = preMountActor.whenConnected(30_000);

    // Mounted actor with a silent socket whose dispose() never resolves
    const liveActor = rivet.createReactiveActor({
      name: "chat" as never,
      key: ["live-silent"],
    });
    liveActor.mount();
    expect(conns).toHaveLength(1);

    const d1 = rivet.dispose({ timeoutMs: 250 });
    const d2 = rivet.dispose({ timeoutMs: 250 });
    expect(d1).toBe(d2);

    // Pre-mount waiter settled immediately with false!
    await expect(preMountWaiter).resolves.toBe(false);
    expect(conns[0]!.disposed).toBe(true);

    // Bounded timeout resolves dispose even though silent socket never closed.
    await vi.advanceTimersByTimeAsync(250);
    await d1;

    // Post-dispose calls are inert with 0 timers.
    const afterWait = preMountActor.whenConnected(30_000);
    await expect(afterWait).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    preMountActor.mount();
    expect(conns).toHaveLength(1);
  });

  testWithEffect(
    "Astra #1: synchronous actor.dispose() inside first getParams() during mount() never publishes connecting state and leaves 0 live sockets",
    async () => {
      vi.useFakeTimers();
      const conns: TestConn[] = [];
      const client = {
        getOrCreate: vi.fn(
          (
            _name: string,
            _key: unknown,
            opts?: { getParams?: () => Promise<unknown> },
          ) => ({
            connect: () => {
              // Real SDK invokes getParams() synchronously during connect().
              void opts?.getParams?.()?.catch(() => {});
              const conn: TestConn = {
                id: conns.length,
                disposed: false,
                connStatus: "connecting",
                onSubCalls: 0,
                onUnsubCalls: 0,
                setStatus() {},
                emitError() {},
                emit() {},
                ping: () => "pong",
                admin: { ping: () => "admin" },
                onStatusChange: () => () => {},
                onError: () => () => {},
                on: () => () => {},
                dispose() {
                  conn.disposed = true;
                  return Promise.resolve();
                },
              };
              conns.push(conn);
              return conn;
            },
          }),
        ),
      };

      const rivet = createRivetKitWithClient(client as never);
      const observedStatuses: string[] = [];
      const actor = rivet.createReactiveActor({
        name: "chat" as never,
        key: ["astra-1-sync-dispose"],
        getParams: () => {
          actor.dispose();
          return Promise.resolve({ token: "t1" });
        },
      });

      $effect(() => {
        observedStatuses.push(actor.connStatus);
      });
      flushSync();
      expect(observedStatuses).toEqual(["idle"]);

      const release = actor.mount();
      flushSync();

      // Never published "connecting" and immediately released the lease.
      expect(actor.connStatus).toBe("idle");
      expect(actor.connection).toBeNull();
      expect(observedStatuses).toEqual(["idle"]);

      // Zero-owner grace eviction disposes the connection with 0 sockets left alive.
      await vi.advanceTimersByTimeAsync(0);
      expect(conns.filter((c) => !c.disposed)).toHaveLength(0);

      release();
      await rivet.dispose({ disposeClient: false });
    },
  );

  test("Sol #2: rivet.dispose() invoked synchronously from getParams() inside connect() awaits held dialedConn.dispose() and respects timeoutMs", async () => {
    vi.useFakeTimers();

    const makeDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const makeHoldingClient = (heldDispose: Promise<void>) => {
      const conns: Array<{ disposed: boolean; disposeCalls: number }> = [];
      const client = {
        getOrCreate: vi.fn(
          (
            _name: string,
            _key: unknown,
            opts?: { getParams?: () => Promise<unknown> },
          ) => ({
            connect: () => {
              // Invoke forwarded getParams synchronously inside connect(),
              // matching RivetKit ActorConn's initial dial path.
              void opts?.getParams?.()?.catch(() => {});
              const conn = {
                disposed: false,
                disposeCalls: 0,
                connStatus: "connecting" as Status,
                onStatusChange: () => () => {},
                onError: () => () => {},
                on: () => () => {},
                dispose() {
                  conn.disposed = true;
                  conn.disposeCalls += 1;
                  return heldDispose;
                },
              };
              conns.push(conn);
              return conn;
            },
          }),
        ),
        dispose: vi.fn(async () => {}),
      };
      return { client, conns };
    };

    // Part A: held dispose() settles before timeoutMs -> rivet.dispose() waits
    // until held dispose() resolves, then settles promptly.
    {
      const held = makeDeferred();
      const { client, conns } = makeHoldingClient(held.promise);
      const rivet = createRivetKitWithClient(client as never);

      let disposePromise: Promise<void> | null = null;
      let disposeSettled = false;

      const actor = rivet.createReactiveActor({
        name: "chat" as never,
        key: ["sol-2-held-settles"],
        getParams: () => {
          disposePromise = rivet.dispose({
            disposeClient: false,
            timeoutMs: 1_000,
          });
          void disposePromise.then(() => {
            disposeSettled = true;
          });
          return Promise.resolve({ token: "reentrant-dispose" });
        },
      });

      actor.mount();
      expect(disposePromise).not.toBeNull();
      expect(conns).toHaveLength(1);
      expect(conns[0]!.disposed).toBe(true);
      expect(conns[0]!.disposeCalls).toBe(1);
      expect(actor.connStatus).toBe("idle");
      expect(actor.connection).toBeNull();

      // Advance well short of timeoutMs: rivet.dispose() MUST stay pending!
      await vi.advanceTimersByTimeAsync(250);
      expect(disposeSettled).toBe(false);

      // Now release the held close promise -> rivet.dispose() MUST settle!
      held.resolve();
      await disposePromise;
      expect(disposeSettled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(client.dispose).not.toHaveBeenCalled();
    }

    // Part B: held dispose() NEVER settles -> rivet.dispose() stays pending
    // until timeoutMs elapses, then resolves cleanly at timeoutMs.
    {
      const neverSettling = new Promise<void>(() => {});
      const { client, conns } = makeHoldingClient(neverSettling);
      const rivet = createRivetKitWithClient(client as never);

      let disposePromise: Promise<void> | null = null;
      let disposeSettled = false;

      const actor = rivet.createReactiveActor({
        name: "chat" as never,
        key: ["sol-2-held-timeout"],
        getParams: () => {
          disposePromise = rivet.dispose({
            disposeClient: false,
            timeoutMs: 1_000,
          });
          void disposePromise.then(() => {
            disposeSettled = true;
          });
          return Promise.resolve({ token: "reentrant-dispose-timeout" });
        },
      });

      actor.mount();
      expect(disposePromise).not.toBeNull();
      expect(conns).toHaveLength(1);
      expect(conns[0]!.disposed).toBe(true);

      await vi.advanceTimersByTimeAsync(999);
      expect(disposeSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await disposePromise;
      expect(disposeSettled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(client.dispose).not.toHaveBeenCalled();
    }
  });
});
