import { describe, expect, it } from "vitest";
import {
  formatHumanError,
  formatHumanSearchResponse,
  formatHumanVerifyOutcome,
  verdictName,
  verificationNote,
} from "../src/format.js";
import { ABSENT } from "../src/verify.js";
import type { SearchResponse } from "../src/format.js";

describe("formatHumanSearchResponse", () => {
  it("reports zero results plainly", () => {
    expect(formatHumanSearchResponse({ results: [] })).toBe("No results.");
  });

  it("lists every result without selecting one", () => {
    const response: SearchResponse = {
      results: [
        {
          identifier: "urn:air:example.com:support:assistant",
          displayName: "Example Support Assistant",
          type: "application/mcp-server-card+json",
          url: "https://support.example.com/.well-known/mcp-server-card.json",
          capabilities: ["osd.ask", "osd.resolve"],
          score: 96,
          source: "https://registry.example.com/api/",
        },
      ],
    };

    const output = formatHumanSearchResponse(response);
    expect(output).toContain("1 result(s):");
    expect(output).toContain("Example Support Assistant (urn:air:example.com:support:assistant)");
    expect(output).toContain("score:        96");
    expect(output).toContain("capabilities: osd.ask, osd.resolve");
  });

  it("surfaces referrals instead of dropping them", () => {
    const response: SearchResponse = {
      results: [],
      referrals: [
        {
          identifier: "upstream-registry",
          displayName: "Upstream Registry",
          type: "application/ai-registry+json",
          url: "https://upstream.example.com/",
        },
      ],
    };

    const output = formatHumanSearchResponse(response);
    expect(output).toContain("1 referral(s):");
    expect(output).toContain("Upstream Registry (upstream-registry)");
  });
});

describe("formatHumanError", () => {
  it("prints the error code and message without a stack trace", () => {
    const line = formatHumanError(406, {
      errorCode: "UNSUPPORTED_CONTRACT_VERSION",
      message: "The requested OSD contract version is not supported.",
    });
    expect(line).toBe(
      "Error: UNSUPPORTED_CONTRACT_VERSION (HTTP 406): The requested OSD contract version is not supported.",
    );
  });
});

describe("verification rendering", () => {
  it("renders a per-result verification annotation with the disclosure note", () => {
    const response: SearchResponse = {
      results: [
        {
          identifier: "urn:air:brand.example.com:support:mcp-server",
          displayName: "Example Support",
          type: "application/mcp-server-card+json",
          url: "https://brand.example.com/api/mcp/server-card",
          score: 96,
          source: "https://registry.example.com/search",
          verification: {
            verdict: "verified",
            catalogUrl: "https://brand.example.com/api/mcp/ai-catalog.json",
          },
        },
      ],
    };

    const output = formatHumanSearchResponse(response);
    expect(output).toContain("verification: verified");
    expect(output).toContain(
      "note: verdict is a structural match against https://brand.example.com/api/mcp/ai-catalog.json only; no cryptographic validation performed.",
    );
  });

  it("renders an unreachable annotation with its detail and no note", () => {
    const response: SearchResponse = {
      results: [
        {
          identifier: "urn:air:brand.example.com:support:mcp-server",
          displayName: "Example Support",
          type: "application/mcp-server-card+json",
          score: 96,
          source: "https://registry.example.com/search",
          verification: { verdict: "unreachable", detail: "returned HTTP 404" },
        },
      ],
    };

    const output = formatHumanSearchResponse(response);
    expect(output).toContain("verification: unreachable");
    expect(output).toContain("detail: returned HTTP 404");
    expect(output).not.toContain("note:");
  });
});

describe("formatHumanVerifyOutcome", () => {
  it("renders verified with the disclosure note", () => {
    const output = formatHumanVerifyOutcome({
      kind: "verified",
      catalogUrl: "https://brand.example.com/api/mcp/ai-catalog.json",
    });
    expect(output).toContain("Verification: verified");
    expect(output).toContain("no cryptographic validation performed.");
  });

  it("renders mismatch with a neutral field-level diff", () => {
    const output = formatHumanVerifyOutcome({
      kind: "mismatch",
      catalogUrl: "https://brand.example.com/api/mcp/ai-catalog.json",
      diff: [{ path: "/url", registryValue: "https://a.example.com/x", brandValue: "https://a.example.com/y" }],
    });
    expect(output).toContain("Verification: mismatch: 1 field(s) differ");
    expect(output).toContain('/url: registry="https://a.example.com/x" brand="https://a.example.com/y"');
    expect(output).not.toMatch(/fraud|malicious|suspicious/i);
  });

  it("renders no_match and unreachable", () => {
    expect(
      formatHumanVerifyOutcome({ kind: "noMatch", catalogUrl: "https://brand.example.com/api/mcp/ai-catalog.json" }),
    ).toContain("Verification: no_match");
    expect(formatHumanVerifyOutcome({ kind: "unreachable", message: "returned HTTP 404" })).toBe(
      "Verification: unreachable: returned HTTP 404",
    );
  });

  it("maps outcome kinds to the machine-readable verdict vocabulary", () => {
    expect(verdictName("verified")).toBe("verified");
    expect(verdictName("mismatch")).toBe("mismatch");
    expect(verdictName("noMatch")).toBe("no_match");
    expect(verdictName("unreachable")).toBe("unreachable");
  });

  it("renders the ABSENT marker for present-on-one-side diffs", () => {
    const output = formatHumanVerifyOutcome({
      kind: "mismatch",
      catalogUrl: "https://brand.example.com/api/mcp/ai-catalog.json",
      diff: [{ path: "/tags", registryValue: ABSENT, brandValue: ["shoes"] }],
    });
    expect(output).toContain('/tags: registry="ABSENT" brand=["shoes"]');
  });
});

describe("verificationNote", () => {
  it("is the locked disclosure sentence", () => {
    expect(verificationNote("https://brand.example.com/api/mcp/ai-catalog.json")).toBe(
      "note: verdict is a structural match against https://brand.example.com/api/mcp/ai-catalog.json only; no cryptographic validation performed.",
    );
  });
});
