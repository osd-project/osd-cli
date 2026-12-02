/**
 * OAuth for the CLI's own MCP client: authorization_code + PKCE with a
 * loopback redirect (RFC 8252), preferring device authorization (RFC 8628)
 * when the server advertises it.
 * Tokens and client registration use the OS vault with a private-file fallback.
 *
 * Browser fallback, when the server does not advertise device authorization:
 *   1. auth() runs discovery, dynamic client registration, and PKCE setup,
 *      then calls redirectToAuthorization -- we open the human's browser.
 *   2. The loopback server catches the redirect and validates `state`.
 *   3. auth() again with the code exchanges it and calls saveTokens.
 *   4. The caller retries the MCP connection; the transport now attaches
 *      the cached bearer token from provider.tokens().
 *
 * Device authorization displays a URL/code and polls instead of opening a
 * callback listener. Later runs reuse cached credentials; --login explicitly
 * starts a fresh sign-in using the server's advertised capabilities.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import open from "open";
import { auth, discoverOAuthServerInfo, fetchToken, OAuthError, registerClient } from "@modelcontextprotocol/client";
import type { OAuthClientProvider, OAuthClientInformationMixed, OAuthClientMetadata, OAuthServerInfo, OAuthTokens } from "@modelcontextprotocol/client";
import { createGuardedFetch } from "./guarded-fetch.js";
import { AuthStore, type AuthRecord } from "./auth-store.js";

const AUTH_TIMEOUT_MS = 10 * 60_000;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** Fixed port keeps redirect_uri stable across runs; dynamic client registrations are bound to it. */
const DEFAULT_CALLBACK_PORT = 8976;
const DEFAULT_CALLBACK_PATH = "/callback";

/**
 * The loopback redirect this CLI asks for (RFC 8252). Overridable via
 * OSD_MCP_CALLBACK_URL for authorization servers that exact-match
 * redirect_uris against a pre-registered list (no DCR) — point it at one
 * of the registered URIs. The override must stay on the loopback
 * interface; the callback server only ever binds 127.0.0.1.
 */
function callbackUrl(): URL {
  const override = process.env.OSD_MCP_CALLBACK_URL;
  if (override === undefined) {
    return new URL(`http://127.0.0.1:${DEFAULT_CALLBACK_PORT}${DEFAULT_CALLBACK_PATH}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(override);
  } catch {
    throw new Error(`OSD_MCP_CALLBACK_URL is not a URL: ${override}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (parsed.protocol !== "http:" || !(host === "127.0.0.1" || host === "::1" || host === "localhost")) {
    throw new Error(`OSD_MCP_CALLBACK_URL must be an http:// loopback URL, got: ${override}`);
  }
  return parsed;
}

/**
 * Whether a server-supplied authorization URL may be opened in the browser:
 * https, or http on loopback (OAuth 2.1 §1.5). The SDK only rejects
 * javascript:/data:/vbscript:, so without this a malicious server could make
 * the CLI hand `file://...` or a custom app scheme to the OS URL handler.
 */
export function isSafeAuthorizationUrl(url: URL): boolean {
  if (url.protocol === "https:") return true;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return url.protocol === "http:" && (host === "localhost" || host === "::1" || /^127\./.test(host));
}

/**
 * Launches the system browser via the `open` package, which owns the
 * per-platform mess: on Windows it uses PowerShell Start-Process with
 * proper escaping (cmd /c start would re-parse & in the URL's query string
 * as a command separator -- and the URL is server-controlled), on Linux it
 * handles xdg-open detection and WSL. Resolves false when the launch
 * fails; the caller prints the URL as a fallback either way.
 */
export async function openInBrowser(url: URL): Promise<boolean> {
  if (!isSafeAuthorizationUrl(url)) return false;
  try {
    const child = await open(url.toString(), { wait: false });
    // By the time open() resolves, a successful spawn has already fired its
    // `spawn` event; a live pid means the launcher process exists. Listen
    // for a late `error` so it never becomes an unhandled rejection.
    if (child.pid !== undefined) {
      child.once("error", () => undefined);
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false));
      child.once("spawn", () => resolve(true));
    });
  } catch {
    return false;
  }
}

export class CliOAuthProvider implements OAuthClientProvider {
  private record: AuthRecord = {};
  private verifier: string | undefined;
  private readonly stateValue: string = randomUUID();
  private redirect: string;
  /** Set only during device polling; the SDK handles token parsing and client authentication. */
  prepareTokenRequest?: OAuthClientProvider["prepareTokenRequest"];

  private constructor(
    private readonly endpoint: string,
    private readonly onAuthorizationUrl: (url: URL) => void,
    private readonly store: AuthStore,
  ) {
    this.redirect = callbackUrl().toString();
  }

  /**
   * Provider pre-loaded with whatever is cached for this endpoint.
   * Attach it even for anonymous use: the transport only sends tokens when
   * the cache holds some, and the SDK needs a provider present to attempt
   * refreshes.
   */
  static async fromStore(
    endpoint: string,
    onAuthorizationUrl: (url: URL) => void,
    store = new AuthStore(),
  ): Promise<CliOAuthProvider> {
    const provider = new CliOAuthProvider(endpoint, onAuthorizationUrl, store);
    provider.record = await store.read(endpoint);
    return provider;
  }

  /** The loopback server may land on an ephemeral port; keep the redirect in sync. */
  setRedirectUrl(redirect: string): void {
    this.redirect = redirect;
  }

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "osd-cli",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state(): string {
    return this.stateValue;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.record.clientInformation;
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    this.record.clientInformation = info;
    await this.store.write(this.endpoint, this.record);
  }

  /** Stage a device client in memory; saveTokens commits the new pair after approval. */
  stageClientInformation(info: OAuthClientInformationMixed): () => void {
    const previous = this.record;
    this.record = { ...previous, clientInformation: info };
    return () => { this.record = previous; };
  }

  tokens(): OAuthTokens | undefined {
    return this.record.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.record.tokens = tokens;
    await this.store.write(this.endpoint, this.record);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    // Throwing fails the SDK's auth() at once, instead of opening the URL or
    // waiting out the callback timeout.
    if (!isSafeAuthorizationUrl(authorizationUrl)) {
      throw new Error(
        `refusing to open the authorization URL: ${authorizationUrl.protocol}//${authorizationUrl.host} ` +
          "is not https (plain http is only allowed on loopback)",
      );
    }
    this.onAuthorizationUrl(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    // The verifier never outlives one process run, so memory is the right
    // store -- persisting it would only widen the window to steal it.
    this.verifier = codeVerifier;
  }

  codeVerifier(): string {
    if (this.verifier === undefined) {
      throw new Error("no PKCE code verifier saved for this authorization attempt");
    }
    return this.verifier;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all" || scope === "tokens") this.record.tokens = undefined;
    if (scope === "all" || scope === "client") this.record.clientInformation = undefined;
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
    if (scope !== "verifier") await this.store.write(this.endpoint, this.record);
  }
}

const CALLBACK_PAGE = (body: string): string =>
  `<!doctype html><html><head><title>osd-cli</title></head><body><p>${body}</p></body></html>`;

/**
 * What the loopback callback actually received. `iss` is the RFC 9207
 * authorization-server issuer echo: servers advertising
 * `authorization_response_iss_parameter_supported` send it, and the SDK
 * refuses to redeem the code without it (mix-up attack defense).
 */
interface AuthorizationCallback {
  code: string;
  iss?: string;
}

interface CallbackServer {
  port: number;
  /**
   * Binds the expected state and arms the waiter BEFORE the browser can be
   * redirected: auth() calls redirectToAuthorization before it returns, and
   * a fast authorization server (live SSO session) can beat a waiter that
   * only starts after. Callbacks arriving early are buffered.
   */
  arm(state: string): void;
  waitForCode(): Promise<AuthorizationCallback>;
  close(): void;
}

async function startCallbackServer(): Promise<CallbackServer> {
  let expectedState: string | undefined;
  let resolveCode: ((callback: AuthorizationCallback) => void) | undefined;
  let rejectCode: ((error: Error) => void) | undefined;
  // Buffered outcome for callbacks that land between arm() and waitForCode().
  let buffered: { callback: AuthorizationCallback } | { error: Error } | null = null;
  const deliver = (outcome: { callback: AuthorizationCallback } | { error: Error }): void => {
    if (resolveCode !== undefined && rejectCode !== undefined) {
      if ("callback" in outcome) resolveCode(outcome.callback);
      else rejectCode(outcome.error);
    } else {
      buffered = outcome;
    }
  };

  const expectedPath = callbackUrl().pathname;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== expectedPath) {
      res.writeHead(404).end();
      return;
    }
    const errorParam = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");

    // State validation binds the callback to the attempt that opened the
    // browser; it gates EVERYTHING, including error callbacks -- otherwise
    // any local page could cancel a pending sign-in by pushing ?error=...
    // at this port.
    if (state === null || state !== expectedState) {
      res
        .writeHead(400, { "content-type": "text/html" })
        .end(CALLBACK_PAGE("Invalid authorization callback."));
      return;
    }
    if (errorParam !== null) {
      res
        .writeHead(200, { "content-type": "text/html" })
        .end(CALLBACK_PAGE("Authorization failed. You can close this tab."));
      deliver({ error: new Error(`authorization server returned an error: ${errorParam}`) });
      return;
    }
    if (code === null) {
      res
        .writeHead(400, { "content-type": "text/html" })
        .end(CALLBACK_PAGE("Invalid authorization callback."));
      return;
    }
    res
      .writeHead(200, { "content-type": "text/html" })
      .end(CALLBACK_PAGE("Signed in to osd-cli. You can close this tab."));
    // `iss` rides along only after state validation has bound this callback
    // to our attempt -- an unvalidated iss is attacker-controlled text.
    deliver({ callback: { code, iss: url.searchParams.get("iss") ?? undefined } });
  });

  const preferred = callbackUrl();
  const preferredPort = Number(preferred.port) || 80;
  // Bind the host the redirect_uri actually names (127.0.0.1 by default):
  // binding 127.0.0.1 while the AS redirects to [::1] or localhost is a
  // guaranteed connection-refused hang.
  const preferredHost = preferred.hostname.replace(/^\[|\]$/g, "");
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE") {
        reject(error);
        return;
      }
      // An explicit OSD_MCP_CALLBACK_URL is an exact-match contract with the
      // authorization server: falling back to a random port would guarantee a
      // redirect_uri mismatch, so fail loudly instead.
      if (process.env.OSD_MCP_CALLBACK_URL !== undefined) {
        reject(new Error(`callback port ${preferredPort} is already in use (OSD_MCP_CALLBACK_URL is set)`));
        return;
      }
      server.listen(0, preferredHost, () => resolve((server.address() as AddressInfo).port));
    });
    server.listen(preferredPort, preferredHost, () =>
      resolve((server.address() as AddressInfo).port),
    );
  });

  return {
    port,
    arm(state: string): void {
      expectedState = state;
    },
    waitForCode(): Promise<AuthorizationCallback> {
      const codePromise = new Promise<AuthorizationCallback>((resolve, reject) => {
        resolveCode = resolve;
        rejectCode = reject;
      });
      // A rejection after the caller has stopped waiting (e.g. the refresh
      // path returned AUTHORIZED without a browser round-trip) must not be
      // an unhandled rejection.
      codePromise.catch(() => undefined);
      // A callback that landed between arm() and now settles immediately.
      if (buffered !== null) {
        const outcome = buffered;
        buffered = null;
        deliver(outcome);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("timed out waiting for the browser sign-in to complete")),
          AUTH_TIMEOUT_MS,
        );
      });
      // Without clearing it, the referenced 10-minute timer keeps the
      // one-shot CLI process alive after a successful (or failed) sign-in.
      return Promise.race([codePromise, timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
    },
    close() {
      server.close();
    },
  };
}

export interface AuthorizationHooks {
  /** Progress for the human; goes to stderr so --json output stays clean. */
  info(message: string): void;
}

/**
 * The scopes this CLI asks for, read from what the server itself advertises
 * (RFC 9728 protected-resource metadata first, then RFC 8414 authorization
 * server metadata) -- an explicit, CLI-controlled choice instead of the SDK's
 * silent default. Discovery goes through the SDK's own
 * discoverOAuthServerInfo so this lookup takes literally the same path
 * auth() will (including its origin-root fallback when the protected-resource
 * document omits authorization_servers, which RFC 9728 makes OPTIONAL) --
 * the logged list can never drift from what ends up on the wire.
 * `offline_access` rides along ONLY when the authorization server advertises
 * it (mirroring the SDK's append rule, given we always register the
 * refresh_token grant): the CLI caches and refreshes tokens, so refresh
 * tokens are legitimately needed, but an unadvertised offline_access is
 * never requested. Returns no scopes when the server advertises no
 * scopes_supported anywhere: request no scope rather than inventing one.
 * A discovery FAILURE is reported separately (discoveryError) so the caller
 * never logs "advertises no scopes" for a server it could not read.
 */
async function advertisedScopes(
  endpoint: string,
  fetchFn: typeof fetch,
): Promise<{ scopes: string[] | undefined; discoveryError?: string; serverInfo?: OAuthServerInfo }> {
  let info;
  try {
    info = await discoverOAuthServerInfo(endpoint, { fetchFn });
  } catch (error) {
    return {
      scopes: undefined,
      discoveryError: error instanceof Error ? error.message : String(error),
    };
  }
  // When a scope list exists, the resource server's advertisement wins --
  // it's the authority on what it accepts. The authorization server's list
  // is the fallback for resource servers that don't declare scopes at all.
  const scopes = info.resourceMetadata?.scopes_supported ?? info.authorizationServerMetadata?.scopes_supported;
  if (scopes === undefined || scopes.length === 0) {
    return { scopes: undefined, serverInfo: info };
  }
  // Mirror the SDK's offline_access rule (authorization-server metadata +
  // refresh_token in the client's grant_types, which we always register):
  // include offline_access only when the AUTHORIZATION SERVER advertises
  // it. Without this the SDK would append it silently on top of the list
  // we log -- the exact drift this gate exists to prevent.
  const requested = new Set(scopes);
  if (info.authorizationServerMetadata?.scopes_supported?.includes("offline_access") === true) {
    requested.add("offline_access");
  }
  return { scopes: [...requested], serverInfo: info };
}

export type AuthorizationOutcome =
  | { kind: "authorized" }
  | { kind: "failed"; message: string };

export interface AuthorizationDeps {
  /** TEST SEAM ONLY: lets loopback mock authorization servers through the SSRF guard. Never set in production paths. */
  allowLoopback?: boolean;
}

/** RFC 8628 sign-in for a public client, without a browser callback or loopback listener. */
export async function authorizeDeviceMcpEndpoint(
  endpoint: string,
  provider: CliOAuthProvider,
  hooks: AuthorizationHooks,
  deps?: AuthorizationDeps,
): Promise<AuthorizationOutcome> {
  const guarded = createGuardedFetch(undefined, { allowLoopback: deps?.allowLoopback === true });
  let deadline = Date.now() + AUTH_TIMEOUT_MS;
  let restoreClient: (() => void) | undefined;
  const fetchFn: typeof fetch = async (input, init) => {
    const response = await guarded.fetchFn(input, {
      ...init,
      signal: AbortSignal.any([
        AbortSignal.timeout(Math.max(1, Math.min(15_000, deadline - Date.now()))),
        ...(init?.signal ? [init.signal] : []),
      ]),
    });
    // The SDK checks instanceof global Response when parsing errors; undici has its own class.
    return response.ok ? response : new Response(response.body, {
      status: response.status, statusText: response.statusText, headers: response.headers,
    });
  };
  try {
    const advertised = await advertisedScopes(endpoint, fetchFn);
    if (advertised.discoveryError) {
      throw new Error(`Could not discover OAuth configuration: ${advertised.discoveryError}`);
    }
    const info = advertised.serverInfo;
    const metadata = info?.authorizationServerMetadata;
    const deviceEndpoint = metadata && "device_authorization_endpoint" in metadata
      ? metadata.device_authorization_endpoint : undefined;
    if (!info || !metadata || typeof deviceEndpoint !== "string" ||
        !metadata.grant_types_supported?.includes(DEVICE_GRANT)) {
      throw new Error("The server does not advertise OAuth device authorization.");
    }
    const deviceUrl = new URL(deviceEndpoint);
    if (!isSafeAuthorizationUrl(deviceUrl) || deviceUrl.username || deviceUrl.password) {
      throw new Error("The server advertised an unsafe device authorization URL.");
    }
    const scope = advertised.scopes?.join(" ");
    hooks.info(scope ? `Requesting OAuth scopes: ${scope}` : "The server advertises no OAuth scopes; requesting none.");

    let client = provider.clientInformation();
    if (client?.issuer !== metadata.issuer || !("grant_types" in client) ||
        !client.grant_types?.includes(DEVICE_GRANT)) {
      client = await registerClient(info.authorizationServerUrl, {
        metadata,
        clientMetadata: {
          ...provider.clientMetadata,
          redirect_uris: [],
          response_types: [],
          grant_types: [
            DEVICE_GRANT,
            ...(metadata.grant_types_supported.includes("refresh_token") ? ["refresh_token"] : []),
          ],
        },
        scope,
        fetchFn,
      });
      if (!("grant_types" in client) || !client.grant_types?.includes(DEVICE_GRANT)) {
        throw new Error("Client registration did not allow the device grant; check the server's registration response.");
      }
      client = { ...client, issuer: metadata.issuer };
    }
    if (client.client_secret || ("token_endpoint_auth_method" in client &&
        client.token_endpoint_auth_method !== undefined && client.token_endpoint_auth_method !== "none")) {
      throw new Error("Device sign-in requires a public OAuth client (token_endpoint_auth_method: none).");
    }
    restoreClient = provider.stageClientInformation(client);

    const form = new URLSearchParams({ client_id: client.client_id });
    if (scope) form.set("scope", scope);
    const started = await fetchFn(deviceUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form,
    });
    if (!started.ok) {
      await started.body?.cancel();
      throw new Error(`Device authorization endpoint returned HTTP ${started.status}; check the account flag and OAuth client.`);
    }
    let device: {
      device_code?: unknown; user_code?: unknown; verification_uri?: unknown;
      verification_uri_complete?: unknown; expires_in?: unknown; interval?: unknown;
    } | null;
    try {
      device = await started.json();
    } catch {
      throw new Error("The server returned an invalid device authorization response.");
    }
    if (!device || typeof device.device_code !== "string" || !device.device_code ||
        typeof device.user_code !== "string" || !device.user_code ||
        typeof device.verification_uri !== "string" ||
        typeof device.expires_in !== "number" || !Number.isSafeInteger(device.expires_in) || device.expires_in <= 0 ||
        (device.interval !== undefined && (typeof device.interval !== "number" ||
          !Number.isSafeInteger(device.interval) || device.interval <= 0)) ||
        (device.verification_uri_complete !== undefined && typeof device.verification_uri_complete !== "string")) {
      throw new Error("The server returned an invalid device authorization response.");
    }
    for (const value of [device.verification_uri, device.verification_uri_complete]) {
      if (typeof value !== "string") continue;
      const url = new URL(value);
      if (!isSafeAuthorizationUrl(url) || url.username || url.password) {
        throw new Error("The server returned an unsafe device verification URL.");
      }
    }
    deadline = Math.min(deadline, Date.now() + device.expires_in * 1000);
    let interval = (typeof device.interval === "number" ? device.interval : 5) * 1000;
    hooks.info(`Authorize osd-cli by visiting:\n  ${device.verification_uri_complete ?? device.verification_uri}\nEnter code: ${device.user_code}`);
    hooks.info("Waiting for approval; keep this command running. Only approve a request you started.");
    provider.prepareTokenRequest = () => new URLSearchParams({
      grant_type: DEVICE_GRANT,
      device_code: device.device_code as string,
    });
    while (Date.now() < deadline) {
      await delay(Math.min(interval, deadline - Date.now()));
      if (Date.now() >= deadline) break;
      let tokens: OAuthTokens;
      try {
        tokens = await fetchToken(provider, info.authorizationServerUrl, { metadata, resource: endpoint, fetchFn });
      } catch (error) {
        if (error instanceof OAuthError) {
          if (error.code === "authorization_pending") continue;
          if (error.code === "slow_down") {
            interval += 5000;
            continue;
          }
          throw new Error(error.code === "access_denied" ? "Device authorization was denied." :
            error.code === "expired_token" ? "Device authorization expired; start sign-in again." :
              "The token endpoint rejected device authorization; check the OAuth client and server configuration.");
        }
        if (error instanceof Error && (error.name === "TimeoutError" ||
            ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes((error.cause as { code?: string })?.code ?? ""))) {
          interval *= 2;
          continue;
        }
        throw new Error("Device token polling failed; check connectivity and the token endpoint response.");
      }
      await provider.saveTokens({ ...tokens, issuer: metadata.issuer });
      restoreClient = undefined;
      return { kind: "authorized" };
    }
    throw new Error("Device authorization expired; start sign-in again.");
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  } finally {
    restoreClient?.();
    provider.prepareTokenRequest = undefined;
    await guarded.close().catch(() => undefined);
  }
}

/** Prefer the advertised device flow; retain browser authorization for other servers. */
export async function authorizeMcpEndpoint(
  endpoint: string,
  provider: CliOAuthProvider,
  hooks: AuthorizationHooks,
  deps?: AuthorizationDeps,
): Promise<AuthorizationOutcome> {
  const guarded = createGuardedFetch(undefined, { allowLoopback: deps?.allowLoopback === true });
  let useDevice = false;
  try {
    const info = await discoverOAuthServerInfo(endpoint, {
      fetchFn: (input, init) => guarded.fetchFn(input, { ...init, signal: AbortSignal.timeout(15_000) }),
    });
    const metadata = info.authorizationServerMetadata;
    useDevice = metadata?.grant_types_supported?.includes(DEVICE_GRANT) === true &&
      "device_authorization_endpoint" in metadata && typeof metadata.device_authorization_endpoint === "string";
  } catch (error) {
    return { kind: "failed", message: `Could not discover OAuth configuration: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    await guarded.close().catch(() => undefined);
  }
  return useDevice
    ? authorizeDeviceMcpEndpoint(endpoint, provider, hooks, deps)
    : authorizeBrowserMcpEndpoint(endpoint, provider, hooks, deps);
}

/**
 * Runs the full browser-based authorization flow for an endpoint, persisting
 * client registration and tokens in the store. Reuses the caller's provider so
 * the record survives into the retried connection.
 */
async function authorizeBrowserMcpEndpoint(
  endpoint: string,
  provider: CliOAuthProvider,
  hooks: AuthorizationHooks,
  deps?: AuthorizationDeps,
): Promise<AuthorizationOutcome> {
  // OAuth metadata/registration/token requests go through the same guarded
  // fetch as the MCP transport: a server-controlled protected-resource or
  // authorization URL must not reach private addresses either.
  const guarded = createGuardedFetch(undefined, { allowLoopback: deps?.allowLoopback === true });
  const callback = await startCallbackServer();
  // Preserve the configured host/path (OSD_MCP_CALLBACK_URL or the default);
  // only the actual bound port is substituted, and only the ephemeral
  // fallback ever changes it.
  const actual = callbackUrl();
  actual.port = String(callback.port);
  provider.setRedirectUrl(actual.toString());

  // A cached dynamic client registration is bound to the redirect URI it was
  // registered with. If the bound callback differs now (e.g. the fixed port
  // was occupied and we fell back to an ephemeral one), an exact-matching
  // authorization server would reject the sign-in -- drop the stale
  // registration so DCR re-registers with the current redirect.
  const registered = provider.clientInformation();
  const registeredRedirects =
    registered !== undefined && "redirect_uris" in registered
      ? (registered as { redirect_uris?: string[] }).redirect_uris
      : undefined;
  if (registeredRedirects !== undefined && !registeredRedirects.includes(actual.toString())) {
    await provider.invalidateCredentials("client");
  }
  // Arm BEFORE auth(): the SDK calls redirectToAuthorization before it
  // returns, and a fast authorization server can beat a late-armed waiter
  // (its callback would get a 400 and the flow would hang until timeout).
  callback.arm(provider.state());
  try {
    // Decide the requested scope HERE, visibly, from the server's own
    // advertisement -- when the CLI passes no scope, the SDK silently asks
    // for everything the server lists (a security review finding). Logged so the
    // privilege about to be granted is auditable before the browser opens.
    const advertised = await advertisedScopes(endpoint, guarded.fetchFn);
    hooks.info(
      advertised.scopes !== undefined
        ? `Requesting OAuth scopes: ${advertised.scopes.join(" ")}`
        : advertised.discoveryError !== undefined
          ? `Could not read the server's OAuth scope metadata (${advertised.discoveryError}); requesting none.`
          : "The server advertises no OAuth scopes; requesting none.",
    );
    const scope = advertised.scopes?.join(" ");
    // No authorizationCode: discovery, registration, PKCE, then the SDK
    // calls provider.redirectToAuthorization and returns "REDIRECT".
    const phase = await auth(provider, { serverUrl: endpoint, scope, fetchFn: guarded.fetchFn, forceReauthorization: true });
    if (phase === "AUTHORIZED") return { kind: "authorized" };

    hooks.info("waiting for the browser sign-in to complete (up to 10 minutes)...");
    const callbackResult = await callback.waitForCode();
    const done = await auth(provider, {
      serverUrl: endpoint,
      scope,
      authorizationCode: callbackResult.code,
      // RFC 9207 §2.4: when the AS advertises iss support the SDK validates
      // this against the discovered issuer BEFORE redeeming the code, and
      // throws IssuerMismatchError when it's missing or wrong. Forward it.
      iss: callbackResult.iss,
      fetchFn: guarded.fetchFn,
    });
    return done === "AUTHORIZED"
      ? { kind: "authorized" }
      : { kind: "failed", message: "authorization did not complete" };
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  } finally {
    callback.close();
    await guarded.close().catch(() => undefined);
  }
}
