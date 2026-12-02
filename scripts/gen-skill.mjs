#!/usr/bin/env node
/**
 * Generates the packaged `skill/` directory from `skill-src/osd/`,
 * stamping the package version into every text file in the tree
 * (`SKILL.md`, `references/*.md`, …) so no shipped file carries an
 * unresolved `{{version}}` pin.
 *
 * Like scripts/gen-schemas.mjs, the generated output is build-time only and
 * gitignored: `pnpm build`, `pnpm dev`, and `prepack` all run this first, so
 * a published package cannot lose its skill or carry an unstamped version
 * without the build itself failing.
 *
 * Conformance gate: the source must already satisfy the Agent Skills format
 * (agentskills.io) — the name matches the directory, the description is
 * within bounds, and the stamps travel in the `metadata` map — so the
 * packaged skill is valid for any consumer that implements the format,
 * including the MCP Skills extension's verbatim-frontmatter rule.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const sourceDir = path.resolve(pkgDir, "skill-src", "osd");
const destRoot = path.join(pkgDir, "skill");
const destDir = path.join(destRoot, "osd");

const VERSION_TOKEN = "{{version}}";
const SKILL_SOURCE = "npm:@osd-project/osd-cli";
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function fail(message) {
  console.error(`gen-skill: ${message}`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
const version = pkg.version;
if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) {
  fail("package.json has no usable semver version");
}

const skillPath = path.join(sourceDir, "SKILL.md");
if (!existsSync(skillPath)) {
  fail(`missing ${path.relative(pkgDir, skillPath)} — the skill source of truth lives in skill-src/osd/`);
}

const raw = readFileSync(skillPath, "utf8");
const block = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1];
if (block === undefined) fail("SKILL.md has no YAML frontmatter block");

const name = block.match(/^name:[ \t]*(.+)$/m)?.[1]?.trim();
if (name === undefined || name === "") fail("frontmatter has no `name`");
if (name !== "osd") fail(`frontmatter name "${name}" must be "osd" (the skill directory name, per the Agent Skills format)`);
if (!NAME_RE.test(name) || name.length > 64) fail(`name "${name}" violates the Agent Skills naming rules (lowercase, digits, hyphens; max 64)`);

const description = block.match(/^description:[ \t]*(.+)$/m)?.[1]?.trim();
if (description === undefined || description === "") fail("frontmatter has no `description`");
if (description.length > 1024) fail(`description is ${description.length} chars; the Agent Skills limit is 1024`);

const compatibility = block.match(/^compatibility:[ \t]*(.+)$/m)?.[1]?.trim();
if (compatibility === undefined || compatibility === "") fail("frontmatter has no `compatibility` (environment requirements)");
if (compatibility.length > 500) fail(`compatibility is ${compatibility.length} chars; the limit is 500`);

if (!/^metadata:[ \t]*$/m.test(block)) fail("frontmatter has no `metadata` map (Agent Skills extension point for non-spec fields)");

if (!/^  version:[ \t]*"?\{\{version\}\}"?[ \t]*$/m.test(block)) {
  fail('frontmatter metadata is missing `version: "{{version}}"` (stamped by this script, never hand-edited)');
}
if (!new RegExp(`^  source:[ \\t]*${SKILL_SOURCE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$`, "m").test(block)) {
  fail(`frontmatter metadata is missing \`source: ${SKILL_SOURCE}\` (the ownership marker for skill uninstall)`);
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else yield p;
  }
}
const isText = (buf) => !buf.includes(0);

// Regenerate dest from scratch so deleted source files never linger. Stamp
// the version token into every text file — SKILL.md and references/*.md
// alike; binary files copy verbatim.
rmSync(destRoot, { recursive: true, force: true });
mkdirSync(destDir, { recursive: true });
for (const src of walk(sourceDir)) {
  const rel = path.relative(sourceDir, src);
  const dest = path.join(destDir, rel);
  mkdirSync(path.dirname(dest), { recursive: true });
  const buf = readFileSync(src);
  writeFileSync(dest, isText(buf) ? buf.toString("utf8").split(VERSION_TOKEN).join(version) : buf);
}

// Guard the whole generated tree: no unresolved placeholder may ship.
for (const file of walk(destDir)) {
  const buf = readFileSync(file);
  if (isText(buf) && /\{\{[^}]*\}\}/.test(buf.toString("utf8"))) {
    fail(`an unresolved {{...}} placeholder remains in ${path.relative(destDir, file)}`);
  }
}

const stamped = readFileSync(path.join(destDir, "SKILL.md"), "utf8");
if (!new RegExp(`^  version: "${version}"$`, "m").test(stamped)) {
  fail('stamped metadata.version does not equal the package version');
}

const entries = readdirSync(destDir);
console.log(`generated skill/osd (version ${version}, ${entries.length} entries) from skill-src/osd`);
