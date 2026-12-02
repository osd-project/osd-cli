import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { authorizeMcpEndpoint, CliOAuthProvider } from "../src/mcp-auth.js";
import { AuthStore } from "../src/auth-store.js";

const fileStore = (): AuthStore => new AuthStore({ runner: async () => {
  throw Object.assign(new Error("missing tool"), { code: "ENOENT" });
} });

/**
 * Interactive-flow tests: a mock OAuth authorization server on loopback and
 * the real authorizeMcpEndpoint, with the test itself playing the browser
 * (reading the captured authorization URL, then GETting the loopback
 * callback exactly as a redirected browser would).
 */

interface MockAs {
  server: Server;
  base: string;
  registerCalls: string[][];
  tokenCalls: string;
}

async function startMockAs(
  opts: {
    advertiseIss?: boolean;
    authorizationEndpoint?: string;
    scopesSupported?: string[];
    resourceScopesSupported?: string[];
    /** Omit authorization_servers from the protected-resource document (OPTIONAL per RFC 9728 §2). */
    omitAuthorizationServers?: boolean;
    /** Serve the AS document ONLY at the origin root well-known, never path-inserted. */
    rootOnlyAs?: boolean;
  } = {},
): Promise<MockAs> {
  const state: MockAs = { server: null as unknown as Server, base: "", registerCalls: [], tokenCalls: "" };
  state.server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (status: number, body: object) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      json(200, {
        resource: `${state.base}/mcp`,
        ...(opts.omitAuthorizationServers === true
          ? {}
          : { authorization_servers: [state.base] }),
        ...(opts.resourceScopesSupported !== undefined
          ? { scopes_supported: opts.resourceScopesSupported }
          : {}),
      });
      return;
    }
    const isAsMetadataPath = opts.rootOnlyAs === true
      ? url.pathname === "/.well-known/oauth-authorization-server"
      : url.pathname.startsWith("/.well-known/oauth-authorization-server") ||
        url.pathname.startsWith("/.well-known/openid-configuration");
    if (isAsMetadataPath) {
      json(200, {
        issuer: state.base,
        authorization_endpoint: opts.authorizationEndpoint ?? `${state.base}/authorize`,
        token_endpoint: `${state.base}/token`,
        registration_endpoint: `${state.base}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        // RFC 9207: advertise issuer-echo support so the SDK demands `iss`
        // on the callback before redeeming the code (Keycloak et al.).
        ...(opts.advertiseIss === true
          ? { authorization_response_iss_parameter_supported: true }
          : {}),
        ...(opts.scopesSupported !== undefined ? { scopes_supported: opts.scopesSupported } : {}),
      });
      return;
    }
    if (url.pathname === "/register" && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw) as { redirect_uris?: string[] };
        state.registerCalls.push(body.redirect_uris ?? []);
        json(201, { client_id: "mock-client-1", redirect_uris: body.redirect_uris ?? [] });
      });
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        state.tokenCalls = raw;
        json(200, { access_token: "mock-access-token", token_type: "Bearer", expires_in: 3600 });
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => state.server.listen(0, "127.0.0.1", resolve));
  state.base = `http://localhost:${(state.server.address() as AddressInfo).port}`;
  return state;
}

describe("authorizeMcpEndpoint interactive flow", () => {
  let authDir: string;
  let mock: MockAs;
  const originalAuthDir = process.env.OSD_AUTH_DIR;
  const originalCallback = process.env.OSD_MCP_CALLBACK_URL;

  beforeEach(async () => {
    authDir = await mkdtemp(path.join(tmpdir(), "osd-auth-flow-"));
    process.env.OSD_AUTH_DIR = authDir;
    delete process.env.OSD_MCP_CALLBACK_URL;
    mock = await startMockAs();
  });

  afterEach(async () => {
    if (originalAuthDir === undefined) delete process.env.OSD_AUTH_DIR;
    else process.env.OSD_AUTH_DIR = originalAuthDir;
    if (originalCallback === undefined) delete process.env.OSD_MCP_CALLBACK_URL;
    else process.env.OSD_MCP_CALLBACK_URL = originalCallback;
    await new Promise((resolve) => mock.server.close(resolve));
    await rm(authDir, { recursive: true, force: true });
  });

  /** Waits until the SDK has asked us to open the browser; returns the auth URL. */
  async function waitForAuthorizationUrl(captured: { url: URL | null }): Promise<URL> {
    for (let i = 0; i < 200; i++) {
      if (captured.url !== null) return captured.url;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("authorization URL was never produced");
  }

  async function fireCallback(callbackUrl: string, params: Record<string, string>): Promise<number> {
    const url = new URL(callbackUrl);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const response = await fetch(url);
    await response.text();
    return response.status;
  }

  it("fails fast, without opening anything, when the authorization endpoint is not https", async () => {
    const evil = await startMockAs({ authorizationEndpoint: "file:///etc/passwd" });
    try {
      let opened: URL | null = null;
      const provider = await CliOAuthProvider.fromStore(`${evil.base}/mcp`, (url) => {
        opened = url;
      }, fileStore());
      const started = Date.now();
      const outcome = await authorizeMcpEndpoint(`${evil.base}/mcp`, provider, { info: () => undefined }, { allowLoopback: true });
      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") expect(outcome.message).toContain("refusing to open the authorization URL");
      expect(opened).toBeNull();
      expect(Date.now() - started).toBeLessThan(5000); // not the 10-minute callback wait
      expect(evil.tokenCalls).toBe("");
    } finally {
      await new Promise((resolve) => evil.server.close(resolve));
    }
  });

  it(
    "completes the full browser sign-in: discovery, DCR, PKCE exchange, token cache",
    async () => {
      const captured: { url: URL | null } = { url: null };
      const provider = await CliOAuthProvider.fromStore(`${mock.base}/mcp`, (url) => {
        captured.url = url;
      }, fileStore());
      const flow = authorizeMcpEndpoint(`${mock.base}/mcp`, provider, { info: () => undefined }, { allowLoopback: true });

      const authUrl = await waitForAuthorizationUrl(captured);
      expect(authUrl.searchParams.get("code_challenge")).toBeTruthy();
      const redirectUri = authUrl.searchParams.get("redirect_uri");
      const state = authUrl.searchParams.get("state");
      expect(redirectUri).toBeTruthy();
      expect(state).toBeTruthy();
      expect(redirectUri).toBe(provider.redirectUrl);

      // Play the browser: AS redirects to the loopback callback.
      const status = await fireCallback(redirectUri!, { code: "mock-code", state: state! });
      expect(status).toBe(200);

      const outcome = await flow;
      expect(outcome.kind).toBe("authorized");

      // The token exchange carried the PKCE verifier.
      expect(mock.tokenCalls).toContain("grant_type=authorization_code");
      expect(mock.tokenCalls).toContain("code_verifier=");

      // Tokens landed in the on-disk cache.
      const reloaded = await CliOAuthProvider.fromStore(`${mock.base}/mcp`, () => undefined, fileStore());
      expect(reloaded.tokens()).toMatchObject({ access_token: "mock-access-token" });

      // DCR registered the actual loopback redirect.
      expect(mock.registerCalls.length).toBe(1);
      expect(mock.registerCalls[0]).toContain(redirectUri);
    },
    30000,
  );

  it(
    "ignores callbacks with the wrong state (including error callbacks) and still completes",
    async () => {
      const captured: { url: URL | null } = { url: null };
      const provider = await CliOAuthProvider.fromStore(`${mock.base}/mcp`, (url) => {
        captured.url = url;
      }, fileStore());
      const flow = authorizeMcpEndpoint(`${mock.base}/mcp`, provider, { info: () => undefined }, { allowLoopback: true });

      const authUrl = await waitForAuthorizationUrl(captured);
      const redirectUri = authUrl.searchParams.get("redirect_uri")!;
      const state = authUrl.searchParams.get("state")!;

      // An error callback with a bogus state must NOT cancel the flow.
      expect(await fireCallback(redirectUri, { error: "access_denied", state: "bogus" })).toBe(400);
      // A code callback with a bogus state is likewise rejected.
      expect(await fireCallback(redirectUri, { code: "stolen-code", state: "bogus" })).toBe(400);

      // The real callback still completes the flow.
      expect(await fireCallback(redirectUri, { code: "mock-code", state })).toBe(200);
      const outcome = await flow;
      expect(outcome.kind).toBe("authorized");
    },
    30000,
  );

  it(
    "forwards the callback's iss to the code exchange when the AS advertises RFC 9207 support",
    async () => {
      await new Promise((resolve) => mock.server.close(resolve));
      mock = await startMockAs({ advertiseIss: true });

      const captured: { url: URL | null } = { url: null };
      const provider = await CliOAuthProvider.fromStore(`${mock.base}/mcp`, (url) => {
        captured.url = url;
      }, fileStore());
      const flow = authorizeMcpEndpoint(`${mock.base}/mcp`, provider, { info: () => undefined }, { allowLoopback: true });

      const authUrl = await waitForAuthorizationUrl(captured);
      // Exactly what an RFC 9207 server appends to the redirect.
      const status = await fireCallback(authUrl.searchParams.get("redirect_uri")!, {
        code: "mock-code",
        state: authUrl.searchParams.get("state")!,
        iss: mock.base,
      });
      expect(status).toBe(200);

      // Without forwarding, the SDK throws IssuerMismatchError here because
      // the AS advertised iss support but the exchange got none.
      const outcome = await flow;
      expect(outcome.kind).toBe("authorized");
      expect(mock.tokenCalls).toContain("grant_type=authorization_code");
    },
    30000,
  );

  it(
    "fails closed when the callback's iss does not match the discovered issuer",
    async () => {
      await new Promise((resolve) => mock.server.close(resolve));
      mock = await startMockAs({ advertiseIss: true });

      const captured: { url: URL | null } = { url: null };
      const provider = await CliOAuthProvider.fromStore(`${mock.base}/mcp`, (url) => {
        captured.url = url;
      }, fileStore());
      const flow = authorizeMcpEndpoint(`${mock.base}/mcp`, provider, { info: () => undefined }, { allowLoopback: true });

      const authUrl = await waitForAuthorizationUrl(captured);
      await fireCallback(authUrl.searchParams.get("redirect_uri")!, {
        code: "mock-code",
        state: authUrl.searchParams.get("state")!,
        iss: "http://attacker.example",
      });

      const outcome = await flow;
      expect(outcome.kind).toBe("failed");
      // The code must never be redeemed against a mismatched issuer.
      expect(mock.tokenCalls).toBe("");
    },
    30000,
  );

  it(
    "drops a cached client registration whose redirect URIs no longer match",
    async () => {
      // Seed a registration bound to a DIFFERENT redirect (e.g. from a run
      // where the ephemeral fallback assigned another port).
      const seeded = await CliOAuthProvider.fromStore(`${mock.base}/mcp`, () => undefined, fileStore());
      await seeded.saveClientInformation({
        client_id: "stale-client",
        redirect_uris: ["http://127.0.0.1:1/callback"],
      });

      const captured: { url: URL | null } = { url: null };
      const provider = await CliOAuthProvider.fromStore(`${mock.base}/mcp`, (url) => {
        captured.url = url;
      }, fileStore());
      expect(provider.clientInformation()).toMatchObject({ client_id: "stale-client" });

      const flow = authorizeMcpEndpoint(`${mock.base}/mcp`, provider, { info: () => undefined }, { allowLoopback: true });
      const authUrl = await waitForAuthorizationUrl(captured);
      await fireCallback(authUrl.searchParams.get("redirect_uri")!, {
        code: "mock-code",
        state: authUrl.searchParams.get("state")!,
      });
      const outcome = await flow;
      expect(outcome.kind).toBe("authorized");

      // The stale registration was invalidated, so DCR re-registered with
      // the CURRENT redirect instead of reusing "stale-client".
      expect(mock.registerCalls.length).toBe(1);
      expect(mock.registerCalls[0]).toContain(provider.redirectUrl);
    },
    30000,
  );

  describe("explicit scope request", () => {
    /** Runs a full sign-in against a mock advertising `scopesSupported`; returns the requested scope param and the stderr messages. */
    async function runSignIn(
      scopesSupported: string[] | undefined,
      resourceScopesSupported?: string[],
    ): Promise<{ scope: string | null; messages: string[] }> {
      await new Promise((resolve) => mock.server.close(resolve));
      mock = await startMockAs({
        ...(scopesSupported !== undefined ? { scopesSupported } : {}),
        ...(resourceScopesSupported !== undefined ? { resourceScopesSupported } : {}),
      });
      const captured: { url: URL | null } = { url: null };
      const messages: string[] = [];
      const provider = await CliOAuthProvider.fromStore(`${mock.base}/mcp`, (url) => {
        captured.url = url;
      }, fileStore());
      const flow = authorizeMcpEndpoint(
        `${mock.base}/mcp`,
        provider,
        { info: (message) => messages.push(message) },
        { allowLoopback: true },
      );
      const authUrl = await waitForAuthorizationUrl(captured);
      await fireCallback(authUrl.searchParams.get("redirect_uri")!, {
        code: "mock-code",
        state: authUrl.searchParams.get("state")!,
      });
      const outcome = await flow;
      expect(outcome.kind).toBe("authorized");
      return { scope: authUrl.searchParams.get("scope"), messages };
    }

    it("requests exactly the advertised scopes, including an advertised offline_access", async () => {
      const { scope, messages } = await runSignIn(["mcp:read", "mcp:write", "offline_access"]);
      expect(scope).toBe("mcp:read mcp:write offline_access");
      // The requested privilege is auditable on stderr before the browser opens.
      expect(messages).toContain("Requesting OAuth scopes: mcp:read mcp:write offline_access");
    }, 30000);

    it("requests no scope when the server advertises no scopes_supported", async () => {
      const { scope, messages } = await runSignIn(undefined);
      expect(scope).toBeNull();
      expect(messages).toContain("The server advertises no OAuth scopes; requesting none.");
    }, 30000);

    it("does not add offline_access when the server does not advertise it", async () => {
      const { scope, messages } = await runSignIn(["mcp:read", "mcp:write"]);
      expect(scope).toBe("mcp:read mcp:write");
      expect(messages).toContain("Requesting OAuth scopes: mcp:read mcp:write");
    }, 30000);

    it("mirrors the SDK's offline_access rule when resource and authorization-server metadata diverge", async () => {
      // Resource metadata wins for the base list but lacks offline_access;
      // the AS advertises it. The SDK would append offline_access on top of
      // whatever we pass (AS advertises + our registration asks for
      // refresh_token), so the CLI must mirror that rule itself -- otherwise
      // the wire carries more than the stderr log claims.
      const { scope, messages } = await runSignIn(["mcp:read", "offline_access"], ["mcp:read"]);
      expect(scope).toBe("mcp:read offline_access");
      expect(messages).toContain("Requesting OAuth scopes: mcp:read offline_access");
    }, 30000);

    it("discovers a root-only authorization server when the resource document omits authorization_servers", async () => {
      // RFC 9728 makes authorization_servers OPTIONAL; an AS publishing only
      // at the origin root (the standard RFC 8414 layout) must still be
      // found -- the SDK's own auth flow falls back to the origin root, so
      // the CLI's scope decision must take the same path or its offline_access
      // mirror sees nothing and the wire ends up wider than the log.
      await new Promise((resolve) => mock.server.close(resolve));
      mock = await startMockAs({
        omitAuthorizationServers: true,
        rootOnlyAs: true,
        scopesSupported: ["read", "offline_access"],
        resourceScopesSupported: ["read"],
      });
      const captured: { url: URL | null } = { url: null };
      const messages: string[] = [];
      const provider = await CliOAuthProvider.fromStore(`${mock.base}/mcp`, (url) => {
        captured.url = url;
      }, fileStore());
      const flow = authorizeMcpEndpoint(
        `${mock.base}/mcp`,
        provider,
        { info: (message) => messages.push(message) },
        { allowLoopback: true },
      );
      const authUrl = await waitForAuthorizationUrl(captured);
      await fireCallback(authUrl.searchParams.get("redirect_uri")!, {
        code: "mock-code",
        state: authUrl.searchParams.get("state")!,
      });
      const outcome = await flow;
      expect(outcome.kind).toBe("authorized");
      expect(authUrl.searchParams.get("scope")).toBe("read offline_access");
      expect(messages).toContain("Requesting OAuth scopes: read offline_access");
    }, 30000);

    it("reports discovery failure instead of claiming no scopes are advertised", async () => {
      await new Promise((resolve) => mock.server.close(resolve));
      const dead = `${mock.base}/mcp`;
      const messages: string[] = [];
      const provider = await CliOAuthProvider.fromStore(dead, () => {}, fileStore());
      const outcome = await authorizeMcpEndpoint(
        dead,
        provider,
        { info: (message) => messages.push(message) },
        { allowLoopback: true },
      );
      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") expect(outcome.message).toContain("Could not discover OAuth configuration:");
      expect(messages).not.toContain("The server advertises no OAuth scopes; requesting none.");
    }, 30000);
  });
});
