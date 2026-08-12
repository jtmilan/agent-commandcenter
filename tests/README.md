# Test infrastructure

This directory holds cross-layer test configuration and e2e specs for ADE.

## How to run each layer

| Layer | Command | What it does |
|---|---|---|
| Unit + integration | `npm test` | vitest run (one shot, CI-friendly) |
| Unit + integration | `npm run test:watch` | vitest watch (interactive) |
| E2E smoke | `npm run test:e2e` | Playwright browser tests against dev server |
| Browser smoke | `npm run test:smoke` | Lightweight headless load + screenshot check |

## E2E prerequisite

Playwright browser binaries are **not** bundled with the repo. Before running
`npm run test:e2e`, install Chromium:

```bash
npx playwright install chromium
```

The `playwright.config.ts` webServer directive starts `npm run dev` on port 8080
automatically. If a dev server is already running, `reuseExistingServer: true`
skips the cold boot.

## Pinned vitest contract

Other lanes (L, B, S, D, U, M, O) write tests against this exact shape in
`vitest.config.ts`. Do not change without coordinating across all test-writing
lanes:

- **Plugin:** `@vitejs/plugin-react`
- **Environment:** `jsdom`
- **Globals:** `true` (no per-file `import { describe, it, expect }` required)
- **Setup:** `./tests/setup.ts` (imports `@testing-library/jest-dom` matchers)
- **Include:** `src/**/__tests__/**/*.test.{ts,tsx}` — colocated tests next to source
- **CSS:** `false` (skip CSS module resolution in unit tests)

## Test-pyramid policy

Derived from the project productionization plan:

- **Unit (70-80%):** Fast, isolated. Mock at edges only (network, time, DOM
  events). Never mock your own collaborators. One logical assertion cluster
  per test.
- **Integration (15-25%):** At module boundaries with real dependencies where
  cheap. E.g. PGlite migrations against a fresh in-memory instance, agent-bridge
  mock fleet lifecycle, settings store round-trip.
- **E2E / smoke (<=5%):** 3-7 critical-path checks, not the regression suite.
  Smoke asserts honest behavior — where a flow is mock-gated, assert the mock
  outcome, not the real-agent outcome.

## Flaky test policy

**Flaky = P1 quarantine, not retry-into-green.**

A test that flakes is a bug in the test or the product. Quarantine it (move to
a `.flaky` directory or tag `test.skip`), file a ticket, and fix it. Do not add
retries, increase timeouts blindly, or `sleep` your way to green.

## Build script note

`build:web` runs `vite build` only (no database migrations). Lane R will
later flip Tauri's `beforeBuildCommand` from `build` to `build:web` so desktop
builds do not accidentally apply live Postgres migrations on every developer
machine. Until then, `build` keeps its existing `vite build && db:migrate`
chain for backwards compatibility.
