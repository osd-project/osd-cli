import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:https";
import tls, { type ConnectionOptions } from "node:tls";
import net, { type TcpNetConnectOpts } from "node:net";
import { generate } from "selfsigned";
import { createGuardedFetch } from "../src/guarded-fetch.js";
import { resolveEndpoint } from "../src/resolve-endpoint.js";
import { fetchBrandCatalog } from "../src/brand-catalog.js";

const PUBLIC = "93.184.216.34";

describe("guarded connections", () => {
  let server: Server;
  let port: number;
  let cert: string;
  let redirect = false;
  let requests = 0;
  let dialed: string[];

  beforeAll(async () => {
    const pems = await generate([{ name: "commonName", value: "localhost" }], { keyType: "ec" });
    cert = pems.cert;
    server = createServer({ key: pems.private, cert }, (_req, res) => {
      requests++;
      if (redirect) res.writeHead(302, { location: "https://other.example.com/catalog" }).end();
      else res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });

  beforeEach(() => {
    vi.stubEnv("OSD_ALLOW_PRIVATE", undefined);
    // These tests assert direct connections; ignore any ambient proxy env.
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"]) {
      vi.stubEnv(name, undefined);
    }
    redirect = false;
    requests = 0;
    dialed = [];
    const connectPlaintext = net.connect;
    vi.spyOn(net, "connect").mockImplementation(((options: TcpNetConnectOpts) => {
      if (options.lookup === undefined || net.isIP(options.host ?? "")) throw new Error("unexpected plaintext connection");
      const lookup = options.lookup;
      return connectPlaintext({
        ...options,
        lookup: (hostname, opts, callback) => lookup(hostname, opts, (error, address, family) => {
          callback(error ?? new Error("unexpected plaintext connection"), address, family);
        }),
      });
    }) as typeof net.connect);
    const connect = tls.connect;
    // Preserve real undici/Agent/buildConnector and the validated lookup. Only
    // route its selected socket address to our TLS stub, never the internet.
    vi.spyOn(tls, "connect").mockImplementation(((options: ConnectionOptions) => {
      if (options.lookup === undefined) throw new Error("unguarded TLS connection");
      const lookup = options.lookup;
      return connect({
        ...options,
        port,
        ca: cert,
        servername: "localhost",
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
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("resolve-endpoint pins the public answer even if a later lookup would be private", async () => {
    const lookup = vi.fn(async () => lookup.mock.calls.length === 1 ? [PUBLIC] : ["10.0.0.1"]);
    const outcome = await resolveEndpoint("https://card.example.com/mcp", { lookupAddresses: lookup });
    expect(outcome.kind).toBe("endpoint");
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(dialed).toEqual([PUBLIC]);
    expect(requests).toBe(1);
  });

  it.each(["0.1.0", "0.3.0"])("brand-catalog pins the public answer for %s", async (version) => {
    const lookup = vi.fn(async () => [{ address: lookup.mock.calls.length === 1 ? PUBLIC : "10.0.0.1", family: 4 }]);
    expect((await fetchBrandCatalog("brand.example.com", version, { lookup })).kind).toBe("ok");
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(dialed).toEqual([PUBLIC]);
    expect(requests).toBe(1);
  });

  it.each(["GET", "POST"])("manual %s never connects to a redirect hop", async (method) => {
    redirect = true;
    const lookup = vi.fn(async () => [PUBLIC]);
    const guarded = createGuardedFetch(lookup);
    try {
      const response = await guarded.fetchFn("https://brand.example.com/catalog", { method, redirect: "manual" });
      expect(response.status).toBe(302);
      await response.body?.cancel();
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(requests).toBe(1);
    } finally {
      await guarded.close();
    }
  });

  it("brand-catalog refuses a redirect without looking up or fetching its destination", async () => {
    redirect = true;
    const lookup = vi.fn(async () => [{ address: PUBLIC, family: 4 }]);
    const outcome = await fetchBrandCatalog("brand.example.com", "0.3.0", { lookup });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind === "unreachable") expect(outcome.message).toContain("redirect (HTTP 302)");
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(requests).toBe(1);
  });

  it.each(["http://93.184.216.34", "http://10.0.0.1", "http://public.example.com", "http://localhost"])(
    "refuses non-loopback HTTP, including resolved addresses, despite the private-network exception: %s",
    async (url) => {
      const guarded = createGuardedFetch(async () => [PUBLIC], { allowPrivate: true });
      try {
        await expect(guarded.fetchFn(url)).rejects.toThrow("HTTP is only allowed for loopback");
        expect(requests).toBe(0);
      } finally {
        await guarded.close();
      }
    },
  );
});
