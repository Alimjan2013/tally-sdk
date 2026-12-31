import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      // In Node, on SQLite in memory.
      { test: { name: "sdk", include: ["test/**/*.test.ts"], exclude: ["test/cloudflare/**"], setupFiles: ["test/helpers/setup.ts"] } },
      // Inside workerd, Cloudflare's own runtime, with real Durable Objects and R2 on this computer.
      {
        plugins: [cloudflareTest({ wrangler: { configPath: "./test/cloudflare/trial/wrangler.jsonc" }, miniflare: { bindings: { TOKEN: "test" } } })],
        test: { name: "cloudflare", include: ["test/cloudflare/*.test.ts"], testTimeout: 30_000 },
      },
      {
        plugins: [cloudflareTest({ wrangler: { configPath: "./test/cloudflare/app/wrangler.jsonc" } })],
        test: { name: "cloudflare-app", include: ["test/cloudflare/app/*.test.ts"], testTimeout: 30_000 },
      },
    ],
  },
});
