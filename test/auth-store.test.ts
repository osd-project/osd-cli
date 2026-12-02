import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuthStore, type AuthRunner } from "../src/auth-store.js";
import { CliOAuthProvider } from "../src/mcp-auth.js";
import { logout, resolveLogoutTarget } from "../src/logout.js";

const ENDPOINT = "https://mcp.brand.example/mcp";
const KEY = createHash("sha256").update(ENDPOINT).digest("hex").slice(0, 16);
const RECORD = {
  clientInformation: { client_id: "client-1" },
  tokens: { access_token: "access-secret", refresh_token: "refresh-secret", token_type: "bearer" },
};
const unavailable: AuthRunner = async () => { throw Object.assign(new Error("missing tool"), { code: "ENOENT" }); };

// Stateful fake: reads and deletes see exactly what the platform's save command received.
function vault(platform: NodeJS.Platform = "darwin") {
  const items = new Map<string, string>();
  const runner = vi.fn<AuthRunner>(async (command, args, input) => {
    expect(command).toBe(platform === "darwin" ? "security" : platform === "linux" ? "secret-tool" : "powershell.exe");
    const script = args.join(" ");
    const key = platform === "win32" ? script.match(/[a-f0-9]{16}/)![0] : args[args.indexOf(platform === "darwin" ? "-a" : "account") + 1];
    const save = args[0] === "add-generic-password" || args[0] === "store" || script.includes("$vault.Add(");
    const remove = args[0] === "delete-generic-password" || args[0] === "clear" || script.includes("$vault.Remove(");
    if (save) {
      if (platform === "win32") {
        if (remove && script.indexOf("$vault.Remove(") < script.indexOf("$vault.Add(")) items.delete(key);
        if (items.has(key)) throw new Error("credential already exists");
      }
      const secret = platform === "darwin" ? args[args.indexOf("-w") + 1] : input!;
      if (platform !== "darwin") expect(script).not.toContain("access-secret");
      items.set(key, secret);
      return "";
    }
    if (!items.has(key)) throw Object.assign(new Error("item not found"), { code: platform === "linux" ? 1 : 44, stderr: "" });
    if (remove) { items.delete(key); return ""; }
    return items.get(key)!;
  });
  return { items, runner };
}

describe("OAuth credential storage and logout", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "osd-store-test-"));
    file = path.join(dir, `${KEY}.json`);
    vi.stubEnv("OSD_AUTH_DIR", dir);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["darwin", "linux", "win32"] as const)("stores secrets in the %s vault, leaving only a marker on disk", async (platform) => {
    const fake = vault(platform);
    const store = new AuthStore({ platform, runner: fake.runner, aclProbe: async () => privateAcl });
    const provider = await CliOAuthProvider.fromStore(ENDPOINT, () => undefined, store);
    await provider.saveClientInformation(RECORD.clientInformation);
    await provider.saveTokens(RECORD.tokens);
    expect(JSON.parse(fake.items.get(KEY)!)).toEqual(RECORD);
    expect((await CliOAuthProvider.fromStore(ENDPOINT, () => undefined, store)).tokens()).toEqual(RECORD.tokens);
    for (const entry of await readdir(dir)) {
      const bytes = await readFile(path.join(dir, entry), "utf8");
      expect(bytes).toBe('{"storage":"keychain"}');
      expect(bytes).not.toContain("access_token");
    }
    expect(fake.runner.mock.calls.some(([, args]) => args.includes("osd-cli") || args.join(" ").includes("osd-cli"))).toBe(true);
  });

  it("migrates a private legacy file into the vault on read", async () => {
    await writeFile(file, JSON.stringify(RECORD), { mode: 0o600 });
    const fake = vault();
    const store = new AuthStore({ platform: "darwin", runner: fake.runner });
    expect(await store.read(ENDPOINT)).toEqual(RECORD);
    expect(JSON.parse(fake.items.get(KEY)!)).toEqual(RECORD);
    expect(await readFile(file, "utf8")).toBe('{"storage":"keychain"}');
  });

  it("returns the legacy record and preserves the file when vault migration fails", async () => {
    const plaintext = JSON.stringify(RECORD);
    await writeFile(file, plaintext, { mode: 0o600 });
    const fake = vault();
    const store = new AuthStore({ platform: "darwin", runner: async (command, args, input) => {
      if (args[0] === "add-generic-password") throw new Error("vault locked");
      return fake.runner(command, args, input);
    } });
    await expect(store.read(ENDPOINT)).resolves.toEqual(RECORD);
    expect(await readFile(file, "utf8")).toBe(plaintext);
    expect(fake.items.size).toBe(0);
  });

  it("replaces an existing Windows vault credential with the refreshed secret on stdin", async () => {
    const fake = vault("win32");
    const store = new AuthStore({ platform: "win32", runner: fake.runner, aclProbe: async () => privateAcl });
    await store.write(ENDPOINT, RECORD);
    const refreshed = { ...RECORD, tokens: { ...RECORD.tokens, access_token: "refreshed-secret" } };
    await store.write(ENDPOINT, refreshed);
    expect(JSON.parse(fake.items.get(KEY)!)).toEqual(refreshed);
    const [, args, input] = fake.runner.mock.calls.at(-1)!;
    const script = args.join(" ");
    expect(script).toContain(`$vault.Remove($vault.Retrieve('osd-cli', '${KEY}'))`);
    expect(script).not.toContain("refreshed-secret");
    expect(input).toBe(JSON.stringify(refreshed));
  });

  it("can read the vault without migrating or rewriting the file", async () => {
    const previous = JSON.stringify({ tokens: { access_token: "stale" } });
    await writeFile(file, previous, { mode: 0o600 });
    const fake = vault();
    fake.items.set(KEY, JSON.stringify(RECORD));
    const store = new AuthStore({ platform: "darwin", runner: fake.runner });
    expect(await store.read(ENDPOINT, { migrate: false })).toEqual(RECORD);
    expect(await readFile(file, "utf8")).toBe(previous);
    expect(fake.runner.mock.calls.map(([, args]) => args[0])).toEqual(["find-generic-password"]);
  });

  it("prefers the vault to a stale file and removes that plaintext", async () => {
    await writeFile(file, JSON.stringify({ tokens: { access_token: "stale" } }));
    const fake = vault();
    fake.items.set(KEY, JSON.stringify(RECORD));
    const store = new AuthStore({ platform: "darwin", runner: fake.runner });
    expect(await store.read(ENDPOINT)).toEqual(RECORD);
    expect(await readFile(file, "utf8")).toBe('{"storage":"keychain"}');
  });

  it("keeps a successful vault save but removes legacy plaintext and skips the marker in an unrestrictable directory", async () => {
    await writeFile(file, JSON.stringify(RECORD));
    const fake = vault();
    const store = new AuthStore({ platform: "darwin", runner: fake.runner, chmod: async () => { throw new Error("denied"); } });
    await expect(store.write(ENDPOINT, RECORD)).resolves.toBeUndefined();
    expect(fake.items.has(KEY)).toBe(true);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([0o755, 0o777])("refuses fallback writes and reads when chmod leaves the relocated auth directory at %s", async (mode) => {
    await chmod(dir, mode);
    const previous = JSON.stringify(RECORD);
    await writeFile(file, previous, { mode: 0o600 });
    const changeMode = vi.fn(async (_target: string, _mode: number) => undefined); // Simulate a filesystem that ignores chmod.
    const store = new AuthStore({ platform: "linux", runner: unavailable, chmod: changeMode });
    const provider = await CliOAuthProvider.fromStore(ENDPOINT, () => undefined, store);
    expect(provider.tokens()).toBeUndefined();
    await expect(provider.saveTokens({ access_token: "new-secret", token_type: "bearer" })).rejects.toThrow("private");
    expect(await readFile(file, "utf8")).toBe(previous);
    expect(changeMode.mock.calls.every(([target]) => target === dir)).toBe(true);
  });

  it("propagates a fallback directory chmod error without changing the previous file", async () => {
    await writeFile(file, "previous bytes");
    const store = new AuthStore({ platform: "linux", runner: unavailable, chmod: async () => { throw new Error("chmod denied"); } });
    await expect(store.write(ENDPOINT, RECORD)).rejects.toThrow("chmod denied");
    expect(await readFile(file, "utf8")).toBe("previous bytes");
    expect(await store.read(ENDPOINT)).toEqual({});
  });

  it.skipIf(typeof process.getuid !== "function")("rejects a private POSIX cache owned by another user", async () => {
    const plaintext = JSON.stringify(RECORD);
    await writeFile(file, plaintext, { mode: 0o600 });
    const store = new AuthStore({ platform: "linux", runner: unavailable, stat: async (target) => {
      const info = await stat(target);
      info.uid = process.getuid!() + 1;
      return info;
    } });
    await expect(store.write(ENDPOINT, RECORD)).rejects.toThrow("OAuth cache must be private");
    expect(await store.read(ENDPOINT)).toEqual({});
    expect(await readFile(file, "utf8")).toBe(plaintext);
  });

  it("refuses to read a file whose permissions cannot be tightened", async () => {
    await writeFile(file, JSON.stringify(RECORD));
    await chmod(file, 0o644);
    const store = new AuthStore({ platform: "linux", runner: unavailable, chmod: async (target, mode) => {
      if (target === file) throw new Error("file denied");
      await chmod(target, mode);
    } });
    expect(await store.read(ENDPOINT)).toEqual({});
  });

  it("checks the file mode after writing, not just the directory", async () => {
    const store = new AuthStore({ platform: "linux", runner: unavailable, chmod: async (target, mode) => {
      await chmod(target, target === file ? 0o644 : mode);
    } });
    await expect(store.write(ENDPOINT, RECORD)).rejects.toThrow("private");
    expect(await readdir(dir)).toEqual([]);
  });

  it("uses a 0700 directory and 0600 file when the vault binary is missing", async () => {
    const store = new AuthStore({ platform: "linux", runner: unavailable });
    await store.write(ENDPOINT, RECORD);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await store.read(ENDPOINT)).toEqual(RECORD);
  });

  it("does not downgrade a failed vault save to plaintext or expose command errors", async () => {
    const store = new AuthStore({ platform: "darwin", runner: async () => { throw new Error("command included access-secret"); } });
    await expect(store.write(ENDPOINT, RECORD)).rejects.toMatchObject({ message: "Could not write OAuth credentials in the system vault." });
    expect(await readdir(dir)).toEqual([]);
  });

  it.each(["S-1-1-0", "S-1-5-32-545", "S-1-5-11"])("rejects a Windows ACL granting access to %s", async (sid) => {
    const aclProbe = vi.fn(async () => JSON.stringify({ owner: "S-1-5-21-123", access: [{ identity: sid, type: "Allow" }] }));
    const store = new AuthStore({ platform: "win32", runner: unavailable, aclProbe });
    await expect(store.write(ENDPOINT, RECORD)).rejects.toThrow("private");
    expect(await readdir(dir)).toEqual([]);
    expect(aclProbe).toHaveBeenCalledWith(dir);
  });

  it("accepts a Windows ACL allowing only owner, SYSTEM, and Administrators", async () => {
    const aclProbe = vi.fn(async () => privateAcl);
    const store = new AuthStore({ platform: "win32", runner: unavailable, aclProbe });
    await store.write(ENDPOINT, RECORD);
    expect(await store.read(ENDPOINT)).toEqual(RECORD);
    expect(aclProbe).toHaveBeenCalledWith(file);
  });

  it("fails closed when the Windows ACL probe fails or returns malformed data", async () => {
    for (const aclProbe of [async () => "{}", async () => { throw new Error("probe failed"); }]) {
      const store = new AuthStore({ platform: "win32", runner: unavailable, aclProbe });
      await expect(store.write(ENDPOINT, RECORD)).rejects.toThrow();
      expect(await store.read(ENDPOINT)).toEqual({});
    }
  });

  it("invalidates vault tokens without losing the client registration or writing plaintext", async () => {
    const fake = vault();
    const store = new AuthStore({ platform: "darwin", runner: fake.runner });
    await store.write(ENDPOINT, RECORD);
    const provider = await CliOAuthProvider.fromStore(ENDPOINT, () => undefined, store);
    await provider.invalidateCredentials("tokens");
    expect(await store.read(ENDPOINT)).toEqual({ clientInformation: RECORD.clientInformation });
    expect(await readFile(file, "utf8")).toBe('{"storage":"keychain"}');
    await provider.invalidateCredentials("client");
    expect(await store.read(ENDPOINT)).toEqual({});
    await provider.saveTokens(RECORD.tokens);
    await provider.invalidateCredentials("all");
    expect(await store.read(ENDPOINT)).toEqual({});
  });

  it("deletes the vault item and marker, and a reloaded provider has no tokens", async () => {
    const fake = vault();
    const store = new AuthStore({ platform: "darwin", runner: fake.runner });
    await store.write(ENDPOINT, RECORD);
    await expect(store.delete(ENDPOINT)).resolves.toBe(true);
    expect(fake.runner.mock.calls.some(([, args]) => args[0] === "delete-generic-password")).toBe(true);
    expect(fake.items.size).toBe(0);
    expect(await readdir(dir)).toEqual([]);
    expect((await CliOAuthProvider.fromStore(ENDPOINT, () => undefined, store)).tokens()).toBeUndefined();
    await expect(store.delete(ENDPOINT)).resolves.toBe(false);
  });

  it.each(["darwin", "linux", "win32"] as const)("reports whether a %s vault item was removed without a marker", async (platform) => {
    const fake = vault(platform);
    const store = new AuthStore({ platform, runner: fake.runner });
    fake.items.set(KEY, JSON.stringify(RECORD));
    await expect(store.delete(ENDPOINT)).resolves.toBe(true);
    await expect(store.delete(ENDPOINT)).resolves.toBe(false);
  });

  it("reports file fallback deletion and whether deleteAll removed any account", async () => {
    const store = new AuthStore({ platform: "linux", runner: unavailable });
    await expect(store.deleteAll()).resolves.toBe(false);
    await store.write(ENDPOINT, RECORD);
    await expect(store.delete(ENDPOINT)).resolves.toBe(true);
    await expect(store.delete(ENDPOINT)).resolves.toBe(false);
    await store.write(ENDPOINT, RECORD);
    await expect(store.deleteAll()).resolves.toBe(true);
    await expect(store.deleteAll()).resolves.toBe(false);
    await rm(dir, { recursive: true });
    await expect(store.deleteAll()).resolves.toBe(false);
  });

  it("logout without a target deletes every marker/legacy entry without discovery", async () => {
    const fake = vault();
    const store = new AuthStore({ platform: "darwin", runner: fake.runner });
    await store.write(ENDPOINT, RECORD);
    const legacyKey = "0123456789abcdef";
    await writeFile(path.join(dir, `${legacyKey}.json`), JSON.stringify(RECORD));
    fake.items.set(legacyKey, JSON.stringify(RECORD));
    const fetchFn = vi.fn<typeof fetch>();
    const warn = vi.fn();
    await logout(undefined, { store, fetchFn, warn });
    expect(await readdir(dir)).toEqual([]);
    expect(fake.items.size).toBe(0);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([["Removed cached OAuth credentials."]]);
    warn.mockClear();
    await logout(undefined, { store, fetchFn, warn });
    expect(warn.mock.calls).toEqual([["No cached OAuth credentials."]]);
  });

  it.each(["not a URL", "unsupported URL scheme"])("refuses an invalid logout target: %s", (message) => {
    expect(resolveLogoutTarget(ENDPOINT, { kind: "invalid", message })).toEqual({ error: message });
  });

  it("uses the resolved endpoint when the logout target is a server card", () => {
    expect(resolveLogoutTarget("https://brand.example/card.json", {
      kind: "endpoint", url: ENDPOINT, fromCard: { multipleRemotes: false },
    })).toEqual({ endpoint: ENDPOINT });
  });

  it("preserves the warning when a logout card URL answers HTTP 401", () => {
    const target = "https://brand.example/card.json";
    const warning = "target answered HTTP 401 -- if this is a card URL, the card could not be fetched; registering the URL as-is";
    expect(resolveLogoutTarget(target, {
      kind: "endpoint", url: target, fromCard: null, warning,
    })).toEqual({ endpoint: target, warning });
  });

  it("warns and deletes the exact URL typed when the logout target is unreachable", async () => {
    const target = "https://MCP.brand.example:443/mcp";
    const store = new AuthStore({ platform: "linux", runner: unavailable });
    await store.write(target, RECORD);
    const resolved = resolveLogoutTarget(target, { kind: "unreachable", message: "host is down" });
    expect(resolved).toEqual({ endpoint: target, warning: "host is down" });
    if ("error" in resolved) throw new Error(resolved.error);
    await logout(resolved.endpoint, { store, fetchFn: async () => { throw new Error("host is down"); }, warn: vi.fn() });
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([false, true])("deletes legacy plaintext without copying it to the vault (delete fails: %s)", async (deleteFails) => {
    await writeFile(file, JSON.stringify(RECORD), { mode: 0o600 });
    const fake = vault();
    const runner = vi.fn<AuthRunner>(async (command, args, input) => {
      if (deleteFails && args[0] === "delete-generic-password") throw new Error("vault locked");
      return fake.runner(command, args, input);
    });
    const store = new AuthStore({ platform: "darwin", runner });
    const fetchFn = vi.fn<typeof fetch>(async () => {
      expect(await readdir(dir)).toEqual([]);
      throw new Error("host is down");
    });
    const result = logout(ENDPOINT, { store, fetchFn, warn: vi.fn() });
    if (deleteFails) await expect(result).rejects.toThrow("vault");
    else await expect(result).resolves.toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
    expect(fake.items.size).toBe(0);
    expect(runner.mock.calls.map(([, args]) => args[0])).toEqual(["find-generic-password", "delete-generic-password"]);
    if (deleteFails) expect(fetchFn).not.toHaveBeenCalled();
    else expect(fetchFn).toHaveBeenCalled();
  });

  it.each([200, 500])("revokes both tokens and deletes locally even when the POST returns %s", async (status) => {
    const fake = vault();
    const store = new AuthStore({ platform: "darwin", runner: fake.runner });
    await store.write(ENDPOINT, RECORD);
    const fetchFn = vi.fn<typeof fetch>(async (url, init) => {
      // Local deletion must precede even the first network request.
      expect(fake.items.size).toBe(0);
      expect(await readdir(dir)).toEqual([]);
      if (init?.method === "POST") return new Response(null, { status });
      if (String(url).includes("oauth-protected-resource")) return new Response(null, { status: 404 });
      return Response.json({
        issuer: "https://mcp.brand.example",
        authorization_endpoint: "https://mcp.brand.example/authorize",
        token_endpoint: "https://mcp.brand.example/token",
        response_types_supported: ["code"],
        revocation_endpoint: "https://mcp.brand.example/revoke",
      });
    });
    const warn = vi.fn();
    await logout(ENDPOINT, { store, fetchFn, warn });
    const posts = fetchFn.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts.map(([url]) => String(url))).toEqual(["https://mcp.brand.example/revoke", "https://mcp.brand.example/revoke"]);
    expect(posts.map(([, init]) => new URLSearchParams(String(init!.body)).get("token"))).toEqual(["refresh-secret", "access-secret"]);
    expect(posts.map(([, init]) => new URLSearchParams(String(init!.body)).get("token_type_hint"))).toEqual(["refresh_token", "access_token"]);
    expect(posts[0][1]?.headers).toEqual({ "content-type": "application/x-www-form-urlencoded" });
    expect((await CliOAuthProvider.fromStore(ENDPOINT, () => undefined, store)).tokens()).toBeUndefined();
    expect(warn.mock.calls).toEqual(status === 500
      ? [["Removed cached OAuth credentials."], ["Token revocation skipped or incomplete; local credentials removed."]]
      : [["Removed cached OAuth credentials."]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  });

  it("still deletes locally and emits only a short warning when discovery fails", async () => {
    const store = new AuthStore({ platform: "linux", runner: unavailable });
    await store.write(ENDPOINT, RECORD);
    const warn = vi.fn();
    await logout(ENDPOINT, { store, fetchFn: async () => { throw new Error("network failed access-secret"); }, warn });
    expect(await readdir(dir)).toEqual([]);
    expect(warn.mock.calls).toEqual([
      ["Removed cached OAuth credentials."],
      ["Token revocation skipped or incomplete; local credentials removed."],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("access-secret");
  });

  it("reports an empty cache without attempting revocation", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const warn = vi.fn();
    await logout(ENDPOINT, { store: new AuthStore({ runner: unavailable }), fetchFn, warn });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([["No cached OAuth credentials."]]);
  });

  it("does not claim local credentials were removed when vault deletion fails", async () => {
    const store = new AuthStore({ platform: "darwin", runner: async () => { throw new Error("vault locked"); } });
    await writeFile(file, JSON.stringify(RECORD));
    const warn = vi.fn();
    await expect(logout(ENDPOINT, { store, warn })).rejects.toThrow("vault");
    expect(await readdir(dir)).toEqual([]); // File deletion is still attempted even when the vault fails.
    expect(warn).not.toHaveBeenCalled();
  });
});

const privateAcl = JSON.stringify({
  owner: "S-1-5-21-123",
  access: ["S-1-5-21-123", "S-1-5-18", "S-1-5-32-544"].map((identity) => ({ identity, type: "Allow" })),
});
