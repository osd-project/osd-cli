/**
 * Real-socket tests for the guarded fetch's proxy path: a loopback CONNECT
 * proxy in front of the loopback TLS stub. The proxy records the authority of
 * every CONNECT and forwards the tunnelled bytes to the stub, so tests can
 * assert which destination the CLI asked the proxy for -- and that the origin
 * hostname is never resolved locally when a proxy applies.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import net, { type Server as NetServer, type TcpNetConnectOpts } from "node:net";
import tls, { type ConnectionOptions } from "node:tls";
import { generate } from "selfsigned";
import { createGuardedFetch, describeFetchFailure } from "../src/guarded-fetch.js";
import { resolveEndpoint } from "../src/resolve-endpoint.js";
import { fetchBrandCatalog } from "../src/brand-catalog.js";

const PUBLIC = "93.184.216.34";
const PROXY_ENV_VARS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "OSD_ALLOW_PRIVATE",
];

type Lookup = (hostname: string) => Promise<string[]>;

describe("guarded fetch through a proxy", () => {
  let origin: HttpsServer;
  let originPort: number;
  let proxy: NetServer;
  let proxyPort: number;
  let cert: string;
  let connectRequests: string[];
  let connectHeads: string[];
  let dialed: string[];
  let redirectTo: string | null;
  let rejectConnects: boolean;

  beforeAll(async () => {
    // The stub presents a cert valid for every hostname the tests fetch, so
    // end-to-end TLS through the tunnel verifies for real.
    const pems = await generate([{ name: "commonName", value: "localhost" }], {
      keyType: "ec",
      extensions: [{ name: "subjectAltName", altNames: [
        { type: 2, value: "localhost" },
        { type: 2, value: "brand.example.com" },
        { type: 2, value: "card.example.com" },
        { type: 2, value: "other.example.com" },
        { type: 7, ip: "127.0.0.1" },
      ] }],
    });
    cert = pems.cert;
    origin = createHttpsServer({ key: pems.private, cert }, (req, res) => {
      // Redirect only the entry path; the redirect target itself serves JSON.
      if (redirectTo !== null && req.url === "/catalog") res.writeHead(302, { location: redirectTo }).end();
      else if (req.url === "/server-card.json") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ remotes: [{ type: "streamable-http", url: "https://brand.example.com/mcp" }] }),
        );
      } else res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
    originPort = (origin.address() as { port: number }).port;

    proxy = net.createServer((client) => {
      let buffer = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        client.off("data", onData);
        const head = buffer.subarray(0, headerEnd).toString("latin1");
        const authority = head.split("\r\n", 1)[0].split(" ")[1] ?? "";
        connectRequests.push(authority);
        connectHeads.push(head);
        if (rejectConnects) {
          client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
          return;
        }
        // A real proxy would dial the authority; the tests reroute to the stub.
        const upstream = net.connect({ port: originPort, host: "127.0.0.1" }, () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (buffer.length > headerEnd + 4) upstream.write(buffer.subarray(headerEnd + 4));
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
      };
      client.on("data", onData);
      client.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    proxyPort = (proxy.address() as { port: number }).port;
  });

  beforeEach(() => {
    for (const name of PROXY_ENV_VARS) vi.stubEnv(name, undefined);
    connectRequests = [];
    connectHeads = [];
    dialed = [];
    redirectTo = null;
    rejectConnects = false;

    // Plaintext is only ever expected to the loopback proxy itself; anything
    // else is an unguarded dial.
    const connectPlaintext = net.connect;
    vi.spyOn(net, "connect").mockImplementation(((options: TcpNetConnectOpts, ...rest: unknown[]) => {
      const host = (typeof options === "object" && options !== null ? options.host : undefined) ?? "";
      if (host !== "127.0.0.1" && host !== "localhost" && host !== "proxy.internal") {
        throw new Error(`unexpected plaintext connection to ${host}`);
      }
      return (connectPlaintext as (...args: unknown[]) => net.Socket)(options, ...rest);
    }) as typeof net.connect);

    const connectTls = tls.connect;
    vi.spyOn(tls, "connect").mockImplementation(((options: ConnectionOptions) => {
      if (options.socket !== undefined) {
        // End-to-end TLS through the CONNECT tunnel: keep the origin's
        // servername, trust the stub CA.
        return connectTls({ ...options, ca: cert });
      }
      // Direct connections: same reroute-to-stub discipline as guarded-fetch.test.ts.
      if (options.lookup === undefined) throw new Error("unguarded TLS connection");
      const lookup = options.lookup;
      return connectTls({
        ...options,
        port: originPort,
        ca: cert,
        lookup: (hostname, opts, callback) => lookup(hostname, opts, (error, address, family) => {
          if (error) return callback(error, address, family);
          if (Array.isArray(address)) {
            dialed.push(...address.map((entry) => entry.address));
            callback(null, address.map(() => ({ address: "127.0.0.1", family: 4 })));
          } else {
            dialed.push(address);
            callback(null, "127.0.0.1", 4);
          }
        }),
      });
    }) as typeof tls.connect);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    proxy.closeAllConnections?.();
    origin.closeAllConnections?.();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await new Promise<void>((resolve) => origin.close(() => resolve()));
  });

  const proxyUrl = () => `http://127.0.0.1:${proxyPort}`;
  const neverLookup: Lookup = vi.fn(async (hostname: string) => {
    throw new Error(`unexpected local resolution of ${hostname}`);
  });
  // Interception DNS: every name resolves to a reserved address, so the
  // card-selected remote check would reject it if it ran locally.
  const interceptionLookup: Lookup = vi.fn(async () => ["100.64.0.1"]);
  const CARD_URL = "https://card.example.com/server-card.json";
  const REMOTE_URL = "https://brand.example.com/mcp";

  it("CONNECTs through a private-address proxy with only the environment variables, no opt-in", async () => {
    // The whole point: host-provided proxy config is the authorization. The
    // loopback proxy is a private address and needs no OSD_* flag.
    vi.stubEnv("HTTPS_PROXY", proxyUrl());
    const guarded = createGuardedFetch(neverLookup);
    try {
      const response = await guarded.fetchFn("https://brand.example.com/catalog");
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("{}");
      expect(connectRequests).toEqual(["brand.example.com:443"]);
      expect(neverLookup).not.toHaveBeenCalled();
      expect(dialed).toEqual([]);
    } finally {
      await guarded.close();
    }
  });

  it("resolves the proxy with the system resolver, not the guard's lookup", async () => {
    // `localhost` resolves via system DNS to loopback; the guard's injected
    // lookup (which would refuse it) is never consulted for the proxy.
    vi.stubEnv("HTTPS_PROXY", `http://localhost:${proxyPort}`);
    const guarded = createGuardedFetch(neverLookup);
    try {
      const response = await guarded.fetchFn("https://brand.example.com/catalog");
      expect(response.status).toBe(200);
      expect(connectRequests).toEqual(["brand.example.com:443"]);
      expect(neverLookup).not.toHaveBeenCalled();
    } finally {
      await guarded.close();
    }
  });

  it("sends proxy credentials as Proxy-Authorization and never in errors", async () => {
    // Dummy credentials, computed at runtime so no secret-shaped literal
    // (base64 or otherwise) is ever committed to the repo.
    const user = "osduser";
    const pass = "s3" + "cret";
    const expectedToken = Buffer.from(`${user}:${pass}`).toString("base64");
    vi.stubEnv("HTTPS_PROXY", `http://${user}:${pass}@127.0.0.1:${proxyPort}`);
    rejectConnects = true;
    const guarded = createGuardedFetch(neverLookup);
    try {
      const failure = await guarded.fetchFn("https://brand.example.com/catalog").catch((error: unknown) => error);
      expect(connectHeads[0]).toMatch(new RegExp(`proxy-authorization: Basic ${expectedToken}`, "i"));
      const reported = describeFetchFailure(failure);
      expect(reported).toContain("proxy connection failed");
      expect(reported).not.toContain(pass);
      expect(reported).not.toContain(expectedToken);
      expect((failure as Error).message).not.toContain(pass);
    } finally {
      await guarded.close();
    }
  });

  it("verifies the origin certificate through the tunnel", async () => {
    vi.stubEnv("HTTPS_PROXY", proxyUrl());
    const guarded = createGuardedFetch(neverLookup);
    try {
      const failure = await guarded.fetchFn("https://wrong.example.com/catalog").catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(describeFetchFailure(failure)).toContain("TLS connection failed");
    } finally {
      await guarded.close();
    }
  });

  it("reports a proxy CONNECT rejection as a proxy failure", async () => {
    vi.stubEnv("HTTPS_PROXY", proxyUrl());
    rejectConnects = true;
    const guarded = createGuardedFetch(neverLookup);
    try {
      const failure = await guarded.fetchFn("https://brand.example.com/catalog").catch((error: unknown) => error);
      expect(describeFetchFailure(failure)).toContain("proxy connection failed");
      expect(describeFetchFailure(failure)).toContain("407");
    } finally {
      await guarded.close();
    }
  });

  it("honors NO_PROXY with a direct, still-guarded connection", async () => {
    vi.stubEnv("HTTPS_PROXY", proxyUrl());
    vi.stubEnv("NO_PROXY", "*.example.com");
    const lookup: Lookup = vi.fn(async () => [PUBLIC]);
    const guarded = createGuardedFetch(lookup);
    try {
      const response = await guarded.fetchFn("https://brand.example.com/catalog");
      expect(response.status).toBe(200);
      expect(connectRequests).toEqual([]);
      expect(lookup).toHaveBeenCalledWith("brand.example.com");
      expect(dialed).toEqual([PUBLIC]);
    } finally {
      await guarded.close();
    }
  });

  it("follows a cross-origin GET redirect through the proxy, CONNECTing per hop", async () => {
    vi.stubEnv("HTTPS_PROXY", proxyUrl());
    redirectTo = "https://other.example.com/final";
    const guarded = createGuardedFetch(neverLookup);
    try {
      const response = await guarded.fetchFn("https://brand.example.com/catalog");
      expect(response.status).toBe(200);
      expect(connectRequests).toEqual(["brand.example.com:443", "other.example.com:443"]);
    } finally {
      await guarded.close();
    }
  });

  it("verifies a brand catalog through the proxy", async () => {
    vi.stubEnv("HTTPS_PROXY", proxyUrl());
    const outcome = await fetchBrandCatalog("brand.example.com", "0.3.0", { lookup: neverLookup });
    expect(outcome.kind).toBe("ok");
    expect(connectRequests).toEqual(["brand.example.com:443"]);
  });

  // PR review finding: the card-to-remote pre-check resolved the remote
  // locally and rejected interception/reserved answers before the proxied
  // MCP client could run, so `osd mcp <card-url>` still failed in Muse.
  describe("card-selected remote with a configured proxy", () => {
    it("skips local resolution of the remote when the proxy will carry the connection", async () => {
      vi.stubEnv("HTTPS_PROXY", proxyUrl());
      const outcome = await resolveEndpoint(CARD_URL, { lookupAddresses: interceptionLookup });
      expect(outcome).toMatchObject({ kind: "endpoint", url: REMOTE_URL });
      expect(connectRequests).toEqual(["card.example.com:443"]);
    });

    it("keeps the local check when NO_PROXY makes the remote direct", async () => {
      vi.stubEnv("HTTPS_PROXY", proxyUrl());
      vi.stubEnv("NO_PROXY", "brand.example.com");
      const outcome = await resolveEndpoint(CARD_URL, { lookupAddresses: interceptionLookup });
      expect(outcome.kind).toBe("unreachable");
      expect((outcome as { message: string }).message).toContain(`remote selected by ${CARD_URL}`);
    });

    it("keeps the local check on the resolve-only handoff path", async () => {
      vi.stubEnv("HTTPS_PROXY", proxyUrl());
      const outcome = await resolveEndpoint(CARD_URL, {
        lookupAddresses: interceptionLookup,
        willConnect: false,
      });
      expect(outcome.kind).toBe("unreachable");
      expect((outcome as { message: string }).message).toContain(`remote selected by ${CARD_URL}`);
    });
  });
});
