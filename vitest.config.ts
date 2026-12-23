import { defineConfig } from "vitest/config";

// Unit tests run in plain Node, without the Vite app plugins in vite.config.ts.
// Database tests start a fresh PGlite (Postgres in WebAssembly) each: 1-3 s alone, more on a busy CI runner
// with files in parallel, so 5 s (vitest's default) is too tight for them.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: ["test/helpers/setup.ts"] },
});
