import { fetchBrandCatalog, normalizeBrandDomain, type BrandCatalogOutcome, type LookupFn } from "./brand-catalog.js";
import { ExitCode } from "./exit-codes.js";
import {
  normalizeLegacyOsdNamespace,
  schemasAvailable,
  supportsLocalContractVersion,
  validateCatalog,
  validateCatalogEntry,
} from "./contracts.js";
import type { SearchResultItem, VerificationAnnotation } from "./format.js";

/**
 * Structural verification: a registry candidate is brand-endorsed iff
 * it exactly matches one entry in the brand domain's own published catalog.
 *
 * The match is structural only. A "verified" verdict means the bytes agree,
 * not that any signature or identity claim was checked (there is no
 * cryptographic validation in v1).
 */

/**
 * Marks the missing side of a field present on only one side of a diff.
 * A unique symbol so no real JSON value can collide with it; rendered as the
 * string "ABSENT" at output boundaries via renderDiffValue.
 */
export const ABSENT: unique symbol = Symbol("osd.verify.ABSENT");
export type AbsentMarker = typeof ABSENT;

/** Maps the ABSENT sentinel to its wire string for human/--json output. */
export function renderDiffValue(value: unknown): unknown {
  return value === ABSENT ? "ABSENT" : value;
}

export interface DiffEntry {
  path: string;
  registryValue: unknown | AbsentMarker;
  brandValue: unknown | AbsentMarker;
}

export type VerifyOutcome =
  | { kind: "verified"; catalogUrl: string }
  | { kind: "mismatch"; catalogUrl: string; diff: DiffEntry[] }
  | { kind: "noMatch"; catalogUrl: string }
  | { kind: "unreachable"; message: string; catalogUrl?: string }
  | { kind: "invalidCandidate"; message: string }
  | { kind: "malformedCatalog"; message: string }
  | { kind: "unsupportedContractVersion"; contractVersion: string }
  | { kind: "schemasMissing" };

/**
 * Resolver-added annotation keys excluded from comparison. Stripped
 * from the TOP LEVEL of the REGISTRY side only, never recursively: the brand
 * side is published entry data where every field participates, and
 * trustManifest.provenance inside either side is entry data too.
 *
 * Exception at the anchored comparison: when the brand entry itself carries
 * one of these keys, that key is genuine published entry data, so it stays on
 * both sides and participates in the match. Stripping it unconditionally
 * would make such an entry un-verifiable (brand key vs registry ABSENT on
 * every byte-identical pair). Reserving this vocabulary in the catalogEntry
 * schema is tracked as a follow-up, which will make the collision
 * schema-invalid instead of a runtime concern.
 */
const ANNOTATION_KEYS = new Set(["score", "source", "provenance", "warnings", "conflicts", "verification"]);

function stripAnnotations(entry: Record<string, unknown>, brandEntry?: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(entry).filter(
      ([key]) => !ANNOTATION_KEYS.has(key) || (brandEntry !== undefined && Object.hasOwn(brandEntry, key)),
    ),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Canonical serialization for equality: object keys sorted, array elements
 * sorted by their own canonical form (all contract arrays are unordered).
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).sort().join(",")}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/**
 * Comparison recursion is depth-bounded so a hostile or pathological payload
 * cannot overflow the stack (canonical/duplicate scans recurse per level).
 * 512 is far beyond any legitimate catalog entry.
 */
const MAX_COMPARISON_DEPTH = 512;

function exceedsDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_COMPARISON_DEPTH) return true;
  if (Array.isArray(value)) return value.some((element) => exceedsDepth(element, depth + 1));
  if (isPlainObject(value)) return Object.values(value).some((nested) => exceedsDepth(nested, depth + 1));
  return false;
}

/**
 * Path of the first array containing duplicate members, or null. Duplicate
 * members of an unordered array are treated as invalid input, on either
 * side of the comparison.
 */
function firstDuplicateArrayPath(value: unknown, path: string): string | null {
  if (Array.isArray(value)) {
    const seen = new Set<string>();
    for (const element of value) {
      const form = canonical(element);
      if (seen.has(form)) return path === "" ? "/" : path;
      seen.add(form);
    }
    for (let i = 0; i < value.length; i++) {
      const nested = firstDuplicateArrayPath(value[i], `${path}/${i}`);
      if (nested !== null) return nested;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const [key, nested] of Object.entries(value)) {
      const found = firstDuplicateArrayPath(nested, `${path}/${key}`);
      if (found !== null) return found;
    }
  }
  return null;
}

function diffInto(path: string, registryValue: unknown, brandValue: unknown, out: DiffEntry[]): void {
  if (registryValue === ABSENT || brandValue === ABSENT) {
    out.push({ path, registryValue, brandValue });
    return;
  }
  if (canonical(registryValue) === canonical(brandValue)) return;
  if (isPlainObject(registryValue) && isPlainObject(brandValue)) {
    const keys = new Set([...Object.keys(registryValue), ...Object.keys(brandValue)]);
    for (const key of [...keys].sort()) {
      diffInto(
        `${path}/${key}`,
        Object.hasOwn(registryValue, key) ? registryValue[key] : ABSENT,
        Object.hasOwn(brandValue, key) ? brandValue[key] : ABSENT,
        out,
      );
    }
    return;
  }
  out.push({ path, registryValue, brandValue });
}

/**
 * Field-level structural diff between a registry candidate and a brand
 * catalog entry. An empty diff means the entries match. Only the
 * registry side is stripped of resolver annotations, and only for keys the
 * brand entry does not itself carry (see ANNOTATION_KEYS). Arrays compare as
 * multisets; objects compare key-order-free. The retired OSD namespace is an
 * alias during migration; other strings are not normalized (a trailing slash
 * is a mismatch).
 */
export function compareEntries(registryEntry: unknown, brandEntry: unknown): DiffEntry[] {
  const out: DiffEntry[] = [];
  const brand = isPlainObject(brandEntry) ? brandEntry : undefined;
  const registry = normalizeLegacyOsdNamespace(stripAnnotations(registryEntry as Record<string, unknown>, brand));
  const normalizedBrand = normalizeLegacyOsdNamespace(brandEntry);
  diffInto("", registry, normalizedBrand, out);
  return out;
}

export interface RunVerifyOptions {
  /** A single catalog entry object (e.g. one item from `osd search --json`). */
  candidate: unknown;
  contractVersion: string;
  /** Test seam: DNS resolution cannot be stubbed via vi.stubGlobal. */
  lookup?: LookupFn;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts the selected contract version's authoritative brand-domain field. */
export function extractBrandDomain(candidate: unknown, contractVersion: string): unknown {
  if (!isRecord(candidate)) return undefined;

  if (contractVersion === "0.3.0") {
    return candidate["osd:brandDomain"];
  }
  if (contractVersion !== "0.1.0") return undefined;

  const metadata = candidate.metadata;
  if (!isRecord(metadata)) return undefined;
  const osd = metadata.osd;
  if (!isRecord(osd)) return undefined;
  return osd.brandDomain;
}

interface PreparedCatalog {
  entries: Record<string, unknown>[];
  catalogUrl: string;
}

/**
 * Parses and validates a fetched catalog ONCE per fetch: JSON parse, schema
 * validation, depth guard, duplicate-member scan. Returns either the prepared
 * entries or the malformedCatalog outcome for the whole batch.
 */
function prepareCatalog(
  fetched: Extract<BrandCatalogOutcome, { kind: "ok" }>,
  contractVersion: string,
): PreparedCatalog | Extract<VerifyOutcome, { kind: "malformedCatalog" }> {
  let catalog: unknown;
  try {
    catalog = JSON.parse(fetched.body);
  } catch {
    return { kind: "malformedCatalog", message: `${fetched.catalogUrl} did not return valid JSON` };
  }

  const validation = validateCatalog(catalog, contractVersion);
  if (!validation.valid) {
    return {
      kind: "malformedCatalog",
      message: `${fetched.catalogUrl} failed catalog validation: ${validation.errors.join("; ")}`,
    };
  }
  if (validation.skipped) {
    return { kind: "malformedCatalog", message: `cannot validate catalog: ${validation.reason}` };
  }

  if (exceedsDepth(catalog)) {
    return {
      kind: "malformedCatalog",
      message: `${fetched.catalogUrl} is nested too deeply to compare (>${MAX_COMPARISON_DEPTH} levels)`,
    };
  }

  const duplicatePath = firstDuplicateArrayPath(normalizeLegacyOsdNamespace(catalog), "");
  if (duplicatePath !== null) {
    return {
      kind: "malformedCatalog",
      message: `${fetched.catalogUrl} has duplicate members in an unordered array at ${duplicatePath}`,
    };
  }

  return { entries: (catalog as { entries: Record<string, unknown>[] }).entries, catalogUrl: fetched.catalogUrl };
}

/**
 * Entry selection: verified iff ANY catalog entry
 * structurally matches; else mismatch with a diff against the entry sharing
 * the candidate's identifier; else no_match.
 */
function selectVerdict(candidate: Record<string, unknown>, catalog: PreparedCatalog): VerifyOutcome {
  for (const entry of catalog.entries) {
    if (compareEntries(candidate, entry).length === 0) {
      return { kind: "verified", catalogUrl: catalog.catalogUrl };
    }
  }
  const candidateIdentifier = stripAnnotations(candidate).identifier;
  const sameIdentifier = catalog.entries.find((entry) => entry.identifier === candidateIdentifier);
  if (sameIdentifier !== undefined) {
    return { kind: "mismatch", catalogUrl: catalog.catalogUrl, diff: compareEntries(candidate, sameIdentifier) };
  }
  return { kind: "noMatch", catalogUrl: catalog.catalogUrl };
}

/** Candidate-side conformance checks shared by standalone verify and search --verify. */
function candidateProblem(candidate: unknown, contractVersion: string): string | null {
  if (!isRecord(candidate)) {
    return "candidate must be a single catalog entry object";
  }
  const validation = validateCatalogEntry(candidate, contractVersion);
  if (!validation.valid) {
    return `candidate does not conform to osd-catalog-entry: ${validation.errors.join("; ")}`;
  }
  if (exceedsDepth(candidate)) {
    return `candidate is nested too deeply to compare (>${MAX_COMPARISON_DEPTH} levels)`;
  }
  const duplicatePath = firstDuplicateArrayPath(normalizeLegacyOsdNamespace(stripAnnotations(candidate)), "");
  if (duplicatePath !== null) {
    return `candidate has duplicate members in an unordered array at ${duplicatePath}`;
  }
  return null;
}

/**
 * Verifies one candidate against its brand domain's published catalog.
 * Makes no trust decision: the outcome says whether the brand's own domain
 * endorses the candidate structurally; what to do with that is the caller's.
 */
export async function runVerify(options: RunVerifyOptions): Promise<VerifyOutcome> {
  if (!schemasAvailable()) {
    return { kind: "schemasMissing" };
  }
  if (!supportsLocalContractVersion(options.contractVersion)) {
    return { kind: "unsupportedContractVersion", contractVersion: options.contractVersion };
  }

  const problem = candidateProblem(options.candidate, options.contractVersion);
  if (problem !== null) {
    return { kind: "invalidCandidate", message: problem };
  }
  const candidate = options.candidate as Record<string, unknown>;

  const fetched = await fetchBrandCatalog(extractBrandDomain(candidate, options.contractVersion), options.contractVersion, {
    lookup: options.lookup,
  });
  switch (fetched.kind) {
    case "invalidBrandDomain":
      return { kind: "invalidCandidate", message: fetched.message };
    case "unsupportedContractVersion":
      return { kind: "unsupportedContractVersion", contractVersion: fetched.contractVersion };
    case "unreachable":
      return { kind: "unreachable", message: fetched.message, catalogUrl: fetched.catalogUrl };
    case "ok": {
      const prepared = prepareCatalog(fetched, options.contractVersion);
      if ("kind" in prepared) {
        return prepared;
      }
      return selectVerdict(candidate, prepared);
    }
  }
}

function annotationFor(outcome: VerifyOutcome): VerificationAnnotation {
  switch (outcome.kind) {
    case "verified":
      return { verdict: "verified", catalogUrl: outcome.catalogUrl };
    case "mismatch":
      return {
        verdict: "mismatch",
        catalogUrl: outcome.catalogUrl,
        diff: outcome.diff.map((entry) => ({
          path: entry.path,
          registryValue: renderDiffValue(entry.registryValue),
          brandValue: renderDiffValue(entry.brandValue),
        })),
      };
    case "noMatch":
      return { verdict: "no_match", catalogUrl: outcome.catalogUrl };
    case "unreachable":
      // Carry catalogUrl so the human output can print the
      // structural-match disclosure note for this result too.
      return outcome.catalogUrl === undefined
        ? { verdict: "unreachable", detail: outcome.message }
        : { verdict: "unreachable", detail: outcome.message, catalogUrl: outcome.catalogUrl };
    case "malformedCatalog":
      return { verdict: "malformed", detail: outcome.message };
    case "invalidCandidate":
      return { verdict: "invalid", detail: outcome.message };
    case "unsupportedContractVersion":
      return { verdict: "invalid", detail: `unsupported contract version ${outcome.contractVersion}` };
    case "schemasMissing":
      return { verdict: "invalid", detail: "embedded contract schemas missing" };
  }
}

/**
 * Annotates every search result with a `verification` object (attached to the
 * result data itself, so both human and --json output carry it). Fetches one
 * catalog per distinct (normalized) brandDomain, in parallel, and parses it
 * once per domain. Never throws; explicit-target search maps the worst
 * verdict onto its exit code via exitCodeForVerification.
 */
export async function verifySearchResults(
  results: SearchResultItem[],
  contractVersion: string,
  options: { lookup?: LookupFn } = {},
): Promise<void> {
  const byHost = new Map<string, SearchResultItem[]>();
  for (const result of results) {
    // A schema-invalid registry response is tolerated upstream as
    // success-with-warnings, so items can be non-objects at runtime; they
    // cannot carry an annotation, and this function must never throw.
    if (!isRecord(result)) continue;
    const rawDomain = extractBrandDomain(result, contractVersion);
    if (typeof rawDomain !== "string") {
      result.verification = { verdict: "invalid", detail: "result has no OSD brand domain" };
      continue;
    }
    // Dedup fetches by normalized host; invalid spellings still group together
    // and fail fast in the fetcher (no lookup, no network).
    const host = normalizeBrandDomain(rawDomain) ?? rawDomain;
    const group = byHost.get(host) ?? [];
    group.push(result);
    byHost.set(host, group);
  }

  await Promise.all(
    [...byHost.entries()].map(async ([host, group]) => {
      const fetched = await fetchBrandCatalog(host, contractVersion, { lookup: options.lookup });
      const prepared =
        fetched.kind === "ok" ? prepareCatalog(fetched, contractVersion) : null;
      for (const result of group) {
        let outcome: VerifyOutcome;
        if (fetched.kind !== "ok") {
          outcome =
            fetched.kind === "invalidBrandDomain"
              ? { kind: "invalidCandidate", message: fetched.message }
              : fetched.kind === "unsupportedContractVersion"
                ? { kind: "unsupportedContractVersion", contractVersion: fetched.contractVersion }
                : { kind: "unreachable", message: fetched.message, catalogUrl: fetched.catalogUrl };
        } else if (prepared !== null && "kind" in prepared) {
          outcome = prepared;
        } else if (prepared !== null) {
          const problem = candidateProblem(result, contractVersion);
          outcome = problem !== null ? { kind: "invalidCandidate", message: problem } : selectVerdict(result, prepared);
        } else {
          outcome = { kind: "unreachable", message: "catalog was not fetched" };
        }
        result.verification = annotationFor(outcome);
      }
    }),
  );
}

/**
 * Maps per-result verification annotations to the explicit-target
 * `search --verify` exit code: the worst verdict wins -- mismatch (6, definitive conflict) over
 * no_match (5) over the inconclusive-or-broken verdicts unreachable, invalid
 * and malformed (1). No results, or all verified, stays Success.
 */
export function exitCodeForVerification(results: SearchResultItem[]): ExitCode {
  let worst: ExitCode = ExitCode.Success;
  for (const result of results) {
    // Same tolerance as verifySearchResults: a schema-invalid response can
    // carry non-object items, and this function must never throw.
    if (!isRecord(result)) continue;
    const verdict = result.verification?.verdict;
    switch (verdict) {
      case undefined:
      case "verified":
        continue;
      case "mismatch":
        return ExitCode.Mismatch;
      case "no_match":
        worst = ExitCode.NoMatch;
        continue;
      default:
        if (worst === ExitCode.Success) worst = ExitCode.GeneralError;
    }
  }
  return worst;
}
