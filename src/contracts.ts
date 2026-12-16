import Ajv2020Import from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import type { ErrorObject, ValidateFunction } from "ajv";

import { SCHEMAS } from "./generated/schemas.js";

// `ajv`/`ajv-formats` ship CJS default exports that don't line up cleanly
// with `esModuleInterop` under NodeNext resolution; unwrap explicitly.
const Ajv2020 = ((Ajv2020Import as unknown as { default?: unknown }).default ?? Ajv2020Import) as any;
const addFormats = ((addFormatsImport as unknown as { default?: unknown }).default ?? addFormatsImport) as any;

export const DEFAULT_CONTRACT_VERSION = "0.3.0";

const OSD_NAMESPACE = "https://openservicedirectory.org/ns#";
const LEGACY_OSD_NAMESPACE = "https://opensupport.directory/ns#";
const MAX_NAMESPACE_NORMALIZATION_DEPTH = 512;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNamespace(value: unknown, depth: number): unknown {
  if (depth > MAX_NAMESPACE_NORMALIZATION_DEPTH) return value;
  if (Array.isArray(value)) {
    const normalized = value.map((item) => normalizeNamespace(item, depth + 1));
    return normalized.some((item, index) => item !== value[index]) ? normalized : value;
  }
  if (!isObject(value)) return value;

  let result: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(value)) {
    const aliased =
      key === "@context" && isObject(child) && child.osd === LEGACY_OSD_NAMESPACE
        ? { ...child, osd: OSD_NAMESPACE }
        : child;
    const normalized = normalizeNamespace(aliased, depth + 1);
    if (normalized !== child) {
      result ??= { ...value };
      result[key] = normalized;
    }
  }
  return result ?? value;
}

/**
 * Treat the retired OSD namespace as an alias without mutating parsed input.
 * The original response is still what callers and output formatters receive.
 * shortcut: retain this compatibility alias during migration, remove it once
 * registry results and brand manifests have all moved to OSD_NAMESPACE.
 */
export function normalizeLegacyOsdNamespace(value: unknown): unknown {
  return normalizeNamespace(value, 0);
}

const REQUIRED_OPERATION_SCHEMAS = ["registry-search-response", "error-response"];

/** The catalog schema changes from ARD v0.9's AI Catalog to the OSD ARD v0.91 profile. */
const CATALOG_SCHEMA_BY_CONTRACT_VERSION: Record<string, string> = {
  "0.1.0": "ard-ai-catalog",
  "0.3.0": "osd-ard-manifest",
};

/** Schemas that operation and catalog schemas transitively depend on via `$ref`, by release. */
const DEPENDENCY_SCHEMAS_BY_CONTRACT_VERSION: Record<string, string[]> = {
  "0.1.0": ["osd-catalog-entry", "ard-ai-catalog", "osd-metadata"],
  "0.3.0": ["osd-catalog-entry", "ard-entry"],
};

/**
 * Whether this CLI carries the named schema for the given contract version.
 *
 * Schemas are embedded at build time (src/generated/schemas.ts, produced by
 * scripts/gen-schemas.mjs from the repository's normative contracts/
 * directory), so this is a pure in-memory lookup: no filesystem access, no
 * install-layout edge cases, and a published package cannot lose its schemas
 * without the build itself failing. Development and tests track the live
 * contract set because the build/test/dev scripts all run the generator
 * first.
 */
export function hasLocalSchema(schemaName: string, contractVersion: string): boolean {
  return SCHEMAS[schemaName]?.[contractVersion] !== undefined;
}

/**
 * True when this build carries the operation schemas for the CLI's default
 * contract version. False means the package was built without its codegen
 * step (or the generated file was corrupted) -- callers should report THAT
 * as a broken build, not as a contract-version mismatch.
 */
export function schemasAvailable(): boolean {
  return supportsLocalContractVersion(DEFAULT_CONTRACT_VERSION);
}

/**
 * Whether this CLI can validate all operation and catalog shapes for a contract version.
 * Checks the transitive `$ref` dependencies as well as the target schemas: ajv.compile
 * throws on an unresolvable $ref, so a missing dependency means validation CANNOT run --
 * classify it as unsupported up front instead of crashing mid-validation.
 */
export function supportsLocalContractVersion(contractVersion: string): boolean {
  const catalogSchema = CATALOG_SCHEMA_BY_CONTRACT_VERSION[contractVersion];
  const dependencySchemas = DEPENDENCY_SCHEMAS_BY_CONTRACT_VERSION[contractVersion];
  if (catalogSchema === undefined || dependencySchemas === undefined) return false;

  return [...REQUIRED_OPERATION_SCHEMAS, catalogSchema, ...dependencySchemas].every((schemaName) =>
    hasLocalSchema(schemaName, contractVersion),
  );
}

function loadSchema(schemaName: string, contractVersion: string): object {
  const schema = SCHEMAS[schemaName]?.[contractVersion];
  if (schema === undefined) {
    throw new Error(`no embedded "${schemaName}" schema for contract version ${contractVersion}`);
  }
  return schema;
}

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);

const registeredDependencyVersions = new Set<string>();
const compiledValidators = new Map<string, ValidateFunction>();

function registerDependencies(contractVersion: string): void {
  if (registeredDependencyVersions.has(contractVersion)) return;
  for (const schemaName of DEPENDENCY_SCHEMAS_BY_CONTRACT_VERSION[contractVersion] ?? []) {
    if (hasLocalSchema(schemaName, contractVersion)) {
      ajv.addSchema(loadSchema(schemaName, contractVersion));
    }
  }
  registeredDependencyVersions.add(contractVersion);
}

function getValidator(schemaName: string, contractVersion: string): ValidateFunction {
  const key = `${schemaName}@${contractVersion}`;
  const cached = compiledValidators.get(key);
  if (cached) return cached;

  registerDependencies(contractVersion);
  const schema = loadSchema(schemaName, contractVersion);
  const validate = ajv.compile(schema);
  compiledValidators.set(key, validate);
  return validate;
}

export type ValidationResult =
  | { valid: true; skipped?: false }
  | { valid: false; errors: string[] }
  | { valid: true; skipped: true; reason: string };

function formatErrors(errors: ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "is invalid"}`);
}

function validateAgainst(schemaName: string, body: unknown, contractVersion: string): ValidationResult {
  if (!hasLocalSchema(schemaName, contractVersion)) {
    return {
      valid: true,
      skipped: true,
      reason: `no local "${schemaName}" schema for contract version ${contractVersion}`,
    };
  }
  const validate = getValidator(schemaName, contractVersion);
  const valid = validate(normalizeLegacyOsdNamespace(body));
  if (valid) return { valid: true };
  return { valid: false, errors: formatErrors(validate.errors) };
}

/**
 * Validates a parsed registry search response against the pinned
 * `registry-search-response` schema for the given contract version.
 *
 * Returns a `skipped` result rather than throwing when the CLI does not have
 * that contract version's schema bundled locally.
 */
export function validateSearchResponse(body: unknown, contractVersion: string): ValidationResult {
  return validateAgainst("registry-search-response", body, contractVersion);
}

/**
 * Validates a parsed error response against the pinned `error-response` schema.
 */
export function validateErrorResponse(body: unknown, contractVersion: string): ValidationResult {
  return validateAgainst("error-response", body, contractVersion);
}

/**
 * Validates a fetched brand-domain catalog against the selected ARD manifest profile.
 */
export function validateCatalog(body: unknown, contractVersion: string): ValidationResult {
  const schemaName = CATALOG_SCHEMA_BY_CONTRACT_VERSION[contractVersion];
  if (schemaName === undefined) {
    return {
      valid: true,
      skipped: true,
      reason: `no local catalog schema for contract version ${contractVersion}`,
    };
  }
  return validateAgainst(schemaName, body, contractVersion);
}

/** Validates a document against a named schema in the selected contract release. */
export function validateContractDocument(
  schemaName: string,
  body: unknown,
  contractVersion: string,
): ValidationResult {
  return validateAgainst(schemaName, body, contractVersion);
}

/** Validates the independent registry-directory format, not an OSD search release. */
export function validateDirectoryDocument(body: unknown): ValidationResult {
  return validateAgainst("osd-directories", body, "0.1.0");
}

/**
 * Validates a verify candidate against the pinned `osd-catalog-entry` schema
 * (ARD entry + required namespaced OSD brand terms).
 */
export function validateCatalogEntry(body: unknown, contractVersion: string): ValidationResult {
  return validateAgainst("osd-catalog-entry", body, contractVersion);
}
