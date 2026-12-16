import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliEntry = path.resolve(here, "..", "dist", "index.js");

function runCli(
  args: string[],
  timeoutMs = 15000,
  extraEnv: Record<string, string> = {},
): { status: number | null; stderr: string; stdout: string } {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.OSD_REGISTRY_URL;
  delete env.OSD_ALLOW_PRIVATE;
  delete env.OSD_WELL_KNOWN_URL;
  Object.assign(env, extraEnv);
  const result = spawnSync(process.execPath, [cliEntry, ...args], {
    encoding: "utf8",
    env,
    timeout: timeoutMs,
  });
  return { status: result.status, stderr: result.stderr, stdout: result.stdout };
}

// These exercise src/index.ts directly (built to dist/), which the rest of
// the test suite never touches -- Commander's own parse-time error handling
// (missing required option, invalid option argument) bypasses the .action()
// handler entirely, so it needs its own coverage for exit-code mapping.
describe("CLI parse-time exit codes", () => {
  it("exits 64 for a non-integer --page-size, not Commander's default 1", () => {
    const { status, stderr } = runCli(["search", "foo", "--target", "http://localhost:1", "--page-size", "nope"]);
    expect(status).toBe(64);
    expect(stderr).toContain("expected an integer");
  });

  it("exits 64 with a clear message when OSD_REGISTRY_URL is set but empty", () => {
    const result = spawnSync(process.execPath, [cliEntry, "search", "foo"], {
      encoding: "utf8",
      env: { ...process.env, OSD_REGISTRY_URL: "" },
    });
    expect(result.status).toBe(64);
    expect(result.stderr).toContain("--target must not be empty");
  });

  it("documents that search queries every well-known directory unless --target is given", () => {
    const { status, stdout } = runCli(["search", "--help"]);
    expect(status).toBe(0);
    expect(stdout.replace(/\s+/g, " ")).toContain("every well-known directory");
  });

  it("defaults --contract-version to 0.3.0, the version the production directory serves", () => {
    // 0.1.0 is rejected by production with UNSUPPORTED_CONTRACT_VERSION (exit 3).
    for (const command of ["search", "verify"]) {
      const { status, stdout } = runCli([command, "--help"]);
      expect(status).toBe(0);
      expect(stdout.replace(/\s+/g, " ")).toContain('(default: "0.3.0")');
    }
  });

  it("exits 0 for --help", () => {
    const { status } = runCli(["search", "--help"]);
    expect(status).toBe(0);
  });

  it("exits 0 for --version", () => {
    const { status } = runCli(["--version"]);
    expect(status).toBe(0);
  });

  it("exits 64 for an unknown option", () => {
    const { status, stderr } = runCli(["search", "foo", "--target", "http://localhost:1", "--nonsense"]);
    expect(status).toBe(64);
    expect(stderr).toContain("unknown option");
  });
});

// The verify command's input arbitration and outcome->ExitCode mapping live in
// the commander .action() handler, so like the parse-time cases above they are
// only reachable through the built CLI.
describe("CLI verify exit codes", () => {
  const candidateFixture = path.resolve(here, "fixtures", "candidate.example.json");
  const unreachableCandidate = JSON.stringify({
    identifier: "urn:air:nonexistent.invalid:support:mcp-server",
    displayName: "Nope",
    type: "application/mcp-server-card+json",
    url: "https://nonexistent.invalid/api/mcp/server-card",
    "@context": { osd: "https://openservicedirectory.org/ns#" },
    "osd:brandName": "Nope",
    "osd:brandDomain": "nonexistent.invalid",
  });

  function runVerifyCli(args: string[], input?: string) {
    const env = { ...process.env };
    delete env.OSD_REGISTRY_URL;
    const result = spawnSync(process.execPath, [cliEntry, "verify", ...args], {
      encoding: "utf8",
      env,
      timeout: 15000,
      ...(input !== undefined ? { input } : {}),
    });
    return { status: result.status, stderr: result.stderr, stdout: result.stdout };
  }

  it("exits 0 for verify --help", () => {
    const { status, stdout } = runCli(["verify", "--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("--candidate");
  });

  it("exits 64 when both --candidate and piped stdin carry input", () => {
    const { status, stderr } = runVerifyCli(["--candidate", candidateFixture], "{}");
    expect(status).toBe(64);
    expect(stderr).toContain("not both");
  });

  it("exits 2 for candidate input that is not JSON", () => {
    const { status, stderr } = runVerifyCli([], "this is not json");
    expect(status).toBe(2);
    expect(stderr).toContain("not valid JSON");
  });

  it("exits 2 for empty stdin", () => {
    const { status, stderr } = runVerifyCli([], "");
    expect(status).toBe(2);
    expect(stderr).toContain("empty");
  });

  it("exits 2 for an unreadable --candidate file", () => {
    const { status, stderr } = runVerifyCli(["--candidate", path.resolve(here, "fixtures", "does-not-exist.json")]);
    expect(status).toBe(2);
    expect(stderr).toContain("could not read");
  });

  it("exits 2 when candidate stdin exceeds the 1 MiB cap", () => {
    const { status, stderr } = runVerifyCli([], " ".repeat(1024 * 1024 + 1));
    expect(status).toBe(2);
    expect(stderr).toContain("exceeds");
  }, 20000);

  it("exits 2 for a schema-invalid candidate, without any network call", () => {
    // The candidate carries a VALID brandDomain, so only schema validation can
    // stop it: without it, execution would proceed to a real fetch and exit 4.
    const candidate = JSON.parse(readFileSync(candidateFixture, "utf8")) as Record<string, unknown>;
    delete candidate.identifier;
    const { status, stderr } = runVerifyCli([], JSON.stringify(candidate));
    expect(status).toBe(2);
    expect(stderr).toContain("invalid candidate");
  });

  it("exits 64 for an unknown --contract-version (fails closed before fetching)", () => {
    const { status, stderr } = runVerifyCli(["--contract-version", "9.9.9"], unreachableCandidate);
    expect(status).toBe(64);
    expect(stderr).toContain("unsupported local contract version");
  });

  it(
    "exits 4 when the brand domain cannot be resolved",
    () => {
      // .invalid is guaranteed non-resolving per RFC 2606 on a conformant
      // resolver. (Wildcard/captive-portal DNS could resolve it, in which case
      // the fetch hits a non-JSON or failing endpoint and the verdict is still
      // unreachable -- just via a later stage.)
      const { status, stdout } = runVerifyCli([], unreachableCandidate);
      expect(status).toBe(4);
      expect(stdout).toContain("Verification: unreachable");
    },
    20000, // above the fetcher's 8s budget: DNS failure can be slow
  );

  it(
    "emits a verdict object with --json",
    () => {
      const { status, stdout } = runVerifyCli(["--json"], unreachableCandidate);
      expect(status).toBe(4);
      const verdict = JSON.parse(stdout);
      expect(verdict).toMatchObject({
        verdict: "unreachable",
        brandDomain: "nonexistent.invalid",
        diff: [],
      });
      expect(verdict).toHaveProperty("catalogUrl");
      // scripting consumers get the machine-readable cause, not just the kind
      expect(verdict.detail).toMatch(/could not resolve nonexistent\.invalid/);
    },
    20000,
  );
});

// Drives the search command's --verify wiring end-to-end: a local fixture
// registry (loopback has no SSRF guard -- that exists only on the brand-fetch
// path) returns a result whose brandDomain cannot resolve, so every result
// verdicts unreachable while the SEARCH itself succeeds -- and the exit code
// reflects that worst verdict.
//
// The fixture registry runs as its OWN process (test/fixture-registry.mjs):
// the tests drive the CLI with spawnSync, which blocks this process's event
// loop, so an in-process server could never answer (self-deadlock).
async function startFixtureRegistry(
  script = "fixture-registry.mjs",
): Promise<{ registry: ReturnType<typeof spawn>; baseUrl: string }> {
  const registry = spawn(process.execPath, [path.resolve(here, script)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("fixture registry did not start")), 10000);
      registry.stdout!.on("data", (chunk) => {
        buffer += String(chunk);
        const match = buffer.match(/READY (\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(`${script === "fixture-directories.mjs" ? "https" : "http"}://127.0.0.1:${match[1]}`);
        }
      });
      registry.on("exit", () => {
        clearTimeout(timer);
        reject(new Error("fixture registry exited before ready"));
      });
    });
    return { registry, baseUrl };
  } catch (error) {
    registry.kill();
    throw error;
  }
}

describe("CLI search --verify", () => {
  let registry: ReturnType<typeof spawn>;
  let baseUrl: string;

  beforeAll(async () => {
    ({ registry, baseUrl } = await startFixtureRegistry());
  });

  afterAll(() => {
    registry.kill();
  });

  it("requires --allow-local-registry for an explicit loopback target", () => {
    const refused = runCli(["search", "nope", "--target", baseUrl]);
    expect(refused.status).toBe(4);
    expect(refused.stderr).toContain("--allow-local-registry");
    const allowed = runCli(["search", "nope", "--target", baseUrl, "--allow-local-registry", "--json"]);
    expect(allowed.status).toBe(0);
    expect(JSON.parse(allowed.stdout).results).toHaveLength(1);
  });

  it(
    "keeps explicit-target verification exit codes for per-result verdicts (V8)",
    () => {
      const { status, stdout } = runCli(["search", "nope", "--target", baseUrl, "--allow-local-registry", "--verify"]);
      // Explicit targets retain the established verification exit mapping.
      expect(status).toBe(1);
      expect(stdout).toContain("1 result(s):");
      expect(stdout).toContain("verification: unreachable");
    },
    20000, // DNS failure on nonexistent.invalid can be slow
  );

  it(
    "--json carries the per-result verification object",
    () => {
      const { status, stdout } = runCli(["search", "nope", "--target", baseUrl, "--allow-local-registry", "--verify", "--json"]);
      expect(status).toBe(1);
      const response = JSON.parse(stdout);
      expect(response.results[0].verification.verdict).toBe("unreachable");
      expect(response.results[0].verification.detail).toContain("nonexistent.invalid");
    },
    20000,
  );
});

// Default path (no --target): the well-known list and fan-out wiring in
// src/index.ts. Loopback fixtures need OSD_ALLOW_PRIVATE, exactly as a user
// testing against a local list would.
describe("CLI default path over the well-known list", () => {
  let registry: ReturnType<typeof spawn>;
  let baseUrl: string;
  const env = () => ({ OSD_WELL_KNOWN_URL: `${baseUrl}/list.json`, OSD_ALLOW_PRIVATE: "1", NODE_TLS_REJECT_UNAUTHORIZED: "0" });
  const unreachableList = { OSD_WELL_KNOWN_URL: "http://127.0.0.1:1/list.json", OSD_ALLOW_PRIVATE: "1" };

  beforeAll(async () => {
    ({ registry, baseUrl } = await startFixtureRegistry("fixture-directories.mjs"));
  });

  afterAll(() => {
    registry.kill();
  });

  it("searches usable directories and reports a malformed directory without failing the search", () => {
    const { status, stdout, stderr } = runCli(["search", "nope", "--json"], 15000, env());
    expect(status).toBe(0);
    const response = JSON.parse(stdout);
    expect(response.format).toBe("osd-cli-federation");
    expect(response.results[0].entry.url).toBe("https://nonexistent.invalid/api/mcp/server-card");
    expect(response.results[0].sourceRegistries).toEqual(["good"]);
    expect(response.coverage).toMatchObject({ total: 2, succeeded: 1, failed: 1 });
    expect(stderr).toContain(`${baseUrl}/bad/query: response did not validate`);
    expect(stderr).not.toContain("/never");
  });

  it("refuses a loopback list unless private addresses are allowed (exit 4)", () => {
    const { status, stderr } = runCli(["search", "nope"], 15000, { OSD_WELL_KNOWN_URL: `${baseUrl}/list.json` });
    expect(status).toBe(4);
    expect(stderr).toContain("use --target");
  });

  it("exits 4 with a --target hint when the list can't be loaded", () => {
    const { status, stderr } = runCli(["search", "nope"], 15000, unreachableList);
    expect(status).toBe(4);
    expect(stderr).toContain("use --target to pick a directory");
  });

  it("keeps a bad --contract-version a usage error (64) without touching the list", () => {
    const { status, stderr } = runCli(["search", "nope", "--contract-version", "9.9.9"], 15000, unreachableList);
    expect(status).toBe(64);
    expect(stderr).toContain("unsupported local contract version");
  });

  it("rejects an invalid directory pagination token with exit 64", () => {
    const { status, stderr } = runCli(["search", "nope", "--page-token", "abc"], 15000, env());
    expect(status).toBe(64);
    expect(stderr).toContain("pagination token");
  });

  it("forwards an opaque osdf1.* page token unchanged to an explicit registry target", () => {
    const token = "osdf1.abcdefghijklmnopqrstuvwxyz";
    const { status, stdout } = runCli(
      ["search", "nope", "--target", `${baseUrl}/good`, "--allow-local-registry", "--page-token", token, "--json"],
      15000,
      env(),
    );
    expect(status).toBe(0);
    expect(JSON.parse(stdout).pageToken).toBe(token);
  });

  it("mcp --verify refuses a target no directory lists (exit 5)", () => {
    const { status, stderr } = runCli(
      ["mcp", "https://unlisted.invalid/server-card", "--verify", "--resolve-only"],
      15000,
      env(),
    );
    expect(status).toBe(5);
    expect(stderr).toContain("not listed in the directory");
  });
});

describe("CLI mcp command", () => {
  let registry: ReturnType<typeof spawn>;
  let baseUrl: string;

  beforeAll(async () => {
    ({ registry, baseUrl } = await startFixtureRegistry());
  });

  afterAll(() => {
    registry.kill();
  });

  it("exits 0 for --help and documents the flags", () => {
    const { status, stdout } = runCli(["mcp", "--help"]);
    expect(status).toBe(0);
    for (const flag of ["--target", "--verify", "--call", "--args", "--json", "--no-auth", "--login", "--resolve-only"]) {
      expect(stdout).toContain(flag);
    }
    expect(stdout).not.toContain("--device-login");
  });

  it.each(["--no-auth", "--resolve-only"])("rejects --login together with %s before connecting", (flag) => {
    const { status, stderr } = runCli(["mcp", "https://mcp.example.com/x", "--login", flag]);
    expect(status).toBe(64);
    expect(stderr).toContain("--login cannot be combined");
  });

  it("--resolve-only still resolves and guards the target", () => {
    // Resolution itself fetches the target (card-vs-endpoint discrimination
    // plus the SSRF guard), so failure modes are unchanged; the flag only
    // skips what comes after (the MCP probe and any OAuth flow), which is
    // structurally guaranteed by the early return and exercised end-to-end
    // by the skill tests' install flow.
    const { status, stderr } = runCli(["mcp", "http://nonexistent.invalid/mcp", "--resolve-only", "--json"]);
    expect(status).toBe(4);
    expect(stderr).toContain("could not resolve nonexistent.invalid");

    // Private targets are refused without an environment switch.
    const guarded = runCli(["mcp", "http://127.0.0.1:8977/mcp", "--resolve-only"]);
    expect(guarded.status).toBe(4);
    expect(guarded.stderr).toContain("refusing to fetch private address");
  });

  it("--allow-private-addresses opens the private-target guard like OSD_ALLOW_PRIVATE=1", () => {
    // Nothing listens on 8977: past the guard, the run fails at connect time
    // instead of with the guard refusal above -- proof the flag engaged.
    const { status, stderr } = runCli(["--allow-private-addresses", "mcp", "http://127.0.0.1:8977/mcp", "--resolve-only"]);
    expect(status).toBe(4);
    expect(stderr).not.toContain("refusing to fetch private address");
    expect(stderr).toContain("could not reach http://127.0.0.1:8977/mcp");
  });

  it("--help advertises --allow-private-addresses as the OSD_ALLOW_PRIVATE equivalent", () => {
    const { status, stdout } = runCli(["--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("--allow-private-addresses");
    expect(stdout).toContain("OSD_ALLOW_PRIVATE=1");
  });

  // Verify-before-connect gate, opt-in via
  // --verify, end-to-end through the built CLI against the fixture registry,
  // which answers the gate's exact url filter. spawnSync pipes stdio -- never
  // a TTY -- so these runs double as proof that the bypass prompt stays off.
  it("without --verify, does not gate and does not prompt", () => {
    // The unlisted target sails past the (skipped) gate and fails later, at
    // resolution -- proof the directory lookup never happened.
    const { status, stderr } = runCli(["mcp", "https://unlisted.example.com/mcp"], 20000);
    expect(status).toBe(4);
    expect(stderr).toContain("could not resolve unlisted.example.com");
    expect(stderr).not.toContain("not listed in the directory");
    expect(stderr).not.toContain("Connect to this unverified target anyway");
  });

  it("with --verify, refuses a target the directory does not list, without prompting", () => {
    const { status, stderr } = runCli(["mcp", "https://unlisted.example.com/mcp", "--target", baseUrl, "--allow-local-registry", "--verify"]);
    expect(status).toBe(5);
    expect(stderr).toContain("not listed in the directory");
    expect(stderr).not.toContain("Connect to this unverified target anyway");
  });

  it("with --verify, refuses a target that is not a URL as simply not listed", () => {
    // The gate runs before URL validation: a non-URL can never be listed.
    const { status, stderr } = runCli(["mcp", "not a url", "--target", baseUrl, "--allow-local-registry", "--verify"]);
    expect(status).toBe(5);
    expect(stderr).toContain("not listed in the directory");
  });

  it(
    "with --verify, refuses a listed target whose brand verification is unreachable, without prompting",
    () => {
      // The fixture registry lists this exact url, but its brand domain
      // cannot resolve, so the listing cannot be verified.
      const { status, stderr } = runCli(
        ["mcp", "https://nonexistent.invalid/api/mcp/server-card", "--target", baseUrl, "--allow-local-registry", "--verify"],
        20000, // DNS failure on nonexistent.invalid can be slow
      );
      expect(status).toBe(4);
      // The gate's own refusal wording, not a resolution error -- removing
      // the gate must fail this test, not just match the same exit code.
      expect(stderr).toContain("verification verdict unreachable");
      expect(stderr).toContain("could not resolve nonexistent.invalid");
      expect(stderr).not.toContain("Connect to this unverified target anyway");
    },
    30000,
  );

  it("with --verify, gates --resolve-only too: it hands the endpoint to a client that will connect", () => {
    const { status, stderr } = runCli([
      "mcp",
      "https://unlisted.example.com/mcp",
      "--target",
      baseUrl,
      "--allow-local-registry",
      "--verify",
      "--resolve-only",
      "--json",
    ]);
    expect(status).toBe(5);
    expect(stderr).toContain("not listed in the directory");
  });

  it("exits 64 when --resolve-only is combined with --call", () => {
    const { status, stderr } = runCli(["mcp", "https://mcp.example.com/x", "--resolve-only", "--call", "t"]);
    expect(status).toBe(64);
    expect(stderr).toContain("--resolve-only makes no sense together with --call");
  });

  it("exits 64 when --args is given without --call", () => {
    for (const value of ["{\"x\":1}", "{}"]) {
      // "{}" is the old default's value: presence, not content, is the error.
      const { status, stderr } = runCli(["mcp", "https://mcp.example.com/x", "--args", value]);
      expect(status, value).toBe(64);
      expect(stderr).toContain("--args only makes sense together with --call");
    }
  });

  it("exits 2 when --args is not a JSON object", () => {
    const { status, stderr } = runCli(["mcp", "https://mcp.example.com/x", "--call", "t", "--args", "nope"]);
    expect(status).toBe(2);
    expect(stderr).toContain("--args must be a JSON object");
  });

  it("exits 2 when --args is a JSON array", () => {
    const { status } = runCli(["mcp", "https://mcp.example.com/x", "--call", "t", "--args", "[1]"]);
    expect(status).toBe(2);
  });
});
