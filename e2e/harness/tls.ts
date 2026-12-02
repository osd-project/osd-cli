import { writeFileSync } from "node:fs";
import path from "node:path";
import { generate } from "selfsigned";

export interface TlsMaterial {
  key: string;
  cert: string;
  /** PEM file the CLI trusts via NODE_EXTRA_CA_CERTS. */
  caFile: string;
}

/**
 * A throwaway localhost certificate, generated per run (no key in the repo).
 * The CLI trusts it through NODE_EXTRA_CA_CERTS, so every TLS check in the
 * shipped binary stays on: no rejectUnauthorized escape hatch anywhere.
 */
export async function createTls(dir: string): Promise<TlsMaterial> {
  const pems = await generate([{ name: "commonName", value: "localhost" }], {
    keyType: "ec",
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      {
        name: "subjectAltName",
        altNames: [
          { type: 2, value: "localhost" },
          { type: 7, ip: "127.0.0.1" },
        ],
      },
    ],
  });
  const caFile = path.join(dir, "e2e-ca.pem");
  writeFileSync(caFile, pems.cert);
  return { key: pems.private, cert: pems.cert, caFile };
}
