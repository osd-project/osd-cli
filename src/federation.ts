import { createHash } from "node:crypto";
import type { SearchResultItem, VerificationAnnotation } from "./format.js";
import type { DirectoryDocument, DirectoryRecord } from "./registries.js";

export interface RegistryObservation {
  registry: string;
  score: number;
  source: string;
}

export interface FederationCandidate {
  candidateId: string;
  entry: Record<string, unknown>;
  sourceRegistries: string[];
  /** Search annotations retained per registry; not part of entry identity. */
  observations: RegistryObservation[];
  score?: number;
  source?: string;
  verification?: VerificationAnnotation;
}

export interface FederationConflict {
  identifier: string;
  candidateIds: string[];
}

export interface FederationCoverage {
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  complete: boolean;
}

export interface FederationResponse {
  format: "osd-cli-federation";
  formatVersion: "0.1.0";
  contractVersion: string;
  directory: { url: string; schemaVersion: string; updatedAt: string };
  registries: DirectoryRecord[];
  coverage: FederationCoverage;
  warnings: string[];
  conflicts: FederationConflict[];
  results: FederationCandidate[];
  updates: FederationCandidate[];
  pageToken?: string;
}

export interface FederationStreamItem {
  registry: string;
  item: SearchResultItem;
}

/** Stable JSON for identity, fingerprints, and directory revisions. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

export function directoryHash(document: DirectoryDocument): string {
  return createHash("sha256").update(canonicalJson(document)).digest("hex");
}

function entryWithoutAnnotations(item: SearchResultItem): Record<string, unknown> {
  const { score: _score, source: _source, verification: _verification, ...entry } = item;
  return entry;
}

function candidateKey(item: SearchResultItem): string {
  return canonicalJson(entryWithoutAnnotations(item));
}

function candidateId(key: string): string {
  return `cand_${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface FederationState {
  version: 1;
  createdAt: number;
  fingerprint: string;
  directoryHash: string;
  contractVersion: string;
  pageSize: number;
  directory: DirectoryDocument;
  directoryUrl: string;
  registries: DirectoryRecord[];
  coverage: FederationCoverage;
  warnings: string[];
  stream: FederationStreamItem[];
  offset: number;
  candidates: FederationCandidate[];
  emitted: string[];
  conflicts: FederationConflict[];
}

export function queryFingerprint(options: {
  text: string;
  filters?: string[];
  contractVersion: string;
  pageSize: number;
}): string {
  return createHash("sha256").update(canonicalJson({
    text: options.text,
    filters: options.filters ?? [],
    contractVersion: options.contractVersion,
    pageSize: options.pageSize,
  })).digest("hex");
}

export function makeFederationState(options: {
  directory: DirectoryDocument;
  directoryUrl: string;
  registries: DirectoryRecord[];
  stream: FederationStreamItem[];
  coverage: FederationCoverage;
  warnings: string[];
  contractVersion: string;
  pageSize: number;
  fingerprint: string;
}): FederationState {
  return {
    version: 1,
    createdAt: Date.now(),
    fingerprint: options.fingerprint,
    directoryHash: directoryHash(options.directory),
    contractVersion: options.contractVersion,
    pageSize: options.pageSize,
    directory: options.directory,
    directoryUrl: options.directoryUrl,
    registries: options.registries,
    coverage: options.coverage,
    warnings: options.warnings,
    stream: options.stream,
    offset: 0,
    candidates: [],
    emitted: [],
    conflicts: [],
  };
}

function conflictFor(state: FederationState, candidate: FederationCandidate): void {
  const identifier = candidate.entry.identifier;
  if (typeof identifier !== "string") return;
  const related = state.candidates.filter((other) =>
    other.entry.identifier === identifier && other.candidateId !== candidate.candidateId,
  );
  if (related.length === 0) return;
  const ids = [...new Set([...related.map((other) => other.candidateId), candidate.candidateId])];
  const existing = state.conflicts.find((conflict) => conflict.identifier === identifier);
  if (existing) existing.candidateIds = [...new Set([...existing.candidateIds, ...ids])];
  else state.conflicts.push({ identifier, candidateIds: ids });
}

/**
 * Consume the round-robin stream until pageSize new candidates are found.
 * Candidates emitted on earlier pages are returned as updates instead.
 */
export function nextFederationPage(state: FederationState): {
  results: FederationCandidate[];
  updates: FederationCandidate[];
  hasMore: boolean;
} {
  const results: FederationCandidate[] = [];
  const updates = new Map<string, FederationCandidate>();
  const emitted = new Set(state.emitted);
  const current = new Set<string>();

  while (state.offset < state.stream.length && results.length < state.pageSize) {
    const { registry, item } = state.stream[state.offset++];
    const key = candidateKey(item);
    const id = candidateId(key);
    let candidate = state.candidates.find((entry) => entry.candidateId === id);
    const isNew = candidate === undefined;
    if (!candidate) {
      const entry = entryWithoutAnnotations(item);
      candidate = {
        candidateId: id,
        entry,
        sourceRegistries: [],
        observations: [],
      };
      state.candidates.push(candidate);
    }
    if (!candidate.sourceRegistries.includes(registry)) candidate.sourceRegistries.push(registry);
    if (!candidate.observations.some((observation) => observation.registry === registry)) {
      candidate.observations.push({ registry, score: item.score, source: item.source });
    }
    candidate.score ??= item.score;
    candidate.source ??= item.source;
    conflictFor(state, candidate);

    if (isNew) {
      const conflictsWithEarlier = state.candidates.some((other) =>
        other.candidateId !== id && emitted.has(other.candidateId) &&
        other.entry.identifier === candidate!.entry.identifier,
      );
      if (conflictsWithEarlier || emitted.has(id)) updates.set(id, clone(candidate));
      else {
        results.push(clone(candidate));
        current.add(id);
      }
    } else if ((emitted.has(id) || updates.has(id)) && !current.has(id)) {
      // A conflict variant can enter updates earlier on this same page. Refresh
      // that clone when another registry adds provenance before returning it.
      updates.set(id, clone(candidate));
    } else if (current.has(id)) {
      const index = results.findIndex((entry) => entry.candidateId === id);
      if (index >= 0) results[index] = clone(candidate);
    }
  }

  for (const candidate of [...results, ...updates.values()]) {
    if (!emitted.has(candidate.candidateId)) state.emitted.push(candidate.candidateId);
  }
  return { results, updates: [...updates.values()], hasMore: state.offset < state.stream.length };
}

export function federationResponse(
  state: FederationState,
  page: { results: FederationCandidate[]; updates: FederationCandidate[] },
  pageToken?: string,
): FederationResponse {
  return {
    format: "osd-cli-federation",
    formatVersion: "0.1.0",
    contractVersion: state.contractVersion,
    directory: {
      url: state.directoryUrl,
      schemaVersion: state.directory.schemaVersion,
      updatedAt: state.directory.updatedAt,
    },
    registries: state.registries,
    coverage: state.coverage,
    warnings: state.warnings,
    conflicts: state.conflicts,
    results: page.results,
    updates: page.updates,
    ...(pageToken ? { pageToken } : {}),
  };
}
