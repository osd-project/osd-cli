import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSecureServer, type Http2SecureServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { brotliCompressSync } from "node:zlib";
import { generate } from "selfsigned";
// Importing undici (as guarded-fetch.ts does) installs undici's dispatcher as
// the process-wide global one -- the regression's trigger. The CA-trusting
// Agent below keeps that state: it is an undici 8 global dispatcher too.
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { httpFetch } from "../src/http-fetch.js";
import { runSearch } from "../src/search.js";

/**
 * Regression: with undici 8 loaded, Node 22's bundled global fetch negotiates
 * HTTP/2 through undici's dispatcher and hands back RAW brotli bytes for
 * `content-encoding: br`. The production directory is served over h2 + br
 * (a CDN), so every `osd search` failed with "not a valid response".
 * Plain HTTP/1.1 does not reproduce it, hence the h2 TLS server.
 */

const BODY = JSON.stringify({ results: [] });

let server: Http2SecureServer;
let base: string;
let previousDispatcher: ReturnType<typeof getGlobalDispatcher>;

beforeAll(async () => {
  // Throwaway cert generated per run: no private key lives in the repo.
  const pems = await generate([{ name: "commonName", value: "localhost" }], { keyType: "ec" });
  server = createSecureServer({ key: pems.private, cert: pems.cert, allowHTTP1: true }, (req, res) => {
    req.resume();
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-encoding": "br",
      "osd-contract-version": "0.3.0",
    });
    res.end(brotliCompressSync(Buffer.from(BODY)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `https://localhost:${(server.address() as AddressInfo).port}`;
  previousDispatcher = getGlobalDispatcher();
  setGlobalDispatcher(new Agent({ allowH2: true, connect: { ca: pems.cert } }));
});

afterAll(async () => {
  setGlobalDispatcher(previousDispatcher);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("httpFetch over HTTP/2 with undici loaded", () => {
  it("decodes brotli-encoded responses", async () => {
    const response = await httpFetch(`${base}/anything`);
    expect(await response.text()).toBe(BODY);
  });

  it("lets runSearch parse a brotli-encoded registry response", async () => {
    const outcome = await runSearch({ target: base, text: "acme", contractVersion: "0.3.0" });
    expect(outcome.kind).toBe("success");
  });
});
