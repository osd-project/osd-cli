import { cardEndpoint, isServerCard, remoteCount, type McpServerCard } from "./mcp-card.js";
import { createGuardedFetch } from "./guarded-fetch.js";
import { ensurePublicTarget, lookupAllAddresses, type AddressLookup, type NetPolicy } from "./net-guard.js";
import { resolveProxyFor } from "./proxy-config.js";

export type ResolveOutcome =
  | {
      kind: "endpoint";
      url: string;
      /** Set when the target was a server card; null when the URL itself is the endpoint. */
      fromCard: { multipleRemotes: boolean; cardName?: string } | null;
      /** Human-readable caveat worth surfacing (e.g. the target 403'd). */
      warning?: string;
    }
  | { kind: "invalid"; message: string }
  | { kind: "unreachable"; message: string };

const FETCH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

type FetchImplementation = typeof fetch;

/**
 * Injectable seams for tests. Production always uses the guarded fetch,
 * which checks every address it connects to, redirect hops included.
 */
export interface ResolveEndpointDeps {
  /** Replaces the guarded fetch entirely (no SSRF checks) -- tests only. */
  fetch?: FetchImplementation;
  lookupAddresses?: AddressLookup;
  /** TEST SEAM ONLY: lets loopback stub servers through. Never set in production paths. */
  allowLoopback?: boolean;
  /** Overrides the environment's SSRF private-address policy; tests set it explicitly. */
  allowPrivate?: boolean;
  /**
   * Whether the caller will connect to the resolved endpoint itself. When
   * false (--resolve-only handoff) the card-selected remote is always
   * checked locally, even if a proxy would carry a real connection.
   */
  willConnect?: boolean;
}

async function readResponseText(response: Response): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > MAX_RESPONSE_BYTES) {
    throw new Error(`response exceeds the ${MAX_RESPONSE_BYTES}-byte limit`);
  }
  if (response.body === null) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error(`response exceeds the ${MAX_RESPONSE_BYTES}-byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Resolves a command target to a connectable MCP endpoint URL.
 *
 * A bounded probe (the guarded fetch validates every redirect hop), with deterministic discrimination on
 * content shape:
 *
 * - The document parses as JSON and looks like an MCP server card (has a
 *   `remotes` array) → the endpoint comes from the first streamable-http
 *   remote. A card with no usable remote is InvalidArgument: the human gave
 *   us a card, so a card is what we must resolve.
 * - A `text/event-stream` answer is a live streamable-http endpoint holding
 *   an SSE stream open -- that IS the endpoint. Draining it would burn the
 *   fetch timeout and misclassify a healthy server as unreachable.
 * - Anything else (non-JSON body, JSON that isn't a card, even an HTTP error
 *   status) → the URL itself stands as the endpoint. MCP streamable-http
 *   endpoints rarely answer a plain GET meaningfully (often 400/405), so an
 *   HTTP error is not evidence the endpoint is bad; only a network-level
 *   failure is.
 *
 * This is what makes the "registered the card URL instead of the endpoint"
 * bug class impossible: both forms converge here.
 */
export async function resolveEndpoint(target: string, deps: ResolveEndpointDeps = {}): Promise<ResolveOutcome> {
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { kind: "invalid", message: `not a URL: ${target}` };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { kind: "invalid", message: `unsupported URL scheme "${parsed.protocol}" (http/https only)` };
  }

  const lookupAddresses = deps.lookupAddresses ?? lookupAllAddresses;
  const policy = { allowLoopback: deps.allowLoopback === true, allowPrivate: deps.allowPrivate };
  const guarded = deps.fetch === undefined ? createGuardedFetch(lookupAddresses, policy) : undefined;
  const fetchImplementation = deps.fetch ?? (guarded as NonNullable<typeof guarded>).fetchFn;
  let response: Response;
  try {
    try {
      response = await fetchImplementation(parsed, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: "follow",
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return { kind: "unreachable", message: `could not reach ${target}: ${message}` };
    }

    // A streamable-http endpoint may answer GET by holding an SSE stream
    // open; that answer IS the endpoint. Read nothing from the body.
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().startsWith("text/event-stream")) {
      await response.body?.cancel();
      const url = typeof response.url === "string" && response.url !== "" ? response.url : parsed.toString();
      return { kind: "endpoint", url, fromCard: null };
    }

    let text: string;
    try {
      text = await readResponseText(response);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return { kind: "unreachable", message: `could not read the response from ${target}: ${message}` };
    }
    return classify(target, response, text, lookupAddresses, policy, deps.willConnect !== false);
  } finally {
    if (guarded !== undefined) await guarded.close().catch(() => undefined);
  }
}

async function classify(
  target: string,
  response: Response,
  text: string,
  lookupAddresses: AddressLookup,
  policy: NetPolicy,
  willConnect: boolean,
): Promise<ResolveOutcome> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    doc = undefined;
  }

  // 401/403 means an auth or edge layer answered instead of the resource:
  // we can no longer tell card from endpoint, so say so when we guess.
  const authWarning =
    response.status === 401 || response.status === 403
      ? `target answered HTTP ${response.status} -- if this is a card URL, the card could not be fetched; registering the URL as-is`
      : undefined;

  if (doc !== undefined && isServerCard(doc)) {
    const endpoint = cardEndpoint(doc);
    if (endpoint === null) {
      return {
        kind: "invalid",
        message: `${target} is a server card but has no streamable-http remote`,
      };
    }
    let endpointUrl: URL;
    try {
      endpointUrl = new URL(endpoint);
    } catch {
      return { kind: "invalid", message: `${target} has an invalid remote URL: ${endpoint}` };
    }
    if (endpointUrl.protocol !== "https:" && endpointUrl.protocol !== "http:") {
      return {
        kind: "invalid",
        message: `${target} has an unsupported remote URL scheme "${endpointUrl.protocol}" (http/https only)`,
      };
    }
    // The card URL itself was checked while fetching, but the remote it
    // selects is attacker-controlled content: a public card can point at a
    // private address and turn `osd mcp` into an SSRF primitive for the
    // caller. Nothing here connects to it, so check it now -- unless this
    // CLI will dial the remote through a configured proxy, in which case
    // local resolution is meaningless (the proxy resolves, not us; it may
    // answer public names with interception addresses) and destination
    // enforcement is the proxy's job. Direct, NO_PROXY, plain-HTTP (never
    // proxied), and resolve-only paths keep the local check.
    const proxied = willConnect && resolveProxyFor(endpointUrl).kind === "proxy";
    if (!proxied) {
      const remoteError = await ensurePublicTarget(endpointUrl, lookupAddresses, policy);
      if (remoteError !== null) {
        return { kind: "unreachable", message: `remote selected by ${target}: ${remoteError}` };
      }
    }
    const card = doc as McpServerCard;
    return {
      kind: "endpoint",
      url: endpoint,
      fromCard: { multipleRemotes: remoteCount(doc) > 1, cardName: card.name ?? card.displayName },
      warning: authWarning,
    };
  }

  return { kind: "endpoint", url: target, fromCard: null, warning: authWarning };
}
