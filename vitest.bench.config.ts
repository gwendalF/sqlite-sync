// Benchmarks run by hand, not in CI: pnpm bench:seed (SEED_MB, BENCH_BROWSER, BENCH_PROFILE).
// A persistent profile on disk: the default context is private, with a small
// quota and a storage that does not behave like a real profile's.
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import wasm from "vite-plugin-wasm";

export default defineConfig({
  plugins: [wasm()],
  test: {
    include: ["src/test_support/*.bench.ts"],
    // ~1 min at the default 500 MB (build ~35 s/GB, seed ~10 s/GB, quick_check up to ~10 s/GB)
    testTimeout: 5 * 60_000,
    fileParallelism: false,
    silent: false,
    provide: { seedMb: Number(process.env.SEED_MB ?? 500) },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({ persistentContext: process.env.BENCH_PROFILE ?? true }),
      instances: [{ browser: (process.env.BENCH_BROWSER ?? "chromium") as "chromium" | "firefox" }],
    },
  },
});
