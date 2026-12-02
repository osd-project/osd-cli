/**
 * The CLI's single fetch for plain (unguarded-dispatcher) requests: registry
 * search and brand catalogs.
 *
 * Why not the global fetch: importing the `undici` package (guarded-fetch.ts
 * needs its Agent/connector) installs undici's dispatcher as the process-wide
 * global dispatcher. Node's BUNDLED fetch then runs on a dispatcher from a
 * different undici major, and on Node 22 that skew silently breaks response
 * decoding -- a `content-encoding: br` body (a CDN, i.e. the production
 * directory) comes back as raw brotli bytes and every search "is not a valid
 * response". Using undici's own fetch keeps fetch and dispatcher from the same
 * copy, which is the same rule guarded-fetch.ts already follows.
 */
import { fetch as undiciFetch } from "undici";

// Cast: undici's RequestInit/Response differ structurally from the DOM lib's;
// the wire behavior is the same.
export const httpFetch: typeof fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  undiciFetch(input as never, init as never)) as unknown as typeof fetch;
