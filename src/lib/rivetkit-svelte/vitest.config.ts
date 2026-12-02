import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [svelte()],
        resolve: {
          conditions: ["browser"],
        },
        test: {
          name: "client",
          environment: "jsdom",
          include: [
            "tests/**/*.test.ts",
            "tests/**/*.svelte.test.ts",
          ],
          exclude: [
            "tests/**/*.ssr.test.ts",
            "tests/**/*.ssr.svelte.test.ts",
          ],
        },
      },
      {
        plugins: [
          svelte({
            compilerOptions: {
              experimental: {
                async: true,
              },
            },
          }),
        ],
        test: {
          name: "ssr",
          environment: "node",
          include: [
            "tests/**/*.ssr.test.ts",
            "tests/**/*.ssr.svelte.test.ts",
          ],
        },
      },
    ],
  },
});
