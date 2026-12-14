// Fixture registry for the search --verify spawn tests. Runs as its own
// process because the tests drive the CLI with spawnSync, which blocks the
// caller's event loop -- an in-process server could never answer.
import http from "node:http";

const body = {
  results: [
    {
      identifier: "urn:air:nonexistent.invalid:support:mcp-server",
      displayName: "Nope Support",
      type: "application/mcp-server-card+json",
      url: "https://nonexistent.invalid/api/mcp/server-card",
      "@context": { osd: "https://openservicedirectory.org/ns#" },
      "osd:brandName": "Nope",
      "osd:brandDomain": "nonexistent.invalid",
      score: 42,
      source: "http://127.0.0.1/search",
    },
  ],
};

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    let results = body.results;
    try {
      // Cheap stand-in for the registry-side exact url filter the
      // mcp connect gate relies on: only entries code-point-identical match.
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const urlFilter = parsed.query?.filter?.url;
      if (typeof urlFilter === "string") {
        results = results.filter((entry) => entry.url === urlFilter);
      }
    } catch {
      // The fixture's job is a fixed response, not request validation.
    }
    res.writeHead(200, { "content-type": "application/json", "OSD-Contract-Version": "0.3.0" });
    res.end(JSON.stringify({ results }));
  });
});

server.listen(0, "127.0.0.1", () => {
  console.log(`READY ${server.address().port}`);
});
