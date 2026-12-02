// Focused reproduction of the Muse-proxy verification failure.
// Simulates Muse's setup: DNS resolves a public brand domain to a RESERVED
// address (the proxy's interception address), and the only working egress is
// an explicit CONNECT to the proxy. HTTPS_PROXY is set, as in that env.
import net from "node:net";
import { createGuardedFetch } from "../dist/guarded-fetch.js";
import { httpFetch } from "../dist/http-fetch.js";

const PROXY_PORT = 18443;

// Fake Muse-style proxy: expects `CONNECT host:443` and speaks plaintext HTTP.
// Anything else (e.g. a raw TLS ClientHello) gets a plaintext 400.
const seen = [];
const proxy = net.createServer((socket) => {
  socket.once("data", (chunk) => {
    const isTlsClientHello = chunk[0] === 0x16 && chunk[1] === 0x03;
    seen.push(isTlsClientHello ? "raw TLS ClientHello (no CONNECT!)" : chunk.toString("utf8").split("\r\n")[0]);
    socket.end("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n");
  });
});
await new Promise((resolve) => proxy.listen(PROXY_PORT, "127.0.0.1", resolve));

// Muse-style DNS: the public brand domain resolves to a reserved address.
const museLookup = async () => ["127.0.0.1"];

// The environment, as under Muse.
process.env.HTTPS_PROXY = `http://127.0.0.1:${PROXY_PORT}`;
process.env.HTTP_PROXY = `http://127.0.0.1:${PROXY_PORT}`;
delete process.env.OSD_ALLOW_PRIVATE;

console.log("== 1. guarded fetch (verification/ARD path), default policy ==");
{
  const g = createGuardedFetch(museLookup);
  try {
    await g.fetchFn(`https://brand.example:${PROXY_PORT}/.well-known/ard.json`);
    console.log("UNEXPECTED SUCCESS");
  } catch (e) {
    console.log(`${e.constructor.name}: ${e.message}`);
  } finally {
    await g.close();
  }
}

console.log("\n== 2. guarded fetch with OSD_ALLOW_PRIVATE=1 (the flag: obstacle 1 only) ==");
process.env.OSD_ALLOW_PRIVATE = "1";
{
  const g = createGuardedFetch(museLookup);
  try {
    await g.fetchFn(`https://brand.example:${PROXY_PORT}/.well-known/ard.json`);
    console.log("UNEXPECTED SUCCESS");
  } catch (e) {
    const cause = e.cause;
    console.log(`${e.constructor.name}: ${e.message}`);
    if (cause) console.log(`  cause: ${cause.code ?? cause.constructor.name}: ${cause.message}`);
  } finally {
    await g.close();
  }
}

console.log("\n== 3. plain fetch (registry-search path) for comparison ==");
{
  try {
    const res = await httpFetch(`http://127.0.0.1:${PROXY_PORT}/search`, { method: "POST", body: "{}" });
    console.log(`HTTP ${res.status} (connected directly; HTTPS_PROXY also ignored here)`);
  } catch (e) {
    console.log(`${e.constructor.name}: ${e.message}`, e.cause ? `cause: ${e.cause.message}` : "");
  }
}

console.log("\n== 4. FIXED PATH: HTTPS_PROXY alone + a real tunneling proxy ==");
// A minimal CONNECT proxy that tunnels to a real TLS server, and a TLS
// server standing in for the brand. Proves end-to-end TLS through the
// tunnel with the proxy at a reserved address, no OSD_ALLOW_PRIVATE.
{
  const { generate } = await import("selfsigned");
  const { createServer } = await import("node:https");
  const pems = await generate([{ name: "commonName", value: "brand.example" }], {
    keyType: "ec",
    extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: "brand.example" }] }],
  });
  const brand = createServer({ key: pems.private, cert: pems.cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ard: "ok" }));
  });
  await new Promise((resolve) => brand.listen(0, "127.0.0.1", resolve));
  const brandPort = brand.address().port;

  const tunneling = net.createServer((client) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      client.off("data", onData);
      seen.push(`tunneling proxy: ${buffer.subarray(0, end).toString("utf8").split("\r\n")[0]}`);
      const upstream = net.connect({ port: brandPort, host: "127.0.0.1" }, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (buffer.length > end + 4) upstream.write(buffer.subarray(end + 4));
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    };
    client.on("data", onData);
    client.on("error", () => undefined);
  });
  await new Promise((resolve) => tunneling.listen(0, "127.0.0.1", resolve));
  const tunnelPort = tunneling.address().port;

  delete process.env.OSD_ALLOW_PRIVATE;
  process.env.HTTPS_PROXY = `http://127.0.0.1:${tunnelPort}`;
  // Trust the stub CA end-to-end through the tunnel (Node_CA would be the
  // public CA bundle in production).
  const { connect } = await import("node:tls");
  const origConnect = connect;
  const { default: tls } = await import("node:tls");
  tls.connect = (options) => origConnect({ ...options, ca: pems.cert });

  const g = createGuardedFetch(museLookup);
  try {
    const res = await g.fetchFn("https://brand.example/.well-known/ard.json");
    console.log(`HTTP ${res.status}: ${await res.text()}`);
  } catch (e) {
    console.log(`${e.constructor.name}: ${e.message}`, e.cause ? `cause: ${e.cause.message}` : "");
  } finally {
    await g.close();
    tls.connect = origConnect;
  }
  brand.close();
  tunneling.close();
}

console.log("\n== what the proxy sockets actually saw ==");
for (const line of seen) console.log(" ", line);

proxy.close();
process.exit(0);
