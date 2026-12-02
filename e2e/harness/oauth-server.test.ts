import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sendJson } from "./http.js";
import { createAuthorizationServer, type AuthorizationServer } from "./oauth-server.js";

/**
 * Unit tests for the e2e OAuth 2.1 authorization-server fixture, over plain
 * HTTP (the brand host wraps the same handlers in TLS). Runs under
 * `pnpm test`; the e2e config only includes `*.e2e.ts`, so this file is not
 * part of the e2e suite.
 */

const CALLBACK = "http://127.0.0.1:59999/callback";

function base64url(input: Buffer): string {
  return input.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pkceChallenge(verifier: string): string {
  return base64url(createHash("sha256").update(verifier).digest());
}

let origin = "";
let server: Server;
let auth: AuthorizationServer;

beforeAll(async () => {
  auth = createAuthorizationServer(() => origin, { deviceAuthorization: true });
  server = createServer((req, res) => {
    auth
      .handle(req, res, new URL(req.url ?? "/", "http://localhost"))
      .then((handled) => {
        if (!handled) sendJson(res, 404, { error: "not_found" });
      })
      .catch((error: unknown) => {
        if (!res.headersSent) sendJson(res, 500, { error: String(error) });
        else res.end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function registerClient(redirectUris: string[] = [CALLBACK]): Promise<string> {
  const res = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: redirectUris }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  return body.client_id;
}

async function authorize(
  clientId: string,
  verifier: string,
  state?: string,
): Promise<{ status: number; location: URL | null }> {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: CALLBACK,
    response_type: "code",
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256",
  });
  if (state !== undefined) params.set("state", state);
  const res = await fetch(`${origin}/oauth/authorize?${params.toString()}`, { redirect: "manual" });
  await res.text();
  const location = res.headers.get("location");
  return { status: res.status, location: location === null ? null : new URL(location) };
}

async function exchangeToken(form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function codeGrant(
  clientId: string,
  verifier: string,
): Promise<{ code: string; exchange: { status: number; body: Record<string, unknown> } }> {
  const { status, location } = await authorize(clientId, verifier);
  expect(status).toBe(302);
  const code = location?.searchParams.get("code");
  expect(code).toBeTruthy();
  const exchange = await exchangeToken({
    grant_type: "authorization_code",
    code: code ?? "",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_verifier: verifier,
  });
  return { code: code ?? "", exchange };
}

describe("e2e OAuth authorization-server fixture", () => {
  it("advertises DCR, PKCE S256, and refresh tokens in its discovery document", async () => {
    const res = await fetch(`${origin}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
      device_authorization_endpoint: `${origin}/oauth/device_authorization`,
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("registers clients dynamically and counts registrations", async () => {
    const before = auth.stats.registrations;
    const clientId = await registerClient();
    expect(clientId).toMatch(/^client-/);
    expect(auth.stats.registrations).toBe(before + 1);
  });

  it("rejects authorization for an unknown client", async () => {
    const { status, location } = await authorize("client-nope", "verifier");
    expect(status).toBe(400);
    expect(location).toBeNull();
  });

  it("runs the code + PKCE flow, keeps state, and accepts the issued token", async () => {
    const clientId = await registerClient();
    const authorizeBefore = auth.stats.authorizeRequests;
    const tokensBefore = auth.stats.tokensIssued;

    const { code, exchange } = await codeGrant(clientId, "correct-verifier");
    expect(code).not.toBe("");
    expect(exchange.status).toBe(200);
    expect(exchange.body.token_type).toBe("Bearer");
    expect(typeof exchange.body.access_token).toBe("string");
    expect(typeof exchange.body.refresh_token).toBe("string");

    const { location } = await authorize(clientId, "another-verifier", "state-123");
    expect(location?.searchParams.get("state")).toBe("state-123");
    expect(`${location?.origin ?? ""}${location?.pathname ?? ""}`).toBe(CALLBACK);

    expect(auth.stats.authorizeRequests).toBe(authorizeBefore + 2);
    expect(auth.stats.tokensIssued).toBe(tokensBefore + 1);
    expect(auth.accepts(exchange.body.access_token as string)).toBe(true);
  });

  it("rejects a wrong PKCE verifier with invalid_grant", async () => {
    const clientId = await registerClient();
    const { location } = await authorize(clientId, "correct-verifier");
    const code = location?.searchParams.get("code") ?? "";
    const exchange = await exchangeToken({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_verifier: "wrong-verifier",
    });
    expect(exchange.status).toBe(400);
    expect(exchange.body.error).toBe("invalid_grant");
  });

  it("rejects replay of a consumed authorization code", async () => {
    const clientId = await registerClient();
    const { code, exchange } = await codeGrant(clientId, "verifier");
    expect(exchange.status).toBe(200);

    const replay = await exchangeToken({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_verifier: "verifier",
    });
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");
  });

  it("exchanges a refresh token and rejects a bogus one", async () => {
    const clientId = await registerClient();
    const { exchange } = await codeGrant(clientId, "verifier");
    const refreshToken = exchange.body.refresh_token as string;

    const refreshed = await exchangeToken({ grant_type: "refresh_token", refresh_token: refreshToken });
    expect(refreshed.status).toBe(200);
    expect(typeof refreshed.body.access_token).toBe("string");

    const bogus = await exchangeToken({ grant_type: "refresh_token", refresh_token: "not-a-token" });
    expect(bogus.status).toBe(400);
    expect(bogus.body.error).toBe("invalid_grant");
  });

  it("does not accept tokens it did not issue", () => {
    expect(auth.accepts("not-a-token")).toBe(false);
  });
});
