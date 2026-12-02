import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHECK_TTL_MS,
  compareVersions,
  decideAutoApply,
  isInGlobalRoot,
  isNewer,
  isPackageInstall,
  isStale,
  acquireLock,
  releaseLock,
  parseDeprecated,
  parseRegistryView,
  updatesSupported,
} from "../src/updates.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(here, "..");
const version = (JSON.parse(readFileSync(path.join(cliRoot, "package.json"), "utf8")) as { version: string }).version;

describe("compareVersions / isNewer", () => {
  it("orders by major, minor, patch", () => {
    expect(compareVersions("0.4.0", "0.3.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "0.99.99")).toBeGreaterThan(0);
    expect(compareVersions("0.3.0", "0.3.0")).toBe(0);
  });

  it("ranks a release above its prereleases", () => {
    expect(compareVersions("0.3.0", "0.3.0-dev.3")).toBeGreaterThan(0);
    expect(compareVersions("0.1.0-dev.3", "0.1.0-dev.10")).toBeLessThan(0);
  });

  it("never suggests a downgrade or an unparseable version", () => {
    expect(isNewer("0.1.0-dev.3", "0.3.0")).toBe(false);
    expect(isNewer("0.3.0", "0.3.0")).toBe(false);
    expect(isNewer("garbage", "0.3.0")).toBe(false);
    expect(isNewer(null, "0.3.0")).toBe(false);
    expect(isNewer("0.3.1", "0.3.0")).toBe(true);
  });
});

describe("registry parsing", () => {
  it("reads the followed dist-tag", () => {
    const out = '{"dev":"0.1.0-dev.3","latest":"0.3.1"}';
    expect(parseRegistryView(out, "latest")).toEqual({ latest: "0.3.1" });
    expect(parseRegistryView(out, "dev")).toEqual({ latest: "0.1.0-dev.3" });
  });

  it("rejects non-JSON and missing tags", () => {
    expect(parseRegistryView("npm ERR!", "latest")).toHaveProperty("error");
    expect(parseRegistryView('{"dev":"1.0.0"}', "latest")).toHaveProperty("error");
  });

  it("reads deprecation messages", () => {
    expect(parseDeprecated('"broken, use 0.3.1"\n')).toBe("broken, use 0.3.1");
    expect(parseDeprecated("")).toBeNull();
    expect(parseDeprecated("not json")).toBeNull();
  });
});

describe("decideAutoApply", () => {
  const state = (latest: string, installedDeprecated: string | null = null) => ({ latest, installedDeprecated });

  it("applies any newer version", () => {
    expect(decideAutoApply(state("0.4.1"), "0.4.0")).toEqual({ apply: true, version: "0.4.1", reason: "update" });
    expect(decideAutoApply(state("1.0.0"), "0.4.0")).toMatchObject({ apply: true });
  });

  it("does nothing when current or ahead", () => {
    expect(decideAutoApply(state("0.4.0"), "0.4.0").apply).toBe(false);
    expect(decideAutoApply(state("0.3.1"), "0.4.0").apply).toBe(false);
  });

  it("ignores a prerelease on latest, but follows one on another tag", () => {
    expect(decideAutoApply(state("0.5.0-dev.1"), "0.4.0").apply).toBe(false);
    expect(decideAutoApply(state("0.5.0-dev.1"), "0.4.0", "dev").apply).toBe(true);
  });

  it("rolls a deprecated install to latest, even backwards", () => {
    expect(decideAutoApply(state("0.3.1", "bad"), "0.4.0")).toEqual({ apply: true, version: "0.3.1", reason: "rollback" });
    expect(decideAutoApply(state("0.4.0", "bad"), "0.4.0").apply).toBe(false);
  });
});

describe("updatesSupported", () => {
  it("is limited to Linux and macOS", () => {
    expect(updatesSupported("linux")).toBe(true);
    expect(updatesSupported("darwin")).toBe(true);
    for (const platform of ["win32", "freebsd", "openbsd", "aix", "sunos"] as const) {
      expect(updatesSupported(platform)).toBe(false);
    }
  });
});

describe("isStale", () => {
  const now = Date.parse("2026-09-30T12:00:00Z");
  const fresh = { checkedAt: new Date(now - 1000).toISOString(), installedVersion: "0.3.0", latestVersion: "0.3.0" };

  it("is stale when missing, expired, unreadable, or the install changed", () => {
    expect(isStale(null, "0.3.0", now)).toBe(true);
    expect(isStale({ ...fresh, checkedAt: new Date(now - CHECK_TTL_MS - 1).toISOString() }, "0.3.0", now)).toBe(true);
    expect(isStale({ ...fresh, checkedAt: "nope" }, "0.3.0", now)).toBe(true);
    expect(isStale(fresh, "0.4.0", now)).toBe(true);
  });

  it("is stale when the dist-tag changed", () => {
    expect(isStale(fresh, "0.3.0", now, "dev")).toBe(true);
  });

  it("is fresh within the TTL", () => {
    expect(isStale(fresh, "0.3.0", now)).toBe(false);
  });
});

describe("install detection", () => {
  it("recognises npm package installs only", () => {
    expect(isPackageInstall("/usr/lib/node_modules/@osd-project/osd-cli")).toBe(true);
    expect(isPackageInstall("/home/me/some-monorepo/implementations/cli")).toBe(false);
  });

  it("checks containment in the global root", () => {
    expect(isInGlobalRoot("/g/lib/node_modules/@osd-project/osd-cli", "/g/lib/node_modules")).toBe(true);
    expect(isInGlobalRoot("/proj/node_modules/@osd-project/osd-cli", "/g/lib/node_modules")).toBe(false);
  });
});

describe("lock", () => {
  const saved = process.env.XDG_CONFIG_HOME;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "osd-lock-"));
    process.env.XDG_CONFIG_HOME = dir;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it("is exclusive while held and reclaimed once abandoned", () => {
    const now = Date.now();
    const fd = acquireLock(now);
    expect(fd).not.toBeNull();
    expect(acquireLock(now)).toBeNull();
    const reclaimed = acquireLock(now + 16 * 60 * 1000);
    expect(reclaimed).not.toBeNull();
    releaseLock(reclaimed as number);
    expect(acquireLock(now)).not.toBeNull();
  });
});

// End-to-end against a fake global npm prefix: the built CLI is copied into
// <tmp>/lib/node_modules/@osd-project/osd-cli and OSD_NPM points at a fake npm
// whose `install` rewrites that copy's package.json version.
describe.skipIf(process.platform === "win32")("CLI update flow", () => {
  let tmp: string;
  let globalRoot: string;
  let pkgDir: string;
  let installedEntry: string;
  let npmLog: string;
  let configHome: string;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "osd-update-"));
    globalRoot = path.join(tmp, "lib", "node_modules");
    pkgDir = path.join(globalRoot, "@osd-project", "osd-cli");
    mkdirSync(pkgDir, { recursive: true });
    cpSync(path.join(cliRoot, "dist"), path.join(pkgDir, "dist"), { recursive: true });
    cpSync(path.join(cliRoot, "package.json"), path.join(pkgDir, "package.json"));
    symlinkSync(path.join(cliRoot, "node_modules"), path.join(pkgDir, "node_modules"), "dir");
    installedEntry = path.join(pkgDir, "dist", "index.js");
    const pristine = path.join(tmp, "pristine");
    cpSync(path.join(cliRoot, "dist"), path.join(pristine, "dist"), { recursive: true });
    cpSync(path.join(cliRoot, "package.json"), path.join(pristine, "package.json"));

    npmLog = path.join(tmp, "npm-calls.log");
    configHome = path.join(tmp, "config");
    const fakeNpm = path.join(tmp, "npm");
    writeFileSync(
      fakeNpm,
      `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const pkgDir = ${JSON.stringify(pkgDir)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(npmLog)}, JSON.stringify(args) + "\\n");
const env = process.env;
if (args[0] === "view") {
  if (env.FAKE_NPM_FAIL) { console.error("npm ERR! 404"); process.exit(1); }
  if (args[2] === "dist-tags") {
    if (env.FAKE_BACKGROUND_UPDATE) {
      const pjPath = path.join(pkgDir, "package.json");
      fs.writeFileSync(pjPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(pjPath, "utf8")), version: env.FAKE_LATEST || "9.9.9" }));
    }
    console.log(JSON.stringify({ latest: env.FAKE_LATEST || "9.9.9", dev: env.FAKE_DEV || "0.0.1-dev.0" }));
  } else if (args[2] === "deprecated" && env.FAKE_DEPRECATED) {
    console.log(JSON.stringify(env.FAKE_DEPRECATED));
  }
} else if (args[0] === "root") {
  console.log(${JSON.stringify(globalRoot)});
} else if (args[0] === "install") {
  if (env.FAKE_INSTALL_FAIL) { console.error("npm ERR! refused"); process.exit(1); }
  // Like npm: clear the target, write dist/, then package.json -- so a slow
  // install (FAKE_INSTALL_DELAY_MS) leaves a half-written package in between.
  const target = args[args.length - 1].split("@").pop();
  const p = args.indexOf("--prefix");
  const dest = p >= 0 ? path.join(args[p + 1], "lib", "node_modules", "@osd-project", "osd-cli") : pkgDir;
  const pristine = ${JSON.stringify(path.join(tmp, "pristine"))};
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(path.join(pristine, "dist"), path.join(dest, "dist"), { recursive: true });
  fs.symlinkSync(${JSON.stringify(path.join(cliRoot, "node_modules"))}, path.join(dest, "node_modules"), "dir");
  if (env.FAKE_INSTALL_BREAK && target === (env.FAKE_LATEST || "9.9.9")) {
    fs.writeFileSync(path.join(dest, "dist", "index.js"), "throw new Error('broken build');\\n");
  }
  const delay = Number(env.FAKE_INSTALL_DELAY_MS || 0);
  if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  const pj = JSON.parse(fs.readFileSync(path.join(pristine, "package.json"), "utf8"));
  pj.version = target;
  if (env.FAKE_BIN_CHANGE) pj.bin = { ...pj.bin, "osd-extra": "./dist/index.js" };
  fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify(pj));
}
`,
    );
    chmodSync(fakeNpm, 0o755);
  });

  afterEach(() => {
    try {
      chmodSync(globalRoot, 0o755);
    } catch {}
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  function run(entry: string, args: string[], extraEnv: Record<string, string> = {}) {
    const env: NodeJS.ProcessEnv = { ...process.env, OSD_NPM: path.join(tmp, "npm"), XDG_CONFIG_HOME: configHome };
    for (const key of ["CI", "OSD_NO_UPDATE_CHECK", "OSD_NO_AUTO_UPDATE", "OSD_UPDATE_TAG", "OSD_REGISTRY_URL"]) delete env[key];
    Object.assign(env, extraEnv);
    const result = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env, timeout: 15000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  const cacheFile = () => path.join(configHome, "osd", "update-check.json");
  const lockFile = () => path.join(configHome, "osd", "update.lock");
  const readCacheFile = () => JSON.parse(readFileSync(cacheFile(), "utf8"));
  const installedVersion = (): string | null => {
    try {
      return (JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")) as { version: string }).version;
    } catch {
      return null; // mid-install
    }
  };
  const npmCalls = (): string[][] =>
    existsSync(npmLog) ? readFileSync(npmLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const installs = () => npmCalls().filter((c) => c[0] === "install");
  const staged = (call: string[]) => call.includes("--prefix");
  const leftovers = () => [
    ...readdirSync(globalRoot).filter((n) => n.startsWith(".osd-cli")),
    ...readdirSync(path.dirname(pkgDir)).filter((n) => n.startsWith(".osd-cli")),
  ];
  const seedCache = (latestVersion: string) => {
    mkdirSync(path.dirname(cacheFile()), { recursive: true });
    writeFileSync(cacheFile(), JSON.stringify({ checkedAt: new Date().toISOString(), installedVersion: version, latestVersion, global: true }));
  };
  const refresherDone = () => existsSync(cacheFile()) && readCacheFile().latestVersion !== null;

  async function waitFor(predicate: () => boolean, ms = 8000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("timed out waiting for condition");
  }

  // Let a detached refresher finish its npm calls before asserting on their absence.
  const settle = () => new Promise((r) => setTimeout(r, 1500));

  describe("background auto-update", () => {
    it("installs a newer version, verifies it, and announces it once", async () => {
      const first = run(installedEntry, ["--version"]);
      expect(first.stdout).toBe(`${version}\n`);
      await waitFor(() => existsSync(cacheFile()) && readCacheFile().autoApplied !== undefined);
      expect(installs()).toHaveLength(1);
      expect(staged(installs()[0])).toBe(true);
      expect(installs()[0].at(-1)).toBe("@osd-project/osd-cli@9.9.9");
      expect(installedVersion()).toBe("9.9.9");
      expect(leftovers()).toEqual([]);

      const second = run(installedEntry, ["--version"]);
      expect(second.stdout).toBe("9.9.9\n");
      expect(second.stderr).toContain(`osd: auto-updated ${version} -> 9.9.9`);
      expect(run(installedEntry, ["--version"]).stderr).toBe("");
    });

    it("rolls a deprecated install back to latest", async () => {
      run(installedEntry, ["--version"], { FAKE_DEPRECATED: "broken", FAKE_LATEST: "0.0.1" });
      await waitFor(() => existsSync(cacheFile()) && readCacheFile().autoApplied !== undefined);
      expect(installs().map((c) => c.at(-1))).toEqual(["@osd-project/osd-cli@0.0.1"]);
      expect(installedVersion()).toBe("0.0.1");
    });

    it("discards a staged version that fails verification without touching the live copy", async () => {
      run(installedEntry, ["--version"], { FAKE_INSTALL_BREAK: "1" });
      await waitFor(() => existsSync(cacheFile()) && typeof readCacheFile().lastError === "string");
      expect(readCacheFile().lastError).toContain("failed verification");
      expect(readCacheFile().lastError).toContain(`${version} left in place`);
      expect(installs()).toHaveLength(1);
      expect(installedVersion()).toBe(version);
      expect(leftovers()).toEqual([]);
      expect(run(installedEntry, ["--version"]).stdout).toBe(`${version}\n`);
    });

    it("never crashes a command that starts while an update is being installed", async () => {
      const env = { FAKE_INSTALL_DELAY_MS: "1500" };
      run(installedEntry, ["--version"], env);
      const statuses: (number | null)[] = [];
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && installedVersion() !== "9.9.9") {
        statuses.push(run(installedEntry, ["--version"], env).status);
      }
      await waitFor(() => installedVersion() === "9.9.9" && !existsSync(lockFile()));
      expect(statuses.length).toBeGreaterThan(3);
      // A command can still land in the sub-millisecond gap between the two renames (an accepted
      // risk). An in-place install crashes roughly 40% of these runs; staging should crash at most one.
      expect(statuses.filter((code) => code !== 0).length).toBeLessThanOrEqual(1);
    });

    it("falls back to npm's in-place install when the new version's bin list changes", async () => {
      run(installedEntry, ["--version"], { FAKE_BIN_CHANGE: "1" });
      await waitFor(() => existsSync(cacheFile()) && readCacheFile().autoApplied !== undefined);
      expect(installs().map(staged)).toEqual([true, false]);
      expect(installs()[1]).toEqual(["install", "-g", "@osd-project/osd-cli@9.9.9"]);
      expect(installedVersion()).toBe("9.9.9");
      expect(leftovers()).toEqual([]);
    });

    it("cleans up staging and retired copies left by a killed update", async () => {
      mkdirSync(path.join(globalRoot, ".osd-cli-staging-999", "lib"), { recursive: true });
      mkdirSync(path.join(path.dirname(pkgDir), ".osd-cli-old-999", "dist"), { recursive: true });
      run(installedEntry, ["--version"]);
      await waitFor(() => existsSync(cacheFile()) && readCacheFile().autoApplied !== undefined);
      expect(leftovers()).toEqual([]);
    });

    it("leaves the install alone when npm refuses (e.g. min-release-age)", async () => {
      run(installedEntry, ["--version"], { FAKE_INSTALL_FAIL: "1" });
      await waitFor(() => existsSync(cacheFile()) && typeof readCacheFile().lastError === "string");
      expect(readCacheFile().lastError).toContain(`${version} left in place`);
      expect(installs()).toHaveLength(1);
      expect(installedVersion()).toBe(version);
    });

    it("keeps the notice but skips the install with OSD_NO_AUTO_UPDATE", async () => {
      run(installedEntry, ["--version"], { OSD_NO_AUTO_UPDATE: "1" });
      await waitFor(refresherDone);
      await settle();
      expect(installs()).toEqual([]);
      expect(run(installedEntry, ["--version"], { OSD_NO_AUTO_UPDATE: "1" }).stderr).toContain(
        `update available ${version} -> 9.9.9`,
      );
    });

    it("backs off while another process holds the lock", async () => {
      mkdirSync(path.dirname(lockFile()), { recursive: true });
      writeFileSync(lockFile(), "12345\n");
      run(installedEntry, ["--version"]);
      await waitFor(() => existsSync(cacheFile()) && readCacheFile().latestVersion === "9.9.9");
      await settle();
      expect(installs()).toEqual([]);
    });

    it.skipIf(process.getuid?.() === 0)("skips when the global prefix is not writable", async () => {
      chmodSync(globalRoot, 0o555);
      run(installedEntry, ["--version"]);
      await waitFor(() => existsSync(cacheFile()) && typeof readCacheFile().lastError === "string");
      expect(readCacheFile().lastError).toContain("not writable");
      expect(installs()).toEqual([]);
    });

  });

  describe("notice and opt-outs", () => {
    it("prints the cached notice on stderr only when a newer version exists", () => {
      seedCache("9.9.9");
      const { stdout, stderr } = run(installedEntry, ["--version"]);
      expect(stdout).toBe(`${version}\n`);
      expect(stderr).toContain(`update available ${version} -> 9.9.9`);
      seedCache(version);
      expect(run(installedEntry, ["--version"]).stderr).toBe("");
      expect(npmCalls()).toEqual([]);
    });

    // The cache is pre-stamped before a refresher is spawned, so no cache file means nothing was spawned.
    it("does nothing under CI or OSD_NO_UPDATE_CHECK", () => {
      expect(run(installedEntry, ["--version"], { CI: "true" }).stderr).toBe("");
      expect(run(installedEntry, ["--version"], { OSD_NO_UPDATE_CHECK: "1" }).stderr).toBe("");
      expect(existsSync(cacheFile())).toBe(false);
    });

    it("never shows a notice for an install in a project's node_modules", async () => {
      const projectPkg = path.join(tmp, "project", "node_modules", "@osd-project", "osd-cli");
      mkdirSync(path.dirname(projectPkg), { recursive: true });
      cpSync(pkgDir, projectPkg, { recursive: true, verbatimSymlinks: true });
      const entry = path.join(projectPkg, "dist", "index.js");
      run(entry, ["--version"]);
      await waitFor(() => existsSync(cacheFile()) && readCacheFile().global === false);
      expect(npmCalls().some((c) => c[0] === "view" || c[0] === "install")).toBe(false);
      seedCache("9.9.9");
      writeFileSync(cacheFile(), JSON.stringify({ ...readCacheFile(), global: false }));
      expect(run(entry, ["--version"]).stderr).toBe("");
    });

    it("skips workspace builds", () => {
      run(path.join(cliRoot, "dist", "index.js"), ["--version"]);
      expect(existsSync(cacheFile())).toBe(false);
    });
  });

  describe("osd update", () => {
    it("--check --json reports without installing", () => {
      const { status, stdout } = run(installedEntry, ["update", "--check", "--json"]);
      expect(status).toBe(0);
      expect(JSON.parse(stdout)).toEqual({ current: version, latest: "9.9.9", updateAvailable: true });
      expect(installs()).toEqual([]);
    });

    it("installs the exact resolved version", () => {
      const { status, stdout } = run(installedEntry, ["update"]);
      expect(status).toBe(0);
      expect(stdout).toBe(`updated osd ${version} -> 9.9.9\n`);
      expect(installs()).toEqual([["install", "-g", "@osd-project/osd-cli@9.9.9"]]);
      expect(existsSync(lockFile())).toBe(false);
    });

    it("is a no-op when already current", () => {
      const { status, stdout } = run(installedEntry, ["update"], { FAKE_LATEST: version });
      expect(status).toBe(0);
      expect(stdout).toContain("up to date");
      expect(installs()).toEqual([]);
    });

    it("waits its turn when a background update holds the lock", () => {
      mkdirSync(path.dirname(lockFile()), { recursive: true });
      writeFileSync(lockFile(), "12345\n");
      const { status, stderr } = run(installedEntry, ["update"]);
      expect(status).toBe(1);
      expect(stderr).toContain("background update of osd is in progress");
      expect(installs()).toEqual([]);
      expect(existsSync(lockFile())).toBe(true); // not ours to remove
    });

    it("does not reinstall when a background update finished first", () => {
      const { status, stdout } = run(installedEntry, ["update"], { FAKE_BACKGROUND_UPDATE: "1" });
      expect(status).toBe(0);
      expect(stdout).toContain("already updated to 9.9.9 in the background");
      expect(installs()).toEqual([]);
    });

    it("refuses to touch a non-global install", () => {
      const { status, stderr } = run(path.join(cliRoot, "dist", "index.js"), ["update"]);
      expect(status).toBe(1);
      expect(stderr).toContain("not a global npm install");
      expect(installs()).toEqual([]);
    });

    it("exits 4 when the registry is unreachable", () => {
      const { status, stderr } = run(installedEntry, ["update"], { FAKE_NPM_FAIL: "1" });
      expect(status).toBe(4);
      expect(stderr).toContain("could not query the registry");
    });
  });
});
