import { httpFetch } from "./http-fetch.js";
import { isLoopbackAddress, plaintextTargetError } from "./net-guard.js";
import { buildSearchRequest, type BuildSearchRequestOptions } from "./request.js";
import { schemasAvailable, supportsLocalContractVersion, validateErrorResponse, validateSearchResponse } from "./contracts.js";
import type { ErrorResponse, SearchResponse } from "./format.js";

export interface RunSearchOptions extends BuildSearchRequestOptions {
  /** Base URL of the registry or resolver to query, e.g. "http://localhost:4000". */
  target: string;
  /** Complete search URL (a well-known `searchEndpoint`); posted to as-is instead of `{target}/search`. */
  searchUrl?: string;
  /** Aborts the request (and the body read) when it fires, e.g. a per-directory deadline. */
  signal?: AbortSignal;
  /** Contract version sent as `OSD-Accept-Contract-Version`. */
  contractVersion: string;
  /** CLI opt-in for an explicitly selected loopback registry. */
  allowLocalRegistry?: boolean;
  /** Connection-guarded fetch supplied by directory fan-out; tests may inject a stub. */
  fetchFn?: typeof fetch;
}

export type SearchOutcome =
  | { kind: "success"; response: SearchResponse; contractVersion: string | null; validation: string[] }
  | { kind: "error"; status: number; error: ErrorResponse; contractVersion: string | null }
  | { kind: "malformed"; status: number; body: string }
  | { kind: "unsupportedContractVersion"; contractVersion: string }
  | { kind: "schemasMissing" }
  | { kind: "unreachable"; message: string };

/**
 * Sends one search request to the configured target and classifies the result.
 *
 * This function makes no trust or candidate-selection decision: it returns
 * whatever the target sent back, tagged with enough structure for the caller
 * to render or exit accordingly.
 */
export async function runSearch(options: RunSearchOptions): Promise<SearchOutcome> {
  if (!schemasAvailable()) {
    return { kind: "schemasMissing" };
  }
  if (!supportsLocalContractVersion(options.contractVersion)) {
    return { kind: "unsupportedContractVersion", contractVersion: options.contractVersion };
  }

  const request = buildSearchRequest(options);
  const url = options.searchUrl
    ? new URL(options.searchUrl)
    : new URL("search", options.target.endsWith("/") ? options.target : `${options.target}/`);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const loopback = hostname === "localhost" || isLoopbackAddress(hostname);
  const localAllowed = (options.allowLocalRegistry ?? true) || process.env.OSD_ALLOW_LOCAL_REGISTRY === "1" || process.env.OSD_ALLOW_LOCAL_REGISTRY === "true";
  if (loopback && !localAllowed && process.env.OSD_ALLOW_PRIVATE !== "1" && process.env.OSD_ALLOW_PRIVATE !== "true") {
    return { kind: "unreachable", message: `loopback registry ${url.toString()} requires --allow-local-registry` };
  }
  if (url.protocol === "http:" && !loopback) {
    return { kind: "unreachable", message: plaintextTargetError(hostname) };
  }

  let response: Response;
  try {
    response = await (options.fetchFn ?? httpFetch)(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "OSD-Accept-Contract-Version": options.contractVersion,
      },
      body: JSON.stringify(request),
      redirect: "error",
      signal: options.signal,
    });
  } catch (cause) {
    const message = options.signal?.aborted ? "timed out" : cause instanceof Error ? cause.message : String(cause);
    return { kind: "unreachable", message: `could not reach ${url.toString()}: ${message}` };
  }

  const contractVersion = response.headers.get("OSD-Contract-Version");
  let rawBody: string;
  try {
    rawBody = await response.text();
  } catch (cause) {
    const message = options.signal?.aborted ? "timed out" : cause instanceof Error ? cause.message : String(cause);
    return { kind: "unreachable", message: `could not read the response from ${url.toString()}: ${message}` };
  }

  if (rawBody.length === 0) {
    // Neither a valid registry-search-response nor a valid error-response can
    // legitimately be empty -- both schemas require fields. Don't invent a `{}`
    // body the target never sent; classify this as malformed up front.
    return { kind: "malformed", status: response.status, body: rawBody };
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return { kind: "malformed", status: response.status, body: rawBody };
  }

  if (response.ok) {
    const validation = validateSearchResponse(parsedBody, options.contractVersion);
    return {
      kind: "success",
      response: parsedBody as SearchResponse,
      contractVersion,
      validation: validation.valid ? (validation.skipped ? [validation.reason] : []) : validation.errors,
    };
  }

  const errorValidation = validateErrorResponse(parsedBody, options.contractVersion);
  if (!errorValidation.valid || errorValidation.skipped) {
    return { kind: "malformed", status: response.status, body: rawBody };
  }

  return { kind: "error", status: response.status, error: parsedBody as ErrorResponse, contractVersion };
}
