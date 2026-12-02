/**
 * Vitest `ssr` project suite (`F5`, Suite 6a):
 * Runs in Node (`environment: "node"`, NO `browser` export condition) to verify:
 * - `BROWSER === false` and server Svelte runtime (`svelte/server` `render()`)
 * - Two truly concurrent async SSR renders synchronized via a deferred barrier
 *   proving both distinct request identities are simultaneously in flight
 * - 0 `createClient`/`getClient` calls, 0 `/metadata` fetches, 0 WebSockets,
 *   0 timers, 0 cross-request cache keys, and explicit SSR error on
 *   `createReactiveConnection.connect()`
 */

import { afterEach, describe, expect, test, vi } from "vitest";
import { BROWSER } from "esm-env";
import { render } from "svelte/server";

const createClientSpy = vi.hoisted(() => vi.fn());
vi.mock("rivetkit/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("rivetkit/client")>();
  return {
    ...actual,
    createClient: createClientSpy.mockImplementation(actual.createClient),
  };
});

import {
  createConnectionHealth,
  createReactiveConnection,
  createRivetContext,
  createRivetKit,
  createRivetKitWithClient,
  createSharedRivetKit,
} from "../src/lib/index.js";
import SsrHost from "./fixtures/SsrHost.svelte";

afterEach(() => {
  createClientSpy.mockClear();
  vi.restoreAllMocks();
});

describe("SSR safety & runtime isolation (Vitest ssr project)", () => {
  test("resolves server Svelte runtime and BROWSER === false", () => {
    expect(BROWSER).toBe(false);
    expect(typeof render).toBe("function");
  });

  test("factories perform 0 client calls, 0 /metadata fetches, 0 sockets, and 0 timers on SSR", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("SSR must never fetch /metadata");
    });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const wsCtor = vi.fn(() => {
      throw new Error("SSR must never open WebSockets");
    });
    const origWs = globalThis.WebSocket;
    globalThis.WebSocket = wsCtor as unknown as typeof WebSocket;

    try {
      const getClientSpy = vi.fn(() => {
        throw new Error("SSR must never call getClient()");
      });
      const shared = createSharedRivetKit(getClientSpy);
      const s1 = shared();
      const s2 = shared();
      // Does NOT cache on SSR (distinct inert facades, 0 getClient calls!)
      expect(s1).not.toBe(s2);
      expect(getClientSpy).not.toHaveBeenCalled();

      // createRivetKit returns inert facade BEFORE calling createClient()
      const r1 = createRivetKit("http://ssr-should-not-connect.invalid");
      expect(createClientSpy).not.toHaveBeenCalled();

      // createRivetKitWithClient never touches client
      const toxicClient = new Proxy(
        {},
        {
          get() {
            throw new Error("SSR must not touch client");
          },
        },
      );
      const r2 = createRivetKitWithClient(toxicClient as never);

      // Reactive actor mount/whenConnected/warmUp/preConnect are inert with 0 timers
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const actor = r1.createReactiveActor({
        name: "chat" as never,
        key: ["ssr-room"],
      });
      const unmount = actor.mount();
      expect(typeof unmount).toBe("function");
      unmount();

      await expect(actor.whenConnected(30_000)).resolves.toBe(false);
      r1.warmUp({ name: "chat" as never, key: ["ssr-room"] });
      r1.preloadActor({ name: "chat" as never, key: ["ssr-room"] });
      const pre = r1.preConnect({ name: "chat" as never, key: ["ssr-room"] });
      await pre.dispose();
      r1.wakeParked();
      await r1.dispose();
      await r2.dispose();

      // createReactiveConnection.connect() throws explicit SSR error; whenConnected() is timerless
      const reactiveConn = createReactiveConnection({
        connect() {
          throw new Error("source.connect must not be called on SSR");
        },
      });
      expect(() => reactiveConn.connect()).toThrow(
        "[@rivetkit/svelte] createReactiveConnection.connect() cannot be called during SSR",
      );
      await expect(reactiveConn.whenConnected(30_000)).resolves.toBe(false);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(wsCtor).not.toHaveBeenCalled();
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    } finally {
      globalThis.WebSocket = origWs;
    }
  });

  test("two truly concurrent async SSR renders via barrier share 0 state, 0 fetches, 0 sockets, and 0 timers", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("SSR must never fetch");
    });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const getClientSpy = vi.fn(() => {
      throw new Error("SSR must never invoke getClient");
    });
    const shared = createSharedRivetKit(getClientSpy);

    // Deferred barrier lives INSIDE the awaited Svelte 5 component render,
    // proving BOTH distinct request identities are simultaneously active
    // inside `render()` before either render completes.
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const activeInsideRender = new Set<string>();
    const concurrentIdentities = new Set<string>();
    let maxObservedRenderConcurrency = 0;

    async function handleSsrRequest(requestId: string) {
      const renderedInfo: Array<{
        requestId: string;
        status: string;
        healthStatus: string;
        hash: string;
        phase: string;
      }> = [];

      // Exercise real async svelte/server `await render(SsrHost, ...)` with
      // the deferred barrier suspended inside SsrHost.svelte itself!
      const output = await render(SsrHost, {
        props: {
          requestId,
          endpoint: `http://${requestId}.invalid`,
          onEnterRender: async (activeId: string) => {
            activeInsideRender.add(activeId);
            maxObservedRenderConcurrency = Math.max(
              maxObservedRenderConcurrency,
              activeInsideRender.size,
            );
            arrived += 1;
            if (arrived === 2) {
              for (const id of activeInsideRender) {
                concurrentIdentities.add(id);
              }
              releaseBarrier();
            }
            await barrier;
            activeInsideRender.delete(activeId);
            return `resumed:${activeId}`;
          },
          onRendered: (info) => renderedInfo.push(info),
        },
      });

      // Also exercise createSharedRivetKit + createReactiveActor + createConnectionHealth
      const rivet = shared();
      const manual = rivet.createReactiveActor({
        name: "chat" as never,
        key: ["manual", requestId],
      });
      const health = createConnectionHealth(() => ({ manual }));
      const release = manual.mount();
      const connected = await manual.whenConnected(5_000);
      release();

      return {
        requestId,
        body: output.body,
        renderedInfo,
        connected,
        healthStatus: health.status,
      };
    }

    const [reqA, reqB] = await Promise.all([
      handleSsrRequest("req-alpha"),
      handleSsrRequest("req-beta"),
    ]);

    expect(maxObservedRenderConcurrency).toBe(2);
    expect(concurrentIdentities).toEqual(new Set(["req-alpha", "req-beta"]));
    expect(activeInsideRender.size).toBe(0);
    expect(reqA.body).toContain('data-request="req-alpha"');
    expect(reqA.body).toContain('data-status="idle"');
    expect(reqA.body).toContain('data-phase="resumed:req-alpha"');
    expect(reqA.body).not.toContain("req-beta");
    expect(reqB.body).toContain('data-request="req-beta"');
    expect(reqB.body).toContain('data-status="idle"');
    expect(reqB.body).toContain('data-phase="resumed:req-beta"');
    expect(reqB.body).not.toContain("req-alpha");
    expect(reqA.connected).toBe(false);
    expect(reqB.connected).toBe(false);
    expect(reqA.healthStatus).toBe("offline");
    expect(reqB.healthStatus).toBe("offline");
    expect(reqA.renderedInfo).toEqual([
      {
        requestId: "req-alpha",
        status: "idle",
        healthStatus: "offline",
        hash: "",
        phase: "resumed:req-alpha",
      },
    ]);
    expect(reqB.renderedInfo).toEqual([
      {
        requestId: "req-beta",
        status: "idle",
        healthStatus: "offline",
        hash: "",
        phase: "resumed:req-beta",
      },
    ]);

    expect(getClientSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(2);
    // Silence unused import warning for createRivetContext (also exercised inside SsrHost.svelte)
    expect(typeof createRivetContext).toBe("function");
  });
});
