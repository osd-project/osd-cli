import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Agent, fetch as undiciFetch } from "undici";
import { browserFor } from "./harness/cli.js";
import { brands, listingsFor } from "./harness/fixtures.js";
import { startStack, type Stack } from "./harness/stack.js";

/**
 * End to end over MCP: the released CLI binary against a local stack -- a
 * registry, brand-hosted MCP server cards, SDK MCP servers, and an OAuth
 * authorization server -- following the path a personal assistant takes:
 * search a brand, take the listing URL, list tools, call one, sign in.
 */

const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

let stack: Stack;

beforeAll(async () => {
  stack = await startStack(brands, listingsFor);
});

afterAll(async () => {
  await stack?.stop();
});

describe("installed CLI", () => {
  it("reports the version it was packed at", async () => {
    const result = await stack.osd.run(["--version"]);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(version);
  });
});

describe("osd search", () => {
  it("finds a brand over HTTP/2 + brotli and prints the listing", async () => {
    const result = await stack.osd.run(["search", "bookstore"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("BookStore Support");
    expect(result.stdout).toContain("urn:air:localhost:support:bookstore");
  });

  it("returns schema-valid JSON for agents", async () => {
    const result = await stack.osd.run(["search", "anvil", "--json"]);
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as { results: Array<{ identifier: string; url: string }> };
    expect(body.results.map((entry) => entry.identifier)).toEqual(["urn:air:localhost:support:acme"]);
    expect(body.results[0].url).toBe(stack.brands.cardUrl("acme"));
  });

  it("exits Unreachable (4) when the registry is down", async () => {
    const result = await stack.osd.run(["search", "bookstore"], {
      env: { OSD_REGISTRY_URL: `https://localhost:${await freePort()}` },
    });
    expect(result.code).toBe(4);
    expect(result.stderr).toMatch(/could not reach/);
  });
});

describe("osd mcp (public server)", () => {
  it("follows the agent path: search, then list tools at the listed URL", async () => {
    const search = await stack.osd.run(["search", "bookstore", "--json"]);
    const listingUrl = (JSON.parse(search.stdout) as { results: Array<{ url: string }> }).results[0].url;

    const result = await stack.osd.run(["mcp", listingUrl, "--json"], { env: { OSD_ALLOW_PRIVATE: "1" } });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as {
      server: { name: string; version: string };
      endpoint: string;
      tools: Array<{ name: string }>;
    };
    expect(body.server).toMatchObject({ name: "bookstore-support", version: "1.0.0" });
    expect(body.endpoint).toBe(stack.brands.endpointUrl("bookstore"));
    expect(body.tools.map((tool) => tool.name).sort()).toEqual(["request_customer_support", "search_articles"]);
  });

  it("resolves a card to its endpoint without connecting (--resolve-only)", async () => {
    const result = await stack.osd.run(["mcp", stack.brands.cardUrl("bookstore"), "--resolve-only"], { env: { OSD_ALLOW_PRIVATE: "1" } });
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(stack.brands.endpointUrl("bookstore"));
  });

  it("accepts the endpoint URL directly, not just the card", async () => {
    const result = await stack.osd.run(["mcp", stack.brands.endpointUrl("bookstore")], { env: { OSD_ALLOW_PRIVATE: "1" } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Connected to bookstore-support v1.0.0");
    expect(result.stdout).toContain("2 tool(s):");
  });

  it("calls a tool and prints its result", async () => {
    const result = await stack.osd.run([
      "mcp",
      stack.brands.cardUrl("bookstore"),
      "--call",
      "search_articles",
      "--args",
      JSON.stringify({ query: "late delivery" }),
    ], { env: { OSD_ALLOW_PRIVATE: "1" } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('1 article found for \\"late delivery\\"');
  });

  it("fails cleanly on an unknown tool", async () => {
    const result = await stack.osd.run(["mcp", stack.brands.cardUrl("bookstore"), "--call", "no_such_tool"], { env: { OSD_ALLOW_PRIVATE: "1" } });
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/no_such_tool/);
  });
});

describe("osd mcp (OAuth-protected server)", () => {
  it("reports auth-required with --no-auth instead of signing in", async () => {
    const result = await stack.osd.run(["mcp", stack.brands.cardUrl("acme"), "--no-auth"], {
      env: { OSD_AUTH_DIR: stack.freshAuthDir(), OSD_ALLOW_PRIVATE: "1" },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/requires authorization/);
  });

  it("signs in (DCR + PKCE + loopback callback), then reuses the cached token", async () => {
    const authDir = stack.freshAuthDir();
    const callbackUrl = `http://127.0.0.1:${await freePort()}/callback`;
    const env = { OSD_AUTH_DIR: authDir, OSD_MCP_CALLBACK_URL: callbackUrl, OSD_ALLOW_PRIVATE: "1" };
    const before = { ...stack.brands.oauth };

    const browser = browserFor(stack.tls.cert);
    const signIn = await stack.osd.run(["mcp", stack.brands.cardUrl("acme"), "--login"], {
      env,
      onStderr: browser.onStderr,
    });
    await browser.done;
    expect(signIn.code, signIn.stderr).toBe(0);
    expect(signIn.stdout).toContain("Connected to acme-support v1.0.0");
    expect(stack.brands.oauth.registrations - before.registrations).toBe(1);
    expect(stack.brands.oauth.tokensIssued - before.tokensIssued).toBe(1);

    // Second run: no browser, no new sign-in -- the cached token is enough.
    const cached = await stack.osd.run(["mcp", stack.brands.cardUrl("acme"), "--no-auth"], { env });
    expect(cached.code, cached.stderr).toBe(0);
    expect(cached.stdout).toContain("Connected to acme-support v1.0.0");
    expect(stack.brands.oauth.authorizeRequests - before.authorizeRequests).toBe(1);

    const freshBrowser = browserFor(stack.tls.cert);
    const fresh = await stack.osd.run(["mcp", stack.brands.cardUrl("acme"), "--login"], {
      env, onStderr: freshBrowser.onStderr,
    });
    await freshBrowser.done;
    expect(fresh.code, fresh.stderr).toBe(0);
    expect(stack.brands.oauth.authorizeRequests - before.authorizeRequests).toBe(2);
    expect(stack.brands.oauth.deviceRequests - before.deviceRequests).toBe(0);
  });

  it("prefers advertised device sign-in, connects to MCP, and reuses the token", async () => {
    const deviceStack = await startStack(brands, listingsFor, { deviceAuthorization: true });
    try {
      const env = { OSD_AUTH_DIR: deviceStack.freshAuthDir(), OSD_ALLOW_PRIVATE: "1" };
      const before = { ...deviceStack.brands.oauth };
      const unattended = await deviceStack.osd.run(["mcp", deviceStack.brands.cardUrl("acme")], { env });
      expect(unattended.code).toBe(1);
      expect(unattended.stderr).toContain("--login");
      expect(deviceStack.brands.oauth.registrations - before.registrations).toBe(0);
      expect(deviceStack.brands.oauth.deviceRequests - before.deviceRequests).toBe(0);

      let verificationUrl: string | undefined;
      const signIn = deviceStack.osd.run(["mcp", deviceStack.brands.cardUrl("acme"), "--login", "--json"], {
        env,
        onStderr: (text) => { verificationUrl = text.match(/Authorize osd-cli by visiting:\s+(\S+)/)?.[1]; },
      });
      const approve = async (previousPolls = before.devicePolls) => {
        await vi.waitFor(() => {
          expect(verificationUrl).toBeDefined();
          expect(deviceStack.brands.oauth.devicePolls).toBeGreaterThan(previousPolls);
        }, { timeout: 10_000 });
        const dispatcher = new Agent({ connect: { ca: deviceStack.tls.cert } });
        try {
          const response = await undiciFetch(verificationUrl!, { dispatcher });
          expect(response.status).toBe(200);
          await response.text();
        } finally {
          await dispatcher.destroy();
        }
      };
      const [result] = await Promise.all([signIn, approve()]);
      expect(result.code, result.stderr).toBe(0);
      const body = JSON.parse(result.stdout) as { tools: Array<{ name: string }> };
      expect(body.tools.map((tool) => tool.name)).toContain("search_articles");
      expect(result.stderr).toContain("Enter code:");
      expect(result.stdout + result.stderr).not.toMatch(/access_token|refresh_token|device_code=/);
      expect(deviceStack.brands.oauth.deviceRequests - before.deviceRequests).toBe(1);
      expect(deviceStack.brands.oauth.devicePolls - before.devicePolls).toBeGreaterThanOrEqual(2);
      expect(deviceStack.brands.oauth.authorizeRequests - before.authorizeRequests).toBe(0);

      const cached = await deviceStack.osd.run(["mcp", deviceStack.brands.cardUrl("acme"), "--no-auth"], { env });
      expect(cached.code, cached.stderr).toBe(0);
      expect(cached.stdout).toContain("Connected to acme-support");
      expect(deviceStack.brands.oauth.deviceRequests - before.deviceRequests).toBe(1);

      verificationUrl = undefined;
      const previousPolls = deviceStack.brands.oauth.devicePolls;
      const again = deviceStack.osd.run(["mcp", deviceStack.brands.cardUrl("acme"), "--login"], {
        env,
        onStderr: (text) => { verificationUrl = text.match(/Authorize osd-cli by visiting:\s+(\S+)/)?.[1]; },
      });
      const [againResult] = await Promise.all([again, approve(previousPolls)]);
      expect(againResult.code, againResult.stderr).toBe(0);
      expect(deviceStack.brands.oauth.deviceRequests - before.deviceRequests).toBe(2);
    } finally {
      await deviceStack.stop();
    }
  });
});

describe("SSRF guard (default policy)", () => {
  it("refuses a target that resolves to loopback, before connecting", async () => {
    const result = await stack.osd.run(["mcp", stack.brands.cardUrl("bookstore")]);
    expect(result.code).toBe(4);
    expect(result.stderr).toMatch(/refusing to fetch localhost: it resolves to private address/);
  });
});
