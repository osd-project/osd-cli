import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FederationState } from "./federation.js";

export const DIRECTORY_SESSION_TTL_MS = 60 * 60 * 1000;

export class DirectorySessionError extends Error {
  constructor(message: string, readonly exitCode: 1 | 64) {
    super(message);
    this.name = "DirectorySessionError";
  }
}

function sessionDirectory(): string {
  return process.env.OSD_DIRECTORY_SESSION_DIR ?? path.join(os.homedir(), ".osd", "directory-sessions");
}

function tokenPath(token: string): string {
  if (!/^osdf1\.[A-Za-z0-9_-]{20,200}$/.test(token)) {
    throw new DirectorySessionError("pagination token is invalid; start a fresh directory search", 64);
  }
  const digest = createHash("sha256").update(token).digest("hex");
  return path.join(sessionDirectory(), `${digest}.json`);
}

export function newDirectoryPageToken(): string {
  return `osdf1.${randomBytes(24).toString("base64url")}`;
}

export async function saveDirectorySession(token: string, state: FederationState): Promise<void> {
  const filename = tokenPath(token);
  try {
    await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    const temporary = `${filename}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await rename(temporary, filename);
  } catch (cause) {
    throw new DirectorySessionError(`could not persist directory pagination session: ${cause instanceof Error ? cause.message : String(cause)}`, 1);
  }
}

export async function loadDirectorySession(
  token: string,
  expected: { fingerprint: string; directoryHash: string },
): Promise<FederationState> {
  const filename = tokenPath(token);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filename, "utf8"));
  } catch (cause) {
    throw new DirectorySessionError(`pagination token is expired or unusable; start a fresh directory search (${cause instanceof Error ? cause.message : String(cause)})`, 64);
  }
  const state = parsed as Partial<FederationState>;
  if (
    state.version !== 1 || typeof state.createdAt !== "number" ||
    Date.now() - state.createdAt > DIRECTORY_SESSION_TTL_MS || state.createdAt > Date.now() + 60_000 ||
    typeof state.fingerprint !== "string" || typeof state.directoryHash !== "string" ||
    !Array.isArray(state.stream) || !Array.isArray(state.candidates) || !Array.isArray(state.emitted) ||
    typeof state.offset !== "number" || state.offset < 0 || state.offset > state.stream.length
  ) {
    throw new DirectorySessionError("pagination token is expired or invalid; start a fresh directory search", 64);
  }
  if (state.fingerprint !== expected.fingerprint) {
    throw new DirectorySessionError("pagination token does not match this query, filters, page size, or contract version", 64);
  }
  if (state.directoryHash !== expected.directoryHash) {
    throw new DirectorySessionError("the well-known directory changed; start a fresh directory search", 1);
  }
  return state as FederationState;
}

export async function deleteDirectorySession(token: string): Promise<void> {
  try {
    await unlink(tokenPath(token));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new DirectorySessionError(`could not clear directory pagination session: ${cause instanceof Error ? cause.message : String(cause)}`, 1);
    }
  }
}
