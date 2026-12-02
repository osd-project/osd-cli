import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CliOAuthProvider, isSafeAuthorizationUrl } from "../src/mcp-auth.js";
import { AuthStore } from "../src/auth-store.js";

const ENDPOINT = "https://mcp.brand.example/mcp";
const noopOnUrl = (): void => undefined;
const fileStore = (): AuthStore => new AuthStore({ runner: async () => {
  throw Object.assign(new Error("missing tool"), { code: "ENOENT" });
} });

describe("CliOAuthProvider token store", () => {
  let authDir: string;
  const originalAuthDir = process.env.OSD_AUTH_DIR;
  const originalCallbackUrl = process.env.OSD_MCP_CALLBACK_URL;

  beforeEach(async () => {
    authDir = await mkdtemp(path.join(tmpdir(), "osd-auth-test-"));
    process.env.OSD_AUTH_DIR = authDir;
  });

  afterEach(async () => {
    if (originalAuthDir === undefined) delete process.env.OSD_AUTH_DIR;
    else process.env.OSD_AUTH_DIR = originalAuthDir;
    if (originalCallbackUrl === undefined) delete process.env.OSD_MCP_CALLBACK_URL;
    else process.env.OSD_MCP_CALLBACK_URL = originalCallbackUrl;
    await rm(authDir, { recursive: true, force: true });
  });

  async function fileMode(file: string): Promise<number> {
    // eslint-disable-next-line no-bitwise
    return (await stat(file)).mode & 0o777;
  }

  it("round-trips tokens through the on-disk cache", async () => {
    const provider = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    expect(provider.tokens()).toBeUndefined();

    await provider.saveTokens({ access_token: "tok-123", token_type: "bearer" });

    const reloaded = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    expect(reloaded.tokens()).toMatchObject({ access_token: "tok-123" });
  });

  it("writes the token file 0600 and the directory 0700", async () => {
    const provider = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    await provider.saveTokens({ access_token: "tok-123", token_type: "bearer" });

    const [entry] = await import("node:fs/promises").then((fs) => fs.readdir(authDir));
    expect(await fileMode(path.join(authDir, entry))).toBe(0o600);
    expect(await fileMode(authDir)).toBe(0o700);
  });

  it("tightens a pre-existing loose token file on save", async () => {
    // Prime the cache with an 0644 file, as if something else created it.
    const seeded = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    await seeded.saveTokens({ access_token: "old", token_type: "bearer" });
    const [entry] = await import("node:fs/promises").then((fs) => fs.readdir(authDir));
    const file = path.join(authDir, entry);
    await import("node:fs/promises").then((fs) => fs.chmod(file, 0o644));

    const provider = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    await provider.saveTokens({ access_token: "new", token_type: "bearer" });

    expect(await fileMode(file)).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("tightens a loose token file and directory before using them", async () => {
    const seeded = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    await seeded.saveTokens({ access_token: "tok-123", token_type: "bearer" });
    const fs = await import("node:fs/promises");
    const [entry] = await fs.readdir(authDir);
    const file = path.join(authDir, entry);
    await fs.chmod(file, 0o644);
    await fs.chmod(authDir, 0o755);

    const provider = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());

    expect(provider.tokens()).toMatchObject({ access_token: "tok-123" });
    expect(await fileMode(file)).toBe(0o600);
    expect(await fileMode(authDir)).toBe(0o700);
  });

  it("keeps token caches for different endpoints separate", async () => {
    const a = await CliOAuthProvider.fromStore("https://a.example/mcp", noopOnUrl, fileStore());
    const b = await CliOAuthProvider.fromStore("https://b.example/mcp", noopOnUrl, fileStore());
    await a.saveTokens({ access_token: "tok-a", token_type: "bearer" });
    await b.saveTokens({ access_token: "tok-b", token_type: "bearer" });

    const reloaded = await CliOAuthProvider.fromStore("https://a.example/mcp", noopOnUrl, fileStore());
    expect(reloaded.tokens()).toMatchObject({ access_token: "tok-a" });
  });

  it("invalidateCredentials('tokens') clears tokens but keeps client registration", async () => {
    const provider = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    await provider.saveClientInformation({ client_id: "cid-1" });
    await provider.saveTokens({ access_token: "tok", token_type: "bearer" });

    await provider.invalidateCredentials("tokens");

    const reloaded = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    expect(reloaded.tokens()).toBeUndefined();
    expect(reloaded.clientInformation()).toMatchObject({ client_id: "cid-1" });
  });
});

describe("OSD_MCP_CALLBACK_URL override", () => {
  const original = process.env.OSD_MCP_CALLBACK_URL;

  afterEach(() => {
    if (original === undefined) delete process.env.OSD_MCP_CALLBACK_URL;
    else process.env.OSD_MCP_CALLBACK_URL = original;
  });

  it("defaults to the fixed loopback callback", async () => {
    delete process.env.OSD_MCP_CALLBACK_URL;
    const provider = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    expect(provider.redirectUrl).toBe("http://127.0.0.1:8976/callback");
  });

  it("uses a valid loopback override verbatim", async () => {
    process.env.OSD_MCP_CALLBACK_URL = "http://localhost:8080/callback";
    const provider = await CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore());
    expect(provider.redirectUrl).toBe("http://localhost:8080/callback");
  });

  it("rejects a non-loopback override", async () => {
    process.env.OSD_MCP_CALLBACK_URL = "https://evil.example/callback";
    await expect(CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore())).rejects.toThrow("loopback");
  });

  it("rejects a malformed override", async () => {
    process.env.OSD_MCP_CALLBACK_URL = "not a url";
    await expect(CliOAuthProvider.fromStore(ENDPOINT, noopOnUrl, fileStore())).rejects.toThrow("not a URL");
  });
});

describe("authorization URL gate", () => {
  const originalAuthDir = process.env.OSD_AUTH_DIR;
  let authDir: string;
  beforeEach(async () => {
    authDir = await mkdtemp(path.join(tmpdir(), "osd-auth-gate-"));
    process.env.OSD_AUTH_DIR = authDir;
  });
  afterEach(async () => {
    if (originalAuthDir === undefined) delete process.env.OSD_AUTH_DIR;
    else process.env.OSD_AUTH_DIR = originalAuthDir;
    await rm(authDir, { recursive: true, force: true });
  });

  it("accepts https, and plain http only on loopback", () => {
    for (const ok of ["https://auth.brand.example/authorize", "http://127.0.0.1:8976/authorize", "http://localhost/a", "http://[::1]:9/a"]) {
      expect(isSafeAuthorizationUrl(new URL(ok)), ok).toBe(true);
    }
    for (const bad of [
      "http://auth.brand.example/authorize", // plain http off loopback
      "http://10.0.0.1/authorize",
      "file:///etc/passwd",
      "ms-settings:privacy", // custom app scheme handed to the OS
      "smb://fileserver/share",
    ]) {
      expect(isSafeAuthorizationUrl(new URL(bad)), bad).toBe(false);
    }
  });

  it("refuses to hand an unsafe authorization URL to the browser callback", async () => {
    let opened: URL | null = null;
    const provider = await CliOAuthProvider.fromStore(ENDPOINT, (url) => {
      opened = url;
    }, fileStore());
    expect(() => provider.redirectToAuthorization(new URL("file:///etc/passwd"))).toThrow(
      "refusing to open the authorization URL",
    );
    expect(opened).toBeNull();
  });
});
