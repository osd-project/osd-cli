/**
 * fetch with net-guard's SSRF checks enforced where they can't be bypassed:
 * on the connection itself. The dispatcher validates the exact addresses each
 * socket connects to -- for every request and every redirect hop, hostnames
 * and IP literals alike -- so there is no separate preflight and no gap
 * between checking a name and connecting to it (DNS rebinding).
 *
 * Proxies:
 * - HTTPS targets honor HTTPS_PROXY / HTTP_PROXY and respect NO_PROXY (see
 *   proxy-config.ts). Proxy configuration comes only from the process
 *   environment, so a configured proxy is the operator's authorization to
 *   use it -- private or reserved proxy addresses included (a loopback
 *   sidecar, or one that answers for public names at interception
 *   addresses, like Muse's). The origin is never resolved locally: the
 *   dispatcher CONNECTs through the proxy and runs TLS to the origin
 *   end-to-end through the tunnel, so certificate verification and SNI are
 *   unchanged. Destination enforcement is then delegated to the proxy.
 * - Direct connections -- including NO_PROXY requests -- keep the CLI's
 *   full address guard: private and reserved destinations stay blocked.
 *
 * Redirects:
 * - GET/HEAD without credentials (server cards, OAuth metadata) are followed
 *   by undici as usual; each hop still goes through the guarded connection.
 * - Anything else -- a POST, or a request carrying credentials or an MCP
 *   session -- only follows same-origin redirects. A cross-origin redirect
 *   is refused outright rather than deciding which headers may travel, and
 *   same-origin rules out an https -> http downgrade too.
 */
import { isIP } from "node:net";
// undici's OWN fetch: the Agent/dispatcher must come from the same undici
// copy as the fetch using it -- mixing our Agent with Node's bundled (and
// version-skewed) global fetch fails at the handler protocol level.
import { Agent, ProxyAgent, buildConnector, fetch as undiciFetch } from "undici";
import {
  isAllowedAddress,
  isLoopbackAddress,
  lookupAllAddresses,
  plaintextTargetError,
  privateLiteralError,
  privateResolutionError,
  resolveNetPolicy,
  type AddressLookup,
  type NetPolicy,
} from "./net-guard.js";
import { resolveProxyFor, type ProxyDecision } from "./proxy-config.js";

const MAX_REDIRECTS = 5;

/** Headers that make a request stateful: credentials and the MCP session id. */
const CREDENTIAL_HEADERS = ["authorization", "proxy-authorization", "cookie", "mcp-session-id"];

/** A request refused by the guard (as opposed to a network failure). */
export class GuardError extends Error {}

export interface GuardedFetch {
  fetchFn: typeof fetch;
  /** Closes the dispatcher's keep-alive sockets so a one-shot process can exit. */
  close(): Promise<void>;
}

type LookupCallback = (error: Error | null, address: string | { address: string; family: number }[], family?: number) => void;

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Walks an error's cause chain for a guard refusal. Proxied connections wrap
 * socket failures (ProxyConnectionError et al.), so the refusal is not
 * necessarily the immediate cause.
 */
export function findGuardError(error: unknown): GuardError | null {
  let current = error;
  while (current instanceof Error) {
    if (current instanceof GuardError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

const TLS_ERROR_CODE = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO_|SELF_SIGNED|UNABLE_TO_)/;
const PROXY_FAILURE = /proxy response \(|http tunneling/i;

/**
 * Classifies a fetch failure so callers can report WHAT failed:
 * a guard refusal (address blocked by network policy), a TLS failure, a
 * proxy failure, or any other network error. Walks the full cause chain --
 * undici nests connect/socket/proxy errors under "fetch failed".
 */
export function describeFetchFailure(cause: unknown): string {
  const refusal = findGuardError(cause);
  if (refusal !== null) return `blocked by network policy: ${refusal.message}`;
  const chain: Error[] = [];
  let current: unknown = cause;
  while (current instanceof Error && !chain.includes(current)) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  const detail = chain.length > 0 ? chain[chain.length - 1].message : String(cause);
  const code = chain.map((error) => (error as { code?: unknown }).code).find((value) => typeof value === "string") as string | undefined;
  const suffix = code !== undefined && !detail.includes(code) ? ` [${code}]` : "";
  if (code !== undefined && TLS_ERROR_CODE.test(code)) return `TLS connection failed: ${detail}${suffix}`;
  if (code === "UND_ERR_PRX_CONN" || code === "UND_ERR_PRX_TLS" || PROXY_FAILURE.test(chain.map((error) => error.message).join(" ")))
    return `proxy connection failed: ${detail}${suffix}`;
  return `connection failed: ${detail}${suffix}`;
}

/** A dispatcher with the subset of the undici Dispatcher shape fetch uses. */
interface Dispatchable {
  dispatch(opts: unknown, handler: unknown): unknown;
  close(): Promise<unknown>;
  destroy(error?: Error): Promise<unknown>;
  /** Test seam: the direct (non-proxied) Agent. */
  direct: Agent;
}

/**
 * `policy.allowLoopback` is a TEST SEAM ONLY (stub servers on 127.0.0.1).
 * `policy.allowPrivate` left unset defaults from the environment (see
 * resolveNetPolicy; private/reserved targets are denied by default).
 */
export function createGuardedFetch(
  lookupAddresses: AddressLookup = lookupAllAddresses,
  policy: NetPolicy = {},
): GuardedFetch {
  const resolvedPolicy = resolveNetPolicy(policy);
  const guardedConnector = (loopbackOnly: boolean) => buildConnector({
    lookup: ((hostname: string, options: { all?: boolean }, callback: LookupCallback) => {
      lookupAddresses(hostname).then(
        (addresses) => {
          if (loopbackOnly && addresses.some((address) => !isLoopbackAddress(address))) {
            callback(new GuardError(plaintextTargetError(hostname)), "");
            return;
          }
          // Split-horizon DNS (private network) can answer with private addresses
          // alongside public ones: dial only the allowed subset, and refuse
          // the name outright only when nothing it resolves to is dialable.
          // The private addresses are never connected to either way.
          const allowed = addresses.filter((address) => isAllowedAddress(address, resolvedPolicy));
          if (allowed.length === 0) {
            if (addresses.length === 0) {
              callback(new GuardError(`could not resolve ${hostname}: no addresses`), "");
            } else {
              callback(new GuardError(privateResolutionError(hostname, addresses)), "");
            }
          } else if (options.all) {
            callback(null, allowed.map((address) => ({ address, family: isIP(address) })));
          } else {
            callback(null, allowed[0], isIP(allowed[0]));
          }
        },
        (cause) => callback(new GuardError(`could not resolve ${hostname}: ${messageOf(cause)}`), ""),
      );
    }) as never,
  });
  const httpConnector = guardedConnector(true);
  const httpsConnector = guardedConnector(false);
  const directDispatcher = new Agent({
    connect: (options, callback) => {
      // IP literals never reach `lookup`, so check them here.
      const host = options.hostname.replace(/^\[|\]$/g, "");
      if (options.protocol === "http:" && isIP(host) !== 0 && !isLoopbackAddress(host)) {
        callback(new GuardError(plaintextTargetError(host)), null);
        return;
      }
      if (isIP(host) !== 0 && !isAllowedAddress(host, resolvedPolicy)) {
        callback(new GuardError(privateLiteralError(host)), null);
        return;
      }
      const connector = options.protocol === "http:" ? httpConnector : httpsConnector;
      connector(options, callback);
    },
  });

  // One ProxyAgent per distinct proxy URL, created on first use. A proxy
  // comes from the process environment only, so configuring one IS the
  // operator's authorization to dial it -- wherever it resolves, private or
  // reserved addresses included -- and destination enforcement is delegated
  // to it. TLS to the origin still runs end-to-end through the CONNECT
  // tunnel with default verification.
  const proxyAgents = new Map<string, ProxyAgent>();
  const proxyAgentFor = (decision: Extract<ProxyDecision, { kind: "proxy" }>): ProxyAgent => {
    const key = `${decision.url.href}|${decision.token ?? ""}`;
    const existing = proxyAgents.get(key);
    if (existing !== undefined) return existing;
    const agent = new ProxyAgent({
      uri: decision.url.href,
      ...(decision.token === undefined ? {} : { token: decision.token }),
    });
    proxyAgents.set(key, agent);
    return agent;
  };

  const dispatcher: Dispatchable = {
    dispatch(opts: unknown, handler: unknown) {
      const origin = (opts as { origin: string | URL }).origin;
      const decision = resolveProxyFor(new URL(origin));
      if (decision.kind === "invalid") {
        throw new GuardError(decision.message);
      }
      if (decision.kind === "direct") {
        return directDispatcher.dispatch(opts as never, handler as never);
      }
      return proxyAgentFor(decision).dispatch(opts as never, handler as never);
    },
    close() {
      return Promise.all([
        directDispatcher.close(),
        ...[...proxyAgents.values()].map((agent) => agent.close()),
      ]);
    },
    destroy(error?: Error) {
      return Promise.all([
        directDispatcher.destroy(error ?? null),
        ...[...proxyAgents.values()].map((agent) => agent.destroy(error ?? null)),
      ]);
    },
    // Test seam (test/helpers/undici.ts reaches the direct agent's connect).
    direct: directDispatcher,
  };

  const send = async (url: URL, init: RequestInit): Promise<Response> => {
    try {
      // Cast: undici's RequestInit (dispatcher, its own BodyInit) differs
      // structurally from the DOM lib's; the wire behavior is the same.
      return (await undiciFetch(url, { ...init, dispatcher } as never)) as unknown as Response;
    } catch (error) {
      // undici wraps connect failures in "fetch failed"; surface the guard's reason.
      const refusal = findGuardError(error);
      throw refusal ?? error;
    }
  };

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url: URL;
    let requestInit: RequestInit = init ?? {};
    if (typeof input === "string" || input instanceof URL) {
      url = new URL(input);
    } else {
      // A bare Request carries its own method/headers; merge them or the
      // typeof fetch contract silently degrades to a bodyless GET. The body
      // stream is intentionally NOT forwarded -- it may already be consumed,
      // and the SDK's callers always pass (url, init) anyway.
      url = new URL(input.url);
      requestInit = { method: input.method, headers: input.headers, ...init };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new GuardError(`refusing to fetch unsupported URL scheme "${url.protocol}" (http/https only)`);
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol === "http:" && isIP(hostname) !== 0 && !isLoopbackAddress(hostname)) {
      throw new GuardError(plaintextTargetError(hostname));
    }

    const method = (requestInit.method ?? "GET").toUpperCase();
    const headers = new Headers(requestInit.headers);
    const stateful = !(method === "GET" || method === "HEAD") || CREDENTIAL_HEADERS.some((name) => headers.has(name));
    if (!stateful || requestInit.redirect === "manual" || requestInit.redirect === "error") return send(url, requestInit);

    for (let redirects = 0; ; redirects++) {
      const response = await send(url, { ...requestInit, redirect: "manual" });
      if (!isRedirectStatus(response.status)) return response;
      const location = response.headers.get("location");
      if (location === null) throw new GuardError(`redirect from ${url} has no Location header`);
      const next = new URL(location, url);
      if (next.origin !== url.origin) {
        throw new GuardError(`refusing to follow a cross-origin redirect from ${url.origin} to ${next.origin} for a ${method} request`);
      }
      if (redirects >= MAX_REDIRECTS) throw new GuardError(`too many redirects while fetching ${url}`);
      await response.body?.cancel();
      url = next;
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        // fetch semantics: these rewrite the request to a bodyless GET.
        requestInit = { ...requestInit, method: "GET", body: undefined };
      }
    }
  }) as typeof fetch;

  return {
    fetchFn,
    close: () => dispatcher.destroy().then(() => undefined),
  };
}
