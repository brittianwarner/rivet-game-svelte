/**
 * Svelte 5 rune-aware test helpers.
 *
 * Svelte 5 runes (`$state`, `$effect`) require a reactive root context
 * to execute. These helpers create that context inside vitest (or any
 * test runner), following the pattern established by runed.
 *
 * @module
 */
import { test } from "vitest";
function isThenable(value) {
    return (value !== null &&
        (typeof value === "object" || typeof value === "function") &&
        typeof value.then === "function");
}
export function testWithEffect(name, fnOrOptions, optionsOrFn) {
    if (typeof fnOrOptions === "function") {
        const fn = fnOrOptions;
        const opts = optionsOrFn;
        if (typeof opts === "number") {
            test(name, (ctx) => effectRootScope(() => fn(ctx)), opts);
        }
        else if (opts !== undefined) {
            test(name, opts, (ctx) => effectRootScope(() => fn(ctx)));
        }
        else {
            test(name, (ctx) => effectRootScope(() => fn(ctx)));
        }
        return;
    }
    const opts = fnOrOptions;
    const fn = optionsOrFn;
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
export function effectRootScope(fn) {
    let result;
    const cleanup = $effect.root(() => {
        result = fn();
    });
    if (isThenable(result)) {
        // Promise.resolve also supports cross-realm Promises and compatible
        // thenables, while ignoring truthy non-thenable return values.
        return Promise.resolve(result).then(() => undefined).finally(cleanup);
    }
    cleanup();
}
