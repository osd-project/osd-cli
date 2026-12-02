import { describe, expect, it } from "vitest";
import { buildSearchRequest, parseFilters, parsePageSize } from "../src/request.js";

describe("parsePageSize", () => {
  it("parses integer page sizes", () => {
    expect(parsePageSize("10")).toBe(10);
  });

  it("rejects non-numeric values", () => {
    expect(() => parsePageSize("nope")).toThrow(/expected an integer/);
  });

  it("rejects partially numeric values", () => {
    expect(() => parsePageSize("10abc")).toThrow(/expected an integer/);
  });
});

describe("parseFilters", () => {
  it("returns undefined for no filters", () => {
    expect(parseFilters(undefined)).toBeUndefined();
    expect(parseFilters([])).toBeUndefined();
  });

  it("parses a single key=value pair", () => {
    expect(parseFilters(["capabilities=osd.ask"])).toEqual({ capabilities: "osd.ask" });
  });

  it("collects repeated keys into an array", () => {
    expect(parseFilters(["capabilities=osd.ask", "capabilities=osd.resolve"])).toEqual({
      capabilities: ["osd.ask", "osd.resolve"],
    });
  });

  it("rejects an entry without an equals sign", () => {
    expect(() => parseFilters(["capabilities"])).toThrow(/expected "key=value"/);
  });

  it("rejects an entry with an empty key", () => {
    expect(() => parseFilters(["=value"])).toThrow(/key must not be empty/);
  });
});

describe("buildSearchRequest", () => {
  it("builds a minimal request from just query text", () => {
    expect(buildSearchRequest({ text: "airline baggage support" })).toEqual({
      query: { text: "airline baggage support" },
    });
  });

  it("matches the pinned fixture shape when filters and pageSize are set", () => {
    const request = buildSearchRequest({
      text: "I need help with an Example invoice",
      filters: ["capabilities=osd.ask", "metadata.osd.brandDomain=brand.example.com"],
      federation: "none",
      pageSize: 10,
    });

    expect(request).toEqual({
      query: {
        text: "I need help with an Example invoice",
        filter: {
          capabilities: "osd.ask",
          "metadata.osd.brandDomain": "brand.example.com",
        },
      },
      federation: "none",
      pageSize: 10,
    });
  });
});
