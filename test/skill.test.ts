import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { parse as parseYaml } from "yaml";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliEntry = path.resolve(here, "..", "dist", "index.js");
const pkgDir = path.resolve(here, "..");
const pkgVersion = (JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")) as { version: string }).version;

function runCli(args: string[], env: Record<string, string> = {}): { status: number | null; stderr: string; stdout: string } {
  const base = { ...process.env } as Record<string, string>;
  delete base.OSD_REGISTRY_URL;
  delete base.OSD_SKILL_DIR;
  const result = spawnSync(process.execPath, [cliEntry, ...args], {
    encoding: "utf8",
    env: { ...base, ...env },
    timeout: 20000,
  });
  return { status: result.status, stderr: result.stderr, stdout: result.stdout };
}

const bundledSkill = path.join(pkgDir, "skill", "osd", "SKILL.md");
const foreignSkill = `---
name: osd
description: A different osd skill, not from this package.
metadata:
  version: "0.0.1"
  source: npm:someone-else
---

# Not ours
`;

describe("osd skill", () => {
  it("lists the bundled skill with the stamped version and ownership marker", () => {
    const { status, stdout } = runCli(["skill", "list", "--json"]);
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout) as { skills: { name: string; version: string; source: string; description: string }[] };
    expect(parsed.skills).toHaveLength(1);
    const skill = parsed.skills[0];
    expect(skill.name).toBe("osd");
    expect(skill.version).toBe(pkgVersion);
    expect(skill.source).toBe("npm:@osd-project/osd-cli");
    expect(skill.description.length).toBeGreaterThan(0);
  });

  it("skill install --print writes the bundled SKILL.md to stdout and touches nothing", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "osd-skill-print-"));
    const before = JSON.stringify(readFileSync(bundledSkill, "utf8"));
    const { status, stdout } = runCli(["skill", "install", "--print"], { HOME: cwd });
    expect(status).toBe(0);
    expect(JSON.stringify(stdout)).toBe(before);
    expect(stdout).toContain(`version: "${pkgVersion}"`);
    expect(stdout).toContain(`npx -y @osd-project/osd-cli@${pkgVersion}`);
    expect(existsSync(path.join(cwd, ".agents"))).toBe(false);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("installs into an explicit --dir, idempotently, with references", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "osd-skill-dir-"));
    const first = runCli(["skill", "install", "--dir", dir]);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(path.join(dir, "osd", "SKILL.md"));
    expect(first.stdout).toContain(pkgVersion);
    expect(existsSync(path.join(dir, "osd", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(dir, "osd", "references", "connect-mcp.md"))).toBe(true);

    const second = runCli(["skill", "install", "--dir", dir]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("already installed");

    // status agrees while versions match
    expect(runCli(["skill", "status", "--dir", dir]).status).toBe(0);

    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses to clobber a foreign skill directory, replaces it with --force", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "osd-skill-foreign-"));
    mkdirSync(path.join(dir, "osd"), { recursive: true });
    const foreignFile = path.join(dir, "osd", "SKILL.md");
    writeFileSync(foreignFile, foreignSkill);

    const refused = runCli(["skill", "install", "--dir", dir]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("not installed by this package");
    expect(readFileSync(foreignFile, "utf8")).toBe(foreignSkill);

    const forced = runCli(["skill", "install", "--dir", dir, "--force"]);
    expect(forced.status).toBe(0);
    expect(readFileSync(foreignFile, "utf8")).not.toBe(foreignSkill);
    expect(readFileSync(foreignFile, "utf8")).toContain(`version: "${pkgVersion}"`);

    rmSync(dir, { recursive: true, force: true });
  });

  it("stamps the version into every bundled text file, including references", () => {
    // The version pin is the whole version story: no file the package ships
    // may carry an unresolved {{version}} token.
    const skillRoot = path.join(pkgDir, "skill", "osd");
    const stack = [skillRoot];
    const files: string[] = [];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(p);
        else files.push(p);
      }
    }
    expect(files.length).toBeGreaterThan(1);
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content, path.relative(skillRoot, file)).not.toMatch(/\{\{[^}]*\}\}/);
    }
    expect(readFileSync(path.join(skillRoot, "references", "connect-mcp.md"), "utf8")).toContain(
      `@osd-project/osd-cli@${pkgVersion}`,
    );
  });

  it("refuses to replace an existing directory that has no SKILL.md, unless --force", () => {
    // Regression: a directory without SKILL.md carries no ownership marker,
    // so it must be treated as foreign content, never as absent.
    const dir = mkdtempSync(path.join(tmpdir(), "osd-skill-nomanifest-"));
    mkdirSync(path.join(dir, "osd"), { recursive: true });
    const userFile = path.join(dir, "osd", "notes.md");
    writeFileSync(userFile, "user content");

    const refused = runCli(["skill", "install", "--dir", dir]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("not installed by this package");
    expect(readFileSync(userFile, "utf8")).toBe("user content");

    const forced = runCli(["skill", "install", "--dir", dir, "--force"]);
    expect(forced.status).toBe(0);
    expect(existsSync(path.join(dir, "osd", "SKILL.md"))).toBe(true);

    rmSync(dir, { recursive: true, force: true });
  });

  it("skill status exits 1 for a stale installed version, 0 after refresh", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "osd-skill-stale-"));
    mkdirSync(path.join(dir, "osd"), { recursive: true });
    const file = path.join(dir, "osd", "SKILL.md");
    writeFileSync(file, `---\nname: osd\ndescription: old copy.\nmetadata:\n  version: "0.0.1"\n  source: npm:@osd-project/osd-cli\n---\n\nold\n`);

    const stale = runCli(["skill", "status", "--dir", dir]);
    expect(stale.status).toBe(1);
    expect(stale.stdout).toContain("0.0.1");

    expect(runCli(["skill", "install", "--dir", dir]).status).toBe(0);
    expect(runCli(["skill", "status", "--dir", dir]).status).toBe(0);

    rmSync(dir, { recursive: true, force: true });
  });

  it("skill uninstall removes only its own skill directory", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "osd-skill-uninstall-"));
    expect(runCli(["skill", "install", "--dir", dir]).status).toBe(0);
    expect(runCli(["skill", "uninstall", "--dir", dir]).status).toBe(0);
    expect(existsSync(path.join(dir, "osd"))).toBe(false);

    // not installed: idempotent success
    expect(runCli(["skill", "uninstall", "--dir", dir]).status).toBe(0);

    // foreign directory: refused, untouched
    mkdirSync(path.join(dir, "osd"), { recursive: true });
    const foreignFile = path.join(dir, "osd", "SKILL.md");
    writeFileSync(foreignFile, foreignSkill);
    const refused = runCli(["skill", "uninstall", "--dir", dir]);
    expect(refused.status).toBe(1);
    expect(readFileSync(foreignFile, "utf8")).toBe(foreignSkill);

    rmSync(dir, { recursive: true, force: true });
  });
});

describe("osd skill default directory resolution", () => {
  it("installs into the single detected well-known skills directory", () => {
    const home = mkdtempSync(path.join(tmpdir(), "osd-skill-home-"));
    const claude = path.join(home, ".claude", "skills");
    mkdirSync(claude, { recursive: true });
    const result = runCli(["skill", "install"], { HOME: home });
    expect(result.status).toBe(0);
    expect(existsSync(path.join(claude, "osd", "SKILL.md"))).toBe(true);
    rmSync(home, { recursive: true, force: true });
  });

  it("falls back to ~/.agents/skills on a machine with no known skills directory", () => {
    const home = mkdtempSync(path.join(tmpdir(), "osd-skill-fresh-"));
    const result = runCli(["skill", "install"], { HOME: home });
    expect(result.status).toBe(0);
    expect(existsSync(path.join(home, ".agents", "skills", "osd", "SKILL.md"))).toBe(true);
    expect(result.stdout).toContain(path.join(home, ".agents", "skills"));
    rmSync(home, { recursive: true, force: true });
  });

  it("refuses to silently choose between multiple detected skills directories", () => {
    const home = mkdtempSync(path.join(tmpdir(), "osd-skill-ambig-"));
    mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    mkdirSync(path.join(home, ".pi", "agent", "skills"), { recursive: true });
    const result = runCli(["skill", "install"], { HOME: home });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("more than one skills directory exists");
    expect(result.stderr).toContain("--dir");
    expect(existsSync(path.join(home, ".agents"))).toBe(false);
    expect(existsSync(path.join(home, ".claude", "skills", "osd"))).toBe(false);
    rmSync(home, { recursive: true, force: true });
  });

  it("honors OSD_SKILL_DIR ahead of detection", () => {
    const home = mkdtempSync(path.join(tmpdir(), "osd-skill-env-"));
    mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    const chosen = mkdtempSync(path.join(tmpdir(), "osd-skill-envdir-"));
    const result = runCli(["skill", "install"], { HOME: home, OSD_SKILL_DIR: chosen });
    expect(result.status).toBe(0);
    expect(existsSync(path.join(chosen, "osd", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(home, ".claude", "skills", "osd"))).toBe(false);
    rmSync(home, { recursive: true, force: true });
    rmSync(chosen, { recursive: true, force: true });
  });
});

describe("osd --help-json", () => {
  const ajv = new Ajv({ strict: false });
  const schema = JSON.parse(readFileSync(path.join(here, "fixtures", "help-json.schema.json"), "utf8"));

  it("emits the full command surface, valid against the committed schema", () => {
    const { status, stdout } = runCli(["--help-json"]);
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(ajv.validate(schema, parsed)).toBe(true);
    expect(parsed.version).toBe(pkgVersion);
    const names = (parsed.commands as { name: string }[]).map((command) => command.name);
    for (const expected of ["search", "verify", "mcp", "update", "skill"]) {
      expect(names).toContain(expected);
    }
    expect(names).not.toContain("logout");
    const mcp = (parsed.commands as { name: string; subcommands?: { name: string }[] }[]).find(
      (command) => command.name === "mcp",
    );
    expect(mcp?.subcommands?.map((command) => command.name)).toContain("logout");
    expect(names).not.toContain("__refresh-update-cache");
    const globalFlags = (parsed.options as { flags: string }[]).map((option) => option.flags);
    expect(globalFlags).toContain("--allow-private-addresses");
  });

  it("only fires as the sole top-level argument", () => {
    // A `--help-json` that belongs to a subcommand, or sits next to other
    // arguments, must not hijack the run with a help dump.
    const { status, stdout } = runCli(["--help-json", "extra"]);
    expect(status).not.toBe(0);
    expect(stdout).not.toContain('"commands"');
  });

  it("omits environment-derived option defaults", () => {
    // The surface must be machine-independent: a registry URL from
    // OSD_REGISTRY_URL must not leak into it.
    const { status, stdout } = runCli(["--help-json"], { OSD_REGISTRY_URL: "https://internal-registry.example.com" });
    expect(status).toBe(0);
    expect(stdout).not.toContain("internal-registry.example.com");
    expect(stdout).not.toContain('"default":');
  });

  it("includes the skill subcommands with their options", () => {
    const { status, stdout } = runCli(["--help-json"]);
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout);
    const skill = (parsed.commands as { name: string; subcommands?: { name: string; options: { flags: string }[] }[] }[]).find(
      (command) => command.name === "skill",
    );
    expect(skill).toBeDefined();
    const install = skill?.subcommands?.find((sub) => sub.name === "install");
    expect(install).toBeDefined();
    expect(install?.options.map((option) => option.flags)).toContain("--dir <path>");
    expect(install?.options.map((option) => option.flags)).toContain("--print");
  });
});

describe("bundled skill: support links found in emails", () => {
  const skill = readFileSync(bundledSkill, "utf8");
  const frontmatterBlock = skill.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1];

  it("has valid YAML frontmatter, selects the skill for emailed links, and stays within the 1024-character description limit", () => {
    expect(frontmatterBlock).toBeDefined();
    const frontmatter = parseYaml(frontmatterBlock as string) as {
      name: string;
      description: string;
      compatibility: string;
      license: string;
      metadata: { version: string; source: string };
    };
    expect(frontmatter.name).toBe("osd");
    expect(frontmatter.metadata.version).toBe(pkgVersion);
    expect(frontmatter.metadata.source).toBe("npm:@osd-project/osd-cli");

    // The description decides whether the skill is opened at all, so the
    // trigger must live there rather than only in the body.
    expect(frontmatter.description).toMatch(/email or message/);
    expect(frontmatter.description).toMatch(/before following the link or sharing customer or order details/);
    expect(frontmatter.description.length).toBeLessThanOrEqual(1024);
  });

  it("tells the assistant what to do for a matching link, differing or non-URL contact address, and unidentified brand", () => {
    const body = skill.replace(/\s+/g, " ");
    expect(body).toContain("If the emailed destination is a link that matches the verified listing's `url`, use that channel.");
    expect(body).toContain("cannot be compared against `url`");
    expect(body).toContain("treat it as unverified: send nothing to the emailed destination and use the verified channel instead");
    expect(body).toContain("ask the user for a trusted contact and do not disclose customer or order details");
  });
});
