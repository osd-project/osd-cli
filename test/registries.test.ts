import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/http-fetch.js", () => ({ httpFetch: vi.fn() }));
vi.mock("../src/search.js", () => ({ runSearch: vi.fn() }));
vi.mock("../src/guarded-fetch.js", async () => ({
  ...(await vi.importActual("../src/guarded-fetch.js")),
  createGuardedFetch: () => ({
    fetchFn: (input: RequestInfo | URL, init?: RequestInit) => httpFetch(input, init),
    close: async () => undefined,
  }),
}));

import { httpFetch } from "../src/http-fetch.js";
import { runSearch, type RunSearchOptions, type SearchOutcome } from "../src/search.js";
import { fetchWellKnownRegistries, firstVerified, runFanOutSearch } from "../src/registries.js";
import type { GateOutcome } from "../src/connect-gate.js";
import { ExitCode } from "../src/exit-codes.js";

const LIST_URL = "https://list.example/osd-registries.json";
// Every host resolves publicly except private.example.
const lookup = async (host: string) => (host === "private.example" ? ["10.0.0.1"] : ["93.184.216.34"]);

function serveList(body: unknown) {
  vi.mocked(httpFetch).mockResolvedValueOnce(new Response(JSON.stringify(body)));
}

const ok = (scores: number[], contractVersion: string | null = "0.3.0"): SearchOutcome => ({
  kind: "success",
  contractVersion,
  validation: [],
  response: { results: scores.map((score) => ({ score })) } as never,
});

const searchOptions = { text: "q", contractVersion: "0.3.0" };
const unsupported = (): SearchOutcome => ({
  kind: "error",
  status: 406,
  contractVersion: null,
  error: { errorCode: "UNSUPPORTED_CONTRACT_VERSION", message: "unsupported" },
});
const record = (id: string, searchEndpoint: string, status: "active" | "suspended" = "active") => ({
  id,
  name: id,
  operator: { id: "operator", name: "Operator", url: "https://operator.example" },
  searchEndpoint,
  status,
});
const directory = (registries: unknown[]) => ({
  schemaVersion: "0.1.0",
  updatedAt: "2026-01-01T00:00:00Z",
  registries,
});

afterEach(() => vi.resetAllMocks());

describe("fetchWellKnownRegistries", () => {
  it("returns the complete search endpoint of every active entry", async () => {
    serveList(directory([
      record("a", "https://a.example/search"),
      record("b", "https://b.example/v2/query"),
      record("c", "https://c.example/search", "suspended"),
    ]));
    const result = await fetchWellKnownRegistries(LIST_URL, lookup);
    expect(result.endpoints).toEqual(["https://a.example/search", "https://b.example/v2/query"]);
    expect(result.skipped).toEqual([]);
    expect(result.active.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(result.directory.registries).toHaveLength(3);
  });

  it("skips unsafe active entries instead of failing the whole list", async () => {
    serveList(directory([
      record("private", "https://private.example/search"),
      record("good", "https://good.example/search"),
    ]));
    const { endpoints, skipped } = await fetchWellKnownRegistries(LIST_URL, lookup);
    expect(endpoints).toEqual(["https://good.example/search"]);
    expect(skipped).toHaveLength(1);
    expect(skipped.join("\n")).toContain("private and reserved addresses are refused");
  });

  it("rejects malformed entries and unknown properties using the directory schema", async () => {
    serveList(directory([{ ...record("bad", "https://bad.example/search"), extra: true }]));
    await expect(fetchWellKnownRegistries(LIST_URL, lookup)).rejects.toThrow(/additional properties|schema validation failed/);
  });

  it("rejects an unsupported directory schemaVersion before consuming entries", async () => {
    serveList({ ...directory([record("a", "https://a.example/search")]), schemaVersion: "0.2.0" });
    await expect(fetchWellKnownRegistries(LIST_URL, lookup)).rejects.toThrow(/unsupported directory schemaVersion 0.2.0/);
    expect(httpFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects duplicate ids and inconsistent operator records", async () => {
    serveList(directory([record("same", "https://a.example/search"), record("same", "https://b.example/search")]));
    await expect(fetchWellKnownRegistries(LIST_URL, lookup)).rejects.toThrow(/duplicate registry id/);
  });

  it("fails with the --target hint when `registries` is not an array", async () => {
    serveList({ schemaVersion: "0.1.0", updatedAt: "2026-01-01T00:00:00Z", registries: { a: 1 } });
    await expect(fetchWellKnownRegistries(LIST_URL, lookup)).rejects.toThrow(/must be array.*use --target/);
  });

  it("fails when no usable active entry is left", async () => {
    serveList(directory([record("private", "https://private.example/search")]));
    await expect(fetchWellKnownRegistries(LIST_URL, lookup)).rejects.toThrow(/no usable active registries/);
  });

  it("refuses a private list URL before fetching it", async () => {
    await expect(fetchWellKnownRegistries("https://private.example/list.json", lookup)).rejects.toThrow(/refused/);
    expect(httpFetch).not.toHaveBeenCalled();
  });

  it("does not follow redirects when fetching the well-known list", async () => {
    vi.mocked(httpFetch).mockRejectedValueOnce(new TypeError("redirect refused"));
    await expect(fetchWellKnownRegistries(LIST_URL, lookup)).rejects.toThrow(/redirect refused/);
    expect(httpFetch).toHaveBeenCalledWith(
      new URL(LIST_URL),
      expect.objectContaining({ method: "GET", redirect: "error" }),
    );
  });

  it.each([
    ["body stream failure", new Error("stream failed")],
    ["aborted body stream", new DOMException("The operation was aborted", "AbortError")],
  ])("maps a %s to exit 4", async (_name, error) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(error); },
    });
    vi.mocked(httpFetch).mockResolvedValueOnce(new Response(body, { status: 200 }));
    await expect(fetchWellKnownRegistries(LIST_URL, lookup)).rejects.toMatchObject({
      name: "WellKnownRegistryError",
      exitCode: ExitCode.Unreachable,
    });
  });

  it("keeps JSON syntax errors as exit 1", async () => {
    vi.mocked(httpFetch).mockResolvedValueOnce(new Response("not json", { status: 200 }));
    await expect(fetchWellKnownRegistries(LIST_URL, lookup)).rejects.toMatchObject({
      name: "WellKnownRegistryError",
      exitCode: ExitCode.GeneralError,
    });
  });

  it("maps a stalled well-known list DNS preflight to exit 4", async () => {
    const hangingLookup = () => new Promise<string[]>(() => {});
    await expect(fetchWellKnownRegistries(LIST_URL, hangingLookup, undefined, 25)).rejects.toMatchObject({
      name: "WellKnownRegistryError",
      exitCode: ExitCode.Unreachable,
      message: expect.stringContaining("timed out"),
    });
    expect(httpFetch).not.toHaveBeenCalled();
  });

  it("skips an active entry whose DNS preflight stalls without blocking healthy entries", async () => {
    serveList(directory([
      record("stalled", "https://stalled.example/search"),
      record("good", "https://good.example/search"),
    ]));
    const selectiveLookup = (host: string) =>
      host === "stalled.example" ? new Promise<string[]>(() => {}) : Promise.resolve(["93.184.216.34"]);
    const result = await fetchWellKnownRegistries(LIST_URL, selectiveLookup, undefined, 25);
    expect(result.endpoints).toEqual(["https://good.example/search"]);
    expect(result.active.map((entry) => entry.id)).toEqual(["good"]);
    expect(result.skipped).toEqual(["stalled (https://stalled.example/search): timed out"]);
  });

  it("rejects an out-of-range port in searchEndpoint with exit 1 instead of a raw TypeError", async () => {
    serveList(directory([
      record("badport", "https://a.example:99999/search"),
      record("good", "https://good.example/search"),
    ]));
    await expect(fetchWellKnownRegistries(LIST_URL, lookup)).rejects.toMatchObject({
      name: "WellKnownRegistryError",
      exitCode: ExitCode.GeneralError,
      message: expect.stringContaining("invalid searchEndpoint"),
    });
  });

  it("skips local origin DNS preflight for proxied list and active entries", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:8080");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("http_proxy", "");
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
    try {
      const throwingLookup = vi.fn(async (host: string): Promise<string[]> => {
        throw new Error(`origin lookup should not be called for ${host}`);
      });
      serveList(directory([
        record("a", "https://a.example/search"),
        record("b", "https://b.example/search"),
      ]));
      const result = await fetchWellKnownRegistries(LIST_URL, throwingLookup);
      expect(result.endpoints).toEqual(["https://a.example/search", "https://b.example/search"]);
      expect(result.skipped).toEqual([]);
      expect(throwingLookup).not.toHaveBeenCalled();

      vi.mocked(runSearch).mockResolvedValueOnce(ok([2])).mockResolvedValueOnce(ok([1]));
      const fanOut = await runFanOutSearch(result.endpoints, searchOptions, 10_000, result.active, throwingLookup);
      expect(fanOut.outcome.kind).toBe("success");
      expect(fanOut.failures).toEqual([]);
      expect(throwingLookup).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps bounded origin DNS preflight for NO_PROXY entries while skipping it for proxied ones", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:8080");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("http_proxy", "");
    vi.stubEnv("NO_PROXY", "private.example");
    vi.stubEnv("no_proxy", "");
    try {
      const selectiveLookup = vi.fn(async (host: string): Promise<string[]> => {
        if (host === "private.example") return ["10.0.0.1"];
        throw new Error(`origin lookup should not be called for ${host}`);
      });
      serveList(directory([
        record("direct-private", "https://private.example/search"),
        record("proxied-good", "https://good.example/search"),
      ]));
      const result = await fetchWellKnownRegistries(LIST_URL, selectiveLookup);
      expect(result.endpoints).toEqual(["https://good.example/search"]);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]).toContain("private and reserved addresses are refused");
      expect(selectiveLookup).toHaveBeenCalledTimes(1);
      expect(selectiveLookup).toHaveBeenCalledWith("private.example");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses an invalid proxy configuration with exit 4 before fetching", async () => {
    vi.stubEnv("HTTPS_PROXY", "socks5://127.0.0.1:1080");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("http_proxy", "");
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");
    try {
      const throwingLookup = vi.fn(async (): Promise<string[]> => {
        throw new Error("origin lookup should not be called");
      });
      await expect(fetchWellKnownRegistries(LIST_URL, throwingLookup)).rejects.toMatchObject({
        name: "WellKnownRegistryError",
        exitCode: ExitCode.Unreachable,
        message: expect.stringContaining("unsupported scheme"),
      });
      expect(httpFetch).not.toHaveBeenCalled();
      expect(throwingLookup).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("runFanOutSearch", () => {
  it("preserves registry order, posts to each endpoint as listed, and reports why a directory failed", async () => {
    vi.mocked(runSearch).mockImplementation(async ({ searchUrl }: RunSearchOptions) =>
      searchUrl!.includes("b.example") ? { kind: "unreachable", message: "could not reach b: down" } : ok([1, 3]),
    );
    const { outcome, failures } = await runFanOutSearch(["https://a.example/search", "https://b.example/v2/query"], searchOptions);
    expect(outcome.kind === "success" && outcome.response.results.map((r) => r.score)).toEqual([1, 3]);
    expect(failures).toEqual(["https://b.example/v2/query: could not reach b: down"]);
    expect(vi.mocked(runSearch).mock.calls.map(([o]) => o.searchUrl)).toEqual([
      "https://a.example/search",
      "https://b.example/v2/query",
    ]);
  });

  it("skips a directory whose response does not validate or uses another contract version", async () => {
    vi.mocked(runSearch).mockImplementation(async ({ searchUrl }: RunSearchOptions) => {
      if (searchUrl!.includes("bad")) return { ...ok([9]), validation: ["/results/0 must have identifier"] } as SearchOutcome;
      if (searchUrl!.includes("old")) return ok([8], "0.1.0");
      return ok([2]);
    });
    const { outcome, failures } = await runFanOutSearch(
      ["https://good.example/search", "https://bad.example/search", "https://old.example/search"],
      searchOptions,
    );
    expect(outcome.kind === "success" && outcome.response.results.map((r) => r.score)).toEqual([2]);
    expect(outcome.kind === "success" && outcome.validation).toEqual([]);
    expect(failures).toEqual([
      "https://bad.example/search: response did not validate against the contract: /results/0 must have identifier",
      "https://old.example/search: answered with contract version 0.1.0",
    ]);
  });

  it("skips a directory that does not answer within the timeout", async () => {
    vi.mocked(runSearch).mockImplementation(({ searchUrl, signal }: RunSearchOptions) =>
      searchUrl!.includes("hang")
        ? new Promise((resolve) =>
            signal!.addEventListener("abort", () => resolve({ kind: "unreachable", message: "timed out" })),
          )
        : Promise.resolve(ok([1])),
    );
    const started = Date.now();
    const { outcome, failures } = await runFanOutSearch(
      ["https://good.example/search", "https://hang.example/search"],
      searchOptions,
      50,
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(outcome.kind).toBe("success");
    expect(failures).toEqual(["https://hang.example/search: timed out"]);
  });

  it.each([null, "0.1.0"])("classifies missing/mismatched response versions as exit 1 (response version %s)", async (version) => {
    vi.mocked(runSearch).mockResolvedValue(ok([1], version));
    const { outcome } = await runFanOutSearch(["https://a.example/search"], searchOptions);
    expect(outcome).toMatchObject({ kind: "allFailed", exitCode: ExitCode.GeneralError });
  });

  it("reserves exit 3 for explicit unsupported-version errors from every directory", async () => {
    vi.mocked(runSearch).mockResolvedValue(unsupported());
    const { outcome } = await runFanOutSearch(["https://a.example/search", "https://b.example/search"], searchOptions);
    expect(outcome).toMatchObject({ kind: "allFailed", exitCode: ExitCode.UnsupportedContractVersion });
  });

  it("does not turn a mixed explicit rejection and version mismatch into exit 3", async () => {
    vi.mocked(runSearch).mockResolvedValueOnce(unsupported()).mockResolvedValueOnce(ok([1], null));
    const { outcome } = await runFanOutSearch(["https://a.example/search", "https://b.example/search"], searchOptions);
    expect(outcome).toMatchObject({ kind: "allFailed", exitCode: ExitCode.GeneralError });
  });

  it("classifies all unreachable directories as exit 4 and mixed failures as exit 1", async () => {
    vi.mocked(runSearch).mockResolvedValue({ kind: "unreachable", message: "down" });
    expect((await runFanOutSearch(["https://a.example/search"], searchOptions)).outcome).toMatchObject({ kind: "allFailed", exitCode: ExitCode.Unreachable });
    vi.mocked(runSearch).mockResolvedValueOnce({ kind: "unreachable", message: "down" }).mockResolvedValueOnce(ok([1], null));
    expect((await runFanOutSearch(["https://a.example/search", "https://b.example/search"], searchOptions)).outcome).toMatchObject({ kind: "allFailed", exitCode: ExitCode.GeneralError });
  });

  it("uses federation none and consumes registry page tokens internally", async () => {
    vi.mocked(runSearch)
      .mockResolvedValueOnce({ ...ok([1]), response: { results: [{ score: 1 }], pageToken: "next" } } as SearchOutcome)
      .mockResolvedValueOnce(ok([2]));
    const { outcome } = await runFanOutSearch(["https://a.example/search"], { ...searchOptions, federation: "none" });
    expect(outcome.kind === "success" && outcome.response.results.map((result) => result.score)).toEqual([1, 2]);
    const calls = vi.mocked(runSearch).mock.calls.map(([options]) => options);
    expect(calls[0]).toMatchObject({ federation: "none", pageSize: 100, pageToken: undefined });
    expect(calls[1]).toMatchObject({ pageToken: "next", pageSize: 100 });
  });

  it("treats a directory whose search throws as a failure, not a crash", async () => {
    vi.mocked(runSearch).mockImplementation(async ({ searchUrl }: RunSearchOptions) => {
      if (searchUrl!.includes("boom")) throw new Error("body aborted");
      return ok([1]);
    });
    const { failures } = await runFanOutSearch(["https://good.example/search", "https://boom.example/search"], searchOptions);
    expect(failures).toEqual(["https://boom.example/search: could not read https://boom.example/search: body aborted"]);
  });
});

describe("firstVerified", () => {
  const later = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
  const refused = (message: string, exitCode: ExitCode): GateOutcome => ({ kind: "refused", message, exitCode });

  it("returns as soon as any directory verifies, with the index of the one that vouched", async () => {
    const started = Date.now();
    const result = await firstVerified([later(1000, refused("slow", ExitCode.NoMatch)), later(5, { kind: "verified" })]);
    expect(result).toEqual({ gate: { kind: "verified" }, index: 1 });
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("prefers a real verdict over an unreachable directory when none verify", async () => {
    const result = await firstVerified([
      later(1, refused("could not confirm", ExitCode.Unreachable)),
      later(5, refused("mismatch", ExitCode.Mismatch)),
    ]);
    expect(result).toEqual({ gate: refused("mismatch", ExitCode.Mismatch), index: 1 });
  });

  it("reports the first directory's refusal when all refusals are alike", async () => {
    const result = await firstVerified([later(20, refused("first", ExitCode.NoMatch)), later(1, refused("second", ExitCode.NoMatch))]);
    expect(result.gate).toEqual(refused("first", ExitCode.NoMatch));
  });

  it("turns a check that throws into an unreachable refusal", async () => {
    const result = await firstVerified([Promise.reject(new Error("socket hang up"))]);
    expect(result.gate).toEqual(refused("the directory could not confirm the target: socket hang up", ExitCode.Unreachable));
  });

  it("refuses an empty list of checks", async () => {
    await expect(firstVerified([])).rejects.toThrow(/at least one/);
  });
});
