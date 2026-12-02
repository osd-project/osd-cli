import { afterEach, describe, expect, it, vi } from "vitest";
// The code under test fetches through httpFetch (undici's own fetch); route
// it back to the global fetch so vi.stubGlobal("fetch", ...) stays the seam.
vi.mock("../src/http-fetch.js", () => ({
  httpFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));

/**
 * Simulates a broken installation: no usable schema directory in either the
 * repo checkout or the bundled location. The mock lives in its own test file
 * because it replaces the contracts module for every test in the file;
 * search.test.ts exercises the real one.
 */
vi.mock("../src/contracts.js", () => ({
  schemasAvailable: () => false,
  supportsLocalContractVersion: () => {
    throw new Error("must not be consulted when schemas are missing");
  },
  validateErrorResponse: vi.fn(),
  validateSearchResponse: vi.fn(),
}));

import { runSearch } from "../src/search.js";

describe("runSearch with a broken installation (schemas missing)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns schemasMissing and short-circuits before any fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await runSearch({
      target: "http://localhost:1",
      text: "airline baggage support",
      contractVersion: "0.1.0",
    });

    expect(outcome).toEqual({ kind: "schemasMissing" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
