// HTTPS fixture well-known list plus directories for fan-out spawn tests.
// The directory schema requires HTTPS endpoints; the test CLI opts into the
// fixture's private addresses and trusts this test-only certificate.
import https from "node:https";
import { generate } from "selfsigned";

// Throwaway certificate per run: no private key lives in the repository.
const pems = await generate([{ name: "commonName", value: "localhost" }], { keyType: "ec" });
const listing = {
  identifier: "urn:air:nonexistent.invalid:support:mcp-server",
  displayName: "Nope Support",
  type: "application/mcp-server-card+json",
  url: "https://nonexistent.invalid/api/mcp/server-card",
  "@context": { osd: "https://opensupport.directory/ns#" },
  "osd:brandName": "Nope",
  "osd:brandDomain": "nonexistent.invalid",
  score: 42,
  source: "https://good.example/search",
};

const server = https.createServer({ key: pems.private, cert: pems.cert }, (req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const base = `https://127.0.0.1:${server.address().port}`;
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "OSD-Contract-Version": "0.3.0" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/list.json") {
      return json(200, {
        schemaVersion: "0.1.0",
        updatedAt: "2026-01-01T00:00:00Z",
        registries: [
          { id: "good", name: "Good", operator: { id: "good-operator", name: "Good", url: "https://good.example" }, searchEndpoint: `${base}/good/search`, status: "active" },
          { id: "bad", name: "Bad", operator: { id: "bad-operator", name: "Bad", url: "https://bad.example" }, searchEndpoint: `${base}/bad/query`, status: "active" },
          { id: "never", name: "Never", operator: { id: "never-operator", name: "Never", url: "https://never.example" }, searchEndpoint: `${base}/never`, status: "suspended" },
        ],
      });
    }
    if (req.url === "/good/search") {
      let results = [listing];
      let pageToken;
      try {
        const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const urlFilter = request.query?.filter?.url;
        if (typeof urlFilter === "string") results = results.filter((r) => r.url === urlFilter);
        if (typeof request.pageToken === "string") pageToken = request.pageToken;
      } catch {
        // fixed response
      }
      return json(200, pageToken ? { results, pageToken } : { results });
    }
    if (req.url === "/bad/query") return json(200, { results: [{ score: 99, junk: true }] });
    res.writeHead(404);
    res.end();
  });
});

server.listen(0, "127.0.0.1", () => {
  console.log(`READY ${server.address().port}`);
});
