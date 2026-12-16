import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  validateCatalog,
  validateCatalogEntry,
  validateContractDocument,
  validateErrorResponse,
  validateSearchResponse,
} from "../src/contracts.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesRoot = path.resolve(here, "..", "contracts", "fixtures");

function readFixture(contractVersion: string, name: string): unknown {
  return JSON.parse(readFileSync(path.join(fixturesRoot, contractVersion, name), "utf8"));
}

describe("validateSearchResponse", () => {
  it("accepts the pinned valid search response fixture", () => {
    const fixture = readFixture("0.1.0", "valid/registry-search-response.json");
    expect(validateSearchResponse(fixture, "0.1.0")).toEqual({ valid: true });
  });

  it("accepts the pinned valid referral response fixture", () => {
    const fixture = readFixture("0.1.0", "valid/registry-search-response-referral.json");
    expect(validateSearchResponse(fixture, "0.1.0")).toEqual({ valid: true });
  });

  it("rejects a response missing a required field", () => {
    const result = validateSearchResponse({ results: [{ identifier: "x" }] }, "0.1.0");
    expect(result.valid).toBe(false);
  });
});

describe("validateErrorResponse", () => {
  it("accepts the pinned valid error response fixture", () => {
    const fixture = readFixture("0.1.0", "valid/error-response.json");
    expect(validateErrorResponse(fixture, "0.1.0")).toEqual({ valid: true });
  });

  it("rejects an error response missing a message", () => {
    const result = validateErrorResponse({ errorCode: "INVALID_ARGUMENT" }, "0.1.0");
    expect(result.valid).toBe(false);
  });
});

describe("OSD 0.3.0 contract fixtures", () => {
  type FixtureIndex = {
    fixtures: { path: string; schema: string; valid: boolean }[];
  };

  const fixtureIndex = readFixture("0.3.0", "index.json") as FixtureIndex;

  it("selects the OSD ARD v0.91 manifest schema", () => {
    const manifest = readFixture("0.3.0", "valid/ard.json");
    const entry = readFixture("0.3.0", "valid/catalog-entry-url.json");

    expect(validateCatalog(manifest, "0.3.0")).toEqual({ valid: true });
    expect(validateCatalogEntry(entry, "0.3.0")).toEqual({ valid: true });
  });

  it("accepts the retired namespace in search responses, manifests, and entries", () => {
    const response = readFixture("0.3.0", "valid/registry-search-response.json") as any;
    const manifest = readFixture("0.3.0", "valid/ard.json") as any;
    const entry = readFixture("0.3.0", "valid/catalog-entry-url.json") as any;
    response.results[0]["@context"].osd = "https://opensupport.directory/ns#";
    manifest.entries[0]["@context"].osd = "https://opensupport.directory/ns#";
    entry["@context"].osd = "https://opensupport.directory/ns#";

    expect(validateSearchResponse(response, "0.3.0")).toEqual({ valid: true });
    expect(validateCatalog(manifest, "0.3.0")).toEqual({ valid: true });
    expect(validateCatalogEntry(entry, "0.3.0")).toEqual({ valid: true });
    expect(entry["@context"].osd).toBe("https://opensupport.directory/ns#");
  });

  it.each(fixtureIndex.fixtures)("validates $path as $valid", (fixture) => {
    const schemaName = new URL(fixture.schema).pathname.split("/")[2];
    const document = JSON.parse(
      readFileSync(path.resolve(fixturesRoot, "0.3.0", fixture.path), "utf8"),
    ) as unknown;

    const result = validateContractDocument(schemaName, document, "0.3.0");
    expect(result.valid).toBe(fixture.valid);
    expect(result).not.toMatchObject({ skipped: true });
  });
});
