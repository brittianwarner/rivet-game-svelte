/**
 * Svelte 5 rune-aware test helpers.
 *
 * Svelte 5 runes (`$state`, `$effect`) require a reactive root context
 * to execute. These helpers create that context inside vitest (or any
 * test runner), following the pattern established by runed.
 *
 * @module
 */

import { test, type TestContext, type TestOptions } from "vitest";

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

/**
 * Run a test inside a Svelte 5 `$effect.root` so that `$state`,
 * `$derived`, and `$effect` work correctly.
 *
 * Forwards Vitest's {@link TestOptions} (or numeric timeout) at registration
 * and passes Vitest's {@link TestContext} into `fn`.
 *
 * **Async caveat:** Register `$effect(...)` calls synchronously before the
 * first `await`. An `$effect` created *after* an `await` resumes outside
 * Svelte's synchronous tracking stack and does not inherit the `$effect.root`
 * owner (it will throw `effect_orphan`).
 *
 * @param name - Test name (passed to vitest `test()`).
 * @param fn - Test body. May be async. `$state` and `$effect` are available inside.
 * @param options - Optional Vitest timeout (ms) or {@link TestOptions}.
 */
export function testWithEffect(
  name: string,
  fn: (ctx: TestContext) => unknown,
  options?: number | TestOptions,
): void;
/**
 * Run a test inside a Svelte 5 `$effect.root` with Vitest {@link TestOptions}
 * as the second argument (matching Vitest's `test(name, options, fn)` overload).
 */
export function testWithEffect(
  name: string,
  options: TestOptions,
  fn: (ctx: TestContext) => unknown,
): void;
export function testWithEffect(
  name: string,
  fnOrOptions: ((ctx: TestContext) => unknown) | TestOptions,
  optionsOrFn?: number | TestOptions | ((ctx: TestContext) => unknown),
): void {
  if (typeof fnOrOptions === "function") {
    const fn = fnOrOptions;
    const opts = optionsOrFn as number | TestOptions | undefined;
    if (typeof opts === "number") {
      test(name, (ctx) => effectRootScope(() => fn(ctx)), opts);
    } else if (opts !== undefined) {
      test(name, opts, (ctx) => effectRootScope(() => fn(ctx)));
    } else {
      test(name, (ctx) => effectRootScope(() => fn(ctx)));
    }
    return;
  }

  const opts = fnOrOptions;
  const fn = optionsOrFn as (ctx: TestContext) => unknown;
  test(name, opts, (ctx) => effectRootScope(() => fn(ctx)));
}

/**
 * Execute a function inside a Svelte 5 `$effect.root`.
 *
 * Useful when you need `$effect.root` without the vitest `test()` wrapper
 * (e.g. inside `beforeEach` or custom setup functions).
 *
 * **Async caveat:** Register `$effect(...)` calls synchronously before the
 * first `await`. Once `fn` suspends on an `await`, Svelte's active effect
 * owner is no longer on the stack, so creating `$effect(...)` after `await`
 * loses the `$effect.root` owner.
 *
 * @param fn - Function to execute. May be async.
 * @returns `void` or a `Promise<void>` that resolves when the function completes.
 */
export function effectRootScope(
  fn: () => unknown,
): void | Promise<void> {
  let result: unknown;
  const cleanup = $effect.root(() => {
    result = fn();
  });
  if (isThenable(result)) {
    // Promise.resolve also supports cross-realm Promises and compatible
    // thenables, while ignoring truthy non-thenable return values.
    return Promise.resolve(result).then(
      () => undefined,
    ).finally(cleanup);
  }
  cleanup();
}
