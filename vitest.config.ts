import { defineConfig } from "vitest/config";

// Kept separate from vite.config.ts: the Cloudflare plugin there breaks Vitest
// startup, and the tested modules are plain TypeScript.
export default defineConfig({
  test: { include: ["src/**/*.test.ts"] }
});
