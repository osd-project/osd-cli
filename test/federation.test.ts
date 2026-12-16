import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  federationResponse,
  makeFederationState,
  nextFederationPage,
  queryFingerprint,
  type FederationState,
} from "../src/federation.js";
import { loadDirectorySession, newDirectoryPageToken, saveDirectorySession } from "../src/federation-session.js";

const directory = {
  schemaVersion: "0.1.0" as const,
  updatedAt: "2026-01-01T00:00:00Z",
  registries: [
    { id: "a", name: "A", operator: { id: "a", name: "A", url: "https://a.example" }, searchEndpoint: "https://a.example/search", status: "active" as const },
    { id: "b", name: "B", operator: { id: "b", name: "B", url: "https://b.example" }, searchEndpoint: "https://b.example/search", status: "active" as const },
  ],
};

function item(identifier: string, url = `https://${identifier}.example/mcp`, score = 1) {
  return {
    identifier,
    displayName: identifier,
    type: "application/mcp-server-card+json",
    url,
    "@context": { osd: "https://opensupport.directory/ns#" },
    "osd:brandName": identifier,
    "osd:brandDomain": `${identifier}.example`,
    score,
    source: "https://registry.example/search",
  };
}

function state(stream: { registry: string; item: ReturnType<typeof item> }[], pageSize = 20): FederationState {
  return makeFederationState({
    directory,
    directoryUrl: "https://openservicedirectory.org/.well-known/osd-registries.json",
    registries: directory.registries,
    stream,
    coverage: { total: 2, succeeded: 2, failed: 0, skipped: 0, complete: true },
    warnings: [],
    contractVersion: "0.3.0",
    pageSize,
    fingerprint: "fingerprint",
  });
}

describe("directory federation", () => {
  it("merges identical entries and retains each registry's annotations", () => {
    const first = item("one", undefined, 0.4);
    const second = { ...item("one", undefined, 0.9), source: "https://b.example/search" };
    const current = state([{ registry: "a", item: first }, { registry: "b", item: second }]);
    const page = nextFederationPage(current);
    expect(page.results).toHaveLength(1);
    expect(page.results[0].sourceRegistries).toEqual(["a", "b"]);
    expect(page.results[0].observations.map((observation) => observation.score)).toEqual([0.4, 0.9]);
    expect(page.results[0].entry).not.toHaveProperty("score");
    expect(page.results[0].entry).not.toHaveProperty("source");
    expect(page.hasMore).toBe(false);
  });

  it("keeps different entries with one identifier as conflicts", () => {
    const current = state([
      { registry: "a", item: item("same", "https://a.example/one") },
      { registry: "b", item: item("same", "https://b.example/two") },
    ]);
    const page = nextFederationPage(current);
    expect(page.results).toHaveLength(2);
    expect(page.results[0].candidateId).not.toBe(page.results[1].candidateId);
    expect(current.conflicts).toEqual([{ identifier: "same", candidateIds: [page.results[0].candidateId, page.results[1].candidateId] }]);
  });

  it("paginates new candidates and reports later sources as updates", () => {
    const current = state([
      { registry: "a", item: item("one") },
      { registry: "b", item: item("two") },
      { registry: "a", item: item("one") },
    ], 1);
    const first = nextFederationPage(current);
    expect(first.results.map((candidate) => candidate.entry.identifier)).toEqual(["one"]);
    expect(first.hasMore).toBe(true);
    const second = nextFederationPage(current);
    expect(second.results.map((candidate) => candidate.entry.identifier)).toEqual(["two"]);
    expect(second.updates).toEqual([]);
    expect(second.hasMore).toBe(true);
    const third = nextFederationPage(current);
    expect(third.results).toEqual([]);
    expect(third.updates.map((candidate) => candidate.entry.identifier)).toEqual(["one"]);
    expect(third.updates[0].sourceRegistries).toEqual(["a"]);
    expect(third.hasMore).toBe(false);
  });

  it("refreshes a later-page conflict update with every registry observation", () => {
    const original = item("same", "https://a.example/original", 0.1);
    const variantFromB = { ...item("same", "https://b.example/variant", 0.8), source: "https://b.example/search" };
    const variantFromA = { ...item("same", "https://b.example/variant", 0.2), source: "https://a.example/search" };
    const current = state([
      { registry: "a", item: original },
      { registry: "b", item: variantFromB },
      { registry: "a", item: variantFromA },
    ], 1);

    const first = nextFederationPage(current);
    expect(first.results.map((candidate) => candidate.entry.url)).toEqual(["https://a.example/original"]);
    const second = nextFederationPage(current);
    expect(second.results).toEqual([]);
    expect(second.updates).toHaveLength(1);
    expect(second.updates[0].sourceRegistries).toEqual(["b", "a"]);
    expect(second.updates[0].observations).toEqual([
      { registry: "b", score: 0.8, source: "https://b.example/search" },
      { registry: "a", score: 0.2, source: "https://a.example/search" },
    ]);
  });

  it("binds continuation tokens to the query and persists them with restrictive permissions", async () => {
    const directoryPath = await mkdtemp(path.join(tmpdir(), "osd-federation-"));
    const previous = process.env.OSD_DIRECTORY_SESSION_DIR;
    process.env.OSD_DIRECTORY_SESSION_DIR = directoryPath;
    try {
      const current = state([{ registry: "a", item: item("one") }, { registry: "b", item: item("two") }], 1);
      nextFederationPage(current);
      const token = newDirectoryPageToken();
      await saveDirectorySession(token, current);
      const loaded = await loadDirectorySession(token, { fingerprint: "fingerprint", directoryHash: current.directoryHash });
      expect(loaded.offset).toBe(1);
      await expect(loadDirectorySession(token, { fingerprint: "other", directoryHash: current.directoryHash })).rejects.toThrow(/does not match/);
      const response = federationResponse(current, nextFederationPage(loaded), token);
      expect(response.format).toBe("osd-cli-federation");
      expect(response.pageToken).toBe(token);
    } finally {
      if (previous === undefined) delete process.env.OSD_DIRECTORY_SESSION_DIR;
      else process.env.OSD_DIRECTORY_SESSION_DIR = previous;
      await rm(directoryPath, { recursive: true, force: true });
    }
  });

  it("includes filters and page size in the query fingerprint", () => {
    const base = { text: "q", filters: ["a=b"], contractVersion: "0.3.0", pageSize: 20 };
    expect(queryFingerprint(base)).not.toBe(queryFingerprint({ ...base, pageSize: 21 }));
    expect(queryFingerprint(base)).not.toBe(queryFingerprint({ ...base, filters: ["a=c"] }));
  });
});
