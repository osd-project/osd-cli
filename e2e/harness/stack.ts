import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inject } from "vitest";
import { startBrandHost, type BrandHost, type BrandSpec } from "./brand-host.js";
import { OsdCli } from "./cli.js";
import { startRegistry, type FixtureRegistry, type Listing } from "./registry.js";
import { createTls, type TlsMaterial } from "./tls.js";

export interface Stack {
  tls: TlsMaterial;
  registry: FixtureRegistry;
  brands: BrandHost;
  /** CLI wired to this stack: registry URL, CA trust, isolated auth cache. */
  osd: OsdCli;
  /** A fresh, empty OSD_AUTH_DIR (token cache) for tests that need a clean slate. */
  freshAuthDir(): string;
  stop(): Promise<void>;
}

/**
 * Boots everything the CLI talks to, on loopback, with real protocols:
 * a contract-0.3.0 registry (HTTP/2 + TLS + brotli) and an HTTPS brand host
 * running SDK MCP servers and an OAuth authorization server.
 *
 * `listingsFor` maps the booted brand host to registry listings, so listing
 * URLs point at the real (ephemeral-port) servers.
 */
export async function startStack(
  brandSpecs: BrandSpec[],
  listingsFor: (brands: BrandHost) => Listing[],
  options: { deviceAuthorization?: boolean } = {},
): Promise<Stack> {
  const scratch = mkdtempSync(path.join(tmpdir(), "osd-e2e-stack-"));
  const tls = await createTls(scratch);
  const brands = await startBrandHost(tls, brandSpecs, options);
  const registry = await startRegistry(tls, listingsFor(brands));
  const authDir = path.join(scratch, "auth");
  const osd = new OsdCli(inject("osdEntry"), {
    OSD_REGISTRY_URL: registry.url,
    OSD_ALLOW_LOCAL_REGISTRY: "1",
    NODE_EXTRA_CA_CERTS: tls.caFile,
    OSD_AUTH_DIR: authDir,
  });
  return {
    tls,
    registry,
    brands,
    osd,
    freshAuthDir: () => mkdtempSync(path.join(scratch, "auth-")),
    stop: async () => {
      await Promise.all([registry.close(), brands.close()]);
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}
