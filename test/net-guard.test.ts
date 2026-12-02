import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isAllowedAddress,
  resolveNetPolicy,
  resolvePublicAddresses,
  type AddressLookup,
} from "../src/net-guard.js";

/**
 * Policy unit tests for the SSRF guard: the allow rules, the explicit
 * OSD_ALLOW_PRIVATE exception, and the split-horizon (mixed-answer)
 * filtering that keeps private network users working without ever dialing a private
 * address by default.
 */

const PUBLIC = "216.198.54.12";
const PRIVATE = "10.0.0.1";
const LOOPBACK = "127.0.0.1";

beforeEach(() => vi.stubEnv("OSD_ALLOW_PRIVATE", undefined));
afterEach(() => vi.unstubAllEnvs());

function lookupReturning(...addresses: string[]): AddressLookup {
  return async () => addresses;
}

describe("isAllowedAddress", () => {
  it("allows public unicast by default and blocks private and loopback", () => {
    expect(isAllowedAddress(PUBLIC)).toBe(true);
    expect(isAllowedAddress(PRIVATE)).toBe(false);
    expect(isAllowedAddress(LOOPBACK)).toBe(false);
  });

  it("opens loopback only via the allowLoopback test seam", () => {
    expect(isAllowedAddress(LOOPBACK, { allowLoopback: true })).toBe(true);
    expect(isAllowedAddress(PRIVATE, { allowLoopback: true })).toBe(false);
  });

  it("opens everything blocked via the allowPrivate escape hatch", () => {
    expect(isAllowedAddress(PRIVATE, { allowPrivate: true })).toBe(true);
    expect(isAllowedAddress(LOOPBACK, { allowPrivate: true })).toBe(true);
    expect(isAllowedAddress(PUBLIC, { allowPrivate: true })).toBe(true);
  });
});

describe("resolvePublicAddresses", () => {
  const url = new URL("https://internal.example/mcp");

  it("returns only the dialable subset of a mixed answer (split-horizon DNS)", async () => {
    const outcome = await resolvePublicAddresses(
      url,
      lookupReturning(PRIVATE, PUBLIC),
      { allowPrivate: false },
    );
    expect(outcome).toEqual({ ok: true, addresses: [PUBLIC] });
  });

  it("refuses a name whose every address is blocked, naming the remedy", async () => {
    const outcome = await resolvePublicAddresses(
      url,
      lookupReturning(PRIVATE, "192.168.1.1"),
      { allowPrivate: false },
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error).toContain("resolves to private address 10.0.0.1");
    expect(outcome.error).toContain("OSD_ALLOW_PRIVATE");
  });

  it("returns every address of a private-only name when the escape hatch is on", async () => {
    const outcome = await resolvePublicAddresses(
      url,
      lookupReturning(PRIVATE),
      { allowPrivate: true },
    );
    expect(outcome).toEqual({ ok: true, addresses: [PRIVATE] });
  });

  it("refuses a private IP literal, and allows it with the escape hatch", async () => {
    const literal = new URL(`https://${PRIVATE}:8080/mcp`);
    const refused = await resolvePublicAddresses(literal, lookupReturning(), {
      allowPrivate: false,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error).toContain("refusing to fetch private address 10.0.0.1");
      expect(refused.error).toContain("OSD_ALLOW_PRIVATE");
    }

    const allowed = await resolvePublicAddresses(literal, lookupReturning(), {
      allowPrivate: true,
    });
    expect(allowed).toEqual({ ok: true, addresses: [PRIVATE] });
  });

  it("keeps the loopback test seam narrow: private ranges stay blocked", async () => {
    const outcome = await resolvePublicAddresses(
      url,
      lookupReturning(PRIVATE, LOOPBACK),
      { allowLoopback: true, allowPrivate: false },
    );
    expect(outcome).toEqual({ ok: true, addresses: [LOOPBACK] });
  });
});

describe("resolveNetPolicy", () => {
  it("refuses private targets by default", () => {
    expect(resolveNetPolicy({})).toEqual({ allowLoopback: false, allowPrivate: false });
  });

  it.each(["1", "true"])("allows private targets only with OSD_ALLOW_PRIVATE=%s", (value) => {
    vi.stubEnv("OSD_ALLOW_PRIVATE", value);
    expect(resolveNetPolicy({})).toEqual({ allowLoopback: false, allowPrivate: true });
  });

  it.each(["", "0", "false", "yes", "TRUE"])("refuses private targets with OSD_ALLOW_PRIVATE=%j", (value) => {
    vi.stubEnv("OSD_ALLOW_PRIVATE", value);
    expect(resolveNetPolicy({}).allowPrivate).toBe(false);
  });

  it("lets an explicit policy win over the environment in both directions", () => {
    expect(resolveNetPolicy({ allowPrivate: true }).allowPrivate).toBe(true);
    vi.stubEnv("OSD_ALLOW_PRIVATE", "1");
    expect(resolveNetPolicy({ allowPrivate: false }).allowPrivate).toBe(false);
  });
});
