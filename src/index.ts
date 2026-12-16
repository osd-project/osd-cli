#!/usr/bin/env node
import { Command, CommanderError, InvalidArgumentError } from "commander";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { DEFAULT_CONTRACT_VERSION, schemasAvailable, supportsLocalContractVersion } from "./contracts.js";
import { formatHumanError, formatHumanFederationResponse, formatHumanSearchResponse, formatHumanVerifyOutcome, verdictName } from "./format.js";
import { ExitCode, exitCodeForErrorCode } from "./exit-codes.js";
import { parsePageSize } from "./request.js";
import {
  DIRECTORY_TIMEOUT_MS,
  WellKnownRegistryError,
  fetchWellKnownRegistries,
  firstVerified,
  runDirectorySearch,
  type DirectorySearchOutcome,
  type FanOutSearchOutcome,
  type WellKnownRegistries,
} from "./registries.js";
import { runSearch, type SearchOutcome } from "./search.js";
import type { FederationCandidate } from "./federation.js";
import type { SearchResultItem } from "./format.js";
import { checkTargetVerified } from "./connect-gate.js";
import { extractBrandDomain, exitCodeForVerification, runVerify, renderDiffValue, verifySearchResults } from "./verify.js";
import { resolveEndpoint } from "./resolve-endpoint.js";
import { callMcpTool, probeMcpServer } from "./mcp-client.js";
import { authorizeMcpEndpoint, CliOAuthProvider, openInBrowser } from "./mcp-auth.js";
import { logout, resolveLogoutTarget } from "./logout.js";
import {
  CLI_VERSION,
  PACKAGE_NAME,
  REFRESH_COMMAND,
  compareVersions,
  fetchRegistryState,
  acquireLock,
  installVersion,
  installedVersionOnDisk,
  isInGlobalRoot,
  isNewer,
  isPackageInstall,
  notifyAndRefresh,
  npmGlobalRoot,
  packageRoot,
  refreshCacheNow,
  releaseLock,
  updatesSupported,
  writeCache,
} from "./updates.js";
import { buildHelpJson } from "./help.js";
import { installSkill, listBundledSkills, skillStatus, uninstallSkill } from "./skill.js";

const program = new Command();

// By default, Commander calls process.exit(1) directly for any parse-time
// error (missing required option, invalid option argument, --help/--version).
// exitOverride() makes it throw a CommanderError instead, so we can map parse
// errors onto this CLI's own ExitCode.Usage (64) instead of Commander's
// hardcoded 1 -- otherwise a bad --page-size or a missing --target would exit
// with a different code than the rest of this CLI's "bad invocation" cases.
program.exitOverride();

program.name("osd").description("Command-line client for the OSD discovery contracts.").version(CLI_VERSION);

// Global safety valve for testing local deployments: loopback, private, and
// link-local targets. resolveNetPolicy already reads OSD_ALLOW_PRIVATE, so
// the flag just sets that one variable -- one resolution point, no threading.
// It is a program-level option, so it precedes the subcommand:
// `osd --allow-private-addresses mcp ...`.
program
  .option("--allow-local-registry", "allow an explicitly selected HTTP or HTTPS loopback registry")
  .option(
    "--allow-private-addresses",
    "also connect to loopback, private, and link-local addresses, to test a local deployment (same as OSD_ALLOW_PRIVATE=1)",
  )
  .hook("preAction", () => {
    if (program.opts().allowPrivateAddresses === true) process.env.OSD_ALLOW_PRIVATE = "1";
    if (program.opts().allowLocalRegistry === true) process.env.OSD_ALLOW_LOCAL_REGISTRY = "1";
  });

function parsePageSizeOption(value: string): number {
  try {
    return parsePageSize(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InvalidArgumentError(message);
  }
}

program
  .command("search")
  .description("Search a registry or resolver and print matching candidates.")
  .argument("<query>", "natural-language search text")
  .option(
    "-t, --target <url>",
    "query only this registry or resolver instead of every well-known directory (or set OSD_REGISTRY_URL)",
    process.env.OSD_REGISTRY_URL,
  )
  .option("--json", "print the registry or federation JSON response instead of a human-readable summary", false)
  .option(
    "--contract-version <version>",
    "exact OSD contract version to request",
    DEFAULT_CONTRACT_VERSION,
  )
  .option(
    "--federation <mode>",
    "federation mode: auto, referrals, or none (directory fan-out always uses none)",
  )
  .option("--page-size <n>", "maximum number of results to return", parsePageSizeOption)
  .option("--page-token <token>", "pagination token from a previous response")
  .option(
    "--verify",
    "verify every result against its brand domain's published catalog (structural match); directory search keeps its search exit status",
    false,
  )
  .option(
    "--filter <key=value>",
    "structured filter, e.g. --filter capabilities=osd.ask (repeatable)",
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .action(async (query: string, opts) => {
    if (opts.target === "") {
      console.error("Error: --target must not be empty.");
      process.exitCode = ExitCode.Usage;
      return;
    }
    if (opts.federation !== undefined && !["auto", "referrals", "none"].includes(opts.federation)) {
      console.error(`Error: --federation must be one of auto, referrals, none (got "${opts.federation}").`);
      process.exitCode = ExitCode.Usage;
      return;
    }
    if (!opts.target && (opts.federation === "auto" || opts.federation === "referrals")) {
      console.error("Error: --federation auto/referrals requires --target; well-known directory search always uses federation=none.");
      process.exitCode = ExitCode.Usage;
      return;
    }

    if (!opts.target && opts.pageSize !== undefined && (opts.pageSize < 1 || opts.pageSize > 100)) {
      console.error("Error: directory search --page-size must be between 1 and 100.");
      process.exitCode = ExitCode.Usage;
      return;
    }
    if (!opts.target && program.opts().allowLocalRegistry === true) {
      console.error("Warning: --allow-local-registry only applies to an explicitly selected --target.");
    }
    let filters: string[] | undefined = opts.filter;
    try {
      const searchOptions = {
        text: query,
        filters,
        federation: opts.target ? (opts.federation ?? "auto") : "none",
        pageSize: opts.pageSize,
        pageToken: opts.pageToken,
        contractVersion: opts.contractVersion,
        allowLocalRegistry: opts.allowLocalRegistry ?? false,
      };
      let outcome: FanOutSearchOutcome | DirectorySearchOutcome;
      if (opts.target) {
        outcome = await runSearch({ ...searchOptions, target: opts.target });
      } else if (!schemasAvailable()) {
        // Local problems first, so they keep their exit code instead of
        // waiting on (or failing with) the well-known list.
        outcome = { kind: "schemasMissing" };
      } else if (!supportsLocalContractVersion(opts.contractVersion)) {
        outcome = { kind: "unsupportedContractVersion", contractVersion: opts.contractVersion };
      } else {
        let wellKnown: WellKnownRegistries;
        try {
          wellKnown = await fetchWellKnownRegistries();
        } catch (error) {
          console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = error instanceof WellKnownRegistryError ? error.exitCode : ExitCode.Unreachable;
          return;
        }
        outcome = await runDirectorySearch(wellKnown, searchOptions);
        if (outcome.kind === "success" && "federation" in outcome) {
          for (const warning of outcome.federation.warnings) console.error(`Warning: ${warning}`);
        }
      }

      switch (outcome.kind) {
        case "success": {
          if ("federation" in outcome) {
            if (opts.verify) await verifyFederationCandidates(outcome.federation.results, outcome.federation.updates, opts.contractVersion);
            if (opts.json) console.log(JSON.stringify(outcome.federation, null, 2));
            else console.log(formatHumanFederationResponse(outcome.federation));
            process.exitCode = ExitCode.Success;
            return;
          }
          if (opts.verify) await verifySearchResults(outcome.response.results, opts.contractVersion);
          if (outcome.validation.length > 0) {
            console.error("Warning: response did not validate against the pinned contract schema:");
            for (const issue of outcome.validation) console.error(`  ${issue}`);
          }
          if (opts.json) {
            console.log(JSON.stringify(outcome.response, null, 2));
          } else if (outcome.validation.length > 0) {
            console.log(JSON.stringify(outcome.response, null, 2));
          } else {
            console.log(formatHumanSearchResponse(outcome.response));
          }
          // Keep the explicit-target contract: verification verdicts map to
          // their established exit codes. Federation search intentionally
          // keeps search status independent and uses not_checked annotations.
          const verificationExit = opts.verify && opts.target !== undefined
            ? exitCodeForVerification(outcome.response.results)
            : ExitCode.Success;
          process.exitCode = outcome.validation.length > 0 ? ExitCode.GeneralError : verificationExit;
          return;
        }
        case "error": {
          if (opts.json) {
            console.log(JSON.stringify(outcome.error, null, 2));
          } else {
            console.error(formatHumanError(outcome.status, outcome.error));
          }
          process.exitCode = exitCodeForErrorCode(outcome.error.errorCode);
          return;
        }
        case "malformed": {
          console.error(`Error: target returned HTTP ${outcome.status} with a body that is not a valid response.`);
          process.exitCode = ExitCode.GeneralError;
          return;
        }
        case "schemasMissing": {
          console.error(SCHEMAS_MISSING_MESSAGE);
          process.exitCode = ExitCode.GeneralError;
          return;
        }
        case "unsupportedContractVersion": {
          console.error(`Error: unsupported local contract version "${outcome.contractVersion}".`);
          process.exitCode = ExitCode.Usage;
          return;
        }
        case "unreachable": {
          console.error(`Error: ${outcome.message}`);
          process.exitCode = ExitCode.Unreachable;
          return;
        }
        case "allFailed": {
          console.error(`Error: ${outcome.message}`);
          process.exitCode = outcome.exitCode;
          return;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${message}`);
      process.exitCode = ExitCode.Usage;
    }
  });

/** Candidates are single catalog entries; 1 MiB is far beyond any real one. */
const MAX_CANDIDATE_BYTES = 1024 * 1024;

/** Reads all of stdin; returns null when the input exceeds `limit` bytes. */
async function readStdin(limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > limit) {
      process.stdin.destroy();
      return null;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Peeks at stdin without draining it: true once any non-whitespace byte arrives, false on EOF.
 *  Accepted edge: a whitespace-only stream that never closes still blocks
 *  (pathological; the pre-peek behavior hung on ANY piped stdin). */
async function stdinHasData(): Promise<boolean> {
  for await (const chunk of process.stdin) {
    if (/\S/.test(String(chunk))) {
      process.stdin.destroy();
      return true;
    }
  }
  return false;
}

/** Verify a whole federation page with one deadline; unfinished checks are explicit. */
async function verifyFederationCandidates(
  results: FederationCandidate[],
  updates: FederationCandidate[],
  contractVersion: string,
): Promise<void> {
  const candidates = [...results, ...updates];
  const clones = candidates.map((candidate) => ({
    ...candidate.entry,
    score: candidate.score ?? 0,
    source: candidate.source ?? candidate.sourceRegistries[0] ?? "",
  })) as SearchResultItem[];
  const pending = verifySearchResults(clones, contractVersion).catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    pending,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 10_000);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  candidates.forEach((candidate, index) => {
    candidate.verification = clones[index].verification ?? {
      verdict: "not_checked",
      detail: "verification did not finish before the 10 second deadline",
    };
  });
}

function candidateBrandDomain(candidate: unknown, contractVersion: string): string | null {
  const brandDomain = extractBrandDomain(candidate, contractVersion);
  return typeof brandDomain === "string" ? brandDomain : null;
}

const SCHEMAS_MISSING_MESSAGE =
  "Error: this build of @osd-project/osd-cli is missing its embedded contract " +
  "schemas (the gen-schemas build step did not run or the package is " +
  "corrupted) -- reinstall it: npm install -g @osd-project/osd-cli";

program
  .command("verify")
  .description(
    "Verify a candidate against its brand domain's published catalog (exact structural match).",
  )
  .option(
    "--candidate <file>",
    "candidate JSON file (a single catalog entry); reads stdin when omitted",
  )
  .option("--json", "print the verdict as a JSON object for scripting", false)
  .option("--contract-version <version>", "exact OSD contract version to use", DEFAULT_CONTRACT_VERSION)
  .action(async (opts) => {
    try {
      let raw: string;
      if (opts.candidate !== undefined) {
        if (!process.stdin.isTTY && (await stdinHasData())) {
          console.error("Error: pass the candidate via --candidate <file> or stdin, not both.");
          process.exitCode = ExitCode.Usage;
          return;
        }
        try {
          raw = await readFile(opts.candidate, "utf8");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`Error: could not read --candidate file "${opts.candidate}": ${message}`);
          process.exitCode = ExitCode.InvalidArgument;
          return;
        }
      } else {
        if (process.stdin.isTTY) {
          console.error("Error: no candidate input -- pipe one via stdin or pass --candidate <file>.");
          console.error(`Example: osd search "shoe repair" --json | jq '.results[0]' | osd verify`);
          process.exitCode = ExitCode.Usage;
          return;
        }
        const piped = await readStdin(MAX_CANDIDATE_BYTES);
        if (piped === null) {
          console.error(`Error: candidate input exceeds the ${MAX_CANDIDATE_BYTES}-byte cap.`);
          process.exitCode = ExitCode.InvalidArgument;
          return;
        }
        raw = piped;
      }

      if (raw.trim().length === 0) {
        console.error("Error: candidate input is empty.");
        process.exitCode = ExitCode.InvalidArgument;
        return;
      }

      let candidate: unknown;
      try {
        candidate = JSON.parse(raw);
      } catch {
        console.error("Error: candidate input is not valid JSON.");
        process.exitCode = ExitCode.InvalidArgument;
        return;
      }

      const outcome = await runVerify({ candidate, contractVersion: opts.contractVersion });

      switch (outcome.kind) {
        case "verified":
        case "mismatch":
        case "noMatch":
        case "unreachable": {
          if (opts.json) {
            console.log(
              JSON.stringify(
                {
                  verdict: verdictName(outcome.kind),
                  brandDomain: candidateBrandDomain(candidate, opts.contractVersion),
                  catalogUrl: outcome.catalogUrl ?? null,
                  detail: outcome.kind === "unreachable" ? outcome.message : null,
                  diff:
                    outcome.kind === "mismatch"
                      ? outcome.diff.map((entry) => ({
                          path: entry.path,
                          registryValue: renderDiffValue(entry.registryValue),
                          brandValue: renderDiffValue(entry.brandValue),
                        }))
                      : [],
                },
                null,
                2,
              ),
            );
          } else {
            console.log(formatHumanVerifyOutcome(outcome));
          }
          process.exitCode =
            outcome.kind === "verified"
              ? ExitCode.Success
              : outcome.kind === "mismatch"
                ? ExitCode.Mismatch
                : outcome.kind === "noMatch"
                  ? ExitCode.NoMatch
                  : ExitCode.Unreachable;
          return;
        }
        case "invalidCandidate": {
          console.error(`Error: invalid candidate: ${outcome.message}`);
          process.exitCode = ExitCode.InvalidArgument;
          return;
        }
        case "malformedCatalog": {
          console.error(`Error: malformed catalog: ${outcome.message}`);
          process.exitCode = ExitCode.GeneralError;
          return;
        }
        case "unsupportedContractVersion": {
          console.error(`Error: unsupported local contract version "${outcome.contractVersion}".`);
          process.exitCode = ExitCode.Usage;
          return;
        }
        case "schemasMissing": {
          console.error(SCHEMAS_MISSING_MESSAGE);
          process.exitCode = ExitCode.GeneralError;
          return;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${message}`);
      process.exitCode = ExitCode.Usage;
    }
  });

/**
 * The one and only bypass for the connect gate: an interactive confirmation.
 * Defaults to No -- anything but an explicit "y"/"yes" aborts.
 */
async function confirmUnverifiedConnect(): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question("Connect to this unverified target anyway? [y/N] ");
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

const mcp = program.command("mcp");

mcp
  .command("logout")
  .description("Delete cached OAuth credentials, optionally for one MCP target, and attempt token revocation.")
  .argument("[target]", "server-card URL or streamable-http endpoint URL; omit to clear all local credentials")
  .action(async (target?: string) => {
    let endpoint: string | undefined;
    if (target !== undefined) {
      const resolved = resolveLogoutTarget(target, await resolveEndpoint(target));
      if ("error" in resolved) {
        console.error(`Error: ${resolved.error}`);
        process.exitCode = ExitCode.InvalidArgument;
        return;
      }
      if (resolved.warning) console.error(`Warning: ${resolved.warning}`);
      endpoint = resolved.endpoint;
    }
    try {
      await logout(endpoint);
    } catch (error) {
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = ExitCode.GeneralError;
    }
  });

mcp
  .description("Use a discovered MCP server right now: list its tools or call one, without registering anything.")
  .argument("<target>", "server-card URL or streamable-http endpoint URL")
  .option(
    "-t, --target <url>",
    "base URL of the one OSD directory the target is verified against with --verify, instead of any well-known directory (or set OSD_REGISTRY_URL)",
    process.env.OSD_REGISTRY_URL,
  )
  .option("--verify", "verify the target against the directory and the brand's own manifest before connecting; connect only if verification passes", false)
  .option("--call <tool>", "call the named tool instead of listing the server's tools")
  .option("--args <json>", "tool arguments as a JSON object (only meaningful with --call)")
  .option("--json", "print the result as a JSON object for scripting", false)
  .option("--no-auth", "never start a sign-in flow; report auth-required and stop")
  .option("--login", "start a fresh sign-in, preferring advertised device authorization (also works in non-interactive shells)", false)
  .option("--resolve-only", "print the resolved endpoint URL and stop -- no connection, no auth (for handing to a client's own MCP configuration)", false)
  .action(async (target: string, opts: { target: string; call?: string; args?: string; json: boolean; auth: boolean; login: boolean; resolveOnly: boolean; verify: boolean; allowLocalRegistry?: boolean }) => {
    if (opts.login && (!opts.auth || opts.resolveOnly)) {
      console.error("Error: --login cannot be combined with --no-auth or --resolve-only.");
      process.exitCode = ExitCode.Usage;
      return;
    }
    // Presence check, not value check: "--args {}" without --call must still
    // be a usage error.
    if (opts.call === undefined && opts.args !== undefined) {
      console.error("Error: --args only makes sense together with --call <tool>.");
      process.exitCode = ExitCode.Usage;
      return;
    }
    let toolArgs: Record<string, unknown> = {};
    if (opts.resolveOnly && opts.call !== undefined) {
      console.error("Error: --resolve-only makes no sense together with --call.");
      process.exitCode = ExitCode.Usage;
      return;
    }
    if (opts.call !== undefined) {
      try {
        const parsed: unknown = JSON.parse(opts.args ?? "{}");
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("not a JSON object");
        }
        toolArgs = parsed as Record<string, unknown>;
      } catch {
        console.error(`Error: --args must be a JSON object, got: ${opts.args}`);
        process.exitCode = ExitCode.InvalidArgument;
        return;
      }
    }

    if (opts.verify) {
      if (opts.target === "") {
        console.error("Error: --target must not be empty.");
        process.exitCode = ExitCode.Usage;
        return;
      }

      // Verify-before-connect, opt-in: the
      // target must be listed in a directory and brand-verified before any
      // resolution, connection, or --resolve-only handoff. Without --target,
      // any well-known directory may vouch for it. The only bypass is
      // an explicit interactive confirmation; non-interactive runs refuse.
      let directories: { registry: string; searchUrl?: string; signal?: AbortSignal; strict?: boolean; allowLocalRegistry?: boolean }[];
      try {
        if (opts.target) {
          directories = [{ registry: opts.target, allowLocalRegistry: opts.allowLocalRegistry ?? false }];
        } else {
          const wellKnown = await fetchWellKnownRegistries();
          for (const entry of wellKnown.skipped) console.error(`Warning: well-known list entry skipped -- ${entry}`);
          directories = wellKnown.endpoints.map((endpoint) => ({
            registry: endpoint,
            searchUrl: endpoint,
            signal: AbortSignal.timeout(DIRECTORY_TIMEOUT_MS),
            strict: true,
          }));
        }
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = error instanceof WellKnownRegistryError ? error.exitCode : ExitCode.Unreachable;
        return;
      }
      const { gate, index } = await firstVerified(
        directories.map((directory) =>
          checkTargetVerified(target, { ...directory, contractVersion: DEFAULT_CONTRACT_VERSION }),
        ),
      );
      if (gate.kind === "verified" && !opts.target) {
        console.error(`Verified by ${directories[index].registry}`);
      }
      if (gate.kind === "refused") {
        if (process.stderr.isTTY && process.stdin.isTTY) {
          console.error(`Refusing to connect: ${gate.message}`);
          if (!(await confirmUnverifiedConnect())) {
            console.error("Aborted.");
            process.exitCode = gate.exitCode;
            return;
          }
          console.error("Continuing to the unverified target at the user's explicit request.");
        } else {
          console.error(`Error: refusing to connect: ${gate.message}`);
          process.exitCode = gate.exitCode;
          return;
        }
      }
    }

    // Card URL and endpoint URL converge here, behind the shared SSRF guards.
    const resolved = await resolveEndpoint(target, { willConnect: !opts.resolveOnly });
    if (resolved.kind !== "endpoint") {
      console.error(`Error: ${resolved.message}`);
      process.exitCode =
        resolved.kind === "invalid" ? ExitCode.InvalidArgument : ExitCode.Unreachable;
      return;
    }

    if (opts.resolveOnly) {
      // Resolve-only: print the guarded, checked endpoint without
      // connecting, so the human's client does registration and first
      // sign-in itself.
      if (resolved.warning) console.error(`Warning: ${resolved.warning}`);
      if (opts.json) {
        console.log(JSON.stringify({ endpoint: resolved.url }));
      } else {
        console.log(resolved.url);
      }
      return;
    }

    // Cached credentials allow the transport to refresh silently. Without
    // tokens, leave authorization to our capability-aware sign-in selection
    // rather than letting the transport start an authorization-code flow.
    let browserAllowed = false;
    let provider: CliOAuthProvider;
    try {
      provider = await CliOAuthProvider.fromStore(resolved.url, (authorizationUrl) => {
        if (!browserAllowed) return;
        console.error(`Authorize osd-cli with this server:\n  ${authorizationUrl.toString()}`);
        void openInBrowser(authorizationUrl).then((opened) => {
          if (opened) console.error("Opened the browser to continue sign-in.");
          else console.error("Could not open a browser; visit the URL above to sign in.");
        });
      });
    } catch (error) {
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = ExitCode.InvalidArgument;
      return;
    }

    const run = () =>
      opts.call !== undefined
        ? callMcpTool(resolved.url, opts.call, toolArgs, { authProvider: provider.tokens() ? provider : undefined })
        : probeMcpServer(resolved.url, { authProvider: provider.tokens() ? provider : undefined });

    const signIn = async () => {
      browserAllowed = true;
      const authorization = await authorizeMcpEndpoint(resolved.url, provider, {
        info: (message) => console.error(message),
      });
      if (authorization.kind !== "authorized") {
        console.error(`Error: ${authorization.message}`);
        process.exitCode = ExitCode.GeneralError;
        return false;
      }
      console.error("Signed in; connecting...");
      return true;
    };

    if (opts.login && !(await signIn())) return;

    let outcome = await run();

    if (outcome.kind === "authRequired" && opts.auth && !opts.login) {
      if (!process.stderr.isTTY) {
        console.error(
          "Error: the server requires authorization and this shell is non-interactive.\n" +
            "Run `osd mcp <target> --login` to sign in; the tokens are cached for later runs.",
        );
        process.exitCode = ExitCode.GeneralError;
        return;
      }
      console.error("The server requires authorization; starting the sign-in flow...");
      if (!(await signIn())) return;
      outcome = await run();
    }

    switch (outcome.kind) {
      case "connected": {
        if (opts.json) {
          console.log(
            JSON.stringify(
              { server: outcome.serverInfo ?? null, endpoint: resolved.url, tools: outcome.tools },
              null,
              2,
            ),
          );
        } else {
          const server = outcome.serverInfo;
          console.log(
            `Connected to ${server?.name ?? "(unnamed server)"}${server?.version ? ` v${server.version}` : ""} at ${resolved.url}`,
          );
          console.log(`${outcome.tools.length} tool(s):`);
          for (const tool of outcome.tools) {
            console.log(`  ${tool.name}${tool.description ? ` -- ${tool.description}` : ""}`);
          }
        }
        return;
      }
      case "called": {
        // Tool results are already structured content; JSON.stringify is the
        // faithful human rendering too.
        console.log(JSON.stringify(outcome.result, null, 2));
        return;
      }
      case "authRequired": {
        // --no-auth, or a newly issued token that the resource rejected.
        console.error(`Error: the server requires authorization (${outcome.message}).`);
        process.exitCode = ExitCode.GeneralError;
        return;
      }
      case "unreachable": {
        console.error(`Error: ${outcome.message}`);
        process.exitCode = ExitCode.Unreachable;
        return;
      }
      case "protocolError": {
        console.error(`Error: the target did not speak MCP correctly: ${outcome.message}`);
        process.exitCode = ExitCode.GeneralError;
        return;
      }
    }
  });

// The agent skill ships in this package; `osd skill` installs,
// prints, checks, or removes it. No harness knowledge beyond evidence-gated
// default resolution, and no network -- everything is in the package.
const skill = program
  .command("skill")
  .description("Manage the agent skill bundled in this package.");

skill
  .command("install")
  .description("Copy the bundled skill into a skills directory (default: the detected one, else ~/.agents/skills).")
  .option("--dir <path>", "skills directory to install into (default: detected, or ~/.agents/skills)")
  .option("--force", "replace a skill directory this package did not create", false)
  .option("--print", "write SKILL.md to stdout; touch no files", false)
  .option("--json", "print the result as JSON", false)
  .action((opts: { dir?: string; force: boolean; print: boolean; json: boolean }) => {
    const outcome = installSkill({ flagDir: opts.dir, force: opts.force, print: opts.print });
    switch (outcome.kind) {
      case "print":
        process.stdout.write(outcome.markdown);
        return;
      case "installed":
        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                installed: outcome.name,
                version: outcome.version,
                dir: outcome.dir,
                basis: outcome.basis,
                replaced: outcome.replacedFrom ?? undefined,
              },
              null,
              2,
            ),
          );
        } else {
          if (outcome.replacedFrom !== null) {
            console.log(`replaced ${outcome.name} skill ${outcome.replacedFrom} with ${outcome.version}`);
          }
          console.log(`installed ${outcome.name} skill ${outcome.version} -> ${path.join(outcome.dir, "SKILL.md")} (${outcome.basis})`);
        }
        return;
      case "already-installed":
        if (opts.json) {
          console.log(
            JSON.stringify(
              { installed: outcome.name, version: outcome.version, dir: outcome.dir, basis: outcome.basis, upToDate: true },
              null,
              2,
            ),
          );
        } else {
          console.log(`${outcome.name} skill ${outcome.version} is already installed at ${outcome.dir}; nothing to do`);
        }
        return;
      case "refused":
      case "ambiguous":
      case "error": {
        const message =
          outcome.kind === "refused" ? outcome.reason : outcome.kind === "ambiguous" ? outcome.error : outcome.message;
        console.error(`Error: ${message}`);
        process.exitCode = ExitCode.GeneralError;
        return;
      }
    }
  });

skill
  .command("uninstall")
  .description("Remove the bundled skill from a skills directory (only if this package installed it).")
  .option("--dir <path>", "skills directory to uninstall from (default: detected, or ~/.agents/skills)")
  .option("--json", "print the result as JSON", false)
  .action((opts: { dir?: string; json: boolean }) => {
    const outcome = uninstallSkill({ flagDir: opts.dir });
    switch (outcome.kind) {
      case "removed":
        if (opts.json) console.log(JSON.stringify({ removed: outcome.name, dir: outcome.dir }, null, 2));
        else console.log(`removed ${outcome.name} skill -> ${outcome.dir}`);
        return;
      case "not-installed":
        if (opts.json) console.log(JSON.stringify({ removed: null, dir: outcome.dir }, null, 2));
        else console.log(`${outcome.name} skill is not installed at ${outcome.dir}; nothing to do`);
        return;
      case "refused":
      case "ambiguous":
      case "error": {
        const message =
          outcome.kind === "refused" ? outcome.reason : outcome.kind === "ambiguous" ? outcome.error : outcome.message;
        console.error(`Error: ${message}`);
        process.exitCode = ExitCode.GeneralError;
        return;
      }
    }
  });

skill
  .command("status")
  .description("Report whether the installed skill matches this CLI's version; exit 1 if not.")
  .option("--dir <path>", "skills directory to check (default: detected, or ~/.agents/skills)")
  .option("--json", "print the result as JSON", false)
  .action((opts: { dir?: string; json: boolean }) => {
    const outcome = skillStatus({ flagDir: opts.dir });
    switch (outcome.kind) {
      case "current":
        if (opts.json) {
          console.log(JSON.stringify({ name: outcome.name, version: outcome.version, dir: outcome.dir, upToDate: true }, null, 2));
        } else {
          console.log(`${outcome.name} skill ${outcome.version} is current (${outcome.dir})`);
        }
        return;
      case "stale":
        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                name: outcome.name,
                installedVersion: outcome.installedVersion,
                cliVersion: outcome.cliVersion,
                dir: outcome.dir,
                upToDate: false,
              },
              null,
              2,
            ),
          );
        } else {
          console.log(
            `${outcome.name} skill is stale: installed ${outcome.installedVersion}, CLI ${outcome.cliVersion} (${outcome.dir}); re-run: npx -y ${PACKAGE_NAME}@latest skill install`,
          );
        }
        process.exitCode = ExitCode.GeneralError;
        return;
      case "missing":
        if (opts.json) console.log(JSON.stringify({ name: outcome.name, dir: outcome.dir, installed: false }, null, 2));
        else console.log(`${outcome.name} skill is not installed at ${outcome.dir}`);
        process.exitCode = ExitCode.GeneralError;
        return;
      case "foreign":
      case "ambiguous":
      case "error": {
        const message =
          outcome.kind === "foreign" ? outcome.reason : outcome.kind === "ambiguous" ? outcome.error : outcome.message;
        console.error(`Error: ${message}`);
        process.exitCode = ExitCode.GeneralError;
        return;
      }
    }
  });

skill
  .command("list")
  .description("List the skill(s) bundled in this package.")
  .option("--json", "print the result as JSON", false)
  .action((opts: { json: boolean }) => {
    const skills = listBundledSkills();
    if (skills.length === 0) {
      console.error(
        "Error: this osd package is missing its bundled skill directory (skill/); reinstall it: npm install -g @osd-project/osd-cli@latest",
      );
      process.exitCode = ExitCode.GeneralError;
      return;
    }
    if (opts.json) {
      console.log(JSON.stringify({ skills }, null, 2));
      return;
    }
    for (const bundled of skills) {
      console.log(`${bundled.name}  ${bundled.version}  ${bundled.description}`);
    }
  });

program
  .command("update")
  .description(`Upgrade osd to the newest published version (npm install -g ${PACKAGE_NAME}@<version>).`)
  .option("--check", "only report whether an update is available; install nothing", false)
  .option("--json", "print the check result as JSON", false)
  .action(async (opts) => {
    if (!updatesSupported()) {
      console.error(
        `Error: \`osd update\` is not supported on this platform (${process.platform}). Run: npm install -g ${PACKAGE_NAME}@latest`,
      );
      process.exitCode = ExitCode.GeneralError;
      return;
    }
    const lookup = fetchRegistryState(30_000);
    if (!lookup.ok) {
      console.error(
        `Error: could not query the registry for ${PACKAGE_NAME} (${lookup.error}). ` +
          "Check your npm configuration (~/.npmrc) and network access.",
      );
      process.exitCode = ExitCode.Unreachable;
      return;
    }
    const latest = lookup.state.latest;
    // A deprecated install moves to `latest` even if that is older (the rollback path).
    const deprecated = lookup.state.installedDeprecated;
    const updateAvailable = isNewer(latest, CLI_VERSION) || (deprecated !== null && compareVersions(latest, CLI_VERSION) !== 0);
    try {
      writeCache({
        checkedAt: new Date().toISOString(),
        installedVersion: CLI_VERSION,
        latestVersion: latest,
        global: isGlobalInstall(),
      });
    } catch {
      // cache only drives the notice
    }

    if (opts.check || !updateAvailable) {
      if (opts.json) {
        console.log(JSON.stringify({ current: CLI_VERSION, latest, updateAvailable }, null, 2));
      } else if (updateAvailable) {
        console.log(`update available: ${CLI_VERSION} -> ${latest}. Run \`osd update\` to upgrade.`);
      } else {
        console.log(`osd is up to date (${CLI_VERSION}).`);
      }
      process.exitCode = ExitCode.Success;
      return;
    }

    const root = packageRoot();
    if (!isGlobalInstall()) {
      console.error(
        `Error: this osd (${root}) is not a global npm install, so \`osd update\` will not touch it.\n` +
          `  To upgrade a global install: npm install -g ${PACKAGE_NAME}@${latest}\n` +
          "  For a workspace build: pull and rebuild the checkout.",
      );
      process.exitCode = ExitCode.GeneralError;
      return;
    }

    // Same lock as the background updater, so the two never rewrite the install at once.
    const lock = acquireLock();
    if (lock === null) {
      console.error("Error: a background update of osd is in progress. Run `osd update` again in a minute.");
      process.exitCode = ExitCode.GeneralError;
      return;
    }
    try {
      const onDisk = installedVersionOnDisk(root);
      if (onDisk !== CLI_VERSION) {
        if (opts.json) {
          console.log(JSON.stringify({ previous: CLI_VERSION, current: onDisk, updated: false }, null, 2));
        } else {
          console.log(`osd was already updated to ${onDisk ?? "another version"} in the background.`);
        }
        process.exitCode = ExitCode.Success;
        return;
      }

      console.error(`Updating osd ${CLI_VERSION} -> ${latest} ...`);
      const result = installVersion(latest);
      if (!result.ok) {
        console.error(
          `Error: npm install failed (${result.error ?? `exit ${result.status}`}).\n` +
            "  If your ~/.npmrc sets min-release-age, a just-published version is refused until it ages past\n" +
            "  that window; retry later.",
        );
        process.exitCode = ExitCode.GeneralError;
        return;
      }
      try {
        writeCache({ checkedAt: new Date().toISOString(), installedVersion: latest, latestVersion: latest, global: true });
      } catch {}
      if (opts.json) {
        console.log(JSON.stringify({ previous: CLI_VERSION, current: latest, updated: true }, null, 2));
      } else {
        console.log(`updated osd ${CLI_VERSION} -> ${latest}`);
      }
    } finally {
      releaseLock(lock);
    }
    process.exitCode = ExitCode.Success;
  });

function isGlobalInstall(): boolean {
  const root = packageRoot();
  const globalRoot = isPackageInstall(root) ? npmGlobalRoot() : null;
  return globalRoot !== null && isInGlobalRoot(root, globalRoot);
}

// Spawned by notifyAndRefresh().
program
  .command(REFRESH_COMMAND, { hidden: true })
  .option("--apply", "install an available update", false)
  .action((opts) => {
    refreshCacheNow({ apply: opts.apply });
  });

// `update` checks inline; the refresher must not spawn itself. Neither
// does --help-json: it is a dump, not a CLI run.
const invoked = process.argv[2];
// Only as the sole top-level argument: scanning every argv element would
// hijack a `--help-json` that belongs to a subcommand or sits after `--`.
const helpJsonRequested = process.argv.length === 3 && invoked === "--help-json";
if (!helpJsonRequested && invoked !== "update" && invoked !== REFRESH_COMMAND) {
  notifyAndRefresh();
}

if (helpJsonRequested) {
  // The full command surface as stable JSON, generated from the live
  // parser -- never hand-written, validated in CI.
  console.log(JSON.stringify(buildHelpJson(program), null, 2));
} else {
  program.parseAsync(process.argv).catch((error) => {
    if (error instanceof CommanderError) {
      // exitCode 0 covers --help/--version, which aren't error conditions.
      process.exitCode = error.exitCode === 0 ? 0 : ExitCode.Usage;
      return;
    }
    throw error;
  });
}
