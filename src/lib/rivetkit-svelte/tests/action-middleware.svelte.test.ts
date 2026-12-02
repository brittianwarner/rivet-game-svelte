/**
 * Compiled Svelte 5 tests for action middleware (`actionDefaults`), unified
 * `effectiveEnabled` / `retryMode` connection guards, `mergeActionDefaults`,
 * `F16` serialized error preservation, and `RivetKit.dispose()` (`ACTOR_DISPOSED`).
 * Runs against REAL `framework-base` + REAL Svelte 5 runes (no shims).
 */

import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createRivetKitWithClient, getActionError, parseActorError } from "../src/lib/index.js";
import { testWithEffect } from "../src/lib/testing/index.js";

type Status = "idle" | "connecting" | "connected" | "disconnected";

interface TestConn {
  id: number;
  disposed: boolean;
  connStatus: Status;
  connId: string;
  setStatus(next: Status): void;
  emitError(err: Error): void;
  failOpen(err?: Error): void;
  onStatusChange(cb: (s: Status) => void): () => void;
  onError(cb: (e: Error) => void): () => void;
  on(event: string, cb: (...args: unknown[]) => void): () => void;
  send: ReturnType<typeof vi.fn>;
  dispose(): Promise<void>;
  increment: ReturnType<typeof vi.fn>;
  failAction: ReturnType<typeof vi.fn>;
  failSerialized: ReturnType<typeof vi.fn>;
  slowAction: ReturnType<typeof vi.fn>;
  syncValue: ReturnType<typeof vi.fn>;
  syncThrow: ReturnType<typeof vi.fn>;
  action?: (opts: { name: string; args: unknown[]; signal?: AbortSignal }) => Promise<unknown>;
}

function actorError(group: string, code: string, message = `${group}.${code}`): Error {
  return Object.assign(new Error(message), { __type: "RivetError", group, code });
}

function makeClient(opts: { initialStatus?: Status; throwCreate?: boolean } = {}) {
  const conns: TestConn[] = [];
  let throwNext = Boolean(opts.throwCreate);

  function makeConn(): TestConn {
    let status: Status = opts.initialStatus ?? "connected";
    const statusListeners = new Set<(s: Status) => void>();
    const errorListeners = new Set<(e: Error) => void>();

    const conn: TestConn = {
      id: conns.length,
      disposed: false,
      connId: `conn-${conns.length}`,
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
      failOpen(err = actorError("user", "forbidden")) {
        conn.emitError(err);
        conn.setStatus("idle");
      },
      onStatusChange(cb) {
        statusListeners.add(cb);
        // Report initial connected state immediately when test starts connected.
        if (status === "connected") cb("connected");
        return () => statusListeners.delete(cb);
      },
      onError(cb) {
        errorListeners.add(cb);
        return () => errorListeners.delete(cb);
      },
      on: () => () => {},
      send: vi.fn(),
      async dispose() {
        conn.disposed = true;
      },
      increment: vi.fn(async (n: number) => n + 1),
      failAction: vi.fn(async () => {
        throw new Error("action failed");
      }),
      failSerialized: vi.fn(async () => {
        throw {
          __type: "RivetError",
          group: "user",
          code: "RATE_LIMITED",
          message: "slow down",
          metadata: { retry_after_ms: 5_000 },
          rayId: "ray-99",
          statusCode: 429,
        };
      }),
      slowAction: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            setTimeout(() => resolve("done"), 5_000);
          }),
      ),
      syncValue: vi.fn(() => 42),
      syncThrow: vi.fn(() => {
        throw new Error("sync action failed");
      }),
    };
    conns.push(conn);
    return conn;
  }

  const makeHandle = () => {
    if (throwNext) {
      throwNext = false;
      throw new Error("sync create boom");
    }
    return { connect: () => makeConn() };
  };

  return {
    conns,
    failNextCreate() {
      throwNext = true;
    },
    client: {
      get: vi.fn(makeHandle),
      getOrCreate: vi.fn(makeHandle),
      getForId: vi.fn(makeHandle),
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("action middleware (compiled Svelte 5 + real bridge)", () => {
  test("without actionDefaults, actions are plain pass-through with no tracking", async () => {
    const { client } = makeClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({ name: "chat" as never, key: ["r1"] });
    actor.mount();

    expect(actor.isMutating).toBe(false);
    expect(actor.pendingActions).toBe(0);
    await expect(actor.increment(5)).resolves.toBe(6);
    expect(actor.lastAction).toBeNull();
    actor.dispose();
  });

  test("tracks isMutating, pendingActions, lastAction, lastActionError, and resetActionState", async () => {
    const { client } = makeClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({
      name: "chat" as never,
      key: ["r2"],
      actionDefaults: {},
    });
    actor.mount();

    const p = actor.increment(5);
    expect(actor.isMutating).toBe(true);
    expect(actor.pendingActions).toBe(1);
    expect(actor.lastAction).toBe("increment");
    await expect(p).resolves.toBe(6);
    expect(actor.isMutating).toBe(false);
    expect(actor.pendingActions).toBe(0);

    await expect(actor.failAction()).resolves.toBeUndefined();
    expect(actor.lastActionError?.message).toBe("action failed");

    await expect(actor.syncThrow()).resolves.toBeUndefined();
    expect(actor.lastActionError?.message).toBe("sync action failed");

    await expect(actor.syncValue()).resolves.toBe(42);
    expect(actor.lastActionError).toBeNull();

    await actor.failAction();
    actor.resetActionState();
    expect(actor.lastActionError).toBeNull();
    expect(actor.lastAction).toBeNull();
    actor.dispose();
  });

  test("preserves structured RivetError fields when an action rejects with a plain serialized error (F16)", async () => {
    const { client } = makeClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({
      name: "chat" as never,
      key: ["r-ser"],
      actionDefaults: {},
    });
    actor.mount();

    await expect(actor.failSerialized()).resolves.toBeUndefined();
    expect(actor.lastActionError).toBeInstanceOf(Error);
    expect(parseActorError(actor.lastActionError)).toEqual({
      group: "user",
      code: "RATE_LIMITED",
      fullCode: "user.RATE_LIMITED",
      message: "slow down",
      metadata: { retry_after_ms: 5_000 },
      rayId: "ray-99",
      statusCode: 429,
      isActorError: true,
    });
    expect(getActionError(actor)).toEqual({
      message: "slow down",
      code: "RATE_LIMITED",
      group: "user",
      metadata: { retry_after_ms: 5_000 },
      isActorError: true,
    });
    actor.dispose();
  });

  test("mergeActionDefaults does NOT let explicit actor-level undefined overwrite client-level defaults", async () => {
    const { client } = makeClient();
    const rivet = createRivetKitWithClient(client as never, {
      actionDefaults: { throwOnError: true, timeout: 5_000 },
    });
    const actor = rivet.createReactiveActor({
      name: "chat" as never,
      key: ["r-merge"],
      actionDefaults: { throwOnError: undefined, timeout: undefined },
    });
    actor.mount();

    // Client-level throwOnError: true MUST still apply!
    await expect(actor.failAction()).rejects.toThrow("action failed");
    actor.dispose();
  });

  test("timeout, timeoutByAction, and disposal abort SDK action with receiver preserved", async () => {
    const { client, conns } = makeClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({
      name: "chat" as never,
      key: ["r-abort"],
      actionDefaults: {
        timeout: 60_000,
        timeoutByAction: { slowAction: 15 },
      },
    });
    actor.mount();
    const conn = conns[0]!;
    const signals: AbortSignal[] = [];
    conn.action = function (this: unknown, opts) {
      expect(this).toBe(conn);
      signals.push(opts.signal!);
      return new Promise((_, reject) =>
        opts.signal!.addEventListener(
          "abort",
          () => reject(new Error("SDK aborted")),
          { once: true },
        ),
      );
    };

    const read = actor.slowAction();
    await vi.advanceTimersByTimeAsync(20);
    await expect(read).resolves.toBeUndefined();
    expect(signals[0]!.aborted).toBe(true);
    expect(actor.lastActionError?.message).toContain("15ms");
    expect(actor.pendingActions).toBe(0);

    const mut = actor.increment(1);
    actor.dispose();
    await expect(mut).resolves.toBeUndefined();
    expect(signals[1]!.aborted).toBe(true);
    expect(actor.pendingActions).toBe(0);
  });

  test("unified action guards: ACTOR_DISABLED precedence, create_failed, backoff, stopped, and failOnPark settlement", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. Disabled handle fails immediately with ACTOR_DISABLED (never hangs!)
    const hDisabled = makeClient({ initialStatus: "connecting" });
    const rDisabled = createRivetKitWithClient(hDisabled.client as never);
    const disabledActor = rDisabled.createReactiveActor({
      name: "chat" as never,
      key: ["r-disabled"],
      enabled: false,
      actionDefaults: { guardConnection: true, timeout: 60_000 },
    });
    disabledActor.mount();
    await expect(disabledActor.increment(1)).resolves.toBeUndefined();
    expect((disabledActor.lastActionError as { code?: string })?.code).toBe(
      "ACTOR_DISABLED",
    );
    expect((disabledActor.lastActionError as { group?: unknown })?.group).toBeUndefined();
    disabledActor.dispose();

    // 2. Sync create throw -> retryMode: "stopped" (create_failed) -> ACTOR_CONNECT_FAILED
    const hCreate = makeClient({ throwCreate: true });
    const rCreate = createRivetKitWithClient(hCreate.client as never);
    const createFailActor = rCreate.createReactiveActor({
      name: "chat" as never,
      key: ["r-create-fail"],
      actionDefaults: { guardConnection: true },
    });
    createFailActor.mount();
    expect(createFailActor.retryMode).toBe("stopped");
    expect(createFailActor.parkReason).toBe("create_failed");
    await expect(createFailActor.increment(1)).resolves.toBeUndefined();
    expect((createFailActor.lastActionError as { code?: string })?.code).toBe(
      "ACTOR_CONNECT_FAILED",
    );
    expect(logged).toHaveBeenCalledTimes(1);
    createFailActor.dispose();

    // 3. Action waiting during connecting fails immediately when connection parks (backoff or stopped)
    const hPark = makeClient({ initialStatus: "connecting" });
    const rPark = createRivetKitWithClient(hPark.client as never, {
      onAccessDenied: "stop",
    });
    const parkActor = rPark.createReactiveActor({
      name: "chat" as never,
      key: ["r-park"],
      actionDefaults: { guardConnection: true, timeout: 60_000 },
    });
    parkActor.mount();
    const pending = parkActor.increment(1);
    expect(parkActor.pendingActions).toBe(1);

    const cause = actorError("auth", "forbidden", "no access");
    hPark.conns[0]!.failOpen(cause);
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toBeUndefined();
    expect(parkActor.retryMode).toBe("stopped");
    expect((parkActor.lastActionError as { code?: string; cause?: unknown })?.code).toBe(
      "ACTOR_CONNECT_FAILED",
    );
    expect((parkActor.lastActionError as { cause?: unknown })?.cause).toBe(cause);
    parkActor.dispose();
  });

  testWithEffect("ACTOR_DISABLED takes precedence over backoff/stopped when useActor disables a parked entry", async () => {
    const { client, conns } = makeClient({ initialStatus: "connecting" });
    let enabled = $state(true);
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.useActor(() => ({
      name: "chat" as never,
      key: ["r-disabled-prec"],
      enabled,
      actionDefaults: { guardConnection: true, timeout: 60_000 },
    }));
    flushSync();

    // Park the connection into backoff
    conns[0]!.failOpen(actorError("user", "temp"));
    expect(actor.retryMode).toBe("backoff");
    await actor.increment(1);
    expect((actor.lastActionError as { code?: string })?.code).toBe(
      "ACTOR_CONNECT_FAILED",
    );

    // Now disable while still in backoff -> ACTOR_DISABLED MUST win!
    enabled = false;
    flushSync();
    expect(actor.retryMode).toBe("backoff");
    await actor.increment(1);
    expect((actor.lastActionError as { code?: string })?.code).toBe(
      "ACTOR_DISABLED",
    );
  });

  test("raw connection members never dispatch as actions, and RivetKit.dispose fails actions with ACTOR_DISPOSED", async () => {
    const { client, conns } = makeClient();
    const rivet = createRivetKitWithClient(client as never, {
      actionDefaults: { guardConnection: false },
    });
    const actor = rivet.createReactiveActor({ name: "chat" as never, key: ["r-raw"] });
    actor.mount();

    const actionSpy = vi.fn(async () => "rpc");
    conns[0]!.action = actionSpy;

    actor.send("queue");
    expect(conns[0]!.send).toHaveBeenCalledWith("queue");
    expect(actor.connId).toBe("conn-0");
    expect(actor.toJSON).toBeUndefined();
    expect(() => JSON.stringify(actor)).not.toThrow();
    expect(actionSpy).not.toHaveBeenCalled();

    await actor.increment(1);
    expect(actionSpy).toHaveBeenCalledWith(
      expect.objectContaining({ name: "increment", args: [1] }),
    );

    await rivet.dispose();
    await expect(actor.increment(2)).resolves.toBeUndefined();
    expect((actor.lastActionError as { code?: string })?.code).toBe(
      "ACTOR_DISPOSED",
    );
  });

  test("F26: untimed actions reuse one per-owner lifecycle AbortSignal and abort on dispose/remount", async () => {
    const { client, conns } = makeClient();
    const rivet = createRivetKitWithClient(client as never);
    const actor = rivet.createReactiveActor({
      name: "chat" as never,
      key: ["r-no-abort"],
      actionDefaults: { guardConnection: false },
    });
    actor.mount();

    const receivedOpts: Array<{ name: string; args: unknown[]; signal?: AbortSignal }> = [];
    let resolveInFlight!: (v: string) => void;
    conns[0]!.action = (opts) => {
      receivedOpts.push(opts);
      if (opts.name === "slowAction") {
        return new Promise((resolve) => {
          resolveInFlight = resolve;
        });
      }
      return Promise.resolve("ok");
    };

    // Two untimed calls MUST reuse the exact same AbortSignal (0 per-call AbortController allocations).
    await expect(actor.increment(1)).resolves.toBe("ok");
    await expect(actor.increment(2)).resolves.toBe("ok");
    expect(receivedOpts[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(receivedOpts[0]!.signal).toBe(receivedOpts[1]!.signal);
    expect(receivedOpts[0]!.signal!.aborted).toBe(false);

    // Disposing mid-flight aborts the shared lifecycle signal AND cancels the caller promise immediately.
    const inFlight = actor.slowAction();
    expect(receivedOpts[2]!.signal).toBe(receivedOpts[0]!.signal);
    expect(actor.pendingActions).toBe(1);
    actor.dispose();
    await expect(inFlight).resolves.toBeUndefined();
    expect(receivedOpts[2]!.signal!.aborted).toBe(true);
    expect(actor.pendingActions).toBe(0);
    // Late resolution from the underlying socket is safely ignored.
    resolveInFlight("late");

    // Remounting creates a fresh non-aborted lifecycle AbortSignal for the new epoch.
    const unmount = actor.mount();
    const newConn = conns[conns.length - 1]!;
    newConn.action = (opts) => {
      receivedOpts.push(opts);
      return Promise.resolve("remounted");
    };
    await expect(actor.increment(3)).resolves.toBe("remounted");
    expect(receivedOpts[3]!.signal).toBeInstanceOf(AbortSignal);
    expect(receivedOpts[3]!.signal).not.toBe(receivedOpts[0]!.signal);
    expect(receivedOpts[3]!.signal!.aborted).toBe(false);
    unmount();
    actor.dispose();
  });
});
