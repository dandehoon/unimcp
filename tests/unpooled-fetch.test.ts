import { afterEach, describe, expect, test } from "bun:test";
import http from "http";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { beginAuthorization, type Callback } from "../src/auth-callback.js";
import { FileOAuthProvider } from "../src/oauth.js";
import { buildSSETransport } from "../src/transport.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "unimcp-fetch-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Refuses every request, counting them and the connections they came on. */
async function startRefusing() {
  const sockets = new Set<object>();
  const seen = { url: "", requests: 0, connections: () => sockets.size };
  const server = http.createServer((req, res) => {
    seen.requests++;
    sockets.add(req.socket);
    res.writeHead(403).end("blocked");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  seen.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  return seen;
}

describe("a new connection per request", () => {
  test.each([undefined, { "X-Key": "k" }])("over SSE, with headers %p", async (headers) => {
    const seen = await startRefusing();
    for (let i = 0; i < 3; i++) await buildSSETransport("up", { type: "sse", url: seen.url, headers }).start().catch(() => {});
    expect(seen.requests).toBe(3);
    expect(seen.connections()).toBe(3);
  });

  test("while signing in", async () => {
    const seen = await startRefusing();
    const provider = new FileOAuthProvider({ name: "up", srv: { url: seen.url, auth: "oauth" }, dir: newDir(), onRedirect: () => {} });
    for (let i = 0; i < 2; i++) await beginAuthorization({ provider, serverUrl: seen.url, callback: {} as Callback }).catch(() => {});
    expect(seen.requests).toBeGreaterThan(1);
    expect(seen.connections()).toBe(seen.requests);
  });

  test.skipIf(!Bun.which("node") || !Bun.which("openssl"))("under Node, to a server that offers HTTP/2", async () => {
    const dir = newDir();
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    await Bun.$`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${key} -out ${cert} -days 1 -subj /CN=localhost`.quiet();
    await Bun.build({ entrypoints: [join(import.meta.dir, "fixtures/h2-client.ts")], target: "node", outdir: dir, naming: "client.mjs" });
    const out = await Bun.$`node ${join(dir, "client.mjs")} ${key} ${cert}`.env({ ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" }).quiet().json();
    expect(out).toEqual({ requests: 3, connections: 3 });
  });
});
