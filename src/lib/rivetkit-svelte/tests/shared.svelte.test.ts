/**
 * Compiled Svelte 5 tests for shared helpers (`F1`, `F16`, `F20`):
 * - `createReactiveConnection` inside real Svelte 5 `$effect` (no infinite loop)
 * - Receiver-preserving `conn.on(...)` on custom `this`-bound sources
 * - `createSharedRivetKit` singleton reuse + concurrent-safe `.reset()`
 * - Locked `F16` error utility fixtures across generic-with-`.code`, live `ActorError`,
 *   serialized `RivetError`/`ActorError`, cross-realm `Error`, and legacy `2.2.1`
 */

import { flushSync } from "svelte";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AnyActorRegistry } from "../src/lib/index.js";
import { ActorError } from "rivetkit/client";
import {
  actorErrorCode,
  actorErrorMessage,
  createReactiveConnection,
  createSharedRivetKit,
  getActionError,
  isActorDestroyedError,
  isActorError,
  isAuthForbiddenError,
  isAuthTokenError,
  parseActorError,
  withActorParams,
} from "../src/lib/index.js";
import { createMockConnection } from "./helpers.js";
import { testWithEffect } from "../src/lib/testing/index.js";

class ReceiverBoundConn {
  #listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  connStatus = "connecting" as const;
  onStatusChange() {
    return () => {};
  }
  onError() {
    return () => {};
  }
  on(event: string, handler: (...args: unknown[]) => void) {
    // Accessing private field `#listeners` throws TypeError if `this` is unbound!
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
  }
  emit(event: string, payload: unknown) {
    for (const fn of this.#listeners.get(event) ?? []) fn(payload);
  }
  async dispose() {}
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createSharedRivetKit & withActorParams", () => {
  test("createSharedRivetKit reuses a single wrapper and supports concurrent-safe reset()", async () => {
    let clientSeq = 0;
    const getRivet = createSharedRivetKit<AnyActorRegistry>(() => {
      clientSeq += 1;
      return { id: `client-${clientSeq}` } as never;
    });

    const a = getRivet();
    const b = getRivet();
    expect(a).toBe(b);
    expect(clientSeq).toBe(1);

    const resetting = getRivet.reset();
    // Concurrent call during reset gets a brand-new wrapper immediately!
    const c = getRivet();
    expect(c).not.toBe(a);
    expect(clientSeq).toBe(2);
    await resetting;
  });

  test("withActorParams merges static and getter params", () => {
    let token = "first";
    const getOpts = withActorParams<AnyActorRegistry, never>(
      {
        name: "chat" as never,
        key: ["room-1"],
        params: { organizationId: "org-1" },
      },
      () => ({ token }),
    );

    expect(getOpts()).toEqual({
      name: "chat",
      key: ["room-1"],
      params: { organizationId: "org-1", token: "first" },
    });

    token = "second";
    expect(getOpts().params).toEqual({
      organizationId: "org-1",
      token: "second",
    });
  });

  test("withActorParams omits params when both inputs are undefined", () => {
    const getOpts = withActorParams<AnyActorRegistry, never>(
      { name: "chat" as never, key: ["room-1"] },
      () => undefined,
    );
    expect(getOpts()).toEqual({ name: "chat", key: ["room-1"] });
  });
});

describe("createReactiveConnection (F1 compiled Svelte 5)", () => {
  testWithEffect("does NOT loop when connect() and disconnect() run inside an $effect", () => {
    const mock = createMockConnection();
    const connectSpy = vi.fn(() => mock.connection);
    const reactive = createReactiveConnection({ connect: connectSpy });

    let effectRuns = 0;
    let cleanups = 0;

    $effect(() => {
      effectRuns += 1;
      reactive.connect();
      return () => {
        cleanups += 1;
        void reactive.disconnect();
      };
    });

    flushSync();
    expect(effectRuns).toBe(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);

    // Status transitions must NOT re-trigger the connect/disconnect effect!
    mock.setStatus("connecting");
    flushSync();
    mock.setStatus("connected");
    flushSync();
    mock.emitError("transient");
    flushSync();
    expect(effectRuns).toBe(1);
    expect(cleanups).toBe(0);
    expect(reactive.isConnected).toBe(true);
  });

  test("preserves `this` receiver when calling conn.on(...) on custom ReactiveConnectionSource", () => {
    const received: unknown[] = [];

    const customConn = new ReceiverBoundConn();
    const reactive = createReactiveConnection({
      connect: () => customConn as never,
    });

    // Register BEFORE connect (exercises bindConnection) AND AFTER connect (exercises onEvent)
    reactive.onEvent("before", (val) => received.push(["before", val]));
    reactive.connect();
    reactive.onEvent("after", (val) => received.push(["after", val]));

    customConn.emit("before", 1);
    customConn.emit("after", 2);
    expect(received).toEqual([
      ["before", 1],
      ["after", 2],
    ]);
  });

  test("reflects status, errors, events, whenConnected, and reusable disconnect/dispose", async () => {
    const first = createMockConnection();
    const second = createMockConnection();
    let finishDispose: (() => void) | undefined;
    first.connection.dispose = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishDispose = resolve;
        }),
    );
    const connect = vi
      .fn()
      .mockReturnValueOnce(first.connection)
      .mockReturnValueOnce(second.connection);
    const reactive = createReactiveConnection({ connect });

    const handler = vi.fn();
    reactive.onEvent("message", handler);
    const readyBeforeConnect = reactive.whenConnected(5_000);
    reactive.connect();
    first.setStatus("connected");
    await expect(readyBeforeConnect).resolves.toBe(true);

    const disposing = reactive.dispose();
    expect(reactive.dispose()).toBe(disposing);
    expect(reactive.connection).toBeNull();
    expect(reactive.connStatus).toBe("disconnected");

    finishDispose!();
    await disposing;

    reactive.connect();
    second.emit("message", "after-dispose");
    expect(handler).toHaveBeenCalledWith("after-dispose");
  });

  test("whenConnected resolves false on timeout and on disconnect", async () => {
    vi.useFakeTimers();
    const mock = createMockConnection();
    const reactive = createReactiveConnection({
      connect: () => mock.connection,
    });
    reactive.connect();

    const p1 = reactive.whenConnected(100);
    vi.advanceTimersByTime(150);
    await expect(p1).resolves.toBe(false);

    const p2 = reactive.whenConnected(30_000);
    await reactive.disconnect();
    await expect(p2).resolves.toBe(false);
  });
});

describe("F16 error utilities — locked fixtures", () => {
  test("generic Error with arbitrary .code is NOT an ActorError and actorErrorCode returns undefined", () => {
    const genericWithCode = Object.assign(new Error("connection reset"), {
      code: "ECONNRESET",
    });
    expect(isActorError(genericWithCode)).toBe(false);
    expect(actorErrorCode(genericWithCode)).toBeUndefined();
    expect(actorErrorMessage(genericWithCode)).toBe("connection reset");
    expect(parseActorError(genericWithCode)).toEqual({
      group: undefined,
      code: undefined,
      fullCode: undefined,
      message: "connection reset",
      metadata: undefined,
      rayId: undefined,
      statusCode: undefined,
      isActorError: false,
    });
    expect(getActionError({ lastActionError: genericWithCode })).toEqual({
      message: "connection reset",
      code: undefined,
      isActorError: false,
    });
  });

  test("live Rivet ActorError shape", () => {
    // RivetKit 2.2.x ActorError constructor takes (group, code, message, metadata?).
    const err = Object.assign(
      new ActorError("user", "RATE_LIMITED", "slow down", {
        retry_after_ms: 5_000,
      }),
      {
        rayId: "ray-123",
        statusCode: 429,
      },
    );
    expect(isActorError(err)).toBe(true);
    expect(actorErrorCode(err)).toBe("RATE_LIMITED");
    expect(parseActorError(err)).toEqual({
      group: "user",
      code: "RATE_LIMITED",
      fullCode: "user.RATE_LIMITED",
      message: "slow down",
      metadata: { retry_after_ms: 5_000 },
      rayId: "ray-123",
      statusCode: 429,
      isActorError: true,
    });
    expect(getActionError({ lastActionError: err })).toEqual({
      message: "slow down",
      code: "RATE_LIMITED",
      group: "user",
      metadata: { retry_after_ms: 5_000 },
      isActorError: true,
    });
  });

  test("plain serialized RivetError and legacy ActorError objects (non-Error prototype)", () => {
    for (const __type of ["RivetError", "ActorError"] as const) {
      const serialized = {
        __type,
        group: "auth",
        code: "forbidden",
        message: "not allowed",
        metadata: { scope: "workspace" },
        rayId: "ray-ser",
        statusCode: 403,
      };
      expect(serialized instanceof Error).toBe(false);
      expect(isActorError(serialized)).toBe(true);
      expect(isAuthForbiddenError(serialized)).toBe(true);
      expect(parseActorError(serialized)).toEqual({
        group: "auth",
        code: "forbidden",
        fullCode: "auth.forbidden",
        message: "not allowed",
        metadata: { scope: "workspace" },
        rayId: "ray-ser",
        statusCode: 403,
        isActorError: true,
      });
      expect(getActionError({ lastActionError: serialized })).toEqual({
        message: "not allowed",
        code: "forbidden",
        group: "auth",
        metadata: { scope: "workspace" },
        isActorError: true,
      });
    }
  });

  test("cross-realm Error-like shape and legacy rivetkit@2.2.1 (without ActorError.isActorError)", () => {
    // Cross-realm shape (different prototype, no __type)
    const crossRealm = Object.assign(Object.create(null), {
      group: "actor",
      code: "destroyed",
      message: "Actor destroyed",
      metadata: { actorId: "a1" },
    });
    expect(isActorError(crossRealm)).toBe(true);
    expect(isActorDestroyedError(crossRealm)).toBe(true);
    expect(parseActorError(crossRealm)?.fullCode).toBe("actor.destroyed");

    // Simulate rivetkit@2.2.1 where ActorError.isActorError is absent
    const originalGuard = (
      ActorError as unknown as { isActorError?: unknown }
    ).isActorError;
    try {
      (ActorError as unknown as { isActorError?: unknown }).isActorError =
        undefined;
      const v221Error = Object.assign(new Error("token expired"), {
        group: "auth",
        code: "token_expired",
      });
      expect(isActorError(v221Error)).toBe(true);
      expect(isAuthTokenError(v221Error)).toBe(true);
      expect(actorErrorCode(v221Error)).toBe("token_expired");
      expect(parseActorError(v221Error)?.fullCode).toBe("auth.token_expired");
    } finally {
      (ActorError as unknown as { isActorError?: unknown }).isActorError =
        originalGuard;
    }
  });

  test("predicates discriminate auth.forbidden, actor.destroyed, and auth token errors accurately", () => {
    expect(isAuthForbiddenError(new ActorError("auth", "forbidden", "no"))).toBe(true);
    expect(isAuthForbiddenError(new ActorError("user", "forbidden", "no"))).toBe(false);
    expect(isActorDestroyedError(new ActorError("actor", "destroyed", "gone"))).toBe(true);
    expect(isAuthTokenError(new ActorError("auth", "invalid_token", "bad"))).toBe(true);
    expect(isAuthTokenError(new ActorError("auth", "token_expired", "old"))).toBe(true);
    expect(isAuthTokenError(new ActorError("auth", "forbidden", "no"))).toBe(false);
    expect(parseActorError(null)).toBeNull();
    expect(parseActorError(undefined)).toBeNull();
    expect(getActionError({ lastActionError: null })).toBeNull();
  });
});

describe("createReactiveConnection memoized isConnected (F19)", () => {
  testWithEffect(
    "runs downstream $effect reading isConnected exactly 3 times across 9 status transitions (down from 10 baseline)",
    async () => {
      const mock = createMockConnection();
      const reactive = createReactiveConnection({
        connect: () => mock.connection as never,
      });

      let isConnectedRuns = 0;
      let connStatusRuns = 0;
      const observedConnected: boolean[] = [];

      $effect(() => {
        observedConnected.push(reactive.isConnected);
        isConnectedRuns += 1;
      });
      $effect(() => {
        void reactive.connStatus;
        connStatusRuns += 1;
      });
      flushSync();

      expect(isConnectedRuns).toBe(1);
      expect(connStatusRuns).toBe(1);

      reactive.connect();
      flushSync();
      // Drive 9 distinct status transitions (1 false->true->false cycle).
      const transitions = [
        "connecting",
        "disconnected",
        "connecting",
        "connected",
        "disconnected",
        "connecting",
        "disconnected",
        "connecting",
        "disconnected",
      ] as const;
      for (const next of transitions) {
        mock.setStatus(next);
        flushSync();
      }

      expect(connStatusRuns).toBe(10);
      expect(isConnectedRuns).toBe(3);
      expect(observedConnected).toEqual([false, true, false]);

      await reactive.disconnect();
    },
  );
});
