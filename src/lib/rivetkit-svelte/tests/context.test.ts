import { beforeEach, describe, expect, test, vi } from "vitest";

const svelteMock = vi.hoisted(() => {
  const markerContexts = new Map<symbol, unknown>();
  const valueContexts = new Map<symbol, unknown>();
  let tupleMode: 2 | 3 = 3;

  return {
    markerContexts,
    valueContexts,
    setTupleMode(mode: 2 | 3) {
      tupleMode = mode;
    },
    getTupleMode: () => tupleMode,
    reset() {
      markerContexts.clear();
      valueContexts.clear();
      tupleMode = 3;
    },
  };
});

vi.mock("svelte", async (importOriginal) => {
  const actual = await importOriginal<typeof import("svelte")>();
  return {
    ...actual,
    createContext: () => {
      const key = Symbol("rivet-context");
      const get = () => svelteMock.valueContexts.get(key);
      const set = (value: unknown) => {
        svelteMock.valueContexts.set(key, value);
        return value;
      };
      const has = () => svelteMock.valueContexts.has(key);
      return svelteMock.getTupleMode() === 3
        ? ([get, set, has] as const)
        : ([get, set] as const);
    },
    hasContext: (key: symbol) => svelteMock.markerContexts.has(key),
    setContext: (key: symbol, value: unknown) => {
      svelteMock.markerContexts.set(key, value);
      return value;
    },
  };
});

import { createRivetContext } from "../src/lib/context.js";

describe("createRivetContext (3-tuple native + 2-tuple fallback)", () => {
  beforeEach(() => {
    svelteMock.reset();
  });

  test.each([3, 2] as const)(
    "supports set/get/has with Svelte %s-tuple createContext",
    (mode) => {
      svelteMock.setTupleMode(mode);
      const context = createRivetContext("TestRivet");
      const rivet = { useActor: vi.fn(), createReactiveActor: vi.fn() } as never;

      expect(context.has()).toBe(false);
      expect(context.set(rivet)).toBe(rivet);
      expect(context.has()).toBe(true);
      expect(context.get()).toBe(rivet);
    },
  );

  test("reports missing context with a descriptive error", () => {
    const context = createRivetContext("TestRivet");

    expect(() => context.get()).toThrow(
      'Context "TestRivet" not found. Create an app-local Rivet context and call TestRivet.set(...) or TestRivet.setup(...) in a parent layout.',
    );
  });

  test("setupWithClient registers a live RivetKit wrapper in context", () => {
    const context = createRivetContext("SetupRivet");
    const fakeClient = {
      get: vi.fn(),
      getOrCreate: vi.fn(),
      getForId: vi.fn(),
    } as never;

    const rivet = context.setupWithClient(fakeClient);
    expect(context.has()).toBe(true);
    expect(context.get()).toBe(rivet);
    expect(typeof rivet.useActor).toBe("function");
    expect(typeof rivet.createReactiveActor).toBe("function");
  });

  test("setup creates a client-owning RivetKit wrapper and registers it in context", async () => {
    const context = createRivetContext("SetupDirectRivet");
    const rivet = context.setup({
      endpoint: "http://127.0.0.1:1",
      disableMetadataLookup: true,
      devtools: false,
    });
    expect(context.has()).toBe(true);
    expect(context.get()).toBe(rivet);
    expect(typeof rivet.dispose).toBe("function");
    await rivet.dispose();
  });
});
