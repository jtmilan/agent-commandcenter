/**
 * Vitest configuration — PINNED CONTRACT for lane T.
 *
 * Other lanes (L, B, S, D, U, M, O) write tests against this exact shape.
 * Do not change without coordinating across all test-writing lanes.
 *
 * Contract:
 *   - plugin: @vitejs/plugin-react
 *   - environment: jsdom
 *   - globals: true
 *   - setupFiles: ./tests/setup.ts
 *   - include: collocated __tests__ test files under src (see include array)
 *   - css: false
 *
 * Called by: `npm test` (run mode), `npm run test:watch` (watch mode).
 */
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: "./tests/setup.ts",
    include: ["src/**/__tests__/**/*.test.{ts,tsx}"],
    css: false,
  },
});
