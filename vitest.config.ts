import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations },
        },
      }),
    ],
    test: {
      // The client packages under clients/ run their own Node test suites.
      // scripts/agent-skill.test.mjs is a Node test (npm run test:agent-skill): it reads files.
      exclude: [...configDefaults.exclude, "clients/**", "scripts/agent-skill.test.mjs"],
      setupFiles: ["./test/apply-migrations.ts"],
      fileParallelism: true,
      maxWorkers: 4,
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  };
});
