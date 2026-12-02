import type { BrandHost, BrandSpec } from "./brand-host.js";
import type { Listing } from "./registry.js";

/**
 * Shared fixture data for the e2e stack: which brands exist and how the
 * registry lists them. Scenarios (mcp.e2e.ts, a2a.e2e.ts, ...) compose these
 * instead of redeclaring them; the mechanism lives in the harness modules.
 */

export const MCP_CARD_TYPE = "application/mcp-server-card+json";

/** One public brand and one OAuth-protected brand. */
export const brands: BrandSpec[] = [
  { slug: "bookstore", serverName: "bookstore-support" },
  { slug: "acme", serverName: "acme-support", protected: true },
];

/** Registry listings pointing at the booted brand host (ephemeral ports). */
export function listingsFor(host: BrandHost): Listing[] {
  return [
    {
      identifier: "urn:air:localhost:support:bookstore",
      displayName: "BookStore Support",
      type: MCP_CARD_TYPE,
      url: host.cardUrl("bookstore"),
      "osd:brandName": "BookStore",
      "osd:brandDomain": "localhost",
      representativeQueries: ["Where is my book order?"],
    },
    {
      identifier: "urn:air:localhost:support:acme",
      displayName: "Acme Support",
      type: MCP_CARD_TYPE,
      url: host.cardUrl("acme"),
      "osd:brandName": "Acme",
      "osd:brandDomain": "localhost",
      representativeQueries: ["How do I return an anvil?"],
    },
  ];
}
