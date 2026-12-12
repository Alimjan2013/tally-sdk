import { defineConfig } from "vitest/config";

// Unit tests run in plain Node, without the Vite app plugins in vite.config.ts.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
});
