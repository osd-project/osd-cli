import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/client";

export interface AuthRecord {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
}

export type AuthRunner = (command: string, args: string[], input?: string) => Promise<string>;

interface AuthStoreOptions {
  runner?: AuthRunner;
  platform?: NodeJS.Platform;
  chmod?: (file: string, mode: number) => Promise<void>;
  stat?: (file: string) => Promise<Stats>;
  aclProbe?: (file: string) => Promise<string>;
}

const run: AuthRunner = (command, args, input) => new Promise((resolve, reject) => {
  const child = execFile(command, args, { encoding: "utf8", timeout: 15_000 }, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stderr }));
    else resolve(stdout);
  });
  child.stdin?.on("error", () => undefined); // An early process exit can close stdin before the write.
  child.stdin?.end(input ?? "");
});

function account(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
}

function parseRecord(payload: string): AuthRecord {
  const value = JSON.parse(payload) as AuthRecord | null;
  return value !== null && typeof value === "object"
    ? { clientInformation: value.clientInformation, tokens: value.tokens }
    : {};
}

const powershellArgs = (script: string): string[] => [
  "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
  `$ErrorActionPreference = 'Stop'; [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); ${script}`,
];

export class AuthStore {
  private readonly dir = process.env.OSD_AUTH_DIR ?? path.join(homedir(), ".osd", "auth");
  private readonly platform: NodeJS.Platform;
  private readonly runner: AuthRunner;
  private readonly changeMode: (file: string, mode: number) => Promise<void>;
  private readonly fileStat: (file: string) => Promise<Stats>;

  constructor(private readonly options: AuthStoreOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.runner = options.runner ?? run;
    this.changeMode = options.chmod ?? chmod;
    this.fileStat = options.stat ?? stat;
  }

  private file(key: string): string {
    return path.join(this.dir, `${key}.json`);
  }

  private async vault(action: "read" | "write" | "delete", key: string, payload?: string): Promise<{ available: boolean; payload?: string; removed?: boolean }> {
    let command: string;
    let args: string[];
    let input: string | undefined;
    if (this.platform === "darwin") {
      command = "security";
      args = [action === "read" ? "find-generic-password" : action === "write" ? "add-generic-password" : "delete-generic-password", "-s", "osd-cli", "-a", key];
      if (action === "read") args.push("-w");
      // shortcut: password is briefly visible in process arguments via -w, switch to a native keychain API if that window matters
      if (action === "write") args.push("-U", "-w", payload!);
    } else if (this.platform === "linux") {
      command = "secret-tool";
      args = [action === "read" ? "lookup" : action === "write" ? "store" : "clear"];
      if (action === "write") args.push("--label=osd-cli");
      args.push("service", "osd-cli", "account", key);
      if (action === "write") input = payload;
    } else if (this.platform === "win32") {
      command = "powershell.exe";
      const operation = action === "write"
        ? `try { $vault.Remove($vault.Retrieve('osd-cli', '${key}')) } catch { if ($_.Exception.GetBaseException().HResult -ne -2147023728) { throw } }; ` +
          `$vault.Add([Windows.Security.Credentials.PasswordCredential]::new('osd-cli', '${key}', [Console]::In.ReadToEnd()))`
        : `$credential = $vault.Retrieve('osd-cli', '${key}'); ${action === "read" ? "$credential.RetrievePassword(); [Console]::Out.Write($credential.Password)" : "$vault.Remove($credential)"}`;
      args = powershellArgs(
        `[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]; ` +
        `$vault = [Windows.Security.Credentials.PasswordVault]::new(); ` +
        `try { ${operation} } catch { if ($_.Exception.GetBaseException().HResult -eq -2147023728) { exit 44 }; exit 1 }`,
      );
      if (action === "write") input = payload;
    } else {
      return { available: false };
    }
    try {
      return { available: true, payload: await this.runner(command, args, input), removed: action === "delete" };
    } catch (error) {
      const { code, stderr = "" } = error as { code?: string | number; stderr?: string };
      if (code === "ENOENT" || code === 127 || /(?:command|executable|program).*not found/i.test(stderr)) return { available: false };
      if (action !== "write" && (code === 44 || (this.platform === "linux" && code === 1 && stderr.trim() === ""))) return { available: true };
      // execFile errors can contain the full command, including macOS's -w secret.
      throw new Error(`Could not ${action} OAuth credentials in the system vault.`);
    }
  }

  private async ensurePrivate(file: string, directory: boolean): Promise<void> {
    if (this.platform === "win32") {
      const text = this.options.aclProbe
        ? await this.options.aclProbe(file)
        : await this.runner("powershell.exe", powershellArgs(
          `$acl = Get-Acl -LiteralPath ([Console]::In.ReadToEnd()); ` +
          `$sid = [System.Security.Principal.SecurityIdentifier]; ` +
          `@{ owner = $acl.GetOwner($sid).Value; access = @($acl.Access | ForEach-Object { ` +
          `@{ identity = $_.IdentityReference.Translate($sid).Value; type = $_.AccessControlType.ToString() } }) } | ConvertTo-Json -Depth 4 -Compress`,
        ), file);
      const acl = JSON.parse(text) as { owner?: string; access?: { identity: string; type: string }[] };
      const allowed = [acl.owner, "S-1-5-18", "S-1-5-32-544"];
      const broad = ["S-1-1-0", "S-1-5-32-545", "S-1-5-11"];
      if (!acl.owner || !Array.isArray(acl.access) || acl.access.length === 0 ||
          acl.access.some((ace) => !["Allow", "Deny"].includes(ace.type) ||
            (ace.type === "Allow" && (broad.includes(ace.identity) || !allowed.includes(ace.identity))))) {
        throw new Error(`OAuth cache must be private: ${file}`);
      }
      return;
    }
    await this.changeMode(file, directory ? 0o700 : 0o600);
    const info = await this.fileStat(file);
    if ((info.mode & 0o077) !== 0 || (directory ? !info.isDirectory() : !info.isFile())) {
      throw new Error(`OAuth cache must be private: ${file}`);
    }
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new Error(`OAuth cache must be private: ${file}`);
    }
  }

  private async prepareDirectory(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.ensurePrivate(this.dir, true);
  }

  private async removeFile(key: string): Promise<boolean> {
    try {
      await unlink(this.file(key));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return false;
    }
  }

  private async markVault(key: string): Promise<void> {
    // Remove legacy plaintext even if this directory cannot hold a private marker.
    await this.removeFile(key);
    try {
      await this.prepareDirectory();
    } catch {
      return; // The vault save succeeded; targeted logout can still delete by hash.
    }
    await writeFile(this.file(key), '{"storage":"keychain"}', { mode: 0o600 });
    await this.ensurePrivate(this.file(key), false);
  }

  private async migrate(key: string, record: AuthRecord): Promise<void> {
    try {
      if ((await this.vault("write", key, JSON.stringify(record))).available) await this.markVault(key);
    } catch {
      // A failed vault migration must not prevent use of the private legacy cache.
    }
  }

  async read(endpoint: string, { migrate = true }: { migrate?: boolean } = {}): Promise<AuthRecord> {
    const key = account(endpoint);
    const stored = await this.vault("read", key);
    if (stored.payload) {
      let record: AuthRecord;
      try { record = parseRecord(stored.payload); } catch { return {}; }
      if (migrate) await this.markVault(key);
      return record;
    }
    let record: AuthRecord;
    try {
      await this.ensurePrivate(this.dir, true);
      await this.ensurePrivate(this.file(key), false);
      record = parseRecord(await readFile(this.file(key), "utf8"));
    } catch {
      return {};
    }
    if (migrate && stored.available && (record.tokens || record.clientInformation)) await this.migrate(key, record);
    return record;
  }

  async write(endpoint: string, record: AuthRecord): Promise<void> {
    const key = account(endpoint);
    const payload = JSON.stringify(record);
    if ((await this.vault("write", key, payload)).available) {
      await this.markVault(key);
      return;
    }
    await this.prepareDirectory();
    try {
      await this.fileStat(this.file(key));
      await this.ensurePrivate(this.file(key), false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeFile(this.file(key), payload, { mode: 0o600 });
    try {
      await this.ensurePrivate(this.file(key), false);
    } catch (error) {
      await this.removeFile(key);
      throw error;
    }
  }

  private async deleteAccount(key: string): Promise<boolean> {
    let removed = false;
    try {
      removed = (await this.vault("delete", key)).removed === true;
    } finally {
      removed = await this.removeFile(key) || removed;
    }
    return removed;
  }

  async delete(endpoint: string): Promise<boolean> {
    return this.deleteAccount(account(endpoint));
  }

  async deleteAll(): Promise<boolean> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    const removed = await Promise.all(entries.filter((entry) => /^[a-f0-9]{16}\.json$/.test(entry))
      .map((entry) => this.deleteAccount(entry.slice(0, 16))));
    return removed.some(Boolean);
  }
}
