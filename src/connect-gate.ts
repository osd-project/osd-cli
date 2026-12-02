import type { LookupFn } from "./brand-catalog.js";
import { ExitCode } from "./exit-codes.js";
import { runSearch } from "./search.js";
import { runVerify } from "./verify.js";

/**
 * Verify-before-connect gate for `osd mcp`.
 *
 * The mcp command used to connect to any URL it was handed. Now, before any
 * resolution or connection, the target must be listed in the configured OSD
 * directory under its EXACT url (the registry-side `url` filter) and
 * that listing must verify against the brand domain's own published catalog.
 * This module only renders the decision; the interactive bypass prompt lives
 * in the mcp command itself.
 */

export type GateOutcome =
  | { kind: "verified" }
  | { kind: "refused"; message: string; exitCode: ExitCode };

export interface GateOptions {
  /** Base URL of the OSD directory to look the target up in. */
  registry: string;
  contractVersion: string;
  lookup?: LookupFn;
}

function refused(message: string, exitCode: ExitCode): GateOutcome {
  return { kind: "refused", message, exitCode };
}

/**
 * Looks the target up in the directory by exact url and verifies the single
 * listing that claims it. Any doubt -- not listed, ambiguous, unverifiable,
 * or a directory that cannot answer -- is a refusal.
 */
export async function checkTargetVerified(target: string, options: GateOptions): Promise<GateOutcome> {
  const outcome = await runSearch({
    target: options.registry,
    // The contract requires non-empty text; the exact-url filter is what
    // selects here, so scoring against the URL-as-text is irrelevant.
    text: target,
    filters: [`url=${target}`, "type=application/mcp-server-card+json"],
    contractVersion: options.contractVersion,
    // The gate's guarantee is "listed in THIS directory" -- a federated
    // peer's curation must not satisfy it (and can cause false ambiguity).
    federation: "none",
  });

  switch (outcome.kind) {
    case "success":
      break;
    case "unreachable":
      return refused(`the directory could not confirm the target: ${outcome.message}`, ExitCode.Unreachable);
    case "error":
      // A registry that predates the url filter rejects the url filter with HTTP 400
      // INVALID_ARGUMENT ("Unsupported filter") -- that is still "the
      // directory could not confirm the target", not a usage error.
      return refused(
        `the directory could not confirm the target: HTTP ${outcome.status} ${outcome.error.errorCode}: ${outcome.error.message}`,
        ExitCode.GeneralError,
      );
    case "malformed":
      return refused(
        `the directory could not confirm the target: registry returned HTTP ${outcome.status} with a body that is not a valid response.`,
        ExitCode.GeneralError,
      );
    case "unsupportedContractVersion":
      return refused(
        `the directory could not confirm the target: unsupported local contract version "${outcome.contractVersion}".`,
        ExitCode.GeneralError,
      );
    case "schemasMissing":
      return refused(
        "the directory could not confirm the target: this build is missing its embedded contract schemas -- reinstall @osd-project/osd-cli.",
        ExitCode.GeneralError,
      );
  }

  const results = outcome.response.results;
  if (results.length === 0) {
    return refused(`the target is not listed in the directory: ${target}`, ExitCode.NoMatch);
  }
  if (results.length > 1) {
    return refused(`ambiguous: multiple listings claim this url: ${target}`, ExitCode.GeneralError);
  }
  // The caller connects to the URL it was handed, so the verified listing
  // must claim that exact URL -- do not let registry filter semantics drift
  // turn "verified X" into "connected to Y".
  if (results[0].url !== target) {
    return refused(
      `the directory's listing for this url does not match the target exactly: ${results[0].url}`,
      ExitCode.NoMatch,
    );
  }

  const verdict = await runVerify({
    candidate: results[0],
    contractVersion: options.contractVersion,
    lookup: options.lookup,
  });
  switch (verdict.kind) {
    case "verified":
      return { kind: "verified" };
    case "noMatch":
      return refused(
        `verification verdict no_match: the brand's catalog lists no such entry (${verdict.catalogUrl})`,
        ExitCode.NoMatch,
      );
    case "mismatch": {
      const paths = verdict.diff
        .map((entry) => entry.path)
        .slice(0, 3)
        .join(", ");
      return refused(
        `verification verdict mismatch: the brand's catalog disagrees on ${paths} (${verdict.catalogUrl})`,
        ExitCode.Mismatch,
      );
    }
    case "unreachable":
      return refused(`verification verdict unreachable: ${verdict.message}`, ExitCode.Unreachable);
    case "malformedCatalog":
      return refused(`verification verdict malformed: ${verdict.message}`, ExitCode.GeneralError);
    case "invalidCandidate":
      return refused(`verification verdict invalid: ${verdict.message}`, ExitCode.GeneralError);
    case "unsupportedContractVersion":
      return refused(
        `verification verdict invalid: unsupported local contract version "${verdict.contractVersion}"`,
        ExitCode.GeneralError,
      );
    case "schemasMissing":
      return refused(
        "verification verdict invalid: this build is missing its embedded contract schemas -- reinstall @osd-project/osd-cli.",
        ExitCode.GeneralError,
      );
  }
}
