/**
 * Svelte 5 rune-aware test helpers.
 *
 * Svelte 5 runes (`$state`, `$effect`) require a reactive root context
 * to execute. These helpers create that context inside vitest (or any
 * test runner), following the pattern established by runed.
 *
 * @module
 */
import { type TestContext, type TestOptions } from "vitest";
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
export declare function testWithEffect(name: string, fn: (ctx: TestContext) => unknown, options?: number | TestOptions): void;
/**
 * Run a test inside a Svelte 5 `$effect.root` with Vitest {@link TestOptions}
 * as the second argument (matching Vitest's `test(name, options, fn)` overload).
 */
export declare function testWithEffect(name: string, options: TestOptions, fn: (ctx: TestContext) => unknown): void;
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
export declare function effectRootScope(fn: () => unknown): void | Promise<void>;
//# sourceMappingURL=test-helpers.svelte.d.ts.map