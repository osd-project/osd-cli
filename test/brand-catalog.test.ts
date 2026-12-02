import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The response seam sits below the guard; connection checks still execute.
vi.mock("undici", () => import("./helpers/undici.js"));
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { fetchBrandCatalog, type LookupFn } from "../src/brand-catalog.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(here, "fixtures", name), "utf8"));
}

const PUBLIC_LOOKUP: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

function catalogResponse(): Response {
  return new Response(JSON.stringify(readFixture("catalog.example.json")), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("fetchBrandCatalog", () => {
  beforeEach(() => vi.stubEnv("OSD_ALLOW_PRIVATE", undefined));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("fetches https://<brandDomain>/api/mcp/ai-catalog.json with redirects disabled", async () => {
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.catalogUrl).toBe("https://brand.example.com/api/mcp/ai-catalog.json");
      expect(JSON.parse(outcome.body)).toHaveProperty("specVersion", "1.0");
    }
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe("https://brand.example.com/api/mcp/ai-catalog.json");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("fetches the ARD v0.91 well-known path", async () => {
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchBrandCatalog("brand.example.com", "0.3.0", { lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.catalogUrl).toBe("https://brand.example.com/.well-known/ard.json");
    }
    expect(String((fetchMock.mock.calls[0] as unknown as [string])[0])).toBe(
      "https://brand.example.com/.well-known/ard.json",
    );
  });

  it("accepts mixed-case input and canonicalizes to lowercase", async () => {
    const lookup = vi.fn(PUBLIC_LOOKUP);
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchBrandCatalog("BRAND.Example.COM.", "0.1.0", { lookup });

    expect(outcome.kind).toBe("ok");
    expect(lookup).toHaveBeenCalledWith("brand.example.com", { all: true });
  });

  it("normalizes a single trailing dot before lookup and fetch", async () => {
    const lookup = vi.fn(PUBLIC_LOOKUP);
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchBrandCatalog("brand.example.com.", "0.1.0", { lookup });

    expect(outcome.kind).toBe("ok");
    expect(lookup).toHaveBeenCalledWith("brand.example.com", { all: true });
    expect(String((fetchMock.mock.calls[0] as unknown as [string])[0])).toBe(
      "https://brand.example.com/api/mcp/ai-catalog.json",
    );
  });

  it.each([
    "127.0.0.1",
    "2130706433",
    "0x7f000001",
    "1.2.3.4",
    "1.2.3.4.5",
    "localhost",
    "example.com:8080",
    "user@example.com",
    "[::1]",
    "exam ple.com",
    "-bad-label.com",
    "bad-label-.com",
  ])("rejects invalid brandDomain %j before any lookup or fetch", async (brandDomain) => {
    const lookup = vi.fn(PUBLIC_LOOKUP);
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchBrandCatalog(brandDomain, "0.1.0", { lookup });

    expect(outcome.kind).toBe("invalidBrandDomain");
    expect(lookup).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed on an unknown contract version before any lookup or fetch", async () => {
    const lookup = vi.fn(PUBLIC_LOOKUP);
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchBrandCatalog("brand.example.com", "0.2.0", { lookup });

    expect(outcome).toEqual({ kind: "unsupportedContractVersion", contractVersion: "0.2.0" });
    expect(lookup).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["10.0.0.1"],
    ["172.16.0.1"],
    ["192.168.1.1"],
    ["127.0.0.1"],
    ["169.254.1.1"],
    ["100.64.0.1"],
    ["0.0.0.0"],
    ["224.0.0.1"],
    ["240.0.0.1"],
    ["192.0.0.1"],
    ["198.18.0.1"],
    ["::1"],
    ["fc00::1"],
    ["fe80::1"],
    ["::ffff:10.0.0.1"],
    ["64:ff9b::a00:1"],
    ["::127.0.0.1"],
    ["2002:7f00:1::"],
    ["2001::5efe:7f00:1"],
    ["fec0::1"],
  ])("rejects brandDomain resolving to blocked address %s", async (address) => {
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);
    const lookup: LookupFn = async () => [{ address, family: address.includes(":") ? 6 : 4 }];

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("private");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses only the public subset of mixed DNS answers", async () => {
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);
    const lookup: LookupFn = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "192.168.0.1", family: 4 },
    ];

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup });

    expect(outcome.kind).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("allows a public address, including a NAT64 form whose embedded IPv4 is public", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => catalogResponse()));
    const lookup: LookupFn = async () => [{ address: "64:ff9b::5db8:d836", family: 6 }];

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup });

    expect(outcome.kind).toBe("ok");
  });

  it("returns unreachable when DNS resolution fails", async () => {
    const fetchMock = vi.fn(async () => catalogResponse());
    vi.stubGlobal("fetch", fetchMock);
    const lookup: LookupFn = async () => {
      throw new Error("getaddrinfo ENOTFOUND brand.example.com");
    };

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("ENOTFOUND");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns unreachable when DNS returns no addresses", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => catalogResponse()));
    const lookup: LookupFn = async () => [];

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup });

    expect(outcome.kind).toBe("unreachable");
  });

  it("returns unreachable when fetch throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connect ECONNREFUSED");
      }),
    );

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("ECONNREFUSED");
    }
  });

  it("returns unreachable when the request is aborted (timeout)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }),
    );

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("timed out");
    }
  });

  it("treats any 3xx as unreachable and does not follow it", async () => {
    const fetchMock = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/catalog" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("redirect");
      expect(outcome.message).toContain("302");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats a 404 as unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not found", { status: 404 })));

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("404");
    }
  });

  it.each([["text/html"], ["application/ld+json"], ["application/octet-stream"]])(
    "treats a 2xx with content-type %s as unreachable",
    async (contentType) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": contentType } })),
      );

      const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup: PUBLIC_LOOKUP });

      expect(outcome.kind).toBe("unreachable");
      if (outcome.kind === "unreachable") {
        expect(outcome.message).toContain("content-type");
      }
    },
  );

  it.each([["application/json; charset=utf-8"], ["Application/JSON"]])(
    "accepts content-type %s",
    async (contentType) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": contentType } })),
      );

      const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup: PUBLIC_LOOKUP });

      expect(outcome.kind).toBe("ok");
    },
  );

  it("rejects a body larger than 1 MiB while reading", async () => {
    const big = " ".repeat(1024 * 1024 + 1);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(big, { status: 200, headers: { "content-type": "application/json" } })),
    );

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("cap");
    }
  });

  it("treats a 200 with a null body as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 200, headers: { "content-type": "application/json" } })),
    );

    const outcome = await fetchBrandCatalog("brand.example.com", "0.1.0", { lookup: PUBLIC_LOOKUP });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("no body");
    }
  });

  it("times out a hung DNS lookup within the shared budget", async () => {
    vi.useFakeTimers();
    try {
      const lookup: LookupFn = () => new Promise(() => {}); // never resolves
      const fetchMock = vi.fn(async () => catalogResponse());
      vi.stubGlobal("fetch", fetchMock);

      const pending = fetchBrandCatalog("brand.example.com", "0.1.0", { lookup });
      await vi.advanceTimersByTimeAsync(8000);
      const outcome = await pending;

      expect(outcome.kind).toBe("unreachable");
      if (outcome.kind === "unreachable") {
        expect(outcome.message).toContain("timed out");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
