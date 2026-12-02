import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent, fetch as undiciFetch } from "undici";

export interface OsdResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface OsdOptions {
  env?: Record<string, string | undefined>;
  /** Called with each stderr chunk as it arrives (e.g. to play the browser). */
  onStderr?: (text: string) => void;
  timeoutMs?: number;
}

/**
 * Runs the CLI under test as a real child process, the way a person or an
 * agent does. The binary is the packed-and-installed release (see
 * global-setup.ts) unless E2E_CLI points elsewhere.
 */
export class OsdCli {
  /** Directory with no-op `open`/`xdg-open` so a sign-in never launches a real browser. */
  private readonly fakeBrowserDir: string;

  constructor(
    private readonly entry: string,
    private readonly baseEnv: Record<string, string>,
  ) {
    this.fakeBrowserDir = mkdtempSync(path.join(tmpdir(), "osd-e2e-browser-"));
    for (const name of ["open", "xdg-open", "browser"]) {
      const file = path.join(this.fakeBrowserDir, name);
      writeFileSync(file, "#!/bin/sh\nexit 0\n");
      chmodSync(file, 0o755);
    }
  }

  run(args: string[], options: OsdOptions = {}): Promise<OsdResult> {
    const env: Record<string, string> = {
      // Hermetic: nothing from the developer's shell leaks in.
      PATH: `${this.fakeBrowserDir}${path.delimiter}${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? tmpdir(),
      BROWSER: path.join(this.fakeBrowserDir, "browser"),
      // Never let the CLI self-update (it would npm-install globally).
      OSD_NO_UPDATE_CHECK: "1",
      ...this.baseEnv,
    };
    for (const [name, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    const [command, commandArgs] = this.entry.endsWith(".js")
      ? [process.execPath, [this.entry, ...args]]
      : [this.entry, args];

    return new Promise((resolve, reject) => {
      const child = spawn(command, commandArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`osd ${args.join(" ")} timed out\n--- stdout\n${stdout}\n--- stderr\n${stderr}`));
      }, options.timeoutMs ?? 30_000);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr += text;
        options.onStderr?.(stderr);
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }
}

/**
 * Plays the browser for `osd mcp --login`: picks the authorization URL the
 * CLI prints to stderr, lets the (auto-approving) authorization server
 * redirect, and delivers that redirect to the CLI's loopback callback.
 * Returns a stderr watcher to pass as `onStderr`, plus a promise that settles
 * once the callback was delivered.
 */
export function browserFor(caCert: string): { onStderr: (stderr: string) => void; done: Promise<void> } {
  const dispatcher = new Agent({ connect: { ca: caCert } });
  let started = false;
  let settle!: { resolve: () => void; reject: (error: unknown) => void };
  const done = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });
  const onStderr = (stderr: string) => {
    if (started) return;
    const match = stderr.match(/Authorize osd-cli with this server:\s+(\S+)/);
    if (!match) return;
    started = true;
    (async () => {
      const authorize = await undiciFetch(match[1], { redirect: "manual", dispatcher });
      const location = authorize.headers.get("location");
      if (authorize.status !== 302 || location === null) {
        throw new Error(`authorization endpoint answered ${authorize.status}: ${await authorize.text()}`);
      }
      const callback = await undiciFetch(location, { redirect: "manual" });
      await callback.text();
    })().then(settle.resolve, settle.reject);
  };
  return { onStderr, done };
}
