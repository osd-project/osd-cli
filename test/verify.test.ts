import { afterEach, describe, expect, it, vi } from "vitest";
// Keep catalog connection checks, with a stub response below the guard.
vi.mock("undici", () => import("./helpers/undici.js"));
// Registry search still uses httpFetch.
vi.mock("../src/http-fetch.js", () => ({
  httpFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ABSENT, compareEntries, exitCodeForVerification, runVerify, verifySearchResults } from "../src/verify.js";
import { ExitCode } from "../src/exit-codes.js";
import type { LookupFn } from "../src/brand-catalog.js";
import type { SearchResultItem } from "../src/format.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function readFixture(name: string): any {
  return JSON.parse(readFileSync(path.join(here, "fixtures", name), "utf8"));
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

const CATALOG = readFixture("catalog.example.json");
const CANDIDATE = readFixture("candidate.example.json"); // carries score/source/provenance/verification
const ENTRY = CATALOG.entries[0];
const osd030Fixtures = path.resolve(here, "..", "contracts", "fixtures", "0.3.0", "valid");
const OSD_030_CATALOG = JSON.parse(readFileSync(path.join(osd030Fixtures, "ard.json"), "utf8"));
const OSD_030_CANDIDATE = {
  ...OSD_030_CATALOG.entries[0],
  score: 96,
  source: "https://registry.example.com/api/",
};

const PUBLIC_LOOKUP: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

function stubCatalog(catalog: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify(catalog), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const TRUST_MANIFEST = {
  identity: "did:web:brand.example.com",
  identityType: "did",
  provenance: [{ relation: "publishedFrom", sourceId: "urn:air:brand.example.com:build:123" }],
};

describe("compareEntries", () => {
  it("matches with reordered keys, reordered capabilities, and annotation fields stripped", () => {
    const brandEntry = clone(ENTRY);
    brandEntry.capabilities = ["osd.resolve", "osd.ask"];
    const reordered: Record<string, unknown> = {};
    for (const key of Object.keys(brandEntry).reverse()) reordered[key] = brandEntry[key];

    expect(compareEntries(CANDIDATE, reordered)).toEqual([]);
  });

  it("treats the retired OSD namespace as equivalent without mutating either entry", () => {
    const candidate = clone(OSD_030_CATALOG.entries[0]);
    const brandEntry = clone(OSD_030_CATALOG.entries[0]);
    candidate["@context"].osd = "https://opensupport.directory/ns#";

    expect(compareEntries(candidate, brandEntry)).toEqual([]);
    expect(compareEntries(brandEntry, candidate)).toEqual([]);
    expect(candidate["@context"].osd).toBe("https://opensupport.directory/ns#");
    expect(brandEntry["@context"].osd).toBe("https://openservicedirectory.org/ns#");
  });

  it("flags a URL trailing-slash difference (no normalization)", () => {
    const brandEntry = clone(ENTRY);
    brandEntry.url = `${brandEntry.url}/`;

    const diff = compareEntries(CANDIDATE, brandEntry);

    expect(diff).toEqual([{ path: "/url", registryValue: ENTRY.url, brandValue: `${ENTRY.url}/` }]);
  });

  it("marks a candidate-only field with an ABSENT brand side", () => {
    const candidate = clone(CANDIDATE);
    candidate.version = "1.2.3";

    const diff = compareEntries(candidate, ENTRY);

    expect(diff).toEqual([{ path: "/version", registryValue: "1.2.3", brandValue: ABSENT }]);
  });

  it("marks a brand-only field with an ABSENT registry side", () => {
    const brandEntry = clone(ENTRY);
    brandEntry.tags = ["shoes"];

    const diff = compareEntries(CANDIDATE, brandEntry);

    expect(diff).toEqual([{ path: "/tags", registryValue: ABSENT, brandValue: ["shoes"] }]);
  });

  it("flags trustManifest present on only one side", () => {
    const candidate = clone(CANDIDATE);
    candidate.trustManifest = clone(TRUST_MANIFEST);

    const diff = compareEntries(candidate, ENTRY);

    expect(diff).toEqual([{ path: "/trustManifest", registryValue: TRUST_MANIFEST, brandValue: ABSENT }]);
  });

  it("matches when trustManifest is identical on both sides", () => {
    const candidate = clone(CANDIDATE);
    candidate.trustManifest = clone(TRUST_MANIFEST);
    const brandEntry = clone(ENTRY);
    brandEntry.trustManifest = clone(TRUST_MANIFEST);

    expect(compareEntries(candidate, brandEntry)).toEqual([]);
  });

  it("compares trustManifest.provenance (strip is top-level only, never recursive)", () => {
    const candidate = clone(CANDIDATE);
    candidate.trustManifest = clone(TRUST_MANIFEST);
    const brandEntry = clone(ENTRY);
    brandEntry.trustManifest = clone(TRUST_MANIFEST);
    brandEntry.trustManifest.provenance[0].sourceId = "urn:air:brand.example.com:build:999";

    const diff = compareEntries(candidate, brandEntry);

    expect(diff).toHaveLength(1);
    expect(diff[0].path).toBe("/trustManifest/provenance");
  });

  it("flags capability add/remove as a mismatch", () => {
    const brandEntry = clone(ENTRY);
    brandEntry.capabilities = ["osd.ask", "osd.resolve", "osd.escalate"];

    const diff = compareEntries(CANDIDATE, brandEntry);

    expect(diff).toEqual([
      { path: "/capabilities", registryValue: ["osd.ask", "osd.resolve"], brandValue: ["osd.ask", "osd.resolve", "osd.escalate"] },
    ]);
  });

  it("strips a verification annotation left by a prior search --verify run", () => {
    expect(CANDIDATE.verification).toBeDefined();
    expect(CANDIDATE.warnings).toBeDefined();
    expect(CANDIDATE.conflicts).toBeDefined();
    expect(compareEntries(CANDIDATE, ENTRY)).toEqual([]);
  });

  it("does NOT strip annotation-vocabulary keys from the brand side (they are published entry data)", () => {
    const candidate = clone(CANDIDATE);
    delete candidate.warnings;
    const brandEntry = clone(ENTRY);
    brandEntry.warnings = ["brand-published note"];

    const diff = compareEntries(candidate, brandEntry);

    expect(diff).toEqual([{ path: "/warnings", registryValue: ABSENT, brandValue: ["brand-published note"] }]);
  });

  it("compares an annotation-vocabulary key when BOTH sides carry it (brand-published entry data)", () => {
    const candidate = clone(CANDIDATE);
    candidate.warnings = ["brand-published note"];
    const brandEntry = clone(ENTRY);
    brandEntry.warnings = ["brand-published note"];

    expect(compareEntries(candidate, brandEntry)).toEqual([]);
  });

  it("mismatches with both values shown when both sides carry the key but differ", () => {
    const candidate = clone(CANDIDATE);
    candidate.warnings = ["registry-side note"];
    const brandEntry = clone(ENTRY);
    brandEntry.warnings = ["brand-published note"];

    const diff = compareEntries(candidate, brandEntry);

    expect(diff).toEqual([
      { path: "/warnings", registryValue: ["registry-side note"], brandValue: ["brand-published note"] },
    ]);
  });

  it("never treats a real \"ABSENT\" string value as the missing-side marker", () => {
    const candidate = clone(CANDIDATE);
    candidate.description = "ABSENT";
    const brandEntry = clone(ENTRY);
    brandEntry.description = "ABSENT";
    brandEntry.displayName = "Different";

    const diff = compareEntries(candidate, brandEntry);

    expect(diff).toEqual([
      { path: "/displayName", registryValue: ENTRY.displayName, brandValue: "Different" },
    ]);
  });
});

describe("runVerify", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("verifies a candidate that structurally matches the brand catalog entry", async () => {
    stubCatalog(CATALOG);

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("verified");
    if (outcome.kind === "verified") {
      expect(outcome.catalogUrl).toBe("https://brand.example.com/api/mcp/ai-catalog.json");
    }
  });

  it("verifies a 0.3.0 candidate using namespaced brand terms and ard.json", async () => {
    stubCatalog(OSD_030_CATALOG);

    const outcome = await runVerify({
      candidate: OSD_030_CANDIDATE,
      contractVersion: "0.3.0",
      lookup: PUBLIC_LOOKUP,
    });

    expect(outcome).toEqual({
      kind: "verified",
      catalogUrl: "https://example.com/.well-known/ard.json",
    });
  });

  it.each(["candidate", "catalog"])("verifies when only the %s uses the retired namespace", async (legacySide) => {
    const candidate = clone(OSD_030_CANDIDATE);
    const catalog = clone(OSD_030_CATALOG);
    if (legacySide === "candidate") {
      candidate["@context"].osd = "https://opensupport.directory/ns#";
    } else {
      catalog.entries[0]["@context"].osd = "https://opensupport.directory/ns#";
    }
    stubCatalog(catalog);

    const outcome = await runVerify({ candidate, contractVersion: "0.3.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("verified");
  });

  it.each(["candidate", "catalog"])(
    "rejects %s array members that become duplicates after namespace normalization",
    async (duplicateSide) => {
      const candidate = clone(OSD_030_CANDIDATE);
      const catalog = clone(OSD_030_CATALOG);
      const legacyEntry = clone(OSD_030_CATALOG.entries[0]);
      legacyEntry["@context"].osd = "https://opensupport.directory/ns#";
      const duplicates = [legacyEntry, clone(OSD_030_CATALOG.entries[0])];
      if (duplicateSide === "candidate") {
        candidate.extension = duplicates;
      } else {
        catalog.entries[0].extension = duplicates;
      }
      const fetchMock = stubCatalog(catalog);

      const outcome = await runVerify({ candidate, contractVersion: "0.3.0", lookup: PUBLIC_LOOKUP });

      expect(outcome.kind).toBe(duplicateSide === "candidate" ? "invalidCandidate" : "malformedCatalog");
      if (duplicateSide === "candidate") expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("uses the 0.1.0 metadata brand domain when a stray namespaced term is present", async () => {
    const candidate = clone(CANDIDATE);
    candidate["osd:brandDomain"] = "evil.example.com";
    stubCatalog(CATALOG);

    const outcome = await runVerify({ candidate, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("mismatch");
    if (outcome.kind === "mismatch") {
      expect(outcome.catalogUrl).toBe("https://brand.example.com/api/mcp/ai-catalog.json");
      expect(outcome.diff).toContainEqual({
        path: "/osd:brandDomain",
        registryValue: "evil.example.com",
        brandValue: ABSENT,
      });
    }
  });

  it("returns mismatch with a field-level diff when the same-identifier entry differs", async () => {
    const catalog = clone(CATALOG);
    catalog.entries[0].url = "https://brand.example.com/api/mcp/other-card";
    stubCatalog(catalog);

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("mismatch");
    if (outcome.kind === "mismatch") {
      expect(outcome.diff).toEqual([
        { path: "/url", registryValue: ENTRY.url, brandValue: "https://brand.example.com/api/mcp/other-card" },
      ]);
    }
  });

  it("diffs against the same-identifier entry in a multi-entry catalog, not entries[0]", async () => {
    const other = clone(ENTRY);
    other.identifier = "urn:air:brand.example.com:support:other";
    const sameId = clone(ENTRY);
    sameId.displayName = "Renamed Support";
    stubCatalog({ specVersion: "1.0", entries: [other, sameId] });

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("mismatch");
    if (outcome.kind === "mismatch") {
      expect(outcome.diff).toEqual([
        { path: "/displayName", registryValue: ENTRY.displayName, brandValue: "Renamed Support" },
      ]);
    }
  });

  it("verifies when the matching entry is not entries[0]", async () => {
    const other = clone(ENTRY);
    other.identifier = "urn:air:brand.example.com:support:other";
    stubCatalog({ specVersion: "1.0", entries: [other, clone(ENTRY)] });

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("verified");
  });

  it("returns noMatch when no catalog entry shares the candidate identifier", async () => {
    const other = clone(ENTRY);
    other.identifier = "urn:air:brand.example.com:support:other";
    stubCatalog({ specVersion: "1.0", entries: [other] });

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("noMatch");
  });

  it("returns noMatch for an empty catalog entries array", async () => {
    stubCatalog({ specVersion: "1.0", entries: [] });

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("noMatch");
  });

  it("returns malformedCatalog when the catalog has duplicate array members", async () => {
    const catalog = clone(CATALOG);
    catalog.entries[0].capabilities = ["osd.ask", "osd.ask", "osd.resolve"];
    stubCatalog(catalog);

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("malformedCatalog");
    if (outcome.kind === "malformedCatalog") {
      expect(outcome.message).toContain("duplicate");
    }
  });

  it("returns invalidCandidate when the candidate has duplicate array members, before fetching", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const candidate = clone(CANDIDATE);
    candidate.capabilities = ["osd.ask", "osd.ask", "osd.resolve"];

    const outcome = await runVerify({ candidate, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("invalidCandidate");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns malformedCatalog when the fetched body is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>portal</html>", { status: 200, headers: { "content-type": "application/json" } })),
    );

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("malformedCatalog");
  });

  it("returns malformedCatalog when the catalog fails schema validation", async () => {
    stubCatalog({ entries: CATALOG.entries }); // missing specVersion

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("malformedCatalog");
  });

  it("returns invalidCandidate for a candidate missing identifier, before fetching", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const candidate = clone(CANDIDATE);
    delete candidate.identifier;

    const outcome = await runVerify({ candidate, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("invalidCandidate");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns invalidCandidate for a candidate missing metadata.osd.brandDomain, before fetching", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const candidate = clone(CANDIDATE);
    delete candidate.metadata;

    const outcome = await runVerify({ candidate, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("invalidCandidate");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns unsupportedContractVersion before any lookup or fetch", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const lookup = vi.fn(PUBLIC_LOOKUP);

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.2.0", lookup });

    expect(outcome).toEqual({ kind: "unsupportedContractVersion", contractVersion: "0.2.0" });
    expect(lookup).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("propagates unreachable from the brand fetch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not found", { status: 404 })),
    );

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("404");
    }
  });

  it("maps an invalid brandDomain to invalidCandidate, not unreachable", async () => {
    const candidate = clone(CANDIDATE);
    candidate.metadata.osd.brandDomain = "not a hostname!";

    const outcome = await runVerify({ candidate, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("invalidCandidate");
  });

  it("verdicts mismatch (not noMatch) when trustManifest is present on the candidate only", async () => {
    const candidate = clone(CANDIDATE);
    candidate.trustManifest = clone(TRUST_MANIFEST);
    stubCatalog(CATALOG);

    const outcome = await runVerify({ candidate, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("mismatch");
    if (outcome.kind === "mismatch") {
      expect(outcome.diff).toEqual([{ path: "/trustManifest", registryValue: TRUST_MANIFEST, brandValue: ABSENT }]);
    }
  });

  it("verifies when trustManifest is identical on both sides", async () => {
    const candidate = clone(CANDIDATE);
    candidate.trustManifest = clone(TRUST_MANIFEST);
    const catalog = clone(CATALOG);
    catalog.entries[0].trustManifest = clone(TRUST_MANIFEST);
    stubCatalog(catalog);

    const outcome = await runVerify({ candidate, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("verified");
  });

  it("returns malformedCatalog for a catalog nested beyond the comparison depth guard", async () => {
    let deep: unknown = "bottom";
    for (let i = 0; i < 600; i++) deep = { nested: deep };
    const catalog = clone(CATALOG);
    catalog.entries[0].metadata.deep = deep;
    stubCatalog(catalog);

    const outcome = await runVerify({ candidate: CANDIDATE, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("malformedCatalog");
    if (outcome.kind === "malformedCatalog") {
      expect(outcome.message).toContain("too deeply");
    }
  });

  it("returns invalidCandidate for a candidate nested beyond the comparison depth guard, before fetching", async () => {
    const fetchMock = stubCatalog(CATALOG);
    let deep: unknown = "bottom";
    for (let i = 0; i < 600; i++) deep = { nested: deep };
    const candidate = clone(CANDIDATE);
    candidate.metadata.deep = deep;

    const outcome = await runVerify({ candidate, contractVersion: "0.1.0", lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("invalidCandidate");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("verifySearchResults", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeResult(overrides: Record<string, unknown> = {}): SearchResultItem {
    const base = clone(CANDIDATE);
    delete base.provenance;
    delete base.verification;
    return { ...base, ...overrides };
  }

  it("fetches once per distinct brandDomain and annotates every result", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const results = [makeResult(), makeResult()];

    await verifySearchResults(results, "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results[0].verification).toMatchObject({ verdict: "verified" });
    expect(results[1].verification).toMatchObject({ verdict: "verified" });
  });

  it("uses the 0.1.0 metadata brand domain when a result has both forms", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const result = makeResult({ "osd:brandDomain": "evil.example.com" });

    await verifySearchResults([result], "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(String((fetchMock.mock.calls[0] as unknown as [string])[0])).toBe(
      "https://brand.example.com/api/mcp/ai-catalog.json",
    );
    expect(result.verification).toMatchObject({ verdict: "mismatch" });
  });

  it("annotates mismatch without altering the result fields", async () => {
    const catalog = clone(CATALOG);
    catalog.entries[0].displayName = "Different Name";
    stubCatalog(catalog);
    const results = [makeResult()];

    await verifySearchResults(results, "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(results[0].verification).toMatchObject({ verdict: "mismatch" });
    expect(results[0].displayName).toBe(ENTRY.displayName);
  });

  it("makes zero fetches for an empty results page", async () => {
    const fetchMock = stubCatalog(CATALOG);

    await verifySearchResults([], "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("annotates results missing brandDomain as invalid without fetching them", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const result = makeResult();
    delete (result as any).metadata;

    await verifySearchResults([result], "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(result.verification).toMatchObject({ verdict: "invalid" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("annotates unreachable when the brand catalog cannot be fetched", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    const results = [makeResult()];

    await verifySearchResults(results, "0.1.0", { lookup: PUBLIC_LOOKUP });

    // catalogUrl must survive into the annotation: the human formatter only
    // renders the structural-match disclosure note when it is present.
    expect(results[0].verification).toMatchObject({
      verdict: "unreachable",
      catalogUrl: "https://brand.example.com/api/mcp/ai-catalog.json",
    });
  });

  it("annotates malformed when the fetched catalog fails validation", async () => {
    stubCatalog({ nope: true });
    const results = [makeResult()];

    await verifySearchResults(results, "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(results[0].verification).toMatchObject({ verdict: "malformed" });
  });

  it("verifies results across different brandDomains independently", async () => {
    const other = makeResult({
      identifier: "urn:air:other.example.com:support:mcp-server",
      metadata: { osd: { brandName: "Other", brandDomain: "other.example.com" } },
    });
    const otherCatalog = clone(CATALOG);
    otherCatalog.entries[0].identifier = "urn:air:other.example.com:support:mcp-server";
    otherCatalog.entries[0].metadata.osd.brandName = "Other";
    otherCatalog.entries[0].metadata.osd.brandDomain = "other.example.com";
    otherCatalog.entries[0].url = "https://other.example.com/api/mcp/server-card";
    other.url = "https://other.example.com/api/mcp/server-card";
    const fetchMock = vi.fn(async (url: string | URL) => {
      const catalog = String(url).includes("other.example.com") ? otherCatalog : CATALOG;
      return new Response(JSON.stringify(catalog), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const results = [makeResult(), other];
    await verifySearchResults(results, "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(results[0].verification).toMatchObject({ verdict: "verified" });
    expect(results[1].verification).toMatchObject({ verdict: "verified" });
  });

  it("dedups fetches for brandDomains that differ only in case or trailing dot", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const results = [
      makeResult(),
      makeResult({ metadata: { osd: { brandName: "Example", brandDomain: "BRAND.example.com." } } }),
    ];

    await verifySearchResults(results, "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results[0].verification).toMatchObject({ verdict: "verified" });
    // The brand publishes brandDomain lowercase, so the differently-spelled
    // candidate differs in that compared field.
    expect(results[1].verification).toMatchObject({ verdict: "mismatch" });
  });

  it("annotates a schema-invalid result as invalid even when the fetch succeeds", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const result = makeResult();
    delete (result as any).identifier;

    await verifySearchResults([result], "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(result.verification).toMatchObject({ verdict: "invalid" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("annotates a result with duplicate array members as invalid", async () => {
    stubCatalog(CATALOG);
    const result = makeResult({ capabilities: ["osd.ask", "osd.ask", "osd.resolve"] });

    await verifySearchResults([result], "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(result.verification).toMatchObject({ verdict: "invalid" });
    expect((result.verification as any).detail).toContain("duplicate");
  });

  it("skips non-object results without throwing (a schema-invalid registry response is tolerated upstream)", async () => {
    const fetchMock = stubCatalog(CATALOG);
    const results = ["not-an-object", 42, null] as unknown as SearchResultItem[];

    await expect(verifySearchResults(results, "0.1.0", { lookup: PUBLIC_LOOKUP })).resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("exitCodeForVerification", () => {
  const item = (verdict?: string): SearchResultItem =>
    ({ verification: verdict === undefined ? undefined : { verdict } }) as SearchResultItem;

  it.each([
    ["no results", [], ExitCode.Success],
    ["all verified", [item("verified"), item("verified")], ExitCode.Success],
    ["unannotated results", [item(), item()], ExitCode.Success],
    ["no_match", [item("no_match")], ExitCode.NoMatch],
    ["mismatch", [item("mismatch")], ExitCode.Mismatch],
    ["unreachable", [item("unreachable")], ExitCode.GeneralError],
    ["invalid", [item("invalid")], ExitCode.GeneralError],
    ["malformed", [item("malformed")], ExitCode.GeneralError],
    // Precedence: mismatch short-circuits everything; no_match beats the
    // inconclusive verdicts regardless of order; verified never counts.
    ["mismatch beats no_match", [item("no_match"), item("mismatch")], ExitCode.Mismatch],
    ["no_match beats unreachable (no_match first)", [item("no_match"), item("unreachable")], ExitCode.NoMatch],
    ["no_match beats unreachable (unreachable first)", [item("unreachable"), item("no_match")], ExitCode.NoMatch],
    ["verified does not mask no_match", [item("verified"), item("no_match")], ExitCode.NoMatch],
  ])("%s -> %d", (_name, results, expected) => {
    expect(exitCodeForVerification(results as SearchResultItem[])).toBe(expected);
  });

  it("skips non-object results without throwing", () => {
    expect(exitCodeForVerification(["not-an-object", 42, null] as unknown as SearchResultItem[])).toBe(
      ExitCode.Success,
    );
  });
});
