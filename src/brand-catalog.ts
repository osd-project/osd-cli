import { lookup as dnsLookup } from "node:dns/promises";

import { createGuardedFetch, describeFetchFailure } from "./guarded-fetch.js";

// Re-exported: the SSRF blocklist now lives in net-guard.ts (ipaddr.js-backed),
// shared by brand catalogs, endpoint resolution, and the MCP transport.
export { isBlockedAddress } from "./net-guard.js";
/**
 * Fetches a brand domain's published catalog for verification.
 *
 * The fetch target is attacker-influenceable (the contract types
 * `osd:brandDomain` as a bare string), so this module is deliberately hardened:
 * strict hostname validation, a private/reserved
 * address blocklist at connection time, https-only URL construction, no
 * redirect following, a shared time budget, and a body size cap.
 */

/**
 * Catalog path per contract version. Unknown versions fail closed.
 *
 * 0.1.0 targets the app route `/api/mcp/ai-catalog.json`: the endorsed
 * `/.well-known/` surface is deferred pending the platform hosting decision
 * (a tracked issue), so the app route is the interim endorsement location.
 * OSD 0.3.0 fetches `/.well-known/ard.json`, now routed by the public
 * edge.
 */
export const CATALOG_PATH_BY_CONTRACT_VERSION: Record<string, string> = {
  "0.1.0": "api/mcp/ai-catalog.json",
  "0.3.0": ".well-known/ard.json",
};

export const MAX_CATALOG_BYTES = 1024 * 1024;
export const FETCH_BUDGET_MS = 8000;

export type LookupFn = (hostname: string, options: { all: true }) => Promise<{ address: string; family: number }[]>;

export interface FetchBrandCatalogOptions {
  /** Test seam: DNS resolution cannot be stubbed via vi.stubGlobal. */
  lookup?: LookupFn;
}

export type BrandCatalogOutcome =
  | { kind: "ok"; body: string; catalogUrl: string }
  | { kind: "invalidBrandDomain"; message: string }
  | { kind: "unsupportedContractVersion"; contractVersion: string }
  | { kind: "unreachable"; message: string; catalogUrl?: string };

const RFC1123_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Normalizes a brandDomain to a bare lowercase hostname, or null if it is
 * anything else (IP literal in any radix, userinfo, port, path, unicode,
 * single label, over-length, bad label characters).
 *
 * The URL normalization diff is the load-bearing check: the WHATWG parser
 * canonicalizes every IP-literal form (decimal/hex/octal, short quads), so
 * anything that parses to a different hostname than the input was not a bare
 * hostname.
 */
export function normalizeBrandDomain(input: unknown): string | null {
  if (typeof input !== "string") return null;
  if (!/^[\x21-\x7e]+$/.test(input)) return null; // printable ASCII only
  let host = input.endsWith(".") ? input.slice(0, -1) : input; // strip at most one trailing dot
  host = host.toLowerCase();
  if (host.length === 0 || host.length > 253) return null;

  let parsed: URL;
  try {
    parsed = new URL(`https://${host}`);
  } catch {
    return null;
  }
  if (parsed.hostname !== host) return null;

  const labels = host.split(".");
  if (labels.length < 2) return null; // a brand domain is a real FQDN
  if (!labels.every((label) => RFC1123_LABEL.test(label))) return null;
  if (/^\d+$/.test(labels[labels.length - 1])) return null; // all-numeric TLD (dotted-quad-ish forms)
  return host;
}

function unreachable(message: string, catalogUrl?: string): BrandCatalogOutcome {
  return catalogUrl === undefined
    ? { kind: "unreachable", message }
    : { kind: "unreachable", message, catalogUrl };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Rejects with a timeout error after `ms`; the underlying promise is left dangling (unref'd). */
function raceWithDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (ms <= 0) {
      reject(new Error(`${what} timed out`));
      return;
    }
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Fetches `https://<brandDomain>/<path>` and returns the raw body.
 * Never throws: every failure mode is a classified outcome. Never follows
 * redirects; any 3xx is unreachable (fail-closed until redirect policy is
 * decided).
 */
export async function fetchBrandCatalog(
  brandDomain: unknown,
  contractVersion: string,
  options: FetchBrandCatalogOptions = {},
): Promise<BrandCatalogOutcome> {
  const path = CATALOG_PATH_BY_CONTRACT_VERSION[contractVersion];
  if (path === undefined) {
    return { kind: "unsupportedContractVersion", contractVersion };
  }

  const host = normalizeBrandDomain(brandDomain);
  if (host === null) {
    return {
      kind: "invalidBrandDomain",
      message: `brandDomain ${JSON.stringify(brandDomain)} is not a valid DNS hostname`,
    };
  }

  const catalogUrl = `https://${host}/${path}`;
  const deadline = Date.now() + FETCH_BUDGET_MS;
  const remaining = () => deadline - Date.now();

  const lookup = options.lookup ?? ((hostname: string) => dnsLookup(hostname, { all: true }));

  const guarded = createGuardedFetch(async (hostname) => {
    const addresses = await raceWithDeadline(lookup(hostname, { all: true }), remaining(), `DNS lookup for ${hostname}`);
    return addresses.map((entry) => entry.address);
  });

  try {
    let response: Response;
    try {
      response = await guarded.fetchFn(catalogUrl, {
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, remaining())),
        headers: { accept: "application/json" },
      });
    } catch (cause) {
      // Distinguish a guard refusal (policy), a proxy/TLS failure, and other
      // network errors so "couldn't verify" says WHY it couldn't.
      return unreachable(`could not fetch ${catalogUrl}: ${describeFetchFailure(cause)}`, catalogUrl);
    }

    if (response.status >= 300 && response.status < 400) {
      return unreachable(`${catalogUrl} returned a redirect (HTTP ${response.status}); redirects are not followed`, catalogUrl);
    }
    if (!response.ok) {
      return unreachable(`${catalogUrl} returned HTTP ${response.status}`, catalogUrl);
    }

    const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      return unreachable(`${catalogUrl} returned a non-JSON content-type (${contentType || "none"})`, catalogUrl);
    }

    if (response.body === null) {
      return unreachable(`${catalogUrl} returned no body`, catalogUrl);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        if (remaining() <= 0) {
          await reader.cancel();
          return unreachable(`reading ${catalogUrl} timed out`, catalogUrl);
        }
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_CATALOG_BYTES) {
          await reader.cancel();
          return unreachable(`${catalogUrl} exceeded the ${MAX_CATALOG_BYTES}-byte cap`, catalogUrl);
        }
        chunks.push(value);
      }
    } catch (cause) {
      return unreachable(`could not read ${catalogUrl}: ${errorMessage(cause)}`, catalogUrl);
    }

    return { kind: "ok", body: Buffer.concat(chunks).toString("utf8"), catalogUrl };
  } finally {
    await guarded.close().catch(() => undefined);
  }
}
