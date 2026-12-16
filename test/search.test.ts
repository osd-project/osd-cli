import { afterEach, describe, expect, it, vi } from "vitest";
// The code under test fetches through httpFetch (undici's own fetch); route
// it back to the global fetch so vi.stubGlobal("fetch", ...) stays the seam.
vi.mock("../src/http-fetch.js", () => ({
  httpFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init),
}));
import { runSearch } from "../src/search.js";
import { ExitCode, exitCodeForErrorCode } from "../src/exit-codes.js";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("runSearch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["http://registry.example.com", "http://93.184.216.34", "http://10.0.0.1"])(
    "refuses plaintext off loopback before fetching %s",
    async (target) => {
      const fetchMock = vi.fn(async () => jsonResponse(200, { results: [] }));
      vi.stubGlobal("fetch", fetchMock);
      const outcome = await runSearch({ target, text: "support", contractVersion: "0.1.0" });
      expect(outcome.kind).toBe("unreachable");
      if (outcome.kind === "unreachable") expect(outcome.message).toContain("HTTP is only allowed for loopback");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(["http://localhost:4000", "http://127.0.0.2:4000", "http://[::1]:4000", "https://registry.example.com"])(
    "still fetches %s",
    async (target) => {
      const fetchMock = vi.fn(async () => jsonResponse(200, { results: [] }));
      vi.stubGlobal("fetch", fetchMock);
      expect((await runSearch({ target, text: "support", contractVersion: "0.1.0" })).kind).toBe("success");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("posts to a complete searchUrl as-is, without appending /search", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { results: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const searchUrl = "https://registry.example.com/v2/query";
    await runSearch({ target: searchUrl, searchUrl, text: "support", contractVersion: "0.1.0" });
    expect(String(fetchMock.mock.calls[0][0])).toBe(searchUrl);
  });

  it("does not follow redirects for directory search POSTs", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { results: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const searchUrl = "https://registry.example.com/v2/query";
    await runSearch({ target: searchUrl, searchUrl, text: "support", contractVersion: "0.1.0" });
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST", redirect: "error" });
  });

  it("returns a success outcome for a conformant response and posts to <target>/search", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe("http://localhost:4000/search");
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>)["OSD-Accept-Contract-Version"]).toBe("0.1.0");

      return jsonResponse(
        200,
        {
          results: [
            {
              identifier: "urn:air:example.com:support:assistant",
              displayName: "Example Support Assistant",
              type: "application/mcp-server-card+json",
              url: "https://support.example.com/.well-known/mcp-server-card.json",
              capabilities: ["osd.ask", "osd.resolve"],
              metadata: { osd: { brandName: "Example", brandDomain: "brand.example.com" } },
              score: 96,
              source: "https://registry.example.com/api/",
            },
          ],
        },
        { "OSD-Contract-Version": "0.1.0" },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await runSearch({
      target: "http://localhost:4000",
      text: "airline baggage support",
      contractVersion: "0.1.0",
    });

    expect(outcome.kind).toBe("success");
    if (outcome.kind === "success") {
      expect(outcome.validation).toEqual([]);
      expect(outcome.response.results).toHaveLength(1);
      expect(outcome.contractVersion).toBe("0.1.0");
    }
  });

  it("returns an error outcome for a contract error-response and maps to the right exit code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(406, {
          errorCode: "UNSUPPORTED_CONTRACT_VERSION",
          message: "The requested OSD contract version is not supported.",
        }),
      ),
    );

    const outcome = await runSearch({
      target: "http://localhost:4000",
      text: "airline baggage support",
      contractVersion: "0.1.0",
    });

    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.status).toBe(406);
      expect(exitCodeForErrorCode(outcome.error.errorCode)).toBe(ExitCode.UnsupportedContractVersion);
    }
  });

  it("returns unsupportedContractVersion before fetching when the CLI cannot validate that version", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await runSearch({
      target: "http://localhost:4000",
      text: "airline baggage support",
      contractVersion: "9.9.9",
    });

    expect(outcome).toEqual({ kind: "unsupportedContractVersion", contractVersion: "9.9.9" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a conformant successful response that omits the contract version header", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(200, {
          results: [],
        }),
      ),
    );

    const outcome = await runSearch({
      target: "http://localhost:4000",
      text: "airline baggage support",
      contractVersion: "0.1.0",
    });

    expect(outcome.kind).toBe("success");
    if (outcome.kind === "success") {
      expect(outcome.contractVersion).toBeNull();
      expect(outcome.validation).toEqual([]);
    }
  });

  it("validates against a declared response contract version when present", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          200,
          {
            notResults: [],
          },
          { "OSD-Contract-Version": "0.1.0" },
        ),
      ),
    );

    const outcome = await runSearch({
      target: "http://localhost:4000",
      text: "airline baggage support",
      contractVersion: "0.1.0",
    });

    expect(outcome.kind).toBe("success");
    if (outcome.kind === "success") {
      expect(outcome.validation).toContain("/ must have required property 'results'");
    }
  });

  it("keeps direct-target responses lenient about an unknown declared version", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          200,
          {
            results: [],
          },
          { "OSD-Contract-Version": "9.9.9" },
        ),
      ),
    );

    const outcome = await runSearch({
      target: "http://localhost:4000",
      text: "airline baggage support",
      contractVersion: "0.1.0",
    });

    expect(outcome.kind).toBe("success");
    if (outcome.kind === "success") {
      expect(outcome.contractVersion).toBe("9.9.9");
      expect(outcome.validation).toEqual([]);
    }
  });

  it("returns malformed for a 200 response with an empty body, without inventing a {} payload", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 200 })),
    );

    const outcome = await runSearch({
      target: "http://localhost:4000",
      text: "airline baggage support",
      contractVersion: "0.1.0",
    });

    expect(outcome).toEqual({ kind: "malformed", status: 200, body: "" });
  });

  it("returns an unreachable outcome when fetch throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connect ECONNREFUSED");
      }),
    );

    const outcome = await runSearch({
      target: "http://localhost:4000",
      text: "airline baggage support",
      contractVersion: "0.1.0",
    });

    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("ECONNREFUSED");
    }
  });

  it("returns a malformed outcome for a non-JSON error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>not json</html>", { status: 500 })),
    );

    const outcome = await runSearch({
      target: "http://localhost:4000",
      text: "airline baggage support",
      contractVersion: "0.1.0",
    });

    expect(outcome.kind).toBe("malformed");
  });
});
