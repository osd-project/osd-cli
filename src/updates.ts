/**
 * Self-update for the installed CLI.
 *
 * On startup the parent reads a 24h cache and, when it is stale, spawns a
 * detached child (`osd __refresh-update-cache --apply`) and moves on -- it
 * never waits on the network or touches stdout. The child queries npm (reusing
 * the user's ~/.npmrc auth), records the result and, when allowed, installs
 * the update:
 *
 * - any newer version under the followed dist-tag (no soak window yet);
 * - `npm deprecate` on the installed version moves it to `latest`, even
 *   backwards -- that is the kill switch;
 * - serialized by a lockfile and re-checked under the lock;
 * - installed into a staging prefix, verified there by running the new
 *   `osd --version`, then swapped in with two renames, so the live copy is
 *   never half-written.
 *
 * The next run prints "osd auto-updated ..." once on stderr. Only global npm
 * installs on Linux/macOS are touched; other platforms are not. Opt-outs:
 * `OSD_NO_AUTO_UPDATE` (check + notice only), `OSD_NO_UPDATE_CHECK` or `CI`
 * (everything). `OSD_UPDATE_TAG` follows another dist-tag.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "@osd-project/osd-cli";
export const REFRESH_COMMAND = "__refresh-update-cache";
export const CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const LOCK_STALE_MS = 15 * 60 * 1000;

export const CLI_VERSION: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

export interface UpdateCache {
  checkedAt: string;
  installedVersion: string;
  latestVersion: string | null;
  distTag?: string;
  lastError?: string;
  /** Whether this copy is a global npm install; only those get notices and updates. */
  global?: boolean;
  /** Set by the background applier; announced once, then cleared. */
  autoApplied?: { from: string; to: string };
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function compareVersions(a: string, b: string): number | null {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (pa === pb) return 0;
  if (pa === undefined) return 1; // release > prerelease of the same core
  if (pb === undefined) return -1;
  return comparePrerelease(pa, pb);
}

function comparePrerelease(a: string, b: string): number {
  const ia = a.split(".");
  const ib = b.split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    if (ia[i] === undefined) return -1;
    if (ib[i] === undefined) return 1;
    const na = /^\d+$/.test(ia[i]) ? Number(ia[i]) : null;
    const nb = /^\d+$/.test(ib[i]) ? Number(ib[i]) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia[i] !== ib[i]) {
      return ia[i] < ib[i] ? -1 : 1;
    }
  }
  return 0;
}

/** Strictly newer only, so a stale dist-tag can never suggest a downgrade. */
export function isNewer(latest: string | null | undefined, current: string): boolean {
  if (!latest) return false;
  const cmp = compareVersions(latest, current);
  return cmp !== null && cmp > 0;
}

function isPrerelease(version: string): boolean {
  return SEMVER_RE.exec(version)?.[4] !== undefined;
}

export function packageRoot(moduleUrl: string = import.meta.url): string {
  const file = fileURLToPath(moduleUrl);
  let resolved = file;
  try {
    resolved = realpathSync(file);
  } catch {}
  return path.dirname(path.dirname(resolved)); // <root>/dist/updates.js -> <root>
}

/** Pure path check (no subprocess) so it's free on every startup. Workspace builds and `pnpm link` return false. */
export function isPackageInstall(root: string = packageRoot()): boolean {
  const parts = root.split("/");
  const n = parts.length;
  return n >= 3 && parts[n - 3] === "node_modules" && parts[n - 2] === "@osd-project" && parts[n - 1] === "osd-cli";
}

/** Prefer the npm next to the running node, so nvm/fnm users hit the prefix `osd` is installed in. */
export function npmCommand(): string {
  const override = process.env.OSD_NPM;
  if (override) return override;
  const sibling = path.join(path.dirname(process.execPath), "npm");
  return existsSync(sibling) ? sibling : "npm";
}

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export function runNpm(args: string[], timeoutMs: number): RunResult {
  const result = spawnSync(npmCommand(), args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    env: npmEnv(),
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error };
}

export function npmEnv(): NodeJS.ProcessEnv {
  return { ...process.env, npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
}

export function distTag(env: NodeJS.ProcessEnv = process.env): string {
  const tag = env.OSD_UPDATE_TAG;
  return tag && /^[A-Za-z][A-Za-z0-9._-]*$/.test(tag) ? tag : "latest";
}

export interface RegistryState {
  /** Version under the followed dist-tag. */
  latest: string;
  /** Deprecation message on the running version, if any. */
  installedDeprecated: string | null;
}

export type RegistryLookup = { ok: true; state: RegistryState } | { ok: false; error: string };

/** Parse `npm view <pkg> dist-tags --json`. */
export function parseRegistryView(stdout: string, tag: string): { latest: string } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { error: "npm view returned non-JSON output" };
  }
  const latest = (parsed as Record<string, unknown> | null)?.[tag];
  if (typeof latest !== "string" || !SEMVER_RE.test(latest)) {
    return { error: `npm view returned no usable version for dist-tag "${tag}"` };
  }
  return { latest };
}

/** `npm view <pkg>@<v> deprecated --json` prints a JSON string when deprecated, nothing otherwise. */
export function parseDeprecated(stdout: string): string | null {
  const text = stdout.trim();
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}

function firstLine(result: RunResult): string {
  return result.stderr.trim().split("\n").find((line) => line.trim()) ?? `exit ${result.status}`;
}

export function fetchRegistryState(timeoutMs: number = REFRESH_TIMEOUT_MS, run: typeof runNpm = runNpm): RegistryLookup {
  const view = run(["view", PACKAGE_NAME, "dist-tags", "--json"], timeoutMs);
  if (view.error) return { ok: false, error: view.error.message };
  if (view.status !== 0) return { ok: false, error: `npm view failed: ${firstLine(view)}` };
  const parsed = parseRegistryView(view.stdout, distTag());
  if ("error" in parsed) return { ok: false, error: parsed.error };
  // Best-effort: a failed deprecation lookup just means "not deprecated".
  const dep = run(["view", `${PACKAGE_NAME}@${CLI_VERSION}`, "deprecated", "--json"], timeoutMs);
  const installedDeprecated = !dep.error && dep.status === 0 ? parseDeprecated(dep.stdout) : null;
  return { ok: true, state: { ...parsed, installedDeprecated } };
}

export function configDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(process.env.HOME || os.homedir(), ".config");
  return path.join(base, "osd");
}

export function cachePath(): string {
  return path.join(configDir(), "update-check.json");
}

export function readCache(): UpdateCache | null {
  try {
    const data = JSON.parse(readFileSync(cachePath(), "utf8")) as Partial<UpdateCache>;
    if (typeof data.checkedAt !== "string" || typeof data.installedVersion !== "string") return null;
    const applied = data.autoApplied;
    return {
      checkedAt: data.checkedAt,
      installedVersion: data.installedVersion,
      latestVersion: typeof data.latestVersion === "string" ? data.latestVersion : null,
      distTag: typeof data.distTag === "string" ? data.distTag : "latest",
      ...(typeof data.lastError === "string" ? { lastError: data.lastError } : {}),
      ...(typeof data.global === "boolean" ? { global: data.global } : {}),
      ...(applied && typeof applied.from === "string" && typeof applied.to === "string"
        ? { autoApplied: { from: applied.from, to: applied.to } }
        : {}),
    };
  } catch {
    return null;
  }
}

export function writeCache(cache: UpdateCache): void {
  const file = cachePath();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...cache, distTag: distTag() }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function isStale(cache: UpdateCache | null, currentVersion: string, now: number = Date.now(), tag: string = distTag()): boolean {
  if (!cache) return true;
  if (cache.installedVersion !== currentVersion || (cache.distTag ?? "latest") !== tag) return true;
  const checked = Date.parse(cache.checkedAt);
  if (Number.isNaN(checked)) return true;
  return now - checked > CHECK_TTL_MS || checked > now + 60_000;
}

/** Only the platforms the staged swap has been tested on. */
export function updatesSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux" || platform === "darwin";
}

export function checksDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !updatesSupported() || Boolean(env.OSD_NO_UPDATE_CHECK || env.CI);
}

export function autoUpdateDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.OSD_NO_AUTO_UPDATE);
}

export type ApplyDecision =
  | { apply: true; version: string; reason: "update" | "rollback" }
  | { apply: false; reason: string };

export function decideAutoApply(state: RegistryState, current: string, tag: string = "latest"): ApplyDecision {
  if (state.installedDeprecated) {
    return compareVersions(state.latest, current) === 0
      ? { apply: false, reason: "installed version is deprecated but is also the latest" }
      : { apply: true, version: state.latest, reason: "rollback" };
  }
  if (!isNewer(state.latest, current)) return { apply: false, reason: "up to date" };
  if (tag === "latest" && isPrerelease(state.latest)) return { apply: false, reason: "prerelease on latest" };
  return { apply: true, version: state.latest, reason: "update" };
}

export function formatNotice(current: string, latest: string): string {
  return (
    `osd: update available ${current} -> ${latest}. Run \`osd update\` to upgrade now ` +
    "(set OSD_NO_UPDATE_CHECK=1 to silence)."
  );
}

export function cachedNotice(currentVersion: string = CLI_VERSION): string | null {
  try {
    const cache = readCache();
    if (!cache || cache.global !== true || cache.distTag !== distTag() || !isNewer(cache.latestVersion, currentVersion)) {
      return null;
    }
    return formatNotice(currentVersion, cache.latestVersion as string);
  } catch {
    return null;
  }
}

/** A cached result only carries over if it was for this version and dist-tag. */
function sameCheck(cache: UpdateCache | null): cache is UpdateCache {
  return cache !== null && cache.installedVersion === CLI_VERSION && cache.distTag === distTag();
}

/** "osd auto-updated ..." once, on the first run of the new version. */
function takeAutoAppliedNotice(): string | null {
  const cache = readCache();
  if (!cache?.autoApplied || cache.autoApplied.to !== CLI_VERSION) return null;
  const { from, to } = cache.autoApplied;
  const { autoApplied: _, ...rest } = cache;
  writeCache(rest);
  return `osd: auto-updated ${from} -> ${to} (set OSD_NO_AUTO_UPDATE=1 to opt out).`;
}

export function notifyAndRefresh(scriptPath: string = process.argv[1] ?? ""): void {
  try {
    if (checksDisabled() || !isPackageInstall()) return;
    process.once("exit", () => {
      try {
        const lines = [takeAutoAppliedNotice(), cachedNotice()].filter(Boolean);
        if (lines.length) process.stderr.write(`\n${lines.join("\n")}\n`);
      } catch {}
    });
    const cache = readCache();
    if (isStale(cache, CLI_VERSION)) {
      // Pre-stamp so back-to-back runs don't each spawn a refresher.
      writeCache({
        checkedAt: new Date().toISOString(),
        installedVersion: CLI_VERSION,
        latestVersion: sameCheck(cache) ? cache.latestVersion : null,
        ...(sameCheck(cache) && cache.global !== undefined ? { global: cache.global } : {}),
      });
      spawnRefresher(scriptPath, !autoUpdateDisabled());
    }
  } catch {}
}

function spawnRefresher(scriptPath: string, apply: boolean): void {
  if (!scriptPath) return;
  const child = spawn(process.execPath, [scriptPath, REFRESH_COMMAND, ...(apply ? ["--apply"] : [])], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.on("error", () => {});
  child.unref();
}

/** Body of the detached refresher. Never throws. */
export function refreshCacheNow(options: { apply?: boolean; lookup?: () => RegistryLookup } = {}): void {
  try {
    // Only global installs get notices and updates; anything else is recorded and left alone.
    const root = packageRoot();
    const globalRoot = npmGlobalRoot();
    if (!globalRoot || !isInGlobalRoot(root, globalRoot)) {
      writeCache({ checkedAt: new Date().toISOString(), installedVersion: CLI_VERSION, latestVersion: null, global: false });
      return;
    }
    const previous = readCache();
    const result = (options.lookup ?? (() => fetchRegistryState()))();
    const base: UpdateCache = {
      checkedAt: new Date().toISOString(),
      installedVersion: CLI_VERSION,
      latestVersion: result.ok ? result.state.latest : sameCheck(previous) ? previous.latestVersion : null,
      global: true,
      ...(result.ok ? {} : { lastError: result.error }),
    };
    writeCache(base);
    if (!result.ok || !options.apply || autoUpdateDisabled()) return;
    const decision = decideAutoApply(result.state, CLI_VERSION, distTag());
    if (decision.apply) applyUpdate(decision.version, root, globalRoot, base);
  } catch {}
}

function applyUpdate(target: string, root: string, globalRoot: string, base: UpdateCache): void {
  for (const dir of [globalRoot, path.dirname(root)]) {
    try {
      accessSync(dir, constants.W_OK);
    } catch {
      writeCache({ ...base, lastError: `auto-update skipped: ${dir} is not writable` });
      return;
    }
  }
  const lock = acquireLock();
  if (lock === null) return;
  try {
    // Another process may have updated while we were checking.
    if (installedVersionOnDisk(root) !== CLI_VERSION) return;
    removeLeftovers(globalRoot, root);
    const outcome = applyStaged(target, root, globalRoot);
    if (outcome === "fallback") {
      applyInPlace(target, root, base);
    } else if (outcome === "ok") {
      writeCache({ ...base, installedVersion: target, autoApplied: { from: CLI_VERSION, to: target } });
    } else {
      writeCache({ ...base, lastError: `auto-update to ${target} failed: ${outcome}; ${CLI_VERSION} left in place` });
    }
  } finally {
    releaseLock(lock);
  }
}

const STAGING_PREFIX = ".osd-cli-staging-";
const RETIRED_PREFIX = ".osd-cli-old-";

/** Staging and retired copies left behind by a refresher that was killed mid-update. */
function removeLeftovers(globalRoot: string, root: string): void {
  for (const [dir, prefix] of [
    [globalRoot, STAGING_PREFIX],
    [path.dirname(root), RETIRED_PREFIX],
  ] as const) {
    try {
      for (const name of readdirSync(dir)) {
        if (name.startsWith(prefix)) rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    } catch {}
  }
}

/**
 * Install into a staging prefix next to the live copy, verify it there, then
 * swap it in with two renames. The live install is never half-written, so a
 * command starting mid-update -- or a refresher killed mid-install -- still
 * sees a complete version. Returns "ok", "fallback" (the bin list changed, so
 * npm has to relink), or a failure reason.
 */
function applyStaged(target: string, root: string, globalRoot: string): string {
  const staging = path.join(globalRoot, `${STAGING_PREFIX}${process.pid}`);
  const retired = path.join(path.dirname(root), `${RETIRED_PREFIX}${process.pid}`);
  try {
    const install = runNpm(["install", "-g", "--prefix", staging, `${PACKAGE_NAME}@${target}`], INSTALL_TIMEOUT_MS);
    if (install.error || install.status !== 0) {
      return `npm install failed (${install.error?.message ?? firstLine(install)})`;
    }
    const staged = path.join(staging, "lib", "node_modules", "@osd-project", "osd-cli");
    if (!verifyInstall(staged, target)) return "the new version failed verification";
    if (binNames(staged) !== binNames(root)) return "fallback";
    renameSync(root, retired);
    try {
      renameSync(staged, root);
    } catch (error) {
      renameSync(retired, root);
      return `swap failed (${(error as Error).message})`;
    }
    return "ok";
  } catch (error) {
    return `staged install failed (${(error as Error).message})`;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(retired, { recursive: true, force: true });
  }
}

function binNames(root: string): string {
  try {
    const bin = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { bin?: unknown }).bin;
    return typeof bin === "object" && bin !== null ? Object.keys(bin).sort().join(",") : String(bin ?? "");
  } catch {
    return "";
  }
}

/** Plain `npm install -g` over the live copy; only used when npm must relink bins. */
function applyInPlace(target: string, root: string, base: UpdateCache): void {
  const install = installVersion(target, { quiet: true, timeoutMs: INSTALL_TIMEOUT_MS });
  if (install.ok && verifyInstall(root, target)) {
    writeCache({ ...base, installedVersion: target, autoApplied: { from: CLI_VERSION, to: target } });
    return;
  }
  const why = install.ok ? "the new version failed verification" : `npm install failed (${install.error ?? `exit ${install.status}`})`;
  // npm refusing up front (e.g. min-release-age) leaves the old install intact; only restore if it was touched.
  const intact = installedVersionOnDisk(root) === CLI_VERSION && verifyInstall(root, CLI_VERSION);
  const outcome = intact
    ? `${CLI_VERSION} left in place`
    : installVersion(CLI_VERSION, { quiet: true, timeoutMs: INSTALL_TIMEOUT_MS }).ok
      ? `restored ${CLI_VERSION}`
      : "restore also failed";
  writeCache({ ...base, lastError: `auto-update to ${target} failed: ${why}; ${outcome}` });
}

export function lockPath(): string {
  return path.join(configDir(), "update.lock");
}

/** Exclusive create; a lock older than 15 minutes is treated as abandoned. Returns the fd, or null if held. */
export function acquireLock(now: number = Date.now()): number | null {
  const file = lockPath();
  mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx", 0o600);
      writeFileSync(fd, `${process.pid}\n`);
      return fd;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
      try {
        if (now - statSync(file).mtimeMs < LOCK_STALE_MS) return null;
        unlinkSync(file);
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function releaseLock(fd: number): void {
  try {
    closeSync(fd);
  } catch {}
  try {
    unlinkSync(lockPath());
  } catch {}
}

export function installedVersionOnDisk(root: string): string | null {
  try {
    return (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

/** Run the freshly installed CLI; it must start and report the expected version. */
export function verifyInstall(root: string, expected: string): boolean {
  const result = spawnSync(process.execPath, [path.join(root, "dist", "index.js"), "--version"], {
    encoding: "utf8",
    timeout: REFRESH_TIMEOUT_MS,
    env: { ...process.env, OSD_NO_UPDATE_CHECK: "1" },
  });
  return result.status === 0 && result.stdout.trim() === expected;
}

export function npmGlobalRoot(run: typeof runNpm = runNpm): string | null {
  const result = run(["root", "-g"], REFRESH_TIMEOUT_MS);
  if (result.error || result.status !== 0) return null;
  const root = result.stdout.trim();
  return root || null;
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function isInGlobalRoot(root: string, globalRoot: string): boolean {
  const pkg = realpathOrSelf(root);
  const glob = realpathOrSelf(globalRoot);
  const rel = path.relative(glob, pkg);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Interactive installs stream npm's output to stderr so stdout stays clean; background ones discard it. */
export function installVersion(
  version: string,
  opts: { quiet?: boolean; timeoutMs?: number } = {},
): { ok: boolean; status: number | null; error?: string } {
  const result = spawnSync(npmCommand(), ["install", "-g", `${PACKAGE_NAME}@${version}`], {
    stdio: opts.quiet ? "ignore" : ["ignore", 2, 2],
    timeout: opts.timeoutMs,
    env: npmEnv(),
  });
  if (result.error) return { ok: false, status: null, error: result.error.message };
  return { ok: result.status === 0, status: result.status };
}
