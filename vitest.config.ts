import {defineConfig} from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 120_000,
    // rose-ts (and its @noble/@scure deps) ship ESM that vitest must inline.
    server: {
      deps: {
        inline: [/@nockchain\//, /@noble\//, /@scure\//],
      },
    },
  },
});
