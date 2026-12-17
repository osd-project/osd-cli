import { renderDiffValue } from "./verify.js";
import type { DiffEntry, VerifyOutcome } from "./verify.js";
import type { FederationCandidate, FederationResponse } from "./federation.js";

/**
 * Per-result verification annotation, attached by `search --verify` (and
 * stripped by the comparator if the result is later re-verified).
 */
export interface VerificationAnnotation {
  verdict: "verified" | "mismatch" | "no_match" | "unreachable" | "invalid" | "malformed" | "not_checked";
  detail?: string;
  catalogUrl?: string;
  diff?: DiffEntry[];
}

/**
 * Shape of a search result item, matching `contracts/schemas/registry-search-response`.
 */
export interface SearchResultItem {
  identifier: string;
  displayName: string;
  type: string;
  url?: string;
  capabilities?: string[];
  score: number;
  source: string;
  verification?: VerificationAnnotation;
  [key: string]: unknown;
}

export interface RegistryReferral {
  identifier: string;
  displayName: string;
  type: string;
  url: string;
}

export interface SearchResponse {
  results: SearchResultItem[];
  referrals?: RegistryReferral[];
  pageToken?: string;
}

export interface ErrorResponse {
  errorCode: string;
  message: string;
  [key: string]: unknown;
}

/**
 * Renders a search response as plain text for interactive use.
 *
 * This never picks a candidate on the caller's behalf: it lists every result
 * and every referral in the order the target returned them.
 */
export function formatHumanSearchResponse(response: SearchResponse): string {
  const lines: string[] = [];

  if (response.results.length === 0) {
    lines.push("No results.");
  } else {
    lines.push(`${response.results.length} result(s):`);
    for (const result of response.results) {
      lines.push("");
      lines.push(`  ${result.displayName} (${result.identifier})`);
      lines.push(`    score:        ${result.score}`);
      lines.push(`    source:       ${result.source}`);
      if (result.url) lines.push(`    url:          ${result.url}`);
      if (result.capabilities?.length) {
        lines.push(`    capabilities: ${result.capabilities.join(", ")}`);
      }
      if (result.verification) {
        lines.push(`    verification: ${result.verification.verdict}`);
        if (result.verification.detail) lines.push(`      detail: ${result.verification.detail}`);
        if (result.verification.catalogUrl) {
          lines.push(`    ${verificationNote(result.verification.catalogUrl)}`);
        }
      }
    }
  }

  if (response.referrals?.length) {
    lines.push("");
    lines.push(`${response.referrals.length} referral(s):`);
    for (const referral of response.referrals) {
      lines.push("");
      lines.push(`  ${referral.displayName} (${referral.identifier})`);
      lines.push(`    url: ${referral.url}`);
    }
  }

  if (response.pageToken) {
    lines.push("");
    lines.push(`Next page token: ${response.pageToken}`);
  }

  return lines.join("\n");
}

/** Human view of the combined directory response, including partial coverage. */
export function formatHumanFederationResponse(response: FederationResponse): string {
  const lines: string[] = [];
  const render = (candidate: FederationCandidate, label: string): void => {
    const entry = candidate.entry;
    lines.push("");
    lines.push(`  ${String(entry.displayName ?? candidate.candidateId)} (${String(entry.identifier ?? "no identifier")})${label}`);
    lines.push(`    candidate:    ${candidate.candidateId}`);
    lines.push(`    registries:   ${candidate.sourceRegistries.join(", ")}`);
    for (const observation of candidate.observations) {
      lines.push(`    source:       ${observation.registry} score=${observation.score} (${observation.source})`);
    }
    if (entry.url) lines.push(`    url:          ${String(entry.url)}`);
    if (candidate.verification) {
      lines.push(`    verification: ${candidate.verification.verdict}`);
      if (candidate.verification.detail) lines.push(`      detail: ${candidate.verification.detail}`);
    }
  };
  lines.push(`${response.results.length} result(s):`);
  for (const candidate of response.results) render(candidate, "");
  if (response.updates.length) {
    lines.push("", `${response.updates.length} update(s):`);
    for (const candidate of response.updates) render(candidate, " [update]");
  }
  if (response.conflicts.length) {
    lines.push("", `${response.conflicts.length} conflict(s):`);
    for (const conflict of response.conflicts) lines.push(`  ${conflict.identifier}: ${conflict.candidateIds.join(", ")}`);
  }
  lines.push("", `Coverage: ${response.coverage.succeeded}/${response.coverage.total} registries succeeded; ${response.coverage.failed} failed; ${response.coverage.skipped} skipped.`);
  if (response.warnings.length) lines.push("Warnings: " + response.warnings.join(" | "));
  if (response.pageToken) lines.push(`Next page token: ${response.pageToken}`);
  return lines.join("\n");
}

/**
 * Renders an error response as a single, script-safe line. No stack trace,
 * no raw JSON dump -- just the contract's `errorCode` and `message`.
 */
export function formatHumanError(status: number, error: ErrorResponse): string {
  return `Error: ${error.errorCode} (HTTP ${status}): ${error.message}`;
}

/**
 * The structural-match disclosure attached to every verification verdict.
 * Verdicts are exact structural matches only; no cryptographic validation
 * of any kind is performed in v1.
 */
export function verificationNote(catalogUrl: string): string {
  return `note: verdict is a structural match against ${catalogUrl} only; no cryptographic validation performed.`;
}

/** The `osd verify` outcomes that are verdicts (not input/build errors). */
export type VerifyVerdictOutcome = Extract<
  VerifyOutcome,
  { kind: "verified" | "mismatch" | "noMatch" | "unreachable" }
>;

/** Machine-readable verdict vocabulary shared by --json output and annotations. */
export function verdictName(kind: VerifyVerdictOutcome["kind"]): "verified" | "mismatch" | "no_match" | "unreachable" {
  return kind === "noMatch" ? "no_match" : kind;
}

/**
 * Renders a standalone `osd verify` verdict as plain text (stdout). Wording
 * stays neutral: a mismatch can be an unpropagated update, not necessarily
 * fraud.
 */
export function formatHumanVerifyOutcome(outcome: VerifyVerdictOutcome): string {
  switch (outcome.kind) {
    case "verified":
      return [
        `Verification: verified: candidate matches the brand catalog`,
        verificationNote(outcome.catalogUrl),
      ].join("\n");
    case "mismatch": {
      const lines = [
        `Verification: mismatch: ${outcome.diff.length} field(s) differ from the brand catalog entry with the same identifier`,
      ];
      for (const entry of outcome.diff) {
        lines.push(
          `  ${entry.path}: registry=${JSON.stringify(renderDiffValue(entry.registryValue))} brand=${JSON.stringify(renderDiffValue(entry.brandValue))}`,
        );
      }
      lines.push(verificationNote(outcome.catalogUrl));
      return lines.join("\n");
    }
    case "noMatch":
      return [
        `Verification: no_match: no entry in the brand catalog shares the candidate's identifier`,
        verificationNote(outcome.catalogUrl),
      ].join("\n");
    case "unreachable":
      return `Verification: unreachable: ${outcome.message}`;
  }
}
