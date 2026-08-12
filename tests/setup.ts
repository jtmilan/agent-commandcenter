/**
 * Vitest global setup — extends matchers with @testing-library/jest-dom
 * (toBeInTheDocument, toHaveTextContent, etc.) so every test file gets them
 * without a per-file import.
 *
 * Called by: vitest.config.ts setupFiles entry.
 */
import "@testing-library/jest-dom";
