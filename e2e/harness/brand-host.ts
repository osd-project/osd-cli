import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sendJson, sendWebResponse, toWebRequest } from "./http.js";
import { createAuthorizationServer, type OAuthStats } from "./oauth-server.js";
import type { TlsMaterial } from "./tls.js";

/**
 * One HTTPS origin standing in for a brand's support host: MCP server cards,
 * real MCP servers (the official SDK, not a protocol stub), and -- for the
 * protected brand -- an OAuth 2.1 authorization server (see oauth-server.ts)
 * with dynamic client registration and PKCE, the flow Zendesk's end-user
 * MCP uses.
 *
 *   /<brand>/api/mcp/server-card   MCP server card (remotes -> /<brand>/api/mcp)
 *   /<brand>/api/mcp               streamable-http MCP endpoint
 *   /.well-known/oauth-protected-resource/<brand>/api/mcp
 *   /.well-known/oauth-authorization-server
 *   /oauth/register | /oauth/authorize | /oauth/token
 */

export interface BrandSpec {
  /** Path segment, e.g. "bookstore". */
  slug: string;
  serverName: string;
  /** Require an OAuth bearer token on the MCP endpoint. */
  protected?: boolean;
}

export interface BrandHost {
  origin: string;
  cardUrl(slug: string): string;
  endpointUrl(slug: string): string;
  /** OAuth bookkeeping for assertions. */
  oauth: OAuthStats;
  close(): Promise<void>;
}

function supportServer(name: string): McpServer {
  const server = new McpServer({ name, version: "1.0.0" });
  server.registerTool(
    "search_articles",
    {
      description: "Search help-center articles",
      inputSchema: z.object({ query: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => ({ content: [{ type: "text", text: `1 article found for "${query}"` }] }),
  );
  server.registerTool(
    "request_customer_support",
    {
      description: "Send a message to support",
      inputSchema: z.object({ message: z.string() }),
    },
    async ({ message }) => ({ content: [{ type: "text", text: `ticket #1001 created: ${message}` }] }),
  );
  return server;
}

export async function startBrandHost(
  tls: TlsMaterial,
  brands: BrandSpec[],
  options: { deviceAuthorization?: boolean } = {},
): Promise<BrandHost> {
  let origin = "";
  const auth = createAuthorizationServer(() => origin, options);
  const handlers = new Map(brands.map((brand) => [brand.slug, createMcpHandler(() => supportServer(brand.serverName))]));
  const bySlug = new Map(brands.map((brand) => [brand.slug, brand]));

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", origin);
    const pathname = url.pathname;

    // --- OAuth discovery: per-endpoint protected-resource metadata --------
    const prm = pathname.match(/^\/\.well-known\/oauth-protected-resource\/([^/]+)\/api\/mcp$/);
    if (prm && bySlug.get(prm[1])?.protected) {
      sendJson(res, 200, {
        resource: `${origin}/${prm[1]}/api/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
      });
      return;
    }

    // --- OAuth endpoints (discovery document, register, authorize, token) -
    if (await auth.handle(req, res, url)) return;

    // --- Server cards and MCP endpoints ------------------------------------
    const card = pathname.match(/^\/([^/]+)\/api\/mcp\/server-card$/);
    if (card && bySlug.has(card[1])) {
      const brand = bySlug.get(card[1]) as BrandSpec;
      sendJson(res, 200, {
        name: brand.serverName,
        version: "1.0.0",
        remotes: [{ type: "streamable-http", url: `${origin}/${brand.slug}/api/mcp` }],
      });
      return;
    }
    const endpoint = pathname.match(/^\/([^/]+)\/api\/mcp$/);
    if (endpoint && handlers.has(endpoint[1])) {
      const brand = bySlug.get(endpoint[1]) as BrandSpec;
      if (brand.protected) {
        const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        if (!auth.accepts(token)) {
          sendJson(res, 401, { error: "invalid_token" }, {
            "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/${brand.slug}/api/mcp"`,
          });
          return;
        }
      }
      const handler = handlers.get(endpoint[1]);
      await sendWebResponse(res, await (handler as NonNullable<typeof handler>).fetch(await toWebRequest(req, origin)));
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  };

  const server: Server = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    route(req, res).catch((error: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: String(error) });
      else res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://localhost:${(server.address() as AddressInfo).port}`;

  return {
    origin,
    cardUrl: (slug) => `${origin}/${slug}/api/mcp/server-card`,
    endpointUrl: (slug) => `${origin}/${slug}/api/mcp`,
    oauth: auth.stats,
    close: async () => {
      await Promise.all([...handlers.values()].map((handler) => handler.close()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
