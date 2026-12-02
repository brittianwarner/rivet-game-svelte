import { flushSync } from "svelte";
import { describe, expect, test } from "vitest";
import { effectRootScope, testWithEffect } from "../src/lib/testing/index.js";

describe("testing helpers (F14)", () => {
  testWithEffect("runs synchronous runes inside an effect root and cleans up", (ctx) => {
    expect(ctx.task.name).toContain("runs synchronous runes");
    let count = $state(0);
    const seen: number[] = [];
    $effect(() => {
      seen.push(count);
    });
    flushSync();
    count = 1;
    flushSync();
    expect(seen).toEqual([0, 1]);
  });

  testWithEffect(
    "supports TestOptions as 2nd argument and forwards TestContext",
    { timeout: 5_000 },
    async (ctx) => {
      expect(ctx.task.name).toContain("TestOptions as 2nd argument");
      let value = $state("a");
      const log: string[] = [];
      $effect(() => {
        log.push(value);
      });
      flushSync();
      await Promise.resolve();
      value = "b";
      flushSync();
      expect(log).toEqual(["a", "b"]);
    },
  );

  testWithEffect(
    "supports numeric timeout as 3rd argument",
    () => {
      const box = $state({ base: 21 });
      const doubled = $derived(box.base * 2);
      const seen: number[] = [];
      $effect(() => {
        seen.push(doubled);
      });
      flushSync();
      box.base = 22;
      flushSync();
      expect(seen).toEqual([42, 44]);
    },
    5_000,
  );

  testWithEffect(
    "supports TestOptions object as 3rd argument",
    () => {
      const box = $state({ flag: true });
      const seen: boolean[] = [];
      $effect(() => {
        seen.push(box.flag);
      });
      flushSync();
      box.flag = false;
      flushSync();
      expect(seen).toEqual([true, false]);
    },
    { timeout: 5_000 },
  );

  test("effectRootScope cleans up synchronously when fn returns a truthy non-thenable", () => {
    let cleaned = false;
    const result = effectRootScope(() => {
      $effect(() => {
        return () => {
          cleaned = true;
        };
      });
      flushSync();
      return { notAThenable: true };
    });
    expect(result).toBeUndefined();
    expect(cleaned).toBe(true);
  });

  test("effectRootScope awaits custom thenables before running cleanup", async () => {
    let cleaned = false;
    let resolveThenable!: () => void;
    const thenable: PromiseLike<void> = {
      then(onfulfilled, onrejected) {
        return new Promise<void>((res) => {
          resolveThenable = res;
        }).then(onfulfilled, onrejected);
      },
    };

    const scopePromise = effectRootScope(() => {
      $effect(() => {
        return () => {
          cleaned = true;
        };
      });
      flushSync();
      return thenable;
    });

    expect(cleaned).toBe(false);
    await Promise.resolve();
    resolveThenable();
    await scopePromise;
    expect(cleaned).toBe(true);
  });

  test("effectRootScope runs flushed child cleanups when fn throws synchronously", () => {
    let cleaned = false;
    expect(() =>
      effectRootScope(() => {
        $effect(() => {
          return () => {
            cleaned = true;
          };
        });
        flushSync();
        throw new Error("sync boom");
      }),
    ).toThrow("sync boom");
    expect(cleaned).toBe(true);
  });
});
