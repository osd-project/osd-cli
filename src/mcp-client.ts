/**
 * One-shot MCP client baked into the CLI.
 *
 * Where `resolve-endpoint.ts` stops (a server card or endpoint URL that
 * LOOKS right), this module continues: it opens a real MCP session over the
 * streamable-http transport, runs the initialize handshake, and speaks the
 * protocol (tools/list, tools/call). The lifecycle is deliberately
 * connect -> do one thing -> close: the CLI is a one-shot process, so no
 * session caching, no resumability, no notification handling.
 *
 * OAuth: attach an OAuthClientProvider (see mcp-auth.ts) and the transport
 * authorizes with its cached tokens silently, refreshing when possible.
 * Without one, a server that demands authorization is reported as
 * `authRequired` so the caller can decide whether an interactive sign-in
 * is wanted. All transport traffic rides guarded-fetch's SSRF guards.
 */
import { Client, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import type { OAuthClientProvider, RequestOptions } from "@modelcontextprotocol/client";
import type { AddressLookup } from "./net-guard.js";
import { GuardError, createGuardedFetch } from "./guarded-fetch.js";
import { CLI_VERSION } from "./updates.js";

const CLIENT_INFO = { name: "osd-cli", version: CLI_VERSION };
// Deliberately generous: in hosts that gate each outgoing request behind human
// approval (e.g. Muse "Allow once"), the handshake's 3+ requests each wait on a person.
// The CLI cannot tell approval wait from network delay, so this is one plain bound.
export const CONNECT_TIMEOUT_MS = 120_000;
// Separate budget, restarted after the handshake, for tools/list and tools/call.
export const REQUEST_TIMEOUT_MS = 120_000;

/** Thrown when a session phase times out or is cancelled; classified as unreachable. */
export class McpSessionError extends Error {}

/** The JSON-RPC method of an outgoing request body, for stage reporting. Never logs the body. */
function methodOf(body: unknown): string | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const method = (JSON.parse(body) as { method?: unknown }).method;
    return typeof method === "string" ? method : undefined;
  } catch {
    return undefined;
  }
}

/** One phase of a session: `op` races its own deadline and the session's cancellation. */
type RunPhase = <R>(phase: string, ms: number, op: (opts: RequestOptions) => Promise<R>) => Promise<R>;

export interface McpToolSummary {
  name: string;
  description?: string;
}

export type McpProbeOutcome =
  | {
      kind: "connected";
      serverInfo?: { name?: string; version?: string };
      tools: McpToolSummary[];
    }
  | { kind: "authRequired"; message: string }
  | { kind: "unreachable"; message: string }
  | { kind: "protocolError"; message: string };

export type McpCallOutcome =
  | { kind: "called"; result: unknown }
  | { kind: "authRequired"; message: string }
  | { kind: "unreachable"; message: string }
  | { kind: "protocolError"; message: string };

export interface McpClientDeps {
  /**
   * Attached to the transport so cached tokens ride along (and refreshes
   * are attempted). Without one, protected servers can only ever answer
   * `authRequired`.
   */
  authProvider?: OAuthClientProvider;
  /**
   * DNS seam for tests. Production always resolves real addresses.
   */
  lookupAddresses?: AddressLookup;
  /** TEST SEAM ONLY: lets loopback stub servers through the SSRF guard. Never set in production paths. */
  allowLoopback?: boolean;
  /** Overrides the environment's SSRF private-address policy; tests set it explicitly. */
  allowPrivate?: boolean;
  /** Cancels the session: outstanding requests are aborted and the call returns `unreachable`. */
  signal?: AbortSignal;
  /** TEST SEAM: overrides CONNECT_TIMEOUT_MS. */
  connectTimeoutMs?: number;
  /** TEST SEAM: overrides REQUEST_TIMEOUT_MS. */
  requestTimeoutMs?: number;
}

/** Runs `fn` against a fresh, closed-after-use MCP session. */
async function withClient<T>(
  endpoint: string,
  deps: McpClientDeps,
  fn: (client: Client, run: RunPhase) => Promise<T>,
): Promise<T> {
  // versionNegotiation 'auto': probe for the 2026-07-28 era via server/discover,
  // fall back to the 2025-era initialize handshake against older servers.
  const client = new Client(CLIENT_INFO, {
    capabilities: {},
    versionNegotiation: { mode: "auto" },
  });
  const guarded = createGuardedFetch(deps.lookupAddresses, {
    allowLoopback: deps.allowLoopback === true,
    allowPrivate: deps.allowPrivate,
  });
  // One controller per session: aborting it cancels every in-flight request.
  const session = new AbortController();
  let stage = "starting";
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    authProvider: deps.authProvider,
    fetch: (input, init) => {
      stage = methodOf(init?.body) ?? stage;
      const signal = init?.signal ? AbortSignal.any([init.signal, session.signal]) : session.signal;
      return guarded.fetchFn(input, { ...init, signal });
    },
  });
  // Rejects when the caller cancels; attached once, raced by every phase.
  const cancelled = new Promise<never>((_, reject) => {
    const onAbort = () => {
      const err = new McpSessionError(`cancelled (stage: ${stage})`);
      session.abort(err);
      reject(err);
    };
    if (deps.signal?.aborted) onAbort();
    else deps.signal?.addEventListener("abort", onAbort, { once: true });
  });
  cancelled.catch(() => undefined);

  const run: RunPhase = async (phase, ms, op) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new McpSessionError(`${phase} timed out after ${ms}ms (stage: ${stage})`);
        session.abort(err);
        reject(err);
      }, ms);
    });
    timeout.catch(() => undefined);
    try {
      const work = op({ signal: session.signal, timeout: ms });
      work.catch(() => undefined); // a late failure after losing the race must not go unhandled
      return await Promise.race([work, timeout, cancelled]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  try {
    await run("connection", deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS, (opts) => client.connect(transport, opts));
    return await fn(client, run);
  } finally {
    await client.close().catch(() => undefined);
    await guarded.close().catch(() => undefined);
  }
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** The error and its causes: the SDK wraps transport failures (e.g. in an era-negotiation SdkError). */
function* causeChain(error: unknown): Generator<unknown> {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth++) {
    yield current;
    const next = current as { cause?: unknown; data?: { cause?: unknown } };
    current = next.cause ?? next.data?.cause;
  }
}

/**
 * Maps a failure to an outcome from typed signals only -- never from text a
 * server controls. On streamable-http every HTTP failure arrives as an
 * SdkHttpError whose message carries the response *body*, not the status,
 * so the status must come from `error.status`.
 */
export function classifyError(error: unknown): "authRequired" | "unreachable" | "protocolError" {
  for (const cause of causeChain(error)) {
    if (cause instanceof UnauthorizedError) return "authRequired";
    if (cause instanceof SdkHttpError) {
      const status = cause.status;
      // 401 also covers edge auth proxies answering with a non-MCP body.
      if (status === 401) return "authRequired";
      // 403: access denied; retrying the same request won't help, but neither is it a protocol fault.
      if (status === 403 || status === 408 || status === 429 || status >= 500) return "unreachable";
      return "protocolError";
    }
    if (cause instanceof GuardError) return "unreachable";
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) return "unreachable";
    // undici's network-level failure (refused, reset, TLS, forbidden port).
    if (cause instanceof TypeError && cause.message === "fetch failed") return "unreachable";
    if (cause instanceof McpSessionError) return "unreachable";
  }
  return "protocolError";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Connects to the endpoint, completes the initialize handshake, and lists
 * the server's tools. The answer to "is this discovery result real?"
 */
export async function probeMcpServer(
  endpoint: string,
  deps: McpClientDeps = {},
): Promise<McpProbeOutcome> {
  try {
    return await withClient(endpoint, deps, async (client, run) => ({
      kind: "connected",
      serverInfo: client.getServerVersion(),
      tools: (await run("tools/list request", deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, (opts) =>
        client.listTools(undefined, opts),
      )).tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
      })),
    }));
  } catch (error) {
    return { kind: classifyError(error), message: messageOf(error) } as McpProbeOutcome;
  }
}

/** Connects to the endpoint and calls a single tool with the given arguments. */
export async function callMcpTool(
  endpoint: string,
  tool: string,
  args: Record<string, unknown>,
  deps: McpClientDeps = {},
): Promise<McpCallOutcome> {
  try {
    return await withClient(endpoint, deps, async (client, run) => ({
      kind: "called",
      result: await run("tools/call request", deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, (opts) =>
        client.callTool({ name: tool, arguments: args }, opts),
      ),
    }));
  } catch (error) {
    return { kind: classifyError(error), message: messageOf(error) } as McpCallOutcome;
  }
}
