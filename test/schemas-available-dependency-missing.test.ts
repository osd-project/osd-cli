import { describe, expect, it, vi } from "vitest";

/**
 * Regression guard: a build that has the operation schemas but is missing a
 * transitive $ref dependency schema is a BROKEN build, not a contract-version
 * mismatch. schemasAvailable() must return false so runSearch reports
 * "schemasMissing" instead of falling through to "unsupportedContractVersion".
 *
 * The mock simulates a corrupted codegen output: the two operation schemas
 * are present for the default version (0.3.0), but one dependency schema (osd-catalog-entry) is
 * absent. Before the fix, schemasAvailable() only checked operation schemas
 * and returned true, causing the misclassification.
 */
vi.mock("../src/generated/schemas.js", () => ({
  SCHEMAS: {
    "registry-search-response": { "0.3.0": {} },
    "error-response": { "0.3.0": {} },
    "osd-ard-manifest": { "0.3.0": {} },
    "ard-entry": { "0.3.0": {} },
    // "osd-catalog-entry" intentionally absent
  },
}));

import { schemasAvailable, supportsLocalContractVersion } from "../src/contracts.js";

describe("schemasAvailable with a missing dependency schema", () => {
  it("returns false when an operation schema is present but a $ref dependency is absent", () => {
    expect(schemasAvailable()).toBe(false);
  });

  it("supportsLocalContractVersion also returns false for the same reason", () => {
    expect(supportsLocalContractVersion("0.3.0")).toBe(false);
  });
});
