import { createSecureServer, type Http2SecureServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { brotliCompressSync } from "node:zlib";
import { readBody, sendJson } from "./http.js";
import type { TlsMaterial } from "./tls.js";

/** A catalog entry as the registry indexes it (OSD contract 0.3.0). */
export interface Listing {
  identifier: string;
  displayName: string;
  type: string;
  url: string;
  "osd:brandName": string;
  "osd:brandDomain": string;
  representativeQueries?: string[];
}

export interface FixtureRegistry {
  url: string;
  /** Search requests received, in order (for asserting what the CLI sent). */
  requests: unknown[];
  close(): Promise<void>;
}

const CONTRACT_VERSION = "0.3.0";

function tokens(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * A contract-0.3.0 search registry, served the way production is: HTTP/2 over
 * TLS with brotli-compressed bodies (a CDN in front of
 * directory.zendesk.com). That transport shape is what broke `osd search`
 * once (undici dispatcher skew), so the fixture keeps it on purpose.
 *
 * Matching is deliberately simple -- any query token found in the brand name,
 * display name, brand domain, or representative queries -- because the CLI
 * makes no ranking decisions; the e2e suite only needs predictable results.
 */
export async function startRegistry(tls: TlsMaterial, listings: Listing[]): Promise<FixtureRegistry> {
  const requests: unknown[] = [];
  let source = "";
  const server: Http2SecureServer = createSecureServer({ key: tls.key, cert: tls.cert, allowHTTP1: true }, async (req, res) => {
    if (req.method !== "POST" || req.url !== "/search") {
      sendJson(res, 404, { errorCode: "NOT_FOUND", message: "not found" });
      return;
    }
    let body: { query?: { text?: string; filter?: Record<string, string | string[]> } };
    try {
      body = JSON.parse((await readBody(req)).toString("utf8"));
    } catch {
      sendJson(res, 400, { errorCode: "INVALID_ARGUMENT", message: "body is not JSON" });
      return;
    }
    requests.push(body);
    const queryTokens = new Set(tokens(body.query?.text ?? ""));
    const brandFilter = body.query?.filter?.["osd:brandDomain"];
    const results = listings
      .filter((listing) => {
        if (brandFilter === undefined) return true;
        const wanted = Array.isArray(brandFilter) ? brandFilter : [brandFilter];
        return wanted.includes(listing["osd:brandDomain"]);
      })
      .map((listing) => {
        const haystack = new Set(
          tokens(
            [listing["osd:brandName"], listing.displayName, listing["osd:brandDomain"], ...(listing.representativeQueries ?? [])].join(" "),
          ),
        );
        const hits = [...queryTokens].filter((token) => haystack.has(token)).length;
        return { listing, score: queryTokens.size === 0 ? 0 : Math.round((100 * hits) / queryTokens.size) };
      })
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .map(({ listing, score }) => ({
        "@context": { osd: "https://openservicedirectory.org/ns#" },
        ...listing,
        score,
        source,
      }));

    const payload = brotliCompressSync(Buffer.from(JSON.stringify({ results })));
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-encoding": "br",
      "osd-contract-version": CONTRACT_VERSION,
      vary: "OSD-Accept-Contract-Version, Accept-Encoding",
    });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `https://localhost:${(server.address() as AddressInfo).port}`;
  source = `${url}/search`;
  return {
    url,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
