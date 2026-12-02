import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as mcpSdk from "@modelcontextprotocol/client";
import { authorizeDeviceMcpEndpoint, authorizeMcpEndpoint, CliOAuthProvider } from "../src/mcp-auth.js";
import { AuthStore } from "../src/auth-store.js";

// Advance just the RFC polling waits; all discovery/registration/token HTTP is real.
vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(),
  setTimeout: vi.fn(),
}));
vi.mock("@modelcontextprotocol/client", async (original) => {
  const sdk = await original<typeof import("@modelcontextprotocol/client")>();
  return { ...sdk, fetchToken: vi.fn(sdk.fetchToken) };
});

const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const fileStore = () => new AuthStore({ runner: async () => {
  throw Object.assign(new Error("missing tool"), { code: "ENOENT" });
} });

describe("OAuth device sign-in", () => {
  let server: Server;
  let base: string;
  let authDir: string;
  let now: number;
  let messages: string[];
  let registrations: Record<string, unknown>[];
  let initiation: URLSearchParams | undefined;
  let polls: { at: number; form: URLSearchParams }[];
  let supported: boolean;
  let supportedGrants: string[];
  let registrationGrants: string[];
  let staticRegistration: boolean;
  let rawDeviceBody: string | undefined;
  let deviceFields: Record<string, unknown>;
  let tokenReplies: { status: number; body: object }[];
  const originalAuthDir = process.env.OSD_AUTH_DIR;

  beforeEach(async () => {
    now = 0;
    messages = [];
    registrations = [];
    initiation = undefined;
    polls = [];
    supported = true;
    supportedGrants = ["authorization_code", "refresh_token", GRANT];
    registrationGrants = ["authorization_code", "refresh_token", GRANT];
    staticRegistration = false;
    rawDeviceBody = undefined;
    deviceFields = { interval: 1, expires_in: 60 };
    tokenReplies = [{ status: 200, body: { access_token: "private-access-token", token_type: "Bearer", refresh_token: "private-refresh-token" } }];
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.mocked(delay).mockClear().mockImplementation(async (ms) => { now += ms ?? 0; });
    authDir = await mkdtemp(path.join(tmpdir(), "osd-device-auth-"));
    process.env.OSD_AUTH_DIR = authDir;
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", base);
      const json = (status: number, body: object) =>
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        json(200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["read"] });
      } else if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
        json(200, {
          issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`, response_types_supported: ["code"],
          token_endpoint_auth_methods_supported: ["none"],
          grant_types_supported: supported ? supportedGrants : ["authorization_code"],
          ...(supported ? { device_authorization_endpoint: `${base}/device` } : {}),
        });
      } else {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          if (url.pathname === "/register") {
            const metadata = JSON.parse(body) as Record<string, unknown>;
            registrations.push(metadata);
            if ((metadata.grant_types as string[]).some((grant) => !supportedGrants.includes(grant))) {
              json(400, { error: "invalid_client_metadata" });
              return;
            }
            json(201, {
              ...metadata,
              client_id: staticRegistration ? "mcp_oauth_client" : "registered-client",
              grant_types: registrationGrants,
              ...(staticRegistration ? { response_types: ["code"] } : {}),
            });
          } else if (url.pathname === "/device") {
            initiation = new URLSearchParams(body);
            if (rawDeviceBody !== undefined) {
              res.writeHead(200, { "content-type": "application/json" }).end(rawDeviceBody);
              return;
            }
            json(200, {
              device_code: "private-device-code", user_code: "WDJB-MJHT",
              verification_uri: `${base}/verify`, verification_uri_complete: `${base}/verify?user_code=WDJB-MJHT`,
              ...deviceFields,
            });
          } else if (url.pathname === "/token") {
            polls.push({ at: now, form: new URLSearchParams(body) });
            const reply = tokenReplies.shift() ?? { status: 400, body: { error: "authorization_pending" } };
            json(reply.status, reply.body);
          } else json(404, { error: "not_found" });
        });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.restoreAllMocks();
    if (originalAuthDir === undefined) delete process.env.OSD_AUTH_DIR;
    else process.env.OSD_AUTH_DIR = originalAuthDir;
    await rm(authDir, { recursive: true, force: true });
  });

  const provider = () => CliOAuthProvider.fromStore(`${base}/mcp`, () => {
    throw new Error("Device authorization must not open the browser-callback flow");
  }, fileStore());
  const signIn = (client: CliOAuthProvider) => authorizeDeviceMcpEndpoint(
    `${base}/mcp`, client, { info: (message) => messages.push(message) }, { allowLoopback: true },
  );

  it("registers, initiates, polls pending/slow-down, caches tokens and keeps credentials out of progress output", async () => {
    tokenReplies.unshift(
      { status: 400, body: { error: "authorization_pending" } },
      { status: 400, body: { error: "slow_down" } },
    );
    const client = await provider();
    expect(await signIn(client)).toEqual({ kind: "authorized" });
    expect(registrations[0].grant_types).toContain(GRANT);
    expect(initiation?.get("client_id")).toBe("registered-client");
    expect(initiation?.get("scope")).toBe("read");
    expect(polls.map((poll) => poll.at)).toEqual([1000, 2000, 8000]);
    for (const { form } of polls) {
      expect(Object.fromEntries(form)).toMatchObject({
        grant_type: GRANT, device_code: "private-device-code", client_id: "registered-client", resource: `${base}/mcp`,
      });
      expect(form.has("code_verifier")).toBe(false);
    }
    expect(messages.join("\n")).toContain("WDJB-MJHT");
    expect(messages.join("\n")).toContain(`${base}/verify?user_code=WDJB-MJHT`);
    expect(messages.join("\n")).not.toMatch(/private-(?:device-code|access-token|refresh-token)/);
    expect(client.prepareTokenRequest).toBeUndefined();
    const reloaded = await provider();
    expect(reloaded.clientInformation()).toMatchObject({ client_id: "registered-client", issuer: base });
    expect(reloaded.tokens()).toMatchObject({ access_token: "private-access-token", refresh_token: "private-refresh-token", issuer: base });
  });

  it("prefers device authorization by default when the server advertises it", async () => {
    expect(await authorizeMcpEndpoint(`${base}/mcp`, await provider(), {
      info: (message) => messages.push(message),
    }, { allowLoopback: true })).toEqual({ kind: "authorized" });
    expect(initiation?.get("client_id")).toBe("registered-client");
    expect(polls[0].form.get("grant_type")).toBe(GRANT);
  });

  it("does not switch to browser authorization after an advertised device flow is denied", async () => {
    tokenReplies = [{ status: 400, body: { error: "access_denied" } }];
    expect(await authorizeMcpEndpoint(`${base}/mcp`, await provider(), {
      info: (message) => messages.push(message),
    }, { allowLoopback: true })).toEqual({ kind: "failed", message: "Device authorization was denied." });
    expect(polls).toHaveLength(1);
  });

  it("uses the default five-second interval when the server omits it", async () => {
    deviceFields.interval = undefined;
    expect((await signIn(await provider())).kind).toBe("authorized");
    expect(polls[0].at).toBe(5000);
  });

  it("registers only device-flow capabilities instead of requiring browser or refresh grants", async () => {
    supportedGrants = [GRANT];
    registrationGrants = [GRANT];
    expect(await signIn(await provider())).toEqual({ kind: "authorized" });
    expect(registrations[0]).toMatchObject({ grant_types: [GRANT], redirect_uris: [], response_types: [] });
  });

  it("accepts the MCP static-client registration response and uses its client ID for initiation and polling", async () => {
    staticRegistration = true;
    expect(await signIn(await provider())).toEqual({ kind: "authorized" });
    expect(registrations[0]).toMatchObject({ grant_types: [GRANT, "refresh_token"], redirect_uris: [], response_types: [] });
    expect(initiation?.get("client_id")).toBe("mcp_oauth_client");
    expect(polls[0].form.get("client_id")).toBe("mcp_oauth_client");
    expect((await provider()).clientInformation()).toMatchObject({ client_id: "mcp_oauth_client", response_types: ["code"] });
  });

  it("does not expose a malformed device response in its error message", async () => {
    rawDeviceBody = "private-device-code: malformed";
    const outcome = await signIn(await provider());
    expect(outcome).toEqual({ kind: "failed", message: "The server returned an invalid device authorization response." });
    expect(JSON.stringify(outcome) + messages.join("\n")).not.toContain("private-de");
    expect(polls).toHaveLength(0);
  });

  it("reduces polling frequency after a connection timeout", async () => {
    vi.mocked(mcpSdk.fetchToken).mockRejectedValueOnce(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
    expect((await signIn(await provider())).kind).toBe("authorized");
    expect(polls.map((poll) => poll.at)).toEqual([3000]);
    expect(vi.mocked(delay).mock.calls.slice(0, 2).map(([ms]) => ms)).toEqual([1000, 2000]);
  });

  it("does not need a free browser callback port", async () => {
    const occupied = createServer();
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    const previous = process.env.OSD_MCP_CALLBACK_URL;
    process.env.OSD_MCP_CALLBACK_URL = `http://127.0.0.1:${(occupied.address() as AddressInfo).port}/callback`;
    try {
      expect((await signIn(await provider())).kind).toBe("authorized");
    } finally {
      if (previous === undefined) delete process.env.OSD_MCP_CALLBACK_URL;
      else process.env.OSD_MCP_CALLBACK_URL = previous;
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
  });

  it("starts a fresh device request while reusing an eligible registration", async () => {
    const client = await provider();
    await client.saveClientInformation({
      client_id: "cached-client", issuer: base, redirect_uris: [], grant_types: [GRANT], token_endpoint_auth_method: "none",
    });
    await client.saveTokens({ access_token: "old-token", token_type: "Bearer" });
    expect((await signIn(client)).kind).toBe("authorized");
    expect(registrations).toHaveLength(0);
    expect(initiation?.get("client_id")).toBe("cached-client");
    expect(polls[0].form.get("client_id")).toBe("cached-client");
  });

  it("re-registers an authorization-code-only cached client", async () => {
    const client = await provider();
    await client.saveClientInformation({ client_id: "old-client", issuer: base, redirect_uris: [], grant_types: ["authorization_code"] });
    expect((await signIn(client)).kind).toBe("authorized");
    expect(registrations).toHaveLength(1);
    expect(initiation?.get("client_id")).toBe("registered-client");
  });

  it("preserves the previous client/token pair when a fresh device authorization is denied", async () => {
    const client = await provider();
    const previousClient = { client_id: "previous-client", issuer: base, redirect_uris: [], grant_types: ["authorization_code"] };
    const previousTokens = { access_token: "previous-access", refresh_token: "previous-refresh", token_type: "Bearer" };
    await client.saveClientInformation(previousClient);
    await client.saveTokens(previousTokens);
    tokenReplies = [{ status: 400, body: { error: "access_denied" } }];

    expect((await signIn(client)).kind).toBe("failed");
    const reloaded = await provider();
    expect(reloaded.clientInformation()).toEqual(previousClient);
    expect(reloaded.tokens()).toEqual(previousTokens);
    expect(client.clientInformation()).toEqual(previousClient);
    expect(client.tokens()).toEqual(previousTokens);
  });

  it("refuses a registration response that omits the device grant", async () => {
    // Discovery still advertises the device grant; only registration is inconsistent.
    registrationGrants = ["authorization_code", "refresh_token"];
    const client = await provider();
    const outcome = await signIn(client);
    expect(outcome).toEqual({ kind: "failed", message: "Client registration did not allow the device grant; check the server's registration response." });
    expect(initiation).toBeUndefined();
    expect(polls).toHaveLength(0);
  });

  it("fails clearly when discovery does not advertise device authorization", async () => {
    supported = false;
    expect(await signIn(await provider())).toEqual({ kind: "failed", message: "The server does not advertise OAuth device authorization." });
    expect(registrations).toHaveLength(0);
  });

  it("reports a discovery connectivity/guard failure instead of claiming the grant is unsupported", async () => {
    const outcome = await authorizeDeviceMcpEndpoint(`${base}/mcp`, await provider(), { info: () => undefined });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") expect(outcome.message).toContain("Could not discover OAuth configuration:");
    expect(registrations).toHaveLength(0);
  });

  it.each(["access_denied", "expired_token", "invalid_client"])("stops on terminal OAuth error %s", async (error) => {
    tokenReplies = [{ status: 400, body: { error } }];
    const client = await provider();
    const outcome = await signIn(client);
    expect(outcome.kind).toBe("failed");
    expect(polls).toHaveLength(1);
    expect(client.tokens()).toBeUndefined();
    expect(client.prepareTokenRequest).toBeUndefined();
  });

  it("stops when the grant expires instead of polling indefinitely", async () => {
    deviceFields.expires_in = 3;
    tokenReplies = [];
    expect(await signIn(await provider())).toEqual({ kind: "failed", message: "Device authorization expired; start sign-in again." });
    expect(polls.map((poll) => poll.at)).toEqual([1000, 2000]);
  });

  it.each([
    { verification_uri_complete: "file:///tmp/untrusted" },
    { expires_in: "forever" },
    { interval: -1 },
    { device_code: "" },
  ])("refuses unsafe or malformed device response %j before polling", async (fields) => {
    Object.assign(deviceFields, fields);
    expect((await signIn(await provider())).kind).toBe("failed");
    expect(polls).toHaveLength(0);
    expect(messages.join("\n")).not.toContain("file:");
  });
});
