// Run under Node by unpooled-fetch.test.ts: sends requests to an in-process server offering HTTP/2 and
// HTTP/1.1, and prints how many connections they took. argv: key file, certificate file.
import { readFileSync } from "fs";
import http2 from "http2";
import type { AddressInfo } from "net";
import { unpooledFetch } from "../../src/unpooled-fetch.js";

const REQUESTS = 3;
const [keyFile, certFile] = process.argv.slice(2);
const sockets = new Set<number | undefined>();
const server = http2.createSecureServer({ allowHTTP1: true, key: readFileSync(keyFile), cert: readFileSync(certFile) }, (req, res) => {
  sockets.add(req.socket.remotePort);
  res.end("ok");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/`;
await (await fetch(url)).text(); // leaves a pooled connection open to the same server
sockets.clear();
for (let i = 0; i < REQUESTS; i++) await (await unpooledFetch(url)).text();
process.stdout.write(JSON.stringify({ requests: REQUESTS, connections: sockets.size }));
process.exit(0);
