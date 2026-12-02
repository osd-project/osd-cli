#!/usr/bin/env node
/**
 * Generates src/generated/schemas.ts from the vendored contracts/schemas/
 * directory (see contracts/VENDORED.md).
 *
 * The CLI carries its contract set inside the compiled output (compile-time
 * embedding) instead of reading schema files from disk at runtime: no path
 * resolution, no install-layout edge cases, and a published package that
 * cannot lose its schemas without the build itself failing.
 *
 * Development and tests still track the live contract set because the
 * build/test/dev scripts all run this generator first.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const schemasRoot = path.resolve(pkgDir, "contracts", "schemas");
const outDir = path.join(pkgDir, "src", "generated");
const outFile = path.join(outDir, "schemas.ts");

/** @type {Record<string, Record<string, unknown>>} */
const embedded = {};

const schemaDirs = readdirSync(schemasRoot, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

for (const name of schemaDirs) {
  const dir = path.join(schemasRoot, name);
  const versions = readdirSync(dir)
    .filter((f) => f.endsWith(".schema.json"))
    .sort();
  for (const file of versions) {
    const version = file.replace(/\.schema\.json$/, "");
    (embedded[name] ??= {})[version] = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
  }
}

const header = `// GENERATED FILE -- do not edit.
// Built by scripts/gen-schemas.mjs from the vendored contracts/schemas/ (see contracts/VENDORED.md).
// Regenerate with: pnpm --filter @osd-project/osd-cli gen-schemas

/** Every contract schema, embedded at build time: schema name -> contract version -> schema. */
export const SCHEMAS: Record<string, Record<string, object>> = `;

mkdirSync(outDir, { recursive: true });
writeFileSync(outFile, header + JSON.stringify(embedded, null, 2) + ";\n");

const count = Object.values(embedded).reduce((n, v) => n + Object.keys(v).length, 0);
console.log(`generated ${path.relative(pkgDir, outFile)} (${count} schemas across ${schemaDirs.length} names)`);
