/**
 * Network target validation shared by every outbound fetch in the CLI
 * (card/endpoint resolution, brand catalogs, the MCP transport, OAuth
 * discovery/registration/token calls).
 *
 * Address classification delegates to ipaddr.js: its IPv4/IPv6 range tables
 * cover the forms hand-rolled lists keep missing -- IPv4-mapped and
 * v4-compatible IPv6, NAT64 (64:ff9b::/96), 6to4, Teredo, deprecated
 * site-local, CGNAT, benchmarking and reserved ranges. The rule is simple:
 * only "unicast" is allowed, and forms embedding an IPv4 address re-check
 * the embedded address. Unparseable input fails closed.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export type AddressLookup = (hostname: string) => Promise<string[]>;

/** The production lookup: every address the hostname resolves to. */
export const lookupAllAddresses: AddressLookup = async (hostname: string) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * Who may be dialed. `allowLoopback` defaults off (test seam only);
 * `allowPrivate` defaults from the environment at the composition roots
 * (see {@link resolveNetPolicy}).
 */
export interface NetPolicy {
  /** TEST SEAM ONLY: lets loopback stub servers through. Never set in production paths. */
  allowLoopback?: boolean;
  /**
   * Allows every private/reserved address, loopback included. Explicitly set
   * in tests; production leaves it unset and the environment decides (see
   * {@link resolveNetPolicy}).
   */
  allowPrivate?: boolean;
}

/**
 * Resolves a partial policy to a full one. `allowLoopback` is explicit-only
 * (test seam). Private/reserved targets are denied unless explicitly allowed
 * for trusted private targets; an explicit policy value always wins over the environment.
 */
export function resolveNetPolicy(policy: NetPolicy = {}): { allowLoopback: boolean; allowPrivate: boolean } {
  const allowPrivate = process.env.OSD_ALLOW_PRIVATE;
  return {
    allowLoopback: policy.allowLoopback === true,
    allowPrivate: policy.allowPrivate ?? (allowPrivate === "1" || allowPrivate === "true"),
  };
}

const REFUSAL_REMEDY =
  "private and reserved addresses are refused by default; use a public HTTPS endpoint. " +
  "For trusted targets on a private network only, pass --allow-private-addresses (or set OSD_ALLOW_PRIVATE=1)";

export function plaintextTargetError(hostname: string): string {
  return `refusing to fetch ${hostname} over HTTP: HTTP is only allowed for loopback; use HTTPS`;
}

/** Refusal for a hostname whose every resolved address is undialable. */
export function privateResolutionError(hostname: string, addresses: string[]): string {
  return `refusing to fetch ${hostname}: it resolves to private address ${addresses[0]} -- ${REFUSAL_REMEDY}`;
}

/** Refusal for an IP literal that is itself private/reserved. */
export function privateLiteralError(address: string): string {
  return `refusing to fetch private address ${address} -- ${REFUSAL_REMEDY}`;
}

/**
 * Whether an address is private/loopback/link-local/reserved or otherwise
 * not a plain public unicast target. IPv4-mapped/v4-compatible IPv6 and
 * NAT64 forms are unwrapped and the embedded IPv4 decides.
 */
export function isBlockedAddress(address: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(address);
  } catch {
    return true; // fail closed
  }
  if (parsed.kind() === "ipv4") {
    // Everything but plain unicast: loopback, RFC-1918, CGNAT, link-local,
    // multicast, broadcast, reserved, "this host".
    return (parsed as ipaddr.IPv4).range() !== "unicast";
  }
  const v6 = parsed as ipaddr.IPv6;
  // v4-mapped (::ffff:0/96) routes to the embedded IPv4 host.
  if (v6.isIPv4MappedAddress()) {
    return isBlockedAddress(v6.toIPv4Address().toString());
  }
  const bytes = v6.toByteArray();
  // Deprecated v4-compatible ::/96: ipaddr.js only recognizes the dotted
  // spelling ("::127.0.0.1") as mapped, but WHATWG URL canonicalizes it to
  // hex ("::7f00:1"), which reads as plain unicast. Block the whole prefix
  // fail-closed; :: and ::1 land here too.
  if (bytes.slice(0, 12).every((b) => b === 0)) return true;
  // NAT64 (64:ff9b::/96) carries the real target in the low 32 bits.
  if (v6.range() === "rfc6052" || v6.range() === "rfc6145") {
    return isBlockedAddress(bytes.slice(12).join("."));
  }
  // Blocks loopback, link-local, unique-local, multicast, 6to4, Teredo,
  // deprecated site-local, and anything reserved.
  return v6.range() !== "unicast";
}

/** Loopback only (127/8, ::1, and v4-mapped loopback). */
export function isLoopbackAddress(address: string): boolean {
  try {
    const parsed = ipaddr.process(address);
    return parsed.range() === "loopback";
  } catch {
    return false;
  }
}

/**
 * The single allow rule: public unicast, or a blocked address the policy
 * opens -- loopback only via the `allowLoopback` test seam, anything via
 * the `allowPrivate` escape hatch. Pass a resolved policy (see
 * {@link resolveNetPolicy}); a bare `{}` refuses everything non-unicast.
 */
export function isAllowedAddress(address: string, policy: NetPolicy = {}): boolean {
  if (!isBlockedAddress(address)) return true;
  if (policy.allowPrivate === true) return true;
  return policy.allowLoopback === true && isLoopbackAddress(address);
}

export type PublicTargetResolution =
  | { ok: true; addresses: string[] }
  | { ok: false; error: string };

/**
 * Resolves and validates a URL's host without fetching it. Fetches don't need
 * this -- guarded-fetch checks the addresses each socket actually connects
 * to -- but a URL the CLI hands to someone else (the remote a server card
 * selects, which the MCP client then connects to) is never connected to
 * here, so it is checked up front.
 *
 * `allowLoopback` exists ONLY as a test seam; the CLI never sets it in
 * production paths.
 */
export async function resolvePublicAddresses(
  url: URL,
  lookupAddresses: AddressLookup,
  policy: NetPolicy = {},
): Promise<PublicTargetResolution> {
  const resolved = resolveNetPolicy(policy);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) !== 0) {
    if (url.protocol === "http:" && !isLoopbackAddress(hostname)) {
      return { ok: false, error: plaintextTargetError(hostname) };
    }
    if (!isAllowedAddress(hostname, resolved)) {
      return { ok: false, error: privateLiteralError(hostname) };
    }
    return { ok: true, addresses: [hostname] };
  }

  let addresses: string[];
  try {
    addresses = await lookupAddresses(hostname);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, error: `could not resolve ${hostname}: ${message}` };
  }
  if (addresses.length === 0) {
    return { ok: false, error: `could not resolve ${hostname}: no addresses` };
  }
  if (url.protocol === "http:" && addresses.some((address) => !isLoopbackAddress(address))) {
    return { ok: false, error: plaintextTargetError(hostname) };
  }
  // Split-horizon DNS (private network) often answers with a private address alongside
  // the public one: return the dialable subset rather than refusing the
  // name. Only a name with NO dialable address is refused.
  const allowed = addresses.filter((address) => isAllowedAddress(address, resolved));
  if (allowed.length === 0) {
    return { ok: false, error: privateResolutionError(hostname, addresses) };
  }
  return { ok: true, addresses: allowed };
}

export async function ensurePublicTarget(
  url: URL,
  lookupAddresses: AddressLookup,
  policy: NetPolicy = {},
): Promise<string | null> {
  const resolution = await resolvePublicAddresses(url, lookupAddresses, policy);
  return resolution.ok ? null : resolution.error;
}
