import { afterEach, describe, expect, it, vi } from "vitest";
// The code under test fetches through httpFetch (undici's own fetch); route
// it back to the global fetch so vi.stubGlobal("fetch", ...) stays the seam.
vi.mock("../src/http-fetch.js", () => ({
  httpFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));
// The brand-catalog leg fetches through guarded-fetch's own undici Agent;
// route that back to the global fetch stub too (same helper as
// brand-catalog.test.ts).
vi.mock("undici", () => import("./helpers/undici.js"));
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { LookupFn } from "../src/brand-catalog.js";
import { checkTargetVerified } from "../src/connect-gate.js";
import { ExitCode } from "../src/exit-codes.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(here, "fixtures", name), "utf8"));
}

const PUBLIC_LOOKUP: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

// candidate.example.json with its resolver annotations stripped matches the
// single entry in catalog.example.json exactly -- a verified pair.
const CANDIDATE = readFixture("candidate.example.json") as Record<string, unknown>;
const CATALOG = readFixture("catalog.example.json") as { entries: Record<string, unknown>[] };
const TARGET = CANDIDATE.url as string;
const CONTRACT_VERSION = "0.1.0";
const REGISTRY = "http://localhost:4000";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Stubs fetch: search requests get `searchResults`, anything else gets the brand catalog. */
function stubStack(searchResults: unknown[] | Response, catalog: unknown = CATALOG) {
  const fetchMock = vi.fn(async (url: string | URL) => {
    if (String(url).endsWith("/search")) {
      return searchResults instanceof Response
        ? searchResults
        : jsonResponse(200, { results: searchResults }, { "OSD-Contract-Version": CONTRACT_VERSION });
    }
    return jsonResponse(200, catalog);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const OPTIONS = {
  registry: REGISTRY,
  contractVersion: CONTRACT_VERSION,
  lookup: PUBLIC_LOOKUP,
  fetchFn: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
};

describe("checkTargetVerified", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("proceeds when the target is listed and brand-verified, querying by exact url", async () => {
    const fetchMock = stubStack([CANDIDATE]);

    const gate = await checkTargetVerified(TARGET, OPTIONS);

    expect(gate.kind).toBe("verified");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe(`${REGISTRY}/search`);
    const body = JSON.parse(String(init?.body)) as {
      query: { text: string; filter: Record<string, string> };
      federation?: string;
    };
    expect(body.query.text).toBe(TARGET);
    expect(body.query.filter).toEqual({ url: TARGET, type: "application/mcp-server-card+json" });
    // The gate must be satisfied by THIS directory's curation, never a
    // federated peer's.
    expect(body.federation).toBe("none");
  });

  it("strict well-known mode refuses a mismatched response version before brand verification", async () => {
    const fetchMock = stubStack(jsonResponse(200, { results: [CANDIDATE] }, { "OSD-Contract-Version": "9.9.9" }));
    const gate = await checkTargetVerified(TARGET, { ...OPTIONS, strict: true });
    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.GeneralError });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("strict well-known mode refuses schema-invalid success responses", async () => {
    const fetchMock = stubStack([{ score: 1, junk: true }]);
    const gate = await checkTargetVerified(TARGET, { ...OPTIONS, strict: true });
    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.GeneralError });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("strict well-known mode refuses a missing response version before brand verification", async () => {
    const fetchMock = stubStack(jsonResponse(200, { results: [CANDIDATE] }));
    const gate = await checkTargetVerified(TARGET, { ...OPTIONS, strict: true });
    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.GeneralError });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps explicit-target verification lenient about a missing response version", async () => {
    const fetchMock = stubStack(jsonResponse(200, { results: [CANDIDATE] }));
    const gate = await checkTargetVerified(TARGET, OPTIONS);
    expect(gate.kind).toBe("verified");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refuses when the single listing's url is not the exact target (never verify X and connect to Y)", async () => {
    stubStack([{ ...CANDIDATE, url: `${TARGET}/` }]);

    const gate = await checkTargetVerified(TARGET, OPTIONS);

    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.NoMatch });
    if (gate.kind === "refused") expect(gate.message).toContain("does not match the target exactly");
  });

  it("refuses with NoMatch when the target is not listed in the directory", async () => {
    stubStack([]);

    const gate = await checkTargetVerified(TARGET, OPTIONS);

    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.NoMatch });
    if (gate.kind === "refused") expect(gate.message).toContain("not listed in the directory");
  });

  it("refuses when multiple listings claim the url", async () => {
    stubStack([CANDIDATE, CANDIDATE]);

    const gate = await checkTargetVerified(TARGET, OPTIONS);

    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.GeneralError });
    if (gate.kind === "refused") expect(gate.message).toContain("ambiguous");
  });

  it("refuses with Mismatch when the brand's catalog disagrees with the listing", async () => {
    const catalog = { ...CATALOG, entries: [{ ...CATALOG.entries[0], displayName: "Renamed Support" }] };
    stubStack([CANDIDATE], catalog);

    const gate = await checkTargetVerified(TARGET, OPTIONS);

    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.Mismatch });
    if (gate.kind === "refused") expect(gate.message).toContain("mismatch");
  });

  it("refuses with NoMatch when the brand's catalog has no entry for the listing", async () => {
    const catalog = { ...CATALOG, entries: [{ ...CATALOG.entries[0], identifier: "urn:air:brand.example.com:other" }] };
    stubStack([CANDIDATE], catalog);

    const gate = await checkTargetVerified(TARGET, OPTIONS);

    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.NoMatch });
    if (gate.kind === "refused") expect(gate.message).toContain("no_match");
  });

  it("refuses when the registry rejects the url filter (older registry, HTTP 400)", async () => {
    stubStack(jsonResponse(400, { errorCode: "INVALID_ARGUMENT", message: "Unsupported filter: url" }));

    const gate = await checkTargetVerified(TARGET, OPTIONS);

    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.GeneralError });
    if (gate.kind === "refused") expect(gate.message).toContain("could not confirm the target");
  });

  it("refuses with Unreachable when the directory cannot be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connect ECONNREFUSED");
      }),
    );

    const gate = await checkTargetVerified(TARGET, OPTIONS);

    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.Unreachable });
    if (gate.kind === "refused") expect(gate.message).toContain("could not confirm the target");
  });

  it("refuses with Unreachable when the brand catalog cannot be fetched", async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith("/search")) {
        return jsonResponse(200, { results: [CANDIDATE] }, { "OSD-Contract-Version": CONTRACT_VERSION });
      }
      throw new Error("getaddrinfo ENOTFOUND brand.example.com");
    });
    vi.stubGlobal("fetch", fetchMock);

    const gate = await checkTargetVerified(TARGET, OPTIONS);

    expect(gate).toMatchObject({ kind: "refused", exitCode: ExitCode.Unreachable });
    if (gate.kind === "refused") expect(gate.message).toContain("unreachable");
  });
});
