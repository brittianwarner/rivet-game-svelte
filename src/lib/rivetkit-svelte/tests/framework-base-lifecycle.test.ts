/**
 * Authoritative bridge retry/park reducer, stability dwell heuristic,
 * flap breaker, Track A hook integration, owner lifecycle transitions,
 * and F3 cache-boundary regression suite (`F2`, `F3`, `F7`, `F10`, `F23`).
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createRivetKit,
  FLAP_GUARD_THRESHOLD,
  MAX_TIMEOUT_CHUNK_MS,
  monotonicNow,
  PARKED_RECREATE_BASE_MS,
  PARKED_RESET_STABILITY_MS,
  type AccessDeniedPolicy,
  type CreateRivetKitOptions,
} from "../src/lib/internal/framework-base.js";

type Status = "idle" | "connecting" | "connected" | "disconnected";
const HOOKS_SYMBOL = Symbol.for("@rivetkit/svelte.connHooks");

interface FakeConn {
  id: number;
  disposed: boolean;
  readonly connStatus: Status;
  statusListenerCount(): number;
  errorListenerCount(): number;
  hookListenerCount(): number;
  onStatusChange(cb: (status: Status) => void): () => void;
  onError(cb: (error: Error) => void): () => void;
  dispose(): Promise<void>;
  setStatus(next: Status): void;
  emitError(error: Error): void;
  failOpen(error?: Error): void;
  authClose(code?: "invalid_token" | "token_expired"): void;
  /** Simulate Track A symbol hook notifications (when enabled on this conn). */
  fireOpenAttempt(): void;
  publishRetryDeadline(deadlineMs: number | null): void;
}

function actorError(
  group: string,
  code: string,
  metadata?: Record<string, unknown>,
): Error {
  return Object.assign(new Error(`${group}.${code}`), {
    __type: "RivetError",
    group,
    code,
    metadata,
  });
}

function makeClient(opts: { withHooks?: boolean; immediateConnect?: boolean } = {}) {
  const conns: FakeConn[] = [];
  const getParamsSeen: Array<(() => Promise<unknown>) | undefined> = [];
  let throwNextCreate = false;

  function makeConn(): FakeConn {
    let status: Status = opts.immediateConnect ? "connected" : "connecting";
    let retryAfterUntilMs: number | null = null;
    const statusListeners = new Set<(status: Status) => void>();
    const errorListeners = new Set<(error: Error) => void>();
    const openAttemptListeners = new Set<() => void>();
    const deadlineListeners = new Set<(deadlineMs: number | null) => void>();

    const conn: FakeConn = {
      id: conns.length,
      disposed: false,
      get connStatus() {
        return status;
      },
      statusListenerCount: () => statusListeners.size,
      errorListenerCount: () => errorListeners.size,
      hookListenerCount: () =>
        openAttemptListeners.size + deadlineListeners.size,
      onStatusChange(cb) {
        statusListeners.add(cb);
        if (opts.immediateConnect) cb("connected");
        return () => statusListeners.delete(cb);
      },
      onError(cb) {
        errorListeners.add(cb);
        return () => errorListeners.delete(cb);
      },
      async dispose() {
        if (conn.disposed) return;
        conn.disposed = true;
        conn.setStatus("idle");
      },
      setStatus(next) {
        if (status === next) return;
        status = next;
        for (const cb of [...statusListeners]) cb(next);
      },
      emitError(error) {
        for (const cb of [...errorListeners]) cb(error);
      },
      failOpen(error = actorError("user", "forbidden")) {
        conn.emitError(error);
        conn.setStatus("idle");
      },
      authClose(code = "invalid_token") {
        conn.setStatus("disconnected");
        conn.emitError(actorError("auth", code));
      },
      fireOpenAttempt() {
        for (const cb of [...openAttemptListeners]) cb();
      },
      publishRetryDeadline(deadlineMs: number | null) {
        retryAfterUntilMs = deadlineMs;
        for (const cb of [...deadlineListeners]) cb(deadlineMs);
      },
    };

    if (opts.withHooks) {
      Object.defineProperty(conn, HOOKS_SYMBOL, {
        value: Object.freeze({
          onOpenAttempt(cb: () => void) {
            openAttemptListeners.add(cb);
            return () => openAttemptListeners.delete(cb);
          },
          onRetryDeadlineChange(cb: (deadlineMs: number | null) => void) {
            deadlineListeners.add(cb);
            return () => deadlineListeners.delete(cb);
          },
          getRetryAfterUntilMs() {
            return retryAfterUntilMs;
          },
        }),
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }

    conns.push(conn);
    return conn;
  }

  const handleFor = (callOpts: { getParams?: () => Promise<unknown> }) => {
    getParamsSeen.push(callOpts.getParams);
    if (throwNextCreate) {
      throwNextCreate = false;
      throw new Error("synchronous create failure");
    }
    return { connect: () => makeConn() };
  };
  const client = {
    get: vi.fn((_name: string, _key: unknown, o: never) => handleFor(o)),
    getOrCreate: vi.fn((_name: string, _key: unknown, o: never) => handleFor(o)),
    getForId: vi.fn((_name: string, _id: string, o: never) => handleFor(o)),
  };
  const failNextCreate = (): void => {
    throwNextCreate = true;
  };
  return { client, conns, getParamsSeen, failNextCreate };
}

function live(conns: FakeConn[]): FakeConn[] {
  return conns.filter((conn) => !conn.disposed);
}

function mountActor(
  actorOpts: Record<string, unknown> = {},
  frameworkOpts: CreateRivetKitOptions<never> = {},
  clientOpts: { withHooks?: boolean } = {},
) {
  const harness = makeClient(clientOpts);
  const framework = createRivetKit(harness.client as never, frameworkOpts);
  const actor = framework.getOrCreateActor({
    name: "document" as never,
    key: ["document", "doc-1"],
    ...actorOpts,
  });
  const lease = actor.mount();
  return { ...harness, framework, actor, lease };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("R1 backoff, 15s stability dwell, and auth.forbidden policy", () => {
  test("backs off before re-creating and disposes the parked connection immediately", async () => {
    const { conns, actor, lease } = mountActor();
    expect(conns).toHaveLength(1);

    conns[0]!.failOpen();
    // Park disposes the old socket immediately and moves entry to idle + backoff.
    expect(conns[0]!.disposed).toBe(true);
    expect(conns[0]!.statusListenerCount()).toBe(0);
    expect(conns[0]!.errorListenerCount()).toBe(0);
    expect(actor.state.state.connStatus).toBe("idle");
    expect(actor.state.state.retryMode).toBe("backoff");
    expect(actor.state.state.parkReason).toBe("open_failed");
    expect(actor.state.state.attemptError?.message).toBe("user.forbidden");

    await vi.advanceTimersByTimeAsync(200);
    expect(conns).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(50);
    expect(conns).toHaveLength(2);
    expect(live(conns)).toHaveLength(1);
    expect(actor.state.state.connection).toBe(conns[1]);
    expect(actor.state.state.connStatus).toBe("connecting");
    expect(actor.state.state.retryMode).toBe("active");
    expect(actor.state.state.parkReason).toBeNull();
    expect(actor.state.state.attemptError).toBeNull();
    lease.unmount();
  });

  test("5 ms and 8.5 s auth.forbidden refusals both escalate monotonically to 30 s cap", async () => {
    for (const dwellMs of [5, 8_500]) {
      const { conns, actor, lease } = mountActor();
      const expectedDelays = [
        250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
      ];

      for (let i = 0; i < expectedDelays.length; i++) {
        const current = conns[conns.length - 1]!;
        current.setStatus("connected");
        await vi.advanceTimersByTimeAsync(dwellMs);
        current.setStatus("disconnected");
        current.emitError(actorError("auth", "forbidden"));
        current.setStatus("idle");

        expect(actor.state.state.retryMode).toBe("backoff");
        expect(actor.state.state.parkReason).toBe("subscription_forbidden");

        const before = conns.length;
        await vi.advanceTimersByTimeAsync(expectedDelays[i]! - 1);
        expect(conns.length).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(conns.length).toBe(before + 1);
      }

      expect(live(conns)).toHaveLength(1);
      lease.unmount();
    }
  });

  test("dwell boundary: 14_999 ms keeps growing while 15_000 ms resets backoff and flap counters", async () => {
    const { conns, lease } = mountActor();
    expect(PARKED_RESET_STABILITY_MS).toBe(15_000);

    // First failure -> 250 ms
    conns[0]!.failOpen();
    await vi.advanceTimersByTimeAsync(PARKED_RECREATE_BASE_MS);
    expect(conns).toHaveLength(2);

    // Connect for 14_999 ms (< 15_000 ms) -> does NOT reset; next backoff is 500 ms!
    conns[1]!.setStatus("connected");
    await vi.advanceTimersByTimeAsync(PARKED_RESET_STABILITY_MS - 1);
    conns[1]!.setStatus("disconnected");
    conns[1]!.failOpen();

    await vi.advanceTimersByTimeAsync(499);
    expect(conns).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(conns).toHaveLength(3);

    // Connect for full 15_000 ms -> stabilityTimer fires and resets counters!
    conns[2]!.setStatus("connected");
    await vi.advanceTimersByTimeAsync(PARKED_RESET_STABILITY_MS);
    conns[2]!.setStatus("disconnected");
    conns[2]!.failOpen();

    // Backoff reset back to 250 ms!
    await vi.advanceTimersByTimeAsync(249);
    expect(conns).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(conns).toHaveLength(4);

    lease.unmount();
  });

  test("FLAP_GUARD_THRESHOLD = 0 disables flap counting only while stability reset still runs", async () => {
    const { conns, actor, lease } = mountActor({}, { flapGuardThreshold: 0 });

    // Cause 2 open failures so parkedAttempts = 2 (next delay would be 1000 ms).
    conns[0]!.failOpen();
    await vi.advanceTimersByTimeAsync(250);
    conns[1]!.failOpen();
    await vi.advanceTimersByTimeAsync(500);
    expect(conns).toHaveLength(3);

    // 5 rapid short-lived disconnects (< 15 s) must NOT trip the flap breaker.
    for (let i = 0; i < 5; i++) {
      conns[2]!.setStatus("connected");
      await vi.advanceTimersByTimeAsync(100);
      conns[2]!.setStatus("disconnected");
      conns[2]!.setStatus("connecting");
      expect(actor.state.state.retryMode).toBe("active");
      expect(conns).toHaveLength(3);
    }

    // Staying connected for 15_000 ms STILL resets parkedAttempts to 0!
    conns[2]!.setStatus("connected");
    await vi.advanceTimersByTimeAsync(PARKED_RESET_STABILITY_MS);
    conns[2]!.setStatus("disconnected");
    conns[2]!.failOpen();

    await vi.advanceTimersByTimeAsync(250);
    expect(conns).toHaveLength(4);
    lease.unmount();
  });

  test("onAccessDenied defaults to 'backoff' and supports explicit 'stop'", async () => {
    const def = mountActor();
    def.conns[0]!.setStatus("connected");
    def.conns[0]!.setStatus("disconnected");
    def.conns[0]!.emitError(actorError("auth", "forbidden"));
    def.conns[0]!.setStatus("idle");
    expect(def.actor.state.state.retryMode).toBe("backoff");
    expect(def.actor.state.state.parkReason).toBe("subscription_forbidden");
    await vi.advanceTimersByTimeAsync(250);
    expect(def.conns).toHaveLength(2);
    def.lease.unmount();

    const stopped = mountActor({}, { onAccessDenied: "stop" as AccessDeniedPolicy });
    stopped.conns[0]!.setStatus("connected");
    stopped.conns[0]!.setStatus("disconnected");
    stopped.conns[0]!.emitError(actorError("auth", "forbidden"));
    stopped.conns[0]!.setStatus("idle");
    expect(stopped.actor.state.state.retryMode).toBe("stopped");
    expect(stopped.actor.state.state.parkReason).toBe("subscription_forbidden");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped.conns).toHaveLength(1);
    // Explicit reconnect revives it.
    stopped.lease.reconnect();
    expect(stopped.conns).toHaveLength(2);
    expect(stopped.actor.state.state.retryMode).toBe("active");
    stopped.lease.unmount();
  });

  test("actor.destroyed parks terminally at stopped with 0 revives until explicit reconnect", async () => {
    const { conns, actor, lease } = mountActor();
    conns[0]!.setStatus("connected");
    conns[0]!.setStatus("disconnected");
    conns[0]!.emitError(actorError("actor", "destroyed"));
    // Even if 3.0.6 tries to start native reconnect (`connecting`), bridge stops it synchronously!
    conns[0]!.setStatus("connecting");

    expect(actor.state.state.retryMode).toBe("stopped");
    expect(actor.state.state.parkReason).toBe("destroyed");
    expect(conns[0]!.disposed).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(conns).toHaveLength(1);

    // Same-tick remount during grace keeps stopped.
    lease.unmount();
    const remount = actor.mount();
    expect(actor.state.state.retryMode).toBe("stopped");
    expect(conns).toHaveLength(1);

    // Explicit reconnect revives.
    remount.reconnect();
    expect(conns).toHaveLength(2);
    expect(actor.state.state.retryMode).toBe("active");
    remount.unmount();
  });
});

describe("Track A hooks, diagnostic error isolation, and flap precedence", () => {
  test("guard.actor_runner_failed#retry_after_ms=120000 with delayed scheduling lookup preserves exact parse-time deadline", async () => {
    const { conns, actor, lease } = mountActor({}, {}, { withHooks: true });

    // Close reason parsed at t=0 -> Track A publishes deadline immediately BEFORE async lookup!
    const t0 = monotonicNow();
    conns[0]!.publishRetryDeadline(t0 + 120_000);
    conns[0]!.setStatus("disconnected");
    expect(actor.state.state.retryAfterUntilMs).toBe(t0 + 120_000);

    // Simulated 5_000 ms delayed checkForSchedulingError lookup!
    await vi.advanceTimersByTimeAsync(5_000);
    conns[0]!.emitError(
      actorError("guard", "actor_runner_failed", { retry_after_ms: 120_000 }),
    );
    conns[0]!.setStatus("idle");

    // Deadline MUST remain t0 + 120_000 (NOT extended to t0 + 125_000!).
    expect(actor.state.state.retryAfterUntilMs).toBe(t0 + 120_000);
    await vi.advanceTimersByTimeAsync(114_999);
    expect(conns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(conns).toHaveLength(2);
    lease.unmount();
  });

  test("onOpenAttempt resets attemptError/classifiedClose/pendingFlapClose while retaining earliestRetryAtMs", async () => {
    const { conns, actor, lease } = mountActor({}, {}, { withHooks: true });
    const deadline = monotonicNow() + 60_000;
    conns[0]!.publishRetryDeadline(deadline);
    conns[0]!.setStatus("disconnected");
    conns[0]!.emitError(actorError("auth", "token_expired"));
    expect(actor.state.state.attemptError?.message).toBe("auth.token_expired");
    expect(actor.state.state.retryAfterUntilMs).toBe(deadline);

    // Socket 2 starts opening while connStatus remains "disconnected":
    conns[0]!.fireOpenAttempt();
    expect(actor.state.state.attemptError).toBeNull();
    expect(actor.state.state.retryAfterUntilMs).toBe(deadline);

    // Socket 2 fails with a different error -> reduced cleanly as open_failed (not stale auth_token!).
    const secondErr = actorError("guard", "service_unavailable");
    conns[0]!.emitError(secondErr);
    conns[0]!.setStatus("idle");
    expect(actor.state.state.parkReason).toBe("open_failed");
    expect(actor.state.state.attemptError).toBe(secondErr);
    expect(actor.state.state.retryAfterUntilMs).toBe(deadline);
    lease.unmount();
  });

  test("standalone connected error with large retry_after_ms does NOT poison subsequent threshold 1006 flap", async () => {
    const onConnErr = vi.fn();
    const { conns, actor, lease } = mountActor(
      { onConnectionError: onConnErr },
      {},
      { withHooks: false },
    );

    for (let i = 0; i < FLAP_GUARD_THRESHOLD - 1; i++) {
      conns[0]!.setStatus("connected");
      await vi.advanceTimersByTimeAsync(50);
      conns[0]!.setStatus("disconnected");
      conns[0]!.setStatus("connecting");
    }

    // 3rd short connection emits a standalone connected error carrying huge retry_after_ms and destroyed-like payload.
    conns[0]!.setStatus("connected");
    const standalone = actorError("actor", "destroyed", {
      retry_after_ms: 999_999,
    });
    conns[0]!.emitError(standalone);
    // Diagnostic `error` updated, but `attemptError`, `retryAfterUntilMs`, and `onConnectionError` are untouched!
    expect(actor.state.state.error).toBe(standalone);
    expect(actor.state.state.attemptError).toBeNull();
    expect(actor.state.state.retryAfterUntilMs).toBeNull();
    expect(onConnErr).not.toHaveBeenCalled();

    // Now a plain 1006 disconnect trips the 3rd flap!
    await vi.advanceTimersByTimeAsync(50);
    conns[0]!.setStatus("disconnected");
    conns[0]!.setStatus("connecting");

    expect(actor.state.state.retryMode).toBe("backoff");
    expect(actor.state.state.parkReason).toBe("flapping");
    expect((actor.state.state.attemptError as { code?: string })?.code).toBe(
      "ACTOR_FLAPPING",
    );
    expect(actor.state.state.retryAfterUntilMs).toBeNull();

    // Normal 250 ms backoff (NOT 999_999 ms!).
    await vi.advanceTimersByTimeAsync(250);
    expect(conns).toHaveLength(2);
    lease.unmount();
  });

  test("throwing onConnectionError observer is isolated and never interrupts reducer", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const onConnErr = vi.fn(() => {
      throw new Error("observer boom");
    });
    const { conns, actor, lease } = mountActor({ onConnectionError: onConnErr });
    conns[0]!.setStatus("connected");
    conns[0]!.setStatus("disconnected");
    conns[0]!.emitError(actorError("actor", "destroyed"));
    conns[0]!.setStatus("idle");

    expect(onConnErr).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalled();
    expect(actor.state.state.retryMode).toBe("stopped");
    expect(actor.state.state.parkReason).toBe("destroyed");
    lease.unmount();
  });

  test("3rd flap delayed token refresh: success passes through native recovery; failure parks with auth_token", async () => {
    // Case A: delayed token refresh SUCCEEDS -> auth_token + connecting pass-through!
    const ok = mountActor();
    for (let i = 0; i < FLAP_GUARD_THRESHOLD - 1; i++) {
      ok.conns[0]!.setStatus("connected");
      await vi.advanceTimersByTimeAsync(50);
      ok.conns[0]!.setStatus("disconnected");
      ok.conns[0]!.setStatus("connecting");
    }
    ok.conns[0]!.setStatus("connected");
    await vi.advanceTimersByTimeAsync(50);
    ok.conns[0]!.setStatus("disconnected");
    // Simulate async token refresh delay (50 ms) before error dispatch + native connecting.
    await vi.advanceTimersByTimeAsync(50);
    ok.conns[0]!.emitError(actorError("auth", "token_expired"));
    ok.conns[0]!.setStatus("connecting");
    await Promise.resolve();
    expect(ok.actor.state.state.retryMode).toBe("active");
    expect(ok.conns).toHaveLength(1);
    expect(ok.conns[0]!.disposed).toBe(false);
    ok.lease.unmount();

    // Case B: delayed token refresh FAILS -> stays disconnected -> microtask parks as auth_token!
    const fail = mountActor();
    for (let i = 0; i < FLAP_GUARD_THRESHOLD - 1; i++) {
      fail.conns[0]!.setStatus("connected");
      await vi.advanceTimersByTimeAsync(50);
      fail.conns[0]!.setStatus("disconnected");
      fail.conns[0]!.setStatus("connecting");
    }
    fail.conns[0]!.setStatus("connected");
    await vi.advanceTimersByTimeAsync(50);
    fail.conns[0]!.setStatus("disconnected");
    await vi.advanceTimersByTimeAsync(50);
    fail.conns[0]!.emitError(actorError("auth", "token_expired"));
    // No transition to connecting (refresh failed)
    await Promise.resolve();
    expect(fail.actor.state.state.retryMode).toBe("backoff");
    expect(fail.actor.state.state.parkReason).toBe("auth_token");
    expect(fail.conns[0]!.disposed).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    expect(fail.conns).toHaveLength(2);
    fail.lease.unmount();
  });
});

describe("32-bit timer chunking, disable/re-enable, grace remounts, sync create throw, wakeParked, and F3 cache safety", () => {
  test("2^31 ms retry_after_ms chunks cleanly and disposes mid-chunk with 0 leaked timers", async () => {
    const hugeDelay = MAX_TIMEOUT_CHUNK_MS + 1; // 2^31 ms (would wrap to 1 ms without chunking!)
    const { conns, lease } = mountActor();

    conns[0]!.failOpen(
      actorError("guard", "rate_limit", { retry_after_ms: hugeDelay }),
    );
    expect(conns).toHaveLength(1);

    // Advance 10 s: MUST NOT have wrapped to 1 ms!
    await vi.advanceTimersByTimeAsync(10_000);
    expect(conns).toHaveLength(1);

    // Advance up to first chunk boundary minus 10_000 ms -> still 1 ms left!
    await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_CHUNK_MS - 10_000);
    expect(conns).toHaveLength(1);

    // Final 1 ms triggers the dial!
    await vi.advanceTimersByTimeAsync(1);
    expect(conns).toHaveLength(2);

    // Now test dispose mid-chunk leaves 0 pending timers!
    conns[1]!.failOpen(
      actorError("guard", "rate_limit", { retry_after_ms: hugeDelay }),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    lease.unmount();
    await vi.advanceTimersByTimeAsync(0); // fire grace eviction
    expect(vi.getTimerCount()).toBe(0);
    expect(conns).toHaveLength(2);
  });

  test("disable -> re-enable preserves stopped, backoff, and earliestRetryAtMs", async () => {
    // 1. Preserves stopped
    const s = mountActor();
    s.conns[0]!.setStatus("connected");
    s.conns[0]!.setStatus("disconnected");
    s.conns[0]!.emitError(actorError("actor", "destroyed"));
    s.conns[0]!.setStatus("idle");
    expect(s.actor.state.state.retryMode).toBe("stopped");

    s.lease.updateOwner({ name: "document", key: ["document", "doc-1"], enabled: false });
    s.lease.updateOwner({ name: "document", key: ["document", "doc-1"], enabled: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.actor.state.state.retryMode).toBe("stopped");
    expect(s.conns).toHaveLength(1);
    s.lease.unmount();

    // 2. Preserves backoff & server retry_after_ms floor
    const b = mountActor();
    b.conns[0]!.failOpen(
      actorError("guard", "rate_limit", { retry_after_ms: 10_000 }),
    );
    await vi.advanceTimersByTimeAsync(3_000);
    b.lease.updateOwner({ name: "document", key: ["document", "doc-1"], enabled: false });
    await vi.advanceTimersByTimeAsync(2_000);
    // Re-enable at t=5_000 ms -> remaining 5_000 ms MUST still be respected!
    b.lease.updateOwner({ name: "document", key: ["document", "doc-1"], enabled: true });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(b.conns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(b.conns).toHaveLength(2);
    b.lease.unmount();

    // 3. Preserves active native earliestRetryAtMs across disable -> re-enable
    const n = mountActor({}, {}, { withHooks: true });
    const deadline = monotonicNow() + 20_000;
    n.conns[0]!.publishRetryDeadline(deadline);
    n.conns[0]!.setStatus("disconnected");
    n.lease.updateOwner({ name: "document", key: ["document", "doc-1"], enabled: false });
    expect(n.conns[0]!.disposed).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    n.lease.updateOwner({ name: "document", key: ["document", "doc-1"], enabled: true });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(n.conns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(n.conns).toHaveLength(2);
    n.lease.unmount();
  });

  test("disabled same-tick remount during grace immediately disposes connected AND connecting sockets", async () => {
    for (const initialStatus of ["connected", "connecting"] as const) {
      const { conns, framework, lease } = mountActor();
      if (initialStatus === "connected") conns[0]!.setStatus("connected");
      lease.unmount();
      // Socket is retained during grace
      expect(conns[0]!.disposed).toBe(false);

      // Same-tick remount by a DISABLED owner must dispose retained socket immediately!
      const disabledActor = framework.getOrCreateActor({
        name: "document" as never,
        key: ["document", "doc-1"],
        enabled: false,
      });
      const disabledLease = disabledActor.mount();
      expect(conns[0]!.disposed).toBe(true);
      expect(disabledActor.state.state.connection).toBeNull();
      expect(disabledActor.state.state.effectiveEnabled).toBe(false);
      disabledLease.unmount();
    }
  });

  test("enabled same-tick remount during grace preserves healthy socket and native retry_after_ms wait", async () => {
    const { conns, actor, lease } = mountActor({}, {}, { withHooks: true });
    conns[0]!.setStatus("connected");
    lease.unmount();
    const r1 = actor.mount();
    expect(conns).toHaveLength(1);
    expect(conns[0]!.disposed).toBe(false);

    // Now native socket enters disconnected waiting on retry_after_ms:
    const deadline = monotonicNow() + 30_000;
    conns[0]!.publishRetryDeadline(deadline);
    conns[0]!.setStatus("disconnected");
    r1.unmount();
    const r2 = actor.mount();
    expect(conns).toHaveLength(1);
    expect(conns[0]!.disposed).toBe(false);
    r2.unmount();
  });

  test("sync create throw lands in stopped (create_failed) and recovers on explicit reconnect()", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const harness = makeClient();
    harness.failNextCreate();
    const framework = createRivetKit(harness.client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "doc-1"],
    });
    const lease = actor.mount();

    expect(actor.state.state.connStatus).toBe("disconnected");
    expect(actor.state.state.retryMode).toBe("stopped");
    expect(actor.state.state.parkReason).toBe("create_failed");
    expect(actor.state.state.attemptError?.message).toBe(
      "synchronous create failure",
    );
    expect(harness.conns).toHaveLength(0);
    expect(logged).toHaveBeenCalledTimes(1);

    // Explicit reconnect recovers cleanly!
    lease.reconnect();
    expect(harness.conns).toHaveLength(1);
    expect(actor.state.state.connStatus).toBe("connecting");
    expect(actor.state.state.retryMode).toBe("active");
    expect(actor.state.state.parkReason).toBeNull();
    lease.unmount();
  });

  test("F3 cache boundary: stale mount/unmount after eviction cannot corrupt live Owner B or force Owner C duplicate socket", async () => {
    const harness = makeClient();
    const framework = createRivetKit(harness.client as never);

    // Owner A mounts, unmounts, and grace evicts entry A.
    const a = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-f3"],
    });
    const leaseA = a.mount();
    expect(harness.conns).toHaveLength(1);
    leaseA.unmount();
    await vi.advanceTimersByTimeAsync(0); // evict A
    expect(harness.conns[0]!.disposed).toBe(true);

    // Owner B mounts fresh entry B.
    const b = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-f3"],
    });
    const leaseB = b.mount();
    expect(harness.conns).toHaveLength(2);
    harness.conns[1]!.setStatus("connected");

    // Stale A closure attempts mount + unmount -> MUST be rejected before mutating owners/cache!
    const staleLease = a.mount();
    expect(staleLease.ownerId).toBe(-1);
    staleLease.unmount();
    await vi.advanceTimersByTimeAsync(10);

    // B's socket is untouched; Owner C shares B's socket (no duplicate 3rd socket!).
    expect(harness.conns[1]!.disposed).toBe(false);
    const c = framework.getOrCreateActor({
      name: "document" as never,
      key: ["doc-f3"],
    });
    const leaseC = c.mount();
    expect(harness.conns).toHaveLength(2);
    expect(c.state.state.connection).toBe(harness.conns[1]);

    leaseC.unmount();
    leaseB.unmount();
  });

  test("wakeParked wakes backoff honoring earliestRetryAtMs and never wakes stopped", async () => {
    const { conns, framework, actor, lease } = mountActor();
    conns[0]!.failOpen(
      actorError("guard", "rate_limit", { retry_after_ms: 10_000 }),
    );
    expect(actor.state.state.retryMode).toBe("backoff");

    // Waking at t=2_000 still honors the 10_000 ms floor!
    await vi.advanceTimersByTimeAsync(2_000);
    framework.wakeParked();
    expect(conns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(conns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(conns).toHaveLength(2);

    // Backoff with no server floor wakes immediately!
    conns[1]!.failOpen(actorError("user", "temp"));
    expect(conns).toHaveLength(2);
    framework.wakeParked();
    expect(conns).toHaveLength(3);

    // Stopped entry is NEVER woken by wakeParked()!
    conns[2]!.emitError(actorError("actor", "destroyed"));
    conns[2]!.setStatus("idle");
    expect(actor.state.state.retryMode).toBe("stopped");
    framework.wakeParked();
    expect(conns).toHaveLength(3);
    lease.unmount();
  });

  test("F22/F26: re-entrant commitState fires once per settled transition and single-listener fast path handles unsub/resub", () => {
    const { conns, actor, lease } = mountActor();
    const seenA: string[] = [];
    const seenB: string[] = [];

    // Single-listener fast path: trigger a nested commitState inside the listener.
    let triggered = false;
    const unsubA = actor.state.subscribe(({ currentVal }) => {
      seenA.push(currentVal.connStatus);
      if (!triggered && currentVal.connStatus === "connected") {
        triggered = true;
        // Re-entrantly disable the owner during notification: commits idle
        // without re-invoking listeners mid-flight, then settles once.
        lease.updateOwner({ name: "chat", key: ["r1"], enabled: false });
      }
    });

    conns[0]!.setStatus("connected");
    // Exactly two settled notifications: connected, then settled idle (no duplicates).
    expect(seenA).toEqual(["connected", "idle"]);

    // Add a second listener (transitions 1 -> 2 listeners, disabling fast path).
    const unsubB = actor.state.subscribe(({ currentVal }) => {
      seenB.push(currentVal.connStatus);
    });
    lease.updateOwner({ name: "chat", key: ["r1"], enabled: true });
    expect(seenA.at(-1)).toBe("idle");
    expect(seenB.at(-1)).toBe("idle");

    // Remove second listener (transitions 2 -> 1 listener, restoring fast path).
    unsubB();
    seenA.length = 0;
    lease.reconnect();
    expect(seenA).toEqual(["connecting"]);

    unsubA();
    lease.unmount();
  });

  test("re-entrant reconnect during createConnection publish leaves 0 status/error/hook listeners after disposal", async () => {
    const { client, conns } = makeClient({ withHooks: true });
    const framework = createRivetKit(client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "reentrant-connecting"],
    });
    const lease = actor.mount();
    expect(conns).toHaveLength(1);
    conns[0]!.setStatus("connected");

    // Subscribe a synchronous listener that triggers a re-entrant reconnect()
    // the moment the next createConnection() publishes "connecting".
    let reentered = false;
    const unsub = actor.state.subscribe(({ currentVal }) => {
      if (!reentered && currentVal.connStatus === "connecting") {
        reentered = true;
        lease.reconnect();
      }
    });

    lease.reconnect();
    expect(reentered).toBe(true);
    // conns[0] was replaced by conns[1], which was re-entrantly replaced by conns[2].
    expect(conns).toHaveLength(3);
    expect(actor.state.state.connection).toBe(conns[2]);
    expect(conns[0]!.disposed).toBe(true);
    expect(conns[1]!.disposed).toBe(true);
    expect(conns[1]!.statusListenerCount()).toBe(0);
    expect(conns[1]!.errorListenerCount()).toBe(0);
    expect(conns[1]!.hookListenerCount()).toBe(0);

    // Final socket holds active handlers until wrapper disposal.
    expect(conns[2]!.statusListenerCount()).toBe(1);
    expect(conns[2]!.errorListenerCount()).toBe(1);
    expect(conns[2]!.hookListenerCount()).toBe(2);

    unsub();
    await Promise.all(framework.dispose());

    // After wrapper disposal, ZERO status/error/hook listeners may remain on ANY socket.
    for (const c of conns) {
      expect(c.disposed).toBe(true);
      expect(c.statusListenerCount()).toBe(0);
      expect(c.errorListenerCount()).toBe(0);
      expect(c.hookListenerCount()).toBe(0);
    }
  });

  test("re-entrant reconnect during synchronous onStatusChange registration leaves 0 listeners after disposal", async () => {
    const { client, conns } = makeClient({
      withHooks: true,
      immediateConnect: true,
    });
    const framework = createRivetKit(client as never);
    const actor = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "reentrant-status"],
    });
    const lease = actor.mount();
    expect(conns).toHaveLength(1);

    let reentered = false;
    const unsub = actor.state.subscribe(({ currentVal }) => {
      if (!reentered && currentVal.connStatus === "connected") {
        reentered = true;
        lease.reconnect();
      }
    });

    lease.reconnect();
    expect(reentered).toBe(true);
    expect(conns).toHaveLength(3);
    expect(actor.state.state.connection).toBe(conns[2]);
    expect(conns[1]!.disposed).toBe(true);
    expect(conns[1]!.statusListenerCount()).toBe(0);
    expect(conns[1]!.errorListenerCount()).toBe(0);
    expect(conns[1]!.hookListenerCount()).toBe(0);

    unsub();
    await Promise.all(framework.dispose());
    for (const c of conns) {
      expect(c.disposed).toBe(true);
      expect(c.statusListenerCount()).toBe(0);
      expect(c.errorListenerCount()).toBe(0);
      expect(c.hookListenerCount()).toBe(0);
    }
  });

  test("owner callbacks (getParams, onConnectionError) and params live exclusively on active leases, never on entry.state.opts", async () => {
    const { client, conns, getParamsSeen } = makeClient();
    const framework = createRivetKit(client as never, {
      hashFunction: () => "shared",
    });
    const getParamsA = vi.fn(async () => ({ authToken: "tok-a" }));
    const onErrorA = vi.fn();
    const getParamsB = vi.fn(async () => ({ authToken: "tok-b" }));
    const onErrorB = vi.fn();

    const a = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "owner-callback-isolation"],
      params: { authToken: "static-a" },
      getParams: getParamsA,
      onConnectionError: onErrorA,
    });
    const leaseA = a.mount();

    const b = framework.getOrCreateActor({
      name: "document" as never,
      key: ["document", "owner-callback-isolation"],
      params: { authToken: "static-b" },
      getParams: getParamsB,
      onConnectionError: onErrorB,
    });
    const leaseB = b.mount();

    // Even before A unmounts, shared entry.state.opts MUST NOT retain owner callbacks or params.
    expect("getParams" in a.state.state.opts).toBe(false);
    expect("onConnectionError" in a.state.state.opts).toBe(false);
    expect("params" in a.state.state.opts).toBe(false);
    expect(a.state.state.opts.getParams).toBeUndefined();
    expect(a.state.state.opts.onConnectionError).toBeUndefined();
    expect(a.state.state.opts.params).toBeUndefined();

    // Unmount Owner A while Owner B keeps the shared entry alive.
    leaseA.unmount();

    // Neither getParams nor onConnectionError from A may remain referenced on entry.state.opts.
    expect("getParams" in b.state.state.opts).toBe(false);
    expect("onConnectionError" in b.state.state.opts).toBe(false);
    expect("params" in b.state.state.opts).toBe(false);
    expect(b.state.state.opts.getParams).toBeUndefined();
    expect(b.state.state.opts.onConnectionError).toBeUndefined();

    // Updating Owner B also never re-attaches callbacks or params onto entry.state.opts.
    leaseB.updateOwner({
      name: "document",
      key: ["document", "owner-callback-isolation"],
      params: { authToken: "static-b2" },
      getParams: getParamsB,
      onConnectionError: onErrorB,
      enabled: true,
    });
    expect("getParams" in b.state.state.opts).toBe(false);
    expect("onConnectionError" in b.state.state.opts).toBe(false);
    expect("params" in b.state.state.opts).toBe(false);

    // Live error observer and forwarded getParams invoke ONLY Owner B, never unmounted Owner A.
    conns[0]!.emitError(actorError("user", "boom"));
    expect(onErrorA).not.toHaveBeenCalled();
    expect(onErrorB).toHaveBeenCalledTimes(1);

    await expect(getParamsSeen[0]!()).resolves.toEqual({ authToken: "tok-b" });
    expect(getParamsA).not.toHaveBeenCalled();
    expect(getParamsB).toHaveBeenCalledTimes(1);

    leaseB.unmount();
    await vi.advanceTimersByTimeAsync(0);
  });
});
