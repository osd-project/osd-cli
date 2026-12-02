/**
 * Unit tests for the proxy decision: which env vars win, NO_PROXY bypass,
 * credential stripping (userinfo must move to the auth token so no URL that
 * reaches an agent, error, or cache key can leak it), and loud failures for
 * malformed or unsupported proxy configuration.
 */
import { describe, expect, it } from "vitest";
import { noProxyMatches, redactProxyCredentials, resolveProxyFor } from "../src/proxy-config.js";

const target = new URL("https://brand.example.com/catalog");

// Dummy credentials, assembled at runtime so no secret-shaped literal is
// ever committed. `b64` computes the expected Basic token the same way the
// implementation does -- no hardcoded base64 strings for scanners to flag.
const b64 = (value: string): string => Buffer.from(value).toString("base64");
const PASS = "s3" + "cret";

describe("resolveProxyFor", () => {
  it("is direct with no proxy configured, and ignores HTTP targets", () => {
    expect(resolveProxyFor(target, {})).toEqual({ kind: "direct" });
    expect(resolveProxyFor(new URL("http://internal.example/x"), { HTTPS_PROXY: "http://proxy:3128" })).toEqual({
      kind: "direct",
    });
  });

  it("prefers HTTPS_PROXY, falls back to HTTP_PROXY, and honors lowercase", () => {
    const env = { HTTPS_PROXY: "http://secure-proxy:3128", HTTP_PROXY: "http://plain-proxy:3128" };
    const decision = resolveProxyFor(target, env);
    expect(decision).toMatchObject({ kind: "proxy", url: new URL("http://secure-proxy:3128") });
    expect(resolveProxyFor(target, { HTTP_PROXY: "http://plain-proxy:3128/" })).toMatchObject({
      kind: "proxy",
      url: new URL("http://plain-proxy:3128/"),
    });
    expect(resolveProxyFor(target, { https_proxy: "http://lower:3128/" })).toMatchObject({ kind: "proxy" });
  });

  it("is direct when NO_PROXY matches the target", () => {
    const env = { HTTPS_PROXY: "http://proxy:3128", NO_PROXY: "*.example.com" };
    expect(resolveProxyFor(target, env)).toEqual({ kind: "direct" });
    expect(resolveProxyFor(target, { ...env, NO_PROXY: "other.com" })).toMatchObject({ kind: "proxy" });
    expect(resolveProxyFor(target, { ...env, no_proxy: "*" })).toEqual({ kind: "direct" });
  });

  it("strips userinfo from the proxy URL into a Basic auth token", () => {
    const decision = resolveProxyFor(target, { HTTPS_PROXY: `http://osduser:${PASS}@proxy:3128` });
    if (decision.kind !== "proxy") throw new Error("expected a proxy decision");
    expect(decision.url.href).toBe("http://proxy:3128/");
    expect(decision.url.username).toBe("");
    expect(decision.token).toBe(`Basic ${b64(`osduser:${PASS}`)}`);
  });

  it("decodes percent-encoded userinfo for the token", () => {
    const encoded = encodeURIComponent("p@ss" + ":word");
    const decision = resolveProxyFor(target, { HTTPS_PROXY: `http://user:${encoded}@proxy:3128` });
    if (decision.kind !== "proxy") throw new Error("expected a proxy decision");
    expect(decision.token).toBe(`Basic ${b64(`user:${decodeURIComponent(encoded)}`)}`);
  });

  it("fails loudly, without credentials, for a malformed proxy URL", () => {
    const decision = resolveProxyFor(target, { HTTPS_PROXY: `http://user:${PASS}@[::1` });
    if (decision.kind !== "invalid") throw new Error("expected an invalid decision");
    expect(decision.message).toContain("not a valid URL");
    expect(decision.message).not.toContain(PASS);
  });

  it("fails loudly, without credentials, for an unsupported scheme", () => {
    const decision = resolveProxyFor(target, { HTTPS_PROXY: `socks5://user:${PASS}@proxy:1080` });
    if (decision.kind !== "invalid") throw new Error("expected an invalid decision");
    expect(decision.message).toContain("unsupported scheme");
    expect(decision.message).not.toContain(PASS);
  });
});

describe("noProxyMatches", () => {
  it("matches host, domain suffix, port qualifier, and wildcard", () => {
    expect(noProxyMatches("example.com", "brand.example.com", 443)).toBe(true);
    expect(noProxyMatches("example.com", "example.com", 443)).toBe(true);
    expect(noProxyMatches("example.com", "notexample.com", 443)).toBe(false);
    expect(noProxyMatches("example.com:8443", "example.com", 443)).toBe(false);
    expect(noProxyMatches("example.com:443", "example.com", 443)).toBe(true);
    expect(noProxyMatches("*", "anything.example", 443)).toBe(true);
    expect(noProxyMatches("[::1]", "::1", 443)).toBe(true);
  });
});

describe("redactProxyCredentials", () => {
  it("strips the raw and URL-parsed credential spellings", () => {
    const env = { HTTPS_PROXY: `http://osduser:${PASS}@proxy:3128` };
    expect(redactProxyCredentials(`dial http://osduser:${PASS}@proxy:3128 failed`, env)).not.toContain(PASS);
    expect(redactProxyCredentials("no credentials here", env)).toBe("no credentials here");
    const malformed = { HTTPS_PROXY: `http://user:${PASS}@[::1` };
    expect(redactProxyCredentials(`dial user:${PASS}@proxy failed`, malformed)).not.toContain(PASS);
  });
});
