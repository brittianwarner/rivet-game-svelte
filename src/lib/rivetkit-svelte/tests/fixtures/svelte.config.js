/**
 * Svelte compiler config scoped strictly to async SSR test fixtures (`SsrHost.svelte`).
 * Keeps package builds, client tests, and benchmarks on standard Svelte 5 compilation.
 */
export default {
  compilerOptions: {
    experimental: {
      async: true,
    },
  },
};
