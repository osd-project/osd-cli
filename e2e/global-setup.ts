import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** CLI entry under test: a .js file (run with this Node) or an executable. */
    osdEntry: string;
  }
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Tests what ships: `npm pack` the CLI (prepack builds it), install the
 * tarball into a scratch prefix, and run THAT binary. A packaging slip (a
 * file missing from `files`, a dependency in the wrong section) or a bug that
 * only appears in the built output fails here, not in production.
 *
 * E2E_CLI skips the pack/install and points at an existing entry instead:
 *   E2E_CLI=dist/index.js  (fast inner loop after `pnpm build`)
 *   E2E_CLI=osd            (a globally installed release)
 */
export default function setup(project: TestProject): () => void {
  const override = process.env.E2E_CLI;
  if (override) {
    const entry = override.endsWith(".js") ? path.resolve(repoRoot, override) : override;
    if (override.endsWith(".js") && !existsSync(entry)) throw new Error(`E2E_CLI=${override}: ${entry} does not exist`);
    project.provide("osdEntry", entry);
    return () => undefined;
  }

  const scratch = mkdtempSync(path.join(tmpdir(), "osd-e2e-install-"));
  const quiet: ExecFileSyncOptions = { cwd: repoRoot, stdio: ["ignore", "pipe", "inherit"] };
  execFileSync("npm", ["pack", "--silent", "--pack-destination", scratch], quiet);
  const tarball = readdirSync(scratch).find((name) => name.endsWith(".tgz"));
  if (tarball === undefined) throw new Error("npm pack produced no tarball");
  execFileSync(
    "npm",
    ["install", "--prefix", scratch, "--no-save", "--no-audit", "--no-fund", "--loglevel=error", path.join(scratch, tarball)],
    quiet,
  );
  project.provide("osdEntry", path.join(scratch, "node_modules", "@osd-project", "osd-cli", "dist", "index.js"));
  return () => rmSync(scratch, { recursive: true, force: true });
}
