import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readBody, sendJson } from "./http.js";

/**
 * A minimal but spec-shaped OAuth 2.1 authorization server for the e2e
 * stack: discovery, dynamic client registration (RFC 7591), authorization
 * code flow with PKCE S256, and refresh tokens -- the flow Zendesk's
 * end-user MCP uses.
 *
 * The authorization endpoint auto-approves (no login page): the suite plays
 * the browser by following its redirect into the CLI's loopback callback.
 *
 * Transport-agnostic by design: handlers operate on plain node:http req/res,
 * so the brand host serves it over HTTPS while unit tests exercise it over
 * plain HTTP (see oauth-server.test.ts).
 */

export interface OAuthStats {
  registrations: number;
  tokensIssued: number;
  authorizeRequests: number;
  deviceRequests: number;
  devicePolls: number;
}

export interface AuthorizationServer {
  /** Bookkeeping for assertions (mutated live as endpoints are hit). */
  stats: OAuthStats;
  /**
   * Serves the discovery document and the /oauth/* endpoints. Returns true
   * if the request matched one of them (and was answered).
   */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  /** True if the bearer token was issued here. */
  accepts(token: string): boolean;
}

function base64url(input: Buffer): string {
  return input.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createAuthorizationServer(
  getOrigin: () => string,
  { deviceAuthorization = false }: { deviceAuthorization?: boolean } = {},
): AuthorizationServer {
  const clients = new Map<string, { redirectUris: string[]; grantTypes: string[] }>();
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string }>();
  const devices = new Map<string, { clientId: string; userCode: string; approved: boolean }>();
  const deviceGrant = "urn:ietf:params:oauth:grant-type:device_code";
  const accessTokens = new Set<string>();
  const refreshTokens = new Set<string>();
  const stats: OAuthStats = { registrations: 0, tokensIssued: 0, authorizeRequests: 0, deviceRequests: 0, devicePolls: 0 };

  const issueTokens = (res: ServerResponse): void => {
    const access = randomUUID();
    const refresh = randomUUID();
    accessTokens.add(access);
    refreshTokens.add(refresh);
    stats.tokensIssued++;
    sendJson(res, 200, { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const origin = getOrigin();
    const pathname = url.pathname;

    if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration") {
      sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token", ...(deviceAuthorization ? [deviceGrant] : [])],
        ...(deviceAuthorization ? { device_authorization_endpoint: `${origin}/oauth/device_authorization` } : {}),
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
      return true;
    }

    if (pathname === "/oauth/register" && req.method === "POST") {
      let body: { redirect_uris?: string[]; grant_types?: string[] };
      try {
        body = JSON.parse((await readBody(req)).toString("utf8")) as typeof body;
      } catch {
        sendJson(res, 400, { error: "invalid_client_metadata", error_description: "body is not JSON" });
        return true;
      }
      const clientId = `client-${randomUUID()}`;
      clients.set(clientId, { redirectUris: body.redirect_uris ?? [], grantTypes: body.grant_types ?? ["authorization_code"] });
      stats.registrations++;
      sendJson(res, 201, { ...body, client_id: clientId, token_endpoint_auth_method: "none" });
      return true;
    }

    if (pathname === "/oauth/device_authorization" && req.method === "POST") {
      const form = new URLSearchParams((await readBody(req)).toString("utf8"));
      const clientId = form.get("client_id") ?? "";
      if (!clients.get(clientId)?.grantTypes.includes(deviceGrant)) {
        sendJson(res, 400, { error: "unauthorized_client" });
        return true;
      }
      const deviceCode = randomUUID();
      const userCode = randomUUID().slice(0, 8).toUpperCase();
      devices.set(deviceCode, { clientId, userCode, approved: false });
      stats.deviceRequests++;
      sendJson(res, 200, {
        device_code: deviceCode, user_code: userCode,
        verification_uri: `${origin}/oauth/device`,
        verification_uri_complete: `${origin}/oauth/device?user_code=${userCode}`,
        interval: 1, expires_in: 60,
      });
      return true;
    }

    // Test browser auto-approves the matching code; no real login or consent is modeled here.
    if (pathname === "/oauth/device" && req.method === "GET") {
      const grant = [...devices.values()].find((device) => device.userCode === url.searchParams.get("user_code"));
      if (!grant) sendJson(res, 400, { error: "invalid_request" });
      else {
        grant.approved = true;
        sendJson(res, 200, { approved: true });
      }
      return true;
    }

    if (pathname === "/oauth/authorize" && req.method === "GET") {
      stats.authorizeRequests++;
      const p = url.searchParams;
      const client = clients.get(p.get("client_id") ?? "");
      const redirectUri = p.get("redirect_uri") ?? "";
      if (!client || !client.redirectUris.includes(redirectUri)) {
        sendJson(res, 400, { error: "invalid_request", error_description: "unknown client or redirect_uri" });
        return true;
      }
      if (p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) {
        sendJson(res, 400, { error: "invalid_request", error_description: "PKCE S256 code flow required" });
        return true;
      }
      const code = randomUUID();
      codes.set(code, {
        clientId: p.get("client_id") ?? "",
        redirectUri,
        challenge: p.get("code_challenge") ?? "",
      });
      const location = new URL(redirectUri);
      location.searchParams.set("code", code);
      const state = p.get("state");
      if (state !== null) location.searchParams.set("state", state);
      res.writeHead(302, { location: location.toString() }).end();
      return true;
    }

    if (pathname === "/oauth/token" && req.method === "POST") {
      const form = new URLSearchParams((await readBody(req)).toString("utf8"));
      if (form.get("grant_type") === deviceGrant) {
        stats.devicePolls++;
        const code = form.get("device_code") ?? "";
        const grant = devices.get(code);
        if (!grant || grant.clientId !== form.get("client_id")) sendJson(res, 400, { error: "invalid_grant" });
        else if (!grant.approved) sendJson(res, 400, { error: "authorization_pending" });
        else {
          devices.delete(code);
          issueTokens(res);
        }
        return true;
      }
      if (form.get("grant_type") === "authorization_code") {
        const grant = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        if (
          !grant ||
          grant.clientId !== form.get("client_id") ||
          grant.redirectUri !== form.get("redirect_uri") ||
          base64url(createHash("sha256").update(verifier).digest()) !== grant.challenge
        ) {
          sendJson(res, 400, { error: "invalid_grant" });
          return true;
        }
        issueTokens(res);
        return true;
      }
      if (form.get("grant_type") === "refresh_token" && refreshTokens.has(form.get("refresh_token") ?? "")) {
        issueTokens(res);
        return true;
      }
      sendJson(res, 400, { error: "invalid_grant" });
      return true;
    }

    return false;
  };

  return { stats, handle, accepts: (token) => accessTokens.has(token) };
}
