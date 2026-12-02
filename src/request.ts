/**
 * Shape of a registry search request, matching `contracts/schemas/registry-search-request`.
 */
export interface SearchRequest {
  query: {
    text: string;
    filter?: Record<string, string | string[]>;
  };
  federation?: "auto" | "referrals" | "none";
  pageSize?: number;
  pageToken?: string;
}

export interface BuildSearchRequestOptions {
  text: string;
  filters?: string[];
  federation?: "auto" | "referrals" | "none";
  pageSize?: number;
  pageToken?: string;
}

/**
 * Parses a CLI page-size argument without accepting partial numbers like `10abc`.
 */
export function parsePageSize(value: string): number {
  if (!/^-?\d+$/.test(value)) {
    throw new Error(`Invalid --page-size value "${value}": expected an integer.`);
  }
  const pageSize = Number(value);
  if (!Number.isSafeInteger(pageSize)) {
    throw new Error(`Invalid --page-size value "${value}": expected a safe integer.`);
  }
  return pageSize;
}

/**
 * Parses `key=value` filter options into the request's structured filter map.
 * Repeated keys become an array of values; a single occurrence stays a string.
 */
export function parseFilters(filters: string[] | undefined): Record<string, string | string[]> | undefined {
  if (!filters || filters.length === 0) return undefined;

  const result: Record<string, string | string[]> = {};
  for (const entry of filters) {
    const separatorIndex = entry.indexOf("=");
    if (separatorIndex === -1) {
      throw new Error(`Invalid --filter value "${entry}": expected "key=value".`);
    }
    const key = entry.slice(0, separatorIndex);
    const value = entry.slice(separatorIndex + 1);
    if (key.length === 0) {
      throw new Error(`Invalid --filter value "${entry}": key must not be empty.`);
    }

    const existing = result[key];
    if (existing === undefined) {
      result[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      result[key] = [existing, value];
    }
  }
  return result;
}

/**
 * Builds a `registry-search-request`-conformant request body from CLI options.
 */
export function buildSearchRequest(options: BuildSearchRequestOptions): SearchRequest {
  const request: SearchRequest = {
    query: { text: options.text },
  };

  const filter = parseFilters(options.filters);
  if (filter) request.query.filter = filter;
  if (options.federation) request.federation = options.federation;
  if (options.pageSize !== undefined) request.pageSize = options.pageSize;
  if (options.pageToken) request.pageToken = options.pageToken;

  return request;
}
