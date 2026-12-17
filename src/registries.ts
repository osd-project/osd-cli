import { httpFetch } from "./http-fetch.js";
import { createGuardedFetch } from "./guarded-fetch.js";
import { lookupAllAddresses, resolvePublicAddresses, type AddressLookup } from "./net-guard.js";
import { resolveProxyFor } from "./proxy-config.js";
import { runSearch, type RunSearchOptions, type SearchOutcome } from "./search.js";
import type { GateOutcome } from "./connect-gate.js";
import { ExitCode } from "./exit-codes.js";
import type { SearchResponse, SearchResultItem } from "./format.js";
import { validateDirectoryDocument } from "./contracts.js";
import {
  federationResponse,
  makeFederationState,
  nextFederationPage,
  queryFingerprint,
  directoryHash,
  type FederationResponse,
  type FederationState,
  type FederationStreamItem,
} from "./federation.js";
import {
  DirectorySessionError,
  deleteDirectorySession,
  loadDirectorySession,
  newDirectoryPageToken,
  saveDirectorySession,
} from "./federation-session.js";

export class WellKnownRegistryError extends Error {
  constructor(message: string, readonly exitCode: ExitCode) {
    super(message);
    this.name = "WellKnownRegistryError";
  }
}

export interface DirectoryRecord {
  id: string;
  name: string;
  operator: { id: string; name: string; url: string };
  searchEndpoint: string;
  status: "active" | "suspended";
}

export interface DirectoryDocument {
  schemaVersion: "0.1.0";
  updatedAt: string;
  registries: DirectoryRecord[];
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

export const WELL_KNOWN_REGISTRIES_URL =
  process.env.OSD_WELL_KNOWN_URL ?? "https://openservicedirectory.org/.well-known/osd-registries.json";

/** How long one directory gets to answer during fan-out before it is skipped. */
export const DIRECTORY_TIMEOUT_MS = 10_000;

export interface WellKnownRegistries {
  /** Complete `searchEndpoint` URLs of the usable `active` entries. */
  endpoints: string[];
  /** One line per entry that was dropped, with the reason. */
  skipped: string[];
  /** The validated document, retained for federation metadata and revisions. */
  directory: DirectoryDocument;
  url: string;
  /** Active entries that passed the network-safety checks, in list order. */
  active: DirectoryRecord[];
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Checks a URL taken from the remote list (or the list URL itself) before the
 * CLI sends anything to it: HTTP(S) only, and no private, loopback or
 * link-local hosts unless OSD_ALLOW_PRIVATE / --allow-private-addresses is set.
 * Returns the refusal reason, or null when the URL may be used.
 */
async function refuseUntrustedUrl(
  raw: unknown,
  lookup: AddressLookup,
  timeoutMs = DIRECTORY_TIMEOUT_MS,
): Promise<string | null> {
  if (typeof raw !== "string" || !URL.canParse(raw)) return "not a valid URL";
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") return `unsupported scheme ${url.protocol}`;
  const proxy = resolveProxyFor(url);
  if (proxy.kind === "invalid") return proxy.message;
  if (proxy.kind === "proxy") return null;
  // Preflight filters list entries; createGuardedFetch repeats the check on the
  // actual connection so a later DNS answer cannot select a private address.
  try {
    const resolution = await withTimeout(resolvePublicAddresses(url, lookup), timeoutMs);
    return resolution.ok ? null : resolution.error;
  } catch (cause) {
    return errorMessage(cause);
  }
}

/**
 * Reads the well-known directory list. Entries that are not usable (bad URL,
 * wrong scheme, private address, not `active`) are skipped, not fatal. Throws
 * only if the list can't be read or leaves no usable entry.
 */
async function withDirectoryFetch<T>(
  lookup: AddressLookup,
  provided: typeof fetch | undefined,
  operation: (fetcher: typeof fetch) => Promise<T>,
): Promise<T> {
  const guarded = provided === undefined ? createGuardedFetch(lookup) : undefined;
  try {
    return await operation(provided ?? guarded!.fetchFn);
  } finally {
    if (guarded !== undefined) await guarded.close().catch(() => undefined);
  }
}

export async function fetchWellKnownRegistries(
  url = WELL_KNOWN_REGISTRIES_URL,
  lookup: AddressLookup = lookupAllAddresses,
  fetchFn?: typeof fetch,
  timeoutMs = DIRECTORY_TIMEOUT_MS,
): Promise<WellKnownRegistries> {
  const fail = (reason: string, exitCode: ExitCode = ExitCode.Unreachable) =>
    new WellKnownRegistryError(
      `could not load the well-known registry list from ${url || "(empty)"}: ${reason} (use --target to pick a directory)`,
      exitCode,
    );

  const listRefusal = await refuseUntrustedUrl(url, lookup, timeoutMs);
  if (listRefusal) throw fail(listRefusal);
  return withDirectoryFetch(lookup, fetchFn, async (fetcher) => {
  let response: Response;
  try {
    response = await fetcher(new URL(url), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    throw fail(errorMessage(cause));
  }
  if (!response.ok) throw fail(`HTTP ${response.status}`);

  let rawBody: string;
  try {
    rawBody = await response.text();
  } catch (cause) {
    // Reading the body is transport work, not JSON syntax validation.
    throw fail(errorMessage(cause));
  }
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch (cause) {
    throw fail(`invalid JSON: ${errorMessage(cause)}`, ExitCode.GeneralError);
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "schemaVersion" in body &&
    (body as { schemaVersion?: unknown }).schemaVersion !== "0.1.0"
  ) {
    throw fail(`unsupported directory schemaVersion ${String((body as { schemaVersion?: unknown }).schemaVersion)}`, ExitCode.GeneralError);
  }
  const validation = validateDirectoryDocument(body);
  if (!validation.valid || validation.skipped) {
    const reason = validation.valid ? validation.reason : validation.errors.join("; ");
    throw fail(`directory schema validation failed: ${reason}`, ExitCode.GeneralError);
  }
  const document = body as DirectoryDocument;

  const ids = new Set<string>();
  const endpointsSeen = new Set<string>();
  const operators = new Map<string, string>();
  for (const entry of document.registries) {
    if (ids.has(entry.id)) throw fail(`duplicate registry id ${entry.id}`, ExitCode.GeneralError);
    ids.add(entry.id);
    if (!URL.canParse(entry.searchEndpoint)) {
      throw fail(`invalid searchEndpoint ${entry.searchEndpoint}`, ExitCode.GeneralError);
    }
    const canonicalEndpoint = new URL(entry.searchEndpoint).href;
    if (endpointsSeen.has(canonicalEndpoint)) throw fail(`duplicate search endpoint ${canonicalEndpoint}`, ExitCode.GeneralError);
    endpointsSeen.add(canonicalEndpoint);
    const operator = canonicalJson(entry.operator);
    const previousOperator = operators.get(entry.operator.id);
    if (previousOperator !== undefined && previousOperator !== operator) {
      throw fail(`operator ${entry.operator.id} has inconsistent records`, ExitCode.GeneralError);
    }
    operators.set(entry.operator.id, operator);
  }

  const active = document.registries.filter((entry) => entry.status === "active");
  if (active.length === 0) throw fail("no active registries listed", ExitCode.GeneralError);
  const checked = await Promise.all(
    active.map(async (entry) => {
      const refusal = await refuseUntrustedUrl(entry.searchEndpoint, lookup, timeoutMs);
      if (refusal) return { skipped: `${entry.id} (${entry.searchEndpoint}): ${refusal}` };
      // The spec says to POST to the complete searchEndpoint, never to append /search.
      return { endpoint: new URL(entry.searchEndpoint).toString(), entry };
    }),
  );
  const skipped = checked
    .filter((item): item is { skipped: string } => "skipped" in item)
    .map((item) => item.skipped);
  const usable = checked
    .filter((item): item is { endpoint: string; entry: DirectoryRecord } => "endpoint" in item);
  const endpoints = usable.map((item) => item.endpoint);
  if (endpoints.length === 0) {
    throw fail(`no usable active registries (${skipped.join("; ")})`);
  }
  const activeUsable = usable.map((item) => item.entry);
  return { endpoints, skipped, directory: document, url, active: activeUsable };
  });
}

function describeFailure(outcome: SearchOutcome): string {
  switch (outcome.kind) {
    case "unreachable":
      return outcome.message;
    case "error":
      return `HTTP ${outcome.status} ${outcome.error.errorCode}`;
    case "malformed":
      return `HTTP ${outcome.status} with a body that is not a valid response`;
    case "success":
      return outcome.validation.length
        ? `response did not validate against the contract: ${outcome.validation[0]}`
        : `answered with contract version ${outcome.contractVersion}`;
    default:
      return outcome.kind;
  }
}

/** A directory's complete, validated response stream. */
export interface FanOutResponse {
  endpoint: string;
  registry: DirectoryRecord;
  outcome: SearchOutcome;
}

export interface FanOutFailure {
  kind: "allFailed";
  exitCode: ExitCode;
  message: string;
}

export type FanOutSearchOutcome = SearchOutcome | FanOutFailure;

function fallbackRegistry(endpoint: string): DirectoryRecord {
  return {
    id: endpoint,
    name: endpoint,
    operator: { id: endpoint, name: endpoint, url: endpoint },
    searchEndpoint: endpoint,
    status: "active",
  };
}

function usableOutcome(outcome: SearchOutcome, contractVersion: string): outcome is Extract<SearchOutcome, { kind: "success" }> {
  return outcome.kind === "success" && outcome.validation.length === 0 && outcome.contractVersion === contractVersion;
}

function isVersionFailure(outcome: SearchOutcome): boolean {
  // Only an explicit registry error is a version rejection. A missing or
  // mismatched response header is a malformed/unusable response instead.
  return outcome.kind === "error" && outcome.error.errorCode === "UNSUPPORTED_CONTRACT_VERSION";
}

/**
 * Query every endpoint concurrently. Each directory gets one deadline for all
 * of its pages; registry page tokens are consumed internally and never leak
 * into the directory-level response.
 */
export async function runFanOutSearch(
  endpoints: string[],
  options: Omit<RunSearchOptions, "target" | "searchUrl" | "signal">,
  timeoutMs = DIRECTORY_TIMEOUT_MS,
  records: DirectoryRecord[] = [],
  lookupAddresses: AddressLookup = lookupAllAddresses,
): Promise<{ outcome: FanOutSearchOutcome; failures: string[]; responses: FanOutResponse[] }> {
  const responses = await Promise.all(endpoints.map(async (endpoint): Promise<FanOutResponse> => {
    const registry = records.find((record) => new URL(record.searchEndpoint).toString() === endpoint) ?? fallbackRegistry(endpoint);
    return withDirectoryFetch(lookupAddresses, options.fetchFn, async (fetchFn) => {
    const signal = AbortSignal.timeout(timeoutMs);
    let pageToken: string | undefined;
    let aggregate: Extract<SearchOutcome, { kind: "success" }> | undefined;
    for (let page = 0; page < 100; page++) {
      let outcome: SearchOutcome;
      try {
        outcome = await runSearch({
          ...options,
          target: endpoint,
          searchUrl: endpoint,
          pageSize: 100,
          pageToken,
          signal,
          fetchFn,
        });
      } catch (cause) {
        outcome = { kind: "unreachable", message: `could not read ${endpoint}: ${errorMessage(cause)}` };
      }
      if (!usableOutcome(outcome, options.contractVersion)) return { endpoint, registry, outcome };
      if (!aggregate) aggregate = { ...outcome, response: { ...outcome.response, results: [...outcome.response.results] } };
      else aggregate.response.results.push(...outcome.response.results);
      pageToken = outcome.response.pageToken;
      if (!pageToken) return { endpoint, registry, outcome: aggregate };
    }
    return { endpoint, registry, outcome: { kind: "unreachable", message: `${endpoint}: too many registry pages` } };
    });
  }));

  const failures: string[] = [];
  const merged: SearchResponse = { results: [] };
  let first: Extract<SearchOutcome, { kind: "success" }> | undefined;
  for (const response of responses) {
    if (!usableOutcome(response.outcome, options.contractVersion)) {
      failures.push(`${response.endpoint}: ${describeFailure(response.outcome)}`);
      continue;
    }
    first ??= response.outcome;
    merged.results.push(...response.outcome.response.results);
  }
  if (!first) {
    const exitCode =
      responses.length > 0 && responses.every(({ outcome }) => isVersionFailure(outcome))
        ? ExitCode.UnsupportedContractVersion
        : responses.length > 0 && responses.every(({ outcome }) => outcome.kind === "unreachable")
          ? ExitCode.Unreachable
          : ExitCode.GeneralError;
    return {
      outcome: { kind: "allFailed", exitCode, message: failures.join("; ") || "no directory returned a usable response" },
      failures,
      responses,
    };
  }
  return {
    outcome: { kind: "success", response: merged, contractVersion: options.contractVersion, validation: [] },
    failures,
    responses,
  };
}

export type DirectorySearchOutcome = { kind: "success"; federation: FederationResponse } | FanOutFailure;

function roundRobin(responses: FanOutResponse[], contractVersion: string): FederationStreamItem[] {
  const usable = responses.filter((response) => usableOutcome(response.outcome, contractVersion));
  const lists = usable.map((response) => ({
    registry: response.registry.id,
    items: (response.outcome as Extract<SearchOutcome, { kind: "success" }>).response.results,
  }));
  const stream: FederationStreamItem[] = [];
  const longest = Math.max(0, ...lists.map((list) => list.items.length));
  for (let index = 0; index < longest; index++) {
    for (const list of lists) {
      const item = list.items[index];
      if (item) stream.push({ registry: list.registry, item });
    }
  }
  return stream;
}

async function finishDirectoryPage(state: FederationState, previousToken?: string): Promise<DirectorySearchOutcome> {
  const page = nextFederationPage(state);
  let pageToken: string | undefined;
  if (page.hasMore) {
    pageToken = previousToken ?? newDirectoryPageToken();
    await saveDirectorySession(pageToken, state);
  } else if (previousToken) {
    await deleteDirectorySession(previousToken);
  }
  return { kind: "success", federation: federationResponse(state, page, pageToken) };
}

/** Search the validated well-known directory and create a federation page. */
export async function runDirectorySearch(
  wellKnown: WellKnownRegistries,
  options: Omit<RunSearchOptions, "target" | "searchUrl" | "signal">,
  timeoutMs = DIRECTORY_TIMEOUT_MS,
): Promise<DirectorySearchOutcome> {
  const pageSize = options.pageSize ?? 20;
  const fingerprint = queryFingerprint({
    text: options.text,
    filters: options.filters,
    contractVersion: options.contractVersion,
    pageSize,
  });
  try {
    if (options.pageToken) {
      const state = await loadDirectorySession(options.pageToken, {
        fingerprint,
        directoryHash: directoryHash(wellKnown.directory),
      });
      return await finishDirectoryPage(state, options.pageToken);
    }

    const fanOut = await runFanOutSearch(wellKnown.endpoints, options, timeoutMs, wellKnown.active);
    if (fanOut.outcome.kind === "allFailed") return fanOut.outcome;
    const activeCount = wellKnown.directory.registries.filter((entry) => entry.status === "active").length;
    const succeeded = fanOut.responses.filter((response) => usableOutcome(response.outcome, options.contractVersion)).length;
    const state = makeFederationState({
      directory: wellKnown.directory,
      directoryUrl: wellKnown.url,
      registries: wellKnown.directory.registries,
      stream: roundRobin(fanOut.responses, options.contractVersion),
      coverage: {
        total: activeCount,
        succeeded,
        failed: activeCount - succeeded,
        skipped: wellKnown.skipped.length,
        complete: succeeded === activeCount && wellKnown.skipped.length === 0,
      },
      warnings: [...wellKnown.skipped, ...fanOut.failures],
      contractVersion: options.contractVersion,
      pageSize,
      fingerprint,
    });
    return await finishDirectoryPage(state);
  } catch (error) {
    if (error instanceof DirectorySessionError) {
      return { kind: "allFailed", exitCode: error.exitCode, message: error.message };
    }
    throw error;
  }
}

/**
 * Runs every directory's connect-gate check in parallel and settles on the
 * first that comes back `verified`, with the index of the directory that
 * vouched. If none do, returns the first refusal from a directory that
 * answered (not listed, mismatch, ...), falling back to the first refusal, so
 * one unreachable directory can't hide a real verdict from another.
 */
export async function firstVerified(checks: Promise<GateOutcome>[]): Promise<{ gate: GateOutcome; index: number }> {
  if (checks.length === 0) throw new Error("firstVerified needs at least one check");
  const settled = checks.map((check) =>
    check.catch(
      (cause): GateOutcome => ({
        kind: "refused",
        message: `the directory could not confirm the target: ${errorMessage(cause)}`,
        exitCode: ExitCode.Unreachable,
      }),
    ),
  );
  try {
    return await Promise.any(
      settled.map((check, index) => check.then((gate) => (gate.kind === "verified" ? { gate, index } : Promise.reject()))),
    );
  } catch {
    const gates = await Promise.all(settled);
    const index = Math.max(0, gates.findIndex((g) => g.kind === "refused" && g.exitCode !== ExitCode.Unreachable));
    return { gate: gates[index], index };
  }
}
