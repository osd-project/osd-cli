import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { callMcpTool, probeMcpServer } from "../src/mcp-client.js";
import { GuardError, createGuardedFetch } from "../src/guarded-fetch.js";

/**
 * Minimal streamable-http MCP server: speaks just enough of the protocol
 * (initialize / notifications/initialized / tools/list / tools/call) over
 * POST with SSE responses for the real SDK client to complete a session.
 */
function startStubMcpServer(opts: { toolsCall?: { status: number; body: string } } = {}): Server {
  return createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let msg: { id?: number; method?: string; params?: { arguments?: { query?: string } } } | null;
      try {
        msg = JSON.parse(raw);
      } catch {
        msg = null;
      }
      if (req.method === "GET") {
        res.writeHead(405).end();
        return;
      }
      if (req.method !== "POST" || msg === null) {
        res.writeHead(406).end();
        return;
      }
      const sse = (payload: object) =>
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...payload })}\n\n`;
      const ok = (result: object) =>
        res
          .writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
          .end(sse({ result }));

      switch (msg.method) {
        case "initialize":
          ok({
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "stub-support-server", version: "9.9.9" },
          });
          return;
        case "notifications/initialized":
          res.writeHead(202).end();
          return;
        case "tools/list":
          ok({
            tools: [
              {
                name: "search_issues",
                description: "Search support issues",
                inputSchema: { type: "object", properties: { query: { type: "string" } } },
              },
            ],
          });
          return;
        case "tools/call":
          if (opts.toolsCall) {
            res.writeHead(opts.toolsCall.status, { "content-type": "text/html" }).end(opts.toolsCall.body);
            return;
          }
          ok({ content: [{ type: "text", text: `result for ${msg.params?.arguments?.query ?? ""}` }] });
          return;
        case "server/discover":
          // Pretend to be a 2025-era server: the era probe is unknown here.
          res
            .writeHead(200, { "content-type": "text/event-stream" })
            .end(sse({ error: { code: -32601, message: "Method not found" } }));
          return;
        default:
          res.writeHead(400).end();
      }
    });
  });
}

/**
 * The stub listens on loopback; allowLoopback is the test seam that lets it
 * past the SSRF guard (private ranges stay blocked) while real DNS resolution
 * and the connection-time check stay intact.
 */
const LOOPBACK_OK = { allowLoopback: true } as const;

describe("mcp-client", () => {
  beforeEach(() => vi.stubEnv("OSD_ALLOW_PRIVATE", undefined));
  afterEach(() => vi.unstubAllEnvs());
  let server: Server;
  let endpoint: string;

  beforeAll(async () => {
    server = startStubMcpServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    endpoint = `http://localhost:${(server.address() as AddressInfo).port}/mcp`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("probes a server: handshake, server info, tool list", async () => {
    const outcome = await probeMcpServer(endpoint, LOOPBACK_OK);
    expect(outcome.kind).toBe("connected");
    if (outcome.kind !== "connected") return;
    expect(outcome.serverInfo).toEqual({ name: "stub-support-server", version: "9.9.9" });
    expect(outcome.tools).toEqual([
      { name: "search_issues", description: "Search support issues" },
    ]);
  });

  it("calls a tool with arguments and returns the result", async () => {
    const outcome = await callMcpTool(endpoint, "search_issues", { query: "refund" }, LOOPBACK_OK);
    expect(outcome.kind).toBe("called");
    if (outcome.kind !== "called") return;
    expect(outcome.result).toMatchObject({
      content: [{ type: "text", text: "result for refund" }],
    });
  });

  it("classifies a refused private address as unreachable when the SSRF guard is enforced", async () => {
    // Explicit policy also refuses private targets when the private-network exception is enabled.
    const outcome = await probeMcpServer(endpoint, { allowPrivate: false });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind !== "unreachable") return;
    expect(outcome.message).toContain("refusing to fetch");
  });

  it("refuses a private target by default", async () => {
    const outcome = await probeMcpServer(endpoint);
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") expect(outcome.message).toContain("refusing to fetch");
  });

  it("allows a private target with the explicit private-network exception", async () => {
    vi.stubEnv("OSD_ALLOW_PRIVATE", "1");
    expect((await probeMcpServer(endpoint)).kind).toBe("connected");
  });

  it("refuses HTTP when a name has a non-loopback answer, even with a loopback sibling", async () => {
    const outcome = await probeMcpServer(endpoint, {
      lookupAddresses: async () => ["10.0.0.1", "127.0.0.1"],
      allowLoopback: true,
    });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") expect(outcome.message).toContain("HTTP is only allowed for loopback");
  });

  it("classifies connection-refused as unreachable", async () => {
    // A port that was just free (fetch refuses ports like 1 before connecting).
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
    const outcome = await probeMcpServer(`http://localhost:${port}/mcp`, LOOPBACK_OK);
    expect(outcome.kind).toBe("unreachable");
  });

  it("classifies a non-MCP 200 as protocolError", async () => {
    const garbage = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end("<html>nope</html>");
    });
    await new Promise<void>((resolve) => garbage.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://localhost:${(garbage.address() as AddressInfo).port}/mcp`;
      const outcome = await probeMcpServer(url, LOOPBACK_OK);
      expect(outcome.kind).toBe("protocolError");
    } finally {
      await new Promise((resolve) => garbage.close(resolve));
    }
  });

  it("refuses cross-origin redirects for requests that carry credentials", async () => {
    // Origin A 307-redirects to origin B. A 307 keeps method, body and headers,
    // so following it would hand B the bearer token and MCP session id.
    let reachedB = false;
    const originB = createServer((req, res) => {
      reachedB = true;
      res.writeHead(200).end("ok");
    });
    await new Promise<void>((resolve) => originB.listen(0, "127.0.0.1", resolve));
    const originA = createServer((req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${(originB.address() as AddressInfo).port}/landing` }).end();
    });
    await new Promise<void>((resolve) => originA.listen(0, "127.0.0.1", resolve));

    const guarded = createGuardedFetch(undefined, LOOPBACK_OK);
    try {
      const request = guarded.fetchFn(`http://localhost:${(originA.address() as AddressInfo).port}/start`, {
        method: "POST",
        headers: { authorization: "Bearer secret-token", "mcp-session-id": "sid-123" },
        body: "{}",
      });
      await expect(request).rejects.toBeInstanceOf(GuardError);
      await expect(request).rejects.toThrow("refusing to follow a cross-origin redirect");
      expect(reachedB).toBe(false);
    } finally {
      await guarded.close();
      await new Promise((resolve) => originA.close(resolve));
      await new Promise((resolve) => originB.close(resolve));
    }
  });

  it("follows same-origin redirects with their headers intact", async () => {
    let seen: Record<string, string | undefined> = {};
    const server = createServer((req, res) => {
      if (req.url === "/start") {
        res.writeHead(307, { location: "/landing" }).end();
        return;
      }
      seen = { authorization: req.headers.authorization, session: req.headers["mcp-session-id"] as string | undefined };
      res.writeHead(200).end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const guarded = createGuardedFetch(undefined, LOOPBACK_OK);
    try {
      const response = await guarded.fetchFn(`http://localhost:${(server.address() as AddressInfo).port}/start`, {
        method: "POST",
        headers: { authorization: "Bearer secret-token", "mcp-session-id": "sid-123" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      expect(seen).toEqual({ authorization: "Bearer secret-token", session: "sid-123" });
    } finally {
      await guarded.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("re-checks every hop of a followed GET redirect when connecting", async () => {
    // A credential-free GET follows redirects, but the hop to internal.test
    // (10.0.0.1) is refused by the connection guard.
    const redirector = createServer((req, res) => {
      res.writeHead(302, { location: "http://internal.test/metadata" }).end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
    // Keep private-address enforcement explicit for this redirect test.
    const lookup = async (hostname: string) => (hostname === "internal.test" ? ["10.0.0.1"] : ["127.0.0.1"]);
    const guarded = createGuardedFetch(lookup, { ...LOOPBACK_OK, allowPrivate: false });
    try {
      const request = guarded.fetchFn(`http://localhost:${(redirector.address() as AddressInfo).port}/.well-known/x`);
      await expect(request).rejects.toThrow("HTTP is only allowed for loopback");
    } finally {
      await guarded.close();
      await new Promise((resolve) => redirector.close(resolve));
    }
  });

  it("refuses an MCP session redirected to another origin", async () => {
    const redirector = createServer((req, res) => {
      res.writeHead(302, { location: "http://nonexistent.invalid/internal" }).end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://localhost:${(redirector.address() as AddressInfo).port}/mcp`;
      const outcome = await probeMcpServer(url, LOOPBACK_OK);
      // SDK >= 2.2 refuses cross-origin redirects itself (redirectPolicy
      // 'same-origin'); the CLI's own guarded-fetch refusal is the fallback
      // layer underneath.
      expect(outcome.kind).toBe("protocolError");
      if (outcome.kind !== "protocolError") return;
      expect(outcome.message).toContain("not followed");
    } finally {
      await new Promise((resolve) => redirector.close(resolve));
    }
  });

  describe("error classification", () => {
    async function withServer<T>(server: Server, fn: (url: string) => Promise<T>): Promise<T> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        return await fn(`http://localhost:${(server.address() as AddressInfo).port}/mcp`);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }

    it("treats a 5xx on tools/call after a successful handshake as unreachable (retryable)", async () => {
      // The streamable-http transport's error message is the response body, with no status digits.
      const outcome = await withServer(startStubMcpServer({ toolsCall: { status: 503, body: "Service Unavailable" } }), (url) =>
        callMcpTool(url, "search_issues", { query: "refund" }, LOOPBACK_OK),
      );
      expect(outcome.kind).toBe("unreachable");
    });

    it("does not read auth failures out of a server-controlled error body", async () => {
      const outcome = await withServer(
        startStubMcpServer({ toolsCall: { status: 500, body: "upstream authorization failed (401): -32401 unauthorized" } }),
        (url) => callMcpTool(url, "search_issues", {}, LOOPBACK_OK),
      );
      expect(outcome.kind).toBe("unreachable");
    });

    it("treats other 4xx answers on tools/call as a protocol error", async () => {
      const outcome = await withServer(startStubMcpServer({ toolsCall: { status: 400, body: "bad request" } }), (url) =>
        callMcpTool(url, "search_issues", {}, LOOPBACK_OK),
      );
      expect(outcome.kind).toBe("protocolError");
    });

    it("treats a 401 from a non-MCP edge proxy as authRequired", async () => {
      const edge = createServer((req, res) => {
        res.writeHead(401, { "content-type": "text/plain" }).end("Unauthorized");
      });
      const outcome = await withServer(edge, (url) => probeMcpServer(url, LOOPBACK_OK));
      expect(outcome.kind).toBe("authRequired");
    });
  });
});
