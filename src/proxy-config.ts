/**
 * Proxy configuration for the CLI's outbound fetches, from the environment.
 *
 * The guarded fetch honors HTTPS_PROXY / HTTP_PROXY for HTTPS targets and
 * respects NO_PROXY. A proxy comes only from the process environment -- never
 * from registry responses, ARD documents, or service metadata -- so a
 * configured proxy IS the operator's network policy: it is dialed wherever it
 * resolves, private or reserved addresses included (a loopback sidecar, a
 * reserved interception address such as Muse's). When one applies, the
 * origin's address is never resolved locally -- the CONNECT goes to the proxy
 * and the proxy enforces which destinations may be reached. The CLI's address
 * guard still applies to every DIRECT connection, NO_PROXY requests included.
 *
 * Deliberately NOT supported: proxying plain-HTTP targets (the guard only
 * allows HTTP to loopback, which belongs in NO_PROXY anyway), socks proxies,
 * and silently widening OSD_ALLOW_PRIVATE to make a proxy reachable.
 */

/** A proxy that applies to a request, or the reason one cannot be used. */
export type ProxyDecision =
  | { kind: "direct" }
  // url is credential-free: userinfo moves to `token` (the Proxy-Authorization
  // value), so no error, log, or cache key built from the URL can leak it.
  | { kind: "proxy"; url: URL; token?: string }
  | { kind: "invalid"; message: string };

function firstEnv(env: NodeJS.ProcessEnv, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/**
 * Whether `hostname:port` matches a NO_PROXY/no_proxy value. Mirrors the
 * widely-implemented rules (and undici's EnvHttpProxyAgent): comma- or
 * whitespace-separated entries, a bare `*` matches everything, an entry is
 * a hostname or domain suffix (leading dot optional), with an optional
 * `:port` qualifier, and IPv6 entries may be bracketed.
 */
export function noProxyMatches(noProxy: string, hostname: string, port: number): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  for (const rawEntry of noProxy.split(/[,\s]/)) {
    if (rawEntry === "") continue;
    let entryHost: string;
    let entryPort = 0;
    const ipv6WithPort = rawEntry.match(/^\[(.+)]:(\d+)$/);
    if (ipv6WithPort) {
      entryHost = ipv6WithPort[1];
      entryPort = Number.parseInt(ipv6WithPort[2], 10);
    } else {
      const unbracketed = rawEntry.replace(/^\[(.+)]$/, "$1");
      const colonCount = (unbracketed.match(/:/g) ?? []).length;
      const hostPort = colonCount === 1 ? unbracketed.match(/^(.+):(\d+)$/) : null;
      entryHost = hostPort ? hostPort[1] : unbracketed;
      entryPort = hostPort ? Number.parseInt(hostPort[2], 10) : 0;
    }
    entryHost = entryHost.replace(/^\*?\./, "").replace(/\.$/, "").toLowerCase();
    if (entryHost === "") continue;
    if (entryPort !== 0 && entryPort !== port) continue;
    if (rawEntry.trim() === "*" || rawEntry.trim().startsWith("*:")) return true;
    if (host === entryHost) return true;
    if (host.endsWith(`.${entryHost}`)) return true;
  }
  return false;
}

const PROXY_ENV_NAMES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/**
 * Strips proxy credentials from text before it reaches an error or
 * diagnostic. Proxy URLs come from the environment and may embed
 * `user:password@`; neither the raw env spelling nor the percent-encoded
 * form a parsed URL produces may surface in CLI output.
 */
export function redactProxyCredentials(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const name of PROXY_ENV_NAMES) {
    const value = env[name]?.trim();
    if (value === undefined || value === "") continue;
    // The userinfo as written in the environment (possibly unparseable).
    const raw = value.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/@]*)@/)?.[1];
    if (raw !== undefined && raw !== "") out = out.split(`${raw}@`).join("<redacted>@").split(raw).join("<redacted>");
    try {
      const url = new URL(value);
      if (url.password !== "") out = out.split(`${url.username}:${url.password}`).join("<redacted>");
      if (url.username !== "") out = out.split(`${url.username}@`).join("<redacted>@");
    } catch {
      // Malformed proxy value: the raw-spelling redaction above still applies.
    }
  }
  return out;
}

/**
 * Decides how a request to `target` leaves the process. Only https: targets
 * are proxied: HTTPS_PROXY (then HTTP_PROXY as a fallback, matching common
 * tooling), unless NO_PROXY exempts the target. A proxy URL that is itself
 * malformed or uses an unsupported scheme is "invalid" so the failure is
 * loud rather than a silent direct connection the operator did not intend.
 */
export function resolveProxyFor(target: URL, env: NodeJS.ProcessEnv = process.env): ProxyDecision {
  if (target.protocol !== "https:") return { kind: "direct" };

  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const port = Number.parseInt(target.port, 10) || 443;
  const noProxy = firstEnv(env, ["NO_PROXY", "no_proxy"]);
  if (noProxy !== undefined && noProxyMatches(noProxy, hostname, port)) {
    return { kind: "direct" };
  }

  const proxyValue = firstEnv(env, PROXY_ENV_NAMES);
  if (proxyValue === undefined) return { kind: "direct" };

  let proxyUrl: URL;
  try {
    proxyUrl = new URL(proxyValue);
  } catch {
    return { kind: "invalid", message: `proxy URL ${redactProxyCredentials(JSON.stringify(proxyValue), env)} is not a valid URL` };
  }
  if (proxyUrl.protocol !== "http:" && proxyUrl.protocol !== "https:") {
    return {
      kind: "invalid",
      message: `proxy URL ${redactProxyCredentials(JSON.stringify(proxyValue), env)} uses unsupported scheme "${proxyUrl.protocol}" (http/https only)`,
    };
  }
  const token = proxyAuthToken(proxyUrl);
  proxyUrl.username = "";
  proxyUrl.password = "";
  return { kind: "proxy", url: proxyUrl, ...(token === undefined ? {} : { token }) };
}

/** The Proxy-Authorization value for a proxy URL's userinfo, if any. */
function proxyAuthToken(proxyUrl: URL): string | undefined {
  if (proxyUrl.username === "" && proxyUrl.password === "") return undefined;
  const decode = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const credentials = `${decode(proxyUrl.username)}:${decode(proxyUrl.password)}`;
  return `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
}
