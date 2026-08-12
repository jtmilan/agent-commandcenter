/**
 * No-op placeholder test — ensures `npm test` exits 0 when no other tests
 * exist yet. Real tests live in the __tests__ directories next to the code;
 * this file can be removed once at least one real test lands.
 *
 * Called by: `npm test` (vitest run).
 */
import { describe, it, expect } from "vitest";

describe("test runner", () => {
  it("is wired up and exits 0", () => {
    expect(true).toBe(true);
  });
});
