import { discoverOAuthServerInfo } from "@modelcontextprotocol/client";
import { AuthStore, type AuthRecord } from "./auth-store.js";
import { createGuardedFetch } from "./guarded-fetch.js";
import type { ResolveOutcome } from "./resolve-endpoint.js";

interface LogoutOptions {
  store?: AuthStore;
  fetchFn?: typeof fetch;
  warn?: (message: string) => void;
}

export function resolveLogoutTarget(target: string, resolved: ResolveOutcome): { error: string } | { endpoint: string; warning?: string } {
  if (resolved.kind === "invalid") return { error: resolved.message };
  if (resolved.kind === "unreachable") return { endpoint: target, warning: resolved.message };
  return resolved.warning
    ? { endpoint: resolved.url, warning: resolved.warning }
    : { endpoint: resolved.url };
}

/** Local deletion never depends on the server. */
export async function logout(endpoint?: string, options: LogoutOptions = {}): Promise<void> {
  const store = options.store ?? new AuthStore();
  const warn = options.warn ?? console.error;
  if (endpoint === undefined) {
    const removed = await store.deleteAll();
    warn(removed ? "Removed cached OAuth credentials." : "No cached OAuth credentials.");
    return;
  }
  const skipped = "Token revocation skipped or incomplete; local credentials removed.";
  let record: AuthRecord | undefined;
  try {
    record = await store.read(endpoint, { migrate: false });
  } catch {
    // An unreadable vault must not prevent the local deletion attempt.
  }
  const removed = await store.delete(endpoint);
  warn(removed ? "Removed cached OAuth credentials." : "No cached OAuth credentials.");
  if (!removed) return;
  if (!record) {
    warn(skipped);
    return;
  }
  if (!record.tokens) return;

  const guarded = options.fetchFn ? undefined : createGuardedFetch();
  const fetchFn: typeof fetch = (input, init) => (options.fetchFn ?? guarded!.fetchFn)(input, {
    ...init, signal: AbortSignal.timeout(10_000),
  });
  try {
    const { authorizationServerMetadata } = await discoverOAuthServerInfo(endpoint, { fetchFn });
    const revocationEndpoint = authorizationServerMetadata && "revocation_endpoint" in authorizationServerMetadata
      ? authorizationServerMetadata.revocation_endpoint
      : undefined;
    if (typeof revocationEndpoint !== "string" || !revocationEndpoint) {
      warn(skipped);
      return;
    }
    let failed = false;
    for (const hint of ["refresh_token", "access_token"] as const) {
      const token = record.tokens[hint];
      if (!token) continue;
      const body = new URLSearchParams({ token, token_type_hint: hint });
      if (record.clientInformation) body.set("client_id", record.clientInformation.client_id);
      try {
        const response = await fetchFn(revocationEndpoint, {
          method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
        });
        if (!response.ok) failed = true;
        await response.body?.cancel();
      } catch {
        failed = true;
      }
    }
    if (failed) warn(skipped);
  } catch {
    warn(skipped);
  } finally {
    await guarded?.close().catch(() => undefined);
  }
}
