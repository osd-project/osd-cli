import { afterEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { CONNECT_TIMEOUT_MS, REQUEST_TIMEOUT_MS, callMcpTool, probeMcpServer } from "../src/mcp-client.js";

const LOOPBACK_OK = { allowLoopback: true } as const;

type Msg = { id?: number; method?: string };

/**
 * Stub MCP server whose per-method delay is configurable. Records when a
 * delayed request's socket is torn down by the client (the abort signal).
 */
function startServer(delays: Partial<Record<string, number>>) {
  const aborted: string[] = [];
  const pending = new Set<ServerResponse>();
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method !== "POST") return void res.writeHead(405).end();
      let msg: Msg;
      try {
        msg = JSON.parse(raw) as Msg;
      } catch {
        return void res.writeHead(400).end();
      }
      const method = msg.method ?? "";
      const reply = () => {
        pending.delete(res);
        if (res.destroyed) return;
        const send = (payload: object) =>
          res
            .writeHead(200, { "content-type": "text/event-stream" })
            .end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...payload })}\n\n`);
        switch (method) {
          case "initialize":
            return send({
              result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } },
            });
          case "notifications/initialized":
            return void res.writeHead(202).end();
          case "server/discover":
            return send({ error: { code: -32601, message: "Method not found" } });
          case "tools/list":
            return send({ result: { tools: [{ name: "t", inputSchema: { type: "object" } }] } });
          case "tools/call":
            return send({ result: { content: [{ type: "text", text: "ok" }] } });
          default:
            return void res.writeHead(400).end();
        }
      };
      const delay = delays[method];
      if (delay === undefined) return reply();
      pending.add(res);
      res.on("close", () => {
        if (pending.has(res)) aborted.push(method);
      });
      setTimeout(reply, delay);
    });
  });
  return {
    aborted,
    listen: async () => {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return `http://localhost:${(server.address() as AddressInfo).port}/mcp`;
    },
    close: async () => {
      for (const res of pending) res.destroy();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

let current: ReturnType<typeof startServer> | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

async function serve(delays: Partial<Record<string, number>>) {
  current = startServer(delays);
  return current.listen();
}

const waitFor = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

describe("mcp-client timeouts", () => {
  it("defaults both budgets to 120s", () => {
    expect(CONNECT_TIMEOUT_MS).toBe(120_000);
    expect(REQUEST_TIMEOUT_MS).toBe(120_000);
  });

  it("reports a connection timeout with the stuck stage and aborts the request", async () => {
    const url = await serve({ initialize: 5_000 });
    const outcome = await probeMcpServer(url, { ...LOOPBACK_OK, connectTimeoutMs: 150 });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind !== "unreachable") return;
    expect(outcome.message).toBe("connection timed out after 150ms (stage: initialize)");
    await waitFor(() => current!.aborted.includes("initialize"));
    expect(current!.aborted).toContain("initialize");
  });

  it("gives tools/list its own budget, restarted after the handshake", async () => {
    // Handshake (~250ms) and list (~250ms) each fit their 400ms budget but
    // together exceed it: one shared deadline would fail this probe.
    const url = await serve({ initialize: 250, "tools/list": 250 });
    const outcome = await probeMcpServer(url, { ...LOOPBACK_OK, connectTimeoutMs: 400, requestTimeoutMs: 400 });
    expect(outcome.kind).toBe("connected");
  });

  it("reports a tools/list timeout by stage and aborts it", async () => {
    const url = await serve({ "tools/list": 5_000 });
    const outcome = await probeMcpServer(url, { ...LOOPBACK_OK, requestTimeoutMs: 150 });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind !== "unreachable") return;
    expect(outcome.message).toBe("tools/list request timed out after 150ms (stage: tools/list)");
    await waitFor(() => current!.aborted.includes("tools/list"));
    expect(current!.aborted).toContain("tools/list");
  });

  it("gives tools/call its own budget and reports its timeout by stage", async () => {
    const url = await serve({ initialize: 250, "tools/call": 5_000 });
    const outcome = await callMcpTool(url, "t", {}, { ...LOOPBACK_OK, connectTimeoutMs: 400, requestTimeoutMs: 300 });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind !== "unreachable") return;
    expect(outcome.message).toBe("tools/call request timed out after 300ms (stage: tools/call)");
    await waitFor(() => current!.aborted.includes("tools/call"));
    expect(current!.aborted).toContain("tools/call");
  });

  it("cancels an in-flight tools/call when the caller's signal aborts", async () => {
    const url = await serve({ "tools/call": 5_000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const outcome = await callMcpTool(url, "t", {}, { ...LOOPBACK_OK, signal: controller.signal });
    expect(outcome.kind).toBe("unreachable");
    if (outcome.kind !== "unreachable") return;
    expect(outcome.message).toBe("cancelled (stage: tools/call)");
    await waitFor(() => current!.aborted.includes("tools/call"));
    expect(current!.aborted).toContain("tools/call");
  });

  it("returns at once for an already-aborted signal without connecting", async () => {
    const url = await serve({});
    const controller = new AbortController();
    controller.abort();
    const outcome = await probeMcpServer(url, { ...LOOPBACK_OK, signal: controller.signal });
    expect(outcome).toEqual({ kind: "unreachable", message: "cancelled (stage: starting)" });
  });
});
