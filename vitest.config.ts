import { defineConfig } from "vitest/config";

// Database tests start a fresh PGlite (Postgres in WebAssembly) each: 1-3 s alone, more on a busy CI runner
// with files in parallel, so 5 s (vitest's default) is too tight for them.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, setupFiles: ["test/helpers/setup.ts"] },
});
