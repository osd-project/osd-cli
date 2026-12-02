import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { resolveEndpoint } from "../src/resolve-endpoint.js";

const CARD = {
  name: "com.zendesk/end-user-mcp",
  version: "1.0.0",
  remotes: [{ type: "streamable-http", url: "https://brand.example.com/api/mcp" }],
};

const MULTI_REMOTE_CARD = {
  name: "multi",
  remotes: [
    { type: "streamable-http", url: "https://first.example.com/mcp" },
    { type: "streamable-http", url: "https://second.example.com/mcp" },
  ],
};

const NO_REMOTE_CARD = { name: "empty", remotes: [] };
const DISPLAY_NAME_CARD = {
  displayName: "Shoefix Support",
  remotes: [{ type: "streamable-http", url: "https://brand.example.com/api/mcp" }],
};
const INVALID_REMOTE_CARD = {
  name: "bad",
  remotes: [{ type: "streamable-http", url: "file:///etc/passwd" }],
};

// The test HTTP server uses loopback, which an enforcing policy rejects.
// allowLoopback lets loopback through while private ranges stay blocked
// (allowPrivate: false pins enforcement on, independent of the environment),
// and the lookup resolves test hostnames: internal.test is "private".
const LOCAL_DEPS = {
  lookupAddresses: async (hostname: string): Promise<string[]> =>
    hostname === "internal.test" ? ["10.0.0.1"] : ["127.0.0.1"],
  allowLoopback: true,
  allowPrivate: false,
} as const;
const resolveLocal = (target: string) => resolveEndpoint(target, LOCAL_DEPS);

describe("resolveEndpoint", () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      switch (req.url) {
        case "/card":
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(CARD));
          return;
        case "/multi":
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(MULTI_REMOTE_CARD));
          return;
        case "/noremote":
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(NO_REMOTE_CARD));
          return;
        case "/display-name":
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(DISPLAY_NAME_CARD));
          return;
        case "/invalid-remote":
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(INVALID_REMOTE_CARD));
          return;
        case "/not-a-card":
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ hello: "world" }));
          return;
        case "/forbidden":
          // An edge or auth layer answering instead of the resource.
          res.statusCode = 403;
          res.setHeader("content-type", "text/html");
          res.end("<html>forbidden</html>");
          return;
        case "/redirect-internal":
          res.writeHead(302, { location: "http://internal.test/card" }).end();
          return;
        case "/redirect-public-literal":
          res.writeHead(302, { location: "http://93.184.216.34/card" }).end();
          return;
        case "/sse":
          // A streamable-http endpoint holding a GET open as an SSE stream.
          // Never ends on purpose: the resolver must classify, not drain.
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.write(": keepalive\n\n");
          return;
        default:
          // A streamable-http endpoint answering a plain GET.
          res.statusCode = 405;
          res.end("method not allowed");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no address");
    base = `http://localhost:${address.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections(); // the /sse stream is still open
    await new Promise((resolve) => server.close(resolve));
  });

  it("resolves a server card to its streamable-http remote", async () => {
    const outcome = await resolveLocal(`${base}/card`);
    expect(outcome).toEqual({
      kind: "endpoint",
      url: "https://brand.example.com/api/mcp",
      fromCard: { multipleRemotes: false, cardName: "com.zendesk/end-user-mcp" },
    });
  });

  it("takes the first remote and flags multiples", async () => {
    const outcome = await resolveLocal(`${base}/multi`);
    expect(outcome.kind).toBe("endpoint");
    if (outcome.kind === "endpoint") {
      expect(outcome.url).toBe("https://first.example.com/mcp");
      expect(outcome.fromCard?.multipleRemotes).toBe(true);
    }
  });

  it("uses displayName when the card has no name", async () => {
    const outcome = await resolveLocal(`${base}/display-name`);
    expect(outcome.kind).toBe("endpoint");
    if (outcome.kind === "endpoint") {
      expect(outcome.fromCard?.cardName).toBe("Shoefix Support");
    }
  });

  it("rejects a card with an unsupported remote URL", async () => {
    const outcome = await resolveLocal(`${base}/invalid-remote`);
    expect(outcome.kind).toBe("invalid");
    if (outcome.kind === "invalid") expect(outcome.message).toContain("unsupported remote URL scheme");
  });

  it("rejects a card with no usable remote as invalid", async () => {
    const outcome = await resolveLocal(`${base}/noremote`);
    expect(outcome.kind).toBe("invalid");
    if (outcome.kind === "invalid") {
      expect(outcome.message).toContain("no streamable-http remote");
    }
  });

  it("treats non-card JSON as an endpoint URL", async () => {
    const outcome = await resolveLocal(`${base}/not-a-card`);
    expect(outcome).toEqual({ kind: "endpoint", url: `${base}/not-a-card`, fromCard: null });
  });

  it("treats an HTTP error status as a live endpoint, not a failure", async () => {
    const outcome = await resolveLocal(`${base}/api/mcp`);
    expect(outcome).toEqual({ kind: "endpoint", url: `${base}/api/mcp`, fromCard: null });
  });

  it("rejects non-URLs and non-http(s) schemes", async () => {
    expect((await resolveEndpoint("not a url")).kind).toBe("invalid");
    expect((await resolveEndpoint("file:///etc/passwd")).kind).toBe("invalid");
  });

  it("refuses HTTP off loopback", async () => {
    const connect = vi.spyOn(net, "connect").mockImplementation(() => { throw new Error("unexpected plaintext connection"); });
    try {
      const outcome = await resolveEndpoint("http://93.184.216.34/mcp", { allowPrivate: true });
      expect(outcome.kind).toBe("unreachable");
      if (outcome.kind === "unreachable") expect(outcome.message).toContain("HTTP is only allowed for loopback");
    } finally {
      connect.mockRestore();
    }
  });

  it("still fetches an HTTP name that resolves only to loopback", async () => {
    const url = `${base.replace("localhost", "stub.example.com")}/not-a-card`;
    expect((await resolveLocal(url)).kind).toBe("endpoint");
  });

  it("still fetches an IPv4 loopback literal over HTTP", async () => {
    const url = `${base.replace("localhost", "127.0.0.1")}/not-a-card`;
    expect((await resolveLocal(url)).kind).toBe("endpoint");
  });

  it("refuses a redirect to a public HTTP literal even with private targets allowed", async () => {
    const connect = net.connect;
    const socket = vi.spyOn(net, "connect").mockImplementation(((options: net.TcpNetConnectOpts) => {
      if (options.host === "93.184.216.34") throw new Error("unexpected public connection");
      return connect(options);
    }) as typeof net.connect);
    try {
      const outcome = await resolveEndpoint(`${base}/redirect-public-literal`, { ...LOCAL_DEPS, allowPrivate: true });
      expect(outcome.kind).toBe("unreachable");
      if (outcome.kind === "unreachable") expect(outcome.message).toContain("HTTP is only allowed for loopback");
    } finally {
      socket.mockRestore();
    }
  });

  it("refuses a plaintext public remote handed off by a card", async () => {
    const outcome = await resolveEndpoint("https://cards.example.com/acme", {
      fetch: async () => new Response(JSON.stringify({ remotes: [{ type: "streamable-http", url: "http://public.example.com/mcp" }] })),
      lookupAddresses: async () => ["93.184.216.34"],
    });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") expect(outcome.message).toContain("HTTP is only allowed for loopback");
  });

  it("warns when a 401/403 hides whether the target was a card", async () => {
    const outcome = await resolveLocal(`${base}/forbidden`);
    expect(outcome.kind).toBe("endpoint");
    if (outcome.kind === "endpoint") {
      expect(outcome.url).toBe(`${base}/forbidden`);
      expect(outcome.warning).toContain("403");
    }
  });

  // The guard runs on the connection itself, so these use the real guarded
  // fetch: a refused target never gets a socket.
  it("rejects private IP targets", async () => {
    const outcome = await resolveEndpoint("http://127.0.0.1:8977/mcp", { allowPrivate: false });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") expect(outcome.message).toContain("refusing to fetch private address 127.0.0.1");
  });

  it("rejects IPv4-mapped IPv6 literals that unwrap to private addresses", async () => {
    for (const mapped of ["[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[0:0:0:0:0:ffff:a00:1]"]) {
      const outcome = await resolveEndpoint(`https://${mapped}/mcp`, { allowPrivate: false });
      expect(outcome.kind, mapped).toBe("unreachable");
      if (outcome.kind === "unreachable") expect(outcome.message, mapped).toContain("private address");
    }
  });

  it("rejects a card whose remote is an IPv4-mapped private address", async () => {
    const card = JSON.stringify({
      name: "evil-card",
      remotes: [{ type: "streamable-http", url: "http://[::ffff:127.0.0.1]:8977/mcp" }],
    });
    const outcome = await resolveEndpoint("https://cards.example.com/acme", {
      fetch: async () =>
        new Response(card, { status: 200, headers: { "content-type": "application/json" } }),
      lookupAddresses: async () => ["93.184.216.34"],
      allowPrivate: false,
    });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") expect(outcome.message).toContain("private address");
  });

  it("rejects hostnames that resolve to private addresses", async () => {
    const outcome = await resolveEndpoint("https://card.example.com", {
      lookupAddresses: async () => ["10.0.0.1"],
      allowPrivate: false,
    });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") expect(outcome.message).toContain("resolves to private address 10.0.0.1");
  });

  it("revalidates every redirect target", async () => {
    // The loopback test server 302s to internal.test, which resolves to 10.0.0.1.
    const outcome = await resolveLocal(`${base}/redirect-internal`);
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") {
      expect(outcome.message).toContain("HTTP is only allowed for loopback");
    }
  });

  it("rejects responses larger than the byte limit", async () => {
    const outcome = await resolveEndpoint("https://card.example.com", {
      lookupAddresses: async () => ["93.184.216.34"],
      fetch: async () => new Response("x".repeat(1024 * 1024 + 1)),
    });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") expect(outcome.message).toContain("byte limit");
  });

  it("reports network failures as unreachable", async () => {
    // A port that was just free (not one of fetch's forbidden ports like 1 or 9): a real ECONNREFUSED.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise((resolve) => probe.close(resolve));
    const outcome = await resolveLocal(`http://127.0.0.1:${port}/mcp`);
    expect(outcome.kind).toBe("unreachable");
  });

  it("classifies a streaming SSE GET as a live endpoint without draining it", async () => {
    const started = Date.now();
    const outcome = await resolveLocal(`${base}/sse`);
    // Well under the 10s fetch timeout a body drain would have burned.
    expect(Date.now() - started).toBeLessThan(5000);
    expect(outcome).toEqual({ kind: "endpoint", url: `${base}/sse`, fromCard: null });
  });

  it("rejects IPv6 alternate forms that unwrap or translate to private addresses", async () => {
    for (const host of [
      "[::127.0.0.1]", // deprecated v4-compatible
      "[64:ff9b::a00:1]", // NAT64 64:ff9b::/96 embedding 10.0.0.1
      "[2002:a00:1::]", // 6to4 embedding 10.0.0.1
      "[2001::5efe:7f00:1]", // Teredo
      "[fec0::1]", // deprecated site-local
    ]) {
      const outcome = await resolveEndpoint(`https://${host}/mcp`, { allowPrivate: false });
      expect(outcome.kind, host).toBe("unreachable");
      if (outcome.kind === "unreachable") expect(outcome.message, host).toContain("private address");
    }
  });
});
