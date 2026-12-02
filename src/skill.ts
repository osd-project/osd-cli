/**
 * The `osd skill` subcommand: installs, prints, checks, and removes the
 * agent skill bundled in this package.
 *
 * Design constraints, on purpose:
 *
 * - No harness knowledge. The CLI holds no per-client directory table
 *   (the lesson of the retired per-client adapters): the caller passes `--dir`,
 *   or the command resolves a default by *evidence* — the one well-known
 *   skills directory that already exists — and falls back to a neutral
 *   `~/.agents/skills` when none does (fresh machines, consumer personal
 *   agents whose layouts are unknowable from outside). Ambiguity is
 *   refused, never silently chosen.
 * - No network. Everything ships in the package under `skill/`,
 *   populated at build time by scripts/gen-skill.mjs.
 * - Ownership. Installed skills carry `metadata.source: npm:@osd-project/osd-cli`;
 *   uninstall removes only what this package wrote, and install refuses to
 *   clobber a foreign skill directory without `--force`.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_VERSION, packageRoot } from "./updates.js";

export const SKILL_SOURCE = "npm:@osd-project/osd-cli";

export interface Frontmatter {
  name: string;
  description: string;
  metadata: Record<string, string>;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses the subset of YAML frontmatter this package writes: top-level
 * scalar fields and a flat string `metadata` map. Returns null when the
 * block is absent or does not carry at least `name` and `description`
 * (the Agent Skills required fields).
 */
export function parseFrontmatter(markdown: string): Frontmatter | null {
  const block = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1];
  if (block === undefined) return null;
  const top: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  let inMetadata = false;
  for (const line of block.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^\s+/.test(line)) {
      const pair = line.trim().match(/^([\w-]+):\s*(.*)$/);
      if (pair === null || !inMetadata) return null;
      metadata[pair[1]] = stripQuotes(pair[2]);
      continue;
    }
    const pair = line.match(/^([\w-]+):\s*(.*)$/);
    if (pair === null) return null;
    inMetadata = pair[1] === "metadata";
    if (!inMetadata) top[pair[1]] = stripQuotes(pair[2]);
  }
  if (top.name === undefined || top.description === undefined) return null;
  return { name: top.name, description: top.description, metadata };
}

export interface BundledSkill {
  name: string;
  description: string;
  version: string;
  source: string;
}

/** The packaged skill source directory (`<package>/skill`), populated at build time. */
export function bundledSkillRoot(): string {
  return path.join(packageRoot(), "skill");
}

export function listBundledSkills(): BundledSkill[] {
  const root = bundledSkillRoot();
  if (!existsSync(root)) return [];
  const skills: BundledSkill[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, "SKILL.md");
    if (!existsSync(file)) continue;
    const frontmatter = parseFrontmatter(readFileSync(file, "utf8"));
    if (frontmatter === null) continue;
    skills.push({
      name: frontmatter.name,
      description: frontmatter.description,
      version: frontmatter.metadata.version ?? "",
      source: frontmatter.metadata.source ?? "",
    });
  }
  return skills;
}

/**
 * Well-known skills directories, consulted by *evidence only*: a candidate
 * is used only when it already exists on the machine. No guesses, no
 * writes into a directory a harness did not create. New harnesses join
 * this list only after their path is documented, and a wrong entry is
 * harmless — it never matches.
 */
const CANDIDATES: readonly { label: string; dir: (home: string) => string }[] = [
  { label: "claude", dir: (home) => path.join(home, ".claude", "skills") },
  { label: "codex", dir: (home) => path.join(home, ".codex", "skills") },
  { label: "cursor", dir: (home) => path.join(home, ".cursor", "skills") },
  { label: "opencode", dir: (home) => path.join(home, ".config", "opencode", "skills") },
  { label: "pi", dir: (home) => path.join(home, ".pi", "agent", "skills") },
];

export type DirBasis = "flag" | "env" | "detected" | "fallback";

export interface SkillsDirResolution {
  dir: string;
  basis: DirBasis;
}

export type SkillsDirOutcome =
  | { ok: true; resolution: SkillsDirResolution }
  | { ok: false; error: string; existing: { label: string; dir: string }[] };

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

/**
 * Resolution order: `--dir` flag, then `OSD_SKILL_DIR` (the env var is the
 * whole mechanism, like `OSD_REGISTRY_URL`), then the one well-known skills
 * directory that exists, then the neutral `~/.agents/skills` fallback.
 * Two or more existing well-known directories are an error — never a
 * silent choice.
 */
export function resolveSkillsDir(opts: { flag?: string; env?: NodeJS.ProcessEnv; home?: string }): SkillsDirOutcome {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  if (opts.flag !== undefined && opts.flag !== "") {
    return { ok: true, resolution: { dir: path.resolve(expandHome(opts.flag, home)), basis: "flag" } };
  }
  const fromEnv = env.OSD_SKILL_DIR;
  if (fromEnv !== undefined && fromEnv !== "") {
    return { ok: true, resolution: { dir: path.resolve(expandHome(fromEnv, home)), basis: "env" } };
  }
  const existing = CANDIDATES.map((candidate) => ({ label: candidate.label, dir: candidate.dir(home) })).filter(
    (candidate) => {
      try {
        return statSync(candidate.dir).isDirectory();
      } catch {
        return false;
      }
    },
  );
  if (existing.length === 1) {
    return { ok: true, resolution: { dir: existing[0].dir, basis: "detected" } };
  }
  if (existing.length >= 2) {
    const list = existing.map((candidate) => `    --dir ${candidate.dir}  (${candidate.label})`).join("\n");
    return {
      ok: false,
      error: `more than one skills directory exists; pass --dir (or set OSD_SKILL_DIR) to choose one:\n${list}`,
      existing,
    };
  }
  return { ok: true, resolution: { dir: path.join(home, ".agents", "skills"), basis: "fallback" } };
}

export type InstalledSkill =
  | { state: "absent" }
  | { state: "no-manifest"; dir: string }
  | { state: "unreadable"; file: string; message: string }
  | { state: "unparsable"; file: string }
  | { state: "present"; frontmatter: Frontmatter; file: string };

export function readInstalledSkill(skillsDir: string, name: string): InstalledSkill {
  const dir = path.join(skillsDir, name);
  const file = path.join(dir, "SKILL.md");
  let markdown: string;
  try {
    markdown = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // Distinguish "nothing there" from "a directory exists but has no
    // readable SKILL.md": foreign content must never be deleted or
    // reported as missing without an explicit override.
    if (code === "ENOENT" || code === "ENOTDIR") {
      return existsSync(dir) ? { state: "no-manifest", dir } : { state: "absent" };
    }
    return { state: "unreadable", file, message: error instanceof Error ? error.message : String(error) };
  }
  const frontmatter = parseFrontmatter(markdown);
  if (frontmatter === null) return { state: "unparsable", file };
  return { state: "present", frontmatter, file };
}

function bundledSingle(): { ok: true; skill: BundledSkill } | { ok: false; message: string } {
  const skills = listBundledSkills();
  if (skills.length === 0) {
    return {
      ok: false,
      message:
        "this osd package is missing its bundled skill directory (skill/); reinstall it: npm install -g @osd-project/osd-cli@latest",
    };
  }
  if (skills.length > 1) {
    return { ok: false, message: "this package bundles more than one skill, which `osd skill` does not support yet" };
  }
  return { ok: true, skill: skills[0] };
}

export type InstallOutcome =
  | { kind: "print"; markdown: string }
  | { kind: "installed"; name: string; version: string; dir: string; basis: DirBasis; replacedFrom: string | null }
  | { kind: "already-installed"; name: string; version: string; dir: string; basis: DirBasis }
  | { kind: "refused"; reason: string }
  | { kind: "ambiguous"; error: string }
  | { kind: "error"; message: string };

export function installSkill(opts: {
  flagDir?: string;
  force: boolean;
  print: boolean;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): InstallOutcome {
  const bundled = bundledSingle();
  if (!bundled.ok) return { kind: "error", message: bundled.message };
  const skill = bundled.skill;

  if (opts.print) {
    return { kind: "print", markdown: readFileSync(path.join(bundledSkillRoot(), skill.name, "SKILL.md"), "utf8") };
  }

  const resolved = resolveSkillsDir({ flag: opts.flagDir, env: opts.env, home: opts.home });
  if (!resolved.ok) return { kind: "ambiguous", error: resolved.error };
  const skillsDir = resolved.resolution.dir;
  const target = path.join(skillsDir, skill.name);

  const installed = readInstalledSkill(skillsDir, skill.name);
  if (installed.state === "no-manifest") {
    if (!opts.force) {
      return {
        kind: "refused",
        reason: `${installed.dir} exists but has no SKILL.md, so it was not installed by this package; pass --force to replace it`,
      };
    }
  } else if (installed.state === "unreadable") {
    if (!opts.force) {
      return {
        kind: "refused",
        reason: `${installed.file} exists but could not be read (${installed.message}); pass --force to replace it`,
      };
    }
  } else if (installed.state === "unparsable") {
    if (!opts.force) {
      return {
        kind: "refused",
        reason: `${installed.file} exists but has no parsable frontmatter, so it was not installed by this package; pass --force to replace it`,
      };
    }
  } else if (installed.state === "present") {
    const source = installed.frontmatter.metadata.source ?? "";
    if (source !== SKILL_SOURCE) {
      if (!opts.force) {
        return {
          kind: "refused",
          reason: `${installed.file} was not installed by this package (metadata.source: ${source || "absent"}); pass --force to replace it`,
        };
      }
    } else if ((installed.frontmatter.metadata.version ?? "") === skill.version) {
      return { kind: "already-installed", name: skill.name, version: skill.version, dir: target, basis: resolved.resolution.basis };
    }
  }

  const replacedFrom = installed.state === "present" ? installed.frontmatter.metadata.version ?? null : null;
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(path.join(bundledSkillRoot(), skill.name), target, { recursive: true });
  return { kind: "installed", name: skill.name, version: skill.version, dir: target, basis: resolved.resolution.basis, replacedFrom };
}

export type UninstallOutcome =
  | { kind: "removed"; name: string; dir: string }
  | { kind: "not-installed"; name: string; dir: string }
  | { kind: "refused"; reason: string }
  | { kind: "ambiguous"; error: string }
  | { kind: "error"; message: string };

export function uninstallSkill(opts: { flagDir?: string; env?: NodeJS.ProcessEnv; home?: string }): UninstallOutcome {
  const bundled = bundledSingle();
  const name = bundled.ok ? bundled.skill.name : "osd";
  const resolved = resolveSkillsDir({ flag: opts.flagDir, env: opts.env, home: opts.home });
  if (!resolved.ok) return { kind: "ambiguous", error: resolved.error };
  const skillsDir = resolved.resolution.dir;
  const target = path.join(skillsDir, name);

  const installed = readInstalledSkill(skillsDir, name);
  if (installed.state === "absent") return { kind: "not-installed", name, dir: target };
  if (installed.state === "no-manifest") {
    return {
      kind: "refused",
      reason: `${installed.dir} exists but has no SKILL.md, so it was not installed by this package; remove it by hand if you are sure`,
    };
  }
  if (installed.state === "unreadable") {
    return {
      kind: "refused",
      reason: `${installed.file} exists but could not be read (${installed.message}); remove it by hand if you are sure`,
    };
  }
  if (installed.state === "unparsable") {
    return {
      kind: "refused",
      reason: `${installed.file} exists but has no parsable frontmatter, so it was not installed by this package; remove it by hand if you are sure`,
    };
  }
  const source = installed.frontmatter.metadata.source ?? "";
  if (source !== SKILL_SOURCE) {
    return {
      kind: "refused",
      reason: `${installed.file} was not installed by this package (metadata.source: ${source || "absent"}); refusing to remove it`,
    };
  }
  rmSync(target, { recursive: true, force: true });
  return { kind: "removed", name, dir: target };
}

export type StatusOutcome =
  | { kind: "current"; name: string; version: string; dir: string }
  | { kind: "stale"; name: string; installedVersion: string; cliVersion: string; dir: string }
  | { kind: "missing"; name: string; dir: string }
  | { kind: "foreign"; dir: string; reason: string }
  | { kind: "ambiguous"; error: string }
  | { kind: "error"; message: string };

export function skillStatus(opts: { flagDir?: string; env?: NodeJS.ProcessEnv; home?: string }): StatusOutcome {
  const bundled = bundledSingle();
  if (!bundled.ok) return { kind: "error", message: bundled.message };
  const skill = bundled.skill;

  const resolved = resolveSkillsDir({ flag: opts.flagDir, env: opts.env, home: opts.home });
  if (!resolved.ok) return { kind: "ambiguous", error: resolved.error };
  const skillsDir = resolved.resolution.dir;
  const target = path.join(skillsDir, skill.name);

  const installed = readInstalledSkill(skillsDir, skill.name);
  if (installed.state === "absent") return { kind: "missing", name: skill.name, dir: target };
  if (installed.state === "no-manifest") {
    return { kind: "foreign", dir: target, reason: `${installed.dir} exists but has no SKILL.md` };
  }
  if (installed.state === "unreadable") {
    return { kind: "foreign", dir: target, reason: `${installed.file} exists but could not be read (${installed.message})` };
  }
  if (installed.state === "unparsable") {
    return { kind: "foreign", dir: target, reason: `${installed.file} exists but has no parsable frontmatter` };
  }
  const source = installed.frontmatter.metadata.source ?? "";
  if (source !== SKILL_SOURCE) {
    return {
      kind: "foreign",
      dir: target,
      reason: `${installed.file} was not installed by this package (metadata.source: ${source || "absent"})`,
    };
  }
  const installedVersion = installed.frontmatter.metadata.version ?? "";
  if (installedVersion === CLI_VERSION) {
    return { kind: "current", name: skill.name, version: installedVersion, dir: target };
  }
  return { kind: "stale", name: skill.name, installedVersion, cliVersion: CLI_VERSION, dir: target };
}
