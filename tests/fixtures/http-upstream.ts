// An HTTP MCP upstream run in-process, which a test can stop and start again on the same port —
// a network outage, or a server restarted and forgetting its sessions.
import http from "http";
import { randomUUID } from "crypto";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { isInitializeRequest, McpServer } from "@modelcontextprotocol/server";

/**
 * `addTool` registers a tool on every open session, which announces it with `tools/list_changed`.
 * `addResource` registers `note://<name>` on them and on every later session, announced with `resources/list_changed`;
 * `note://base` is always there.
 */
export type Upstream = { port: number; calls: number; stop: () => Promise<void>; addTool: (name: string) => void; addResource: (name: string) => void };

/**
 * `slow` holds every `slow` call until the promise settles. `blocked` is asked once per connection, on its
 * first request: a blocked connection answers 403 for as long as it lives, as one to the wrong address would.
 */
export async function startUpstream(opts: { port?: number; slow?: Promise<void>; blocked?: () => boolean } = {}): Promise<Upstream> {
  const sessions = new Map<string, NodeStreamableHTTPServerTransport>();
  const blockedPorts = new Map<number | undefined, boolean>();
  const servers: McpServer[] = [];
  const resources: string[] = [];
  const upstream: Upstream = {
    port: 0, calls: 0, stop: async () => {},
    addTool: (name) => { for (const s of servers) s.registerTool(name, { description: name }, async () => ({ content: [] })); },
    addResource: (name) => {
      resources.push(name);
      for (const s of servers) registerNote(s, name);
    },
  };
  const server = http.createServer(async (req, res) => {
    const body = req.method === "POST" ? JSON.parse(await readBody(req)) : undefined;
    const peer = req.socket.remotePort;
    if (!blockedPorts.has(peer)) blockedPorts.set(peer, opts.blocked?.() ?? false);
    if (blockedPorts.get(peer)) {
      res.writeHead(403).end("blocked");
      return;
    }
    const known = sessions.get(String(req.headers["mcp-session-id"]));
    if (known) return known.handleRequest(req, res, body);
    if (!isInitializeRequest(body)) {
      res.writeHead(400).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: No valid session ID provided" }, id: null }));
      return;
    }
    const transport: NodeStreamableHTTPServerTransport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => { sessions.set(id, transport); },
    });
    const mcp = serverFor(upstream, resources, opts.slow);
    servers.push(mcp);
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", resolve));
  upstream.port = (server.address() as { port: number }).port;
  upstream.stop = async () => {
    // Bun keeps the server open while an SSE stream is: end the sessions first.
    await Promise.all([...sessions.values()].map((t) => t.close()));
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };
  return upstream;
}

function serverFor(upstream: { calls: number }, resources: string[], slow?: Promise<void>): McpServer {
  const server = new McpServer({ name: "http-fixture", version: "1.0.0" });
  // One from the start: the SDK declares the resources capability only before it connects.
  for (const name of ["base", ...resources]) registerNote(server, name);
  server.registerTool("ping", { description: "ping" }, async () => {
    upstream.calls++;
    return { content: [{ type: "text", text: "pong" }] };
  });
  server.registerTool("slow", { description: "slow" }, async () => {
    await slow;
    return { content: [{ type: "text", text: "done" }] };
  });
  return server;
}

function registerNote(server: McpServer, name: string): void {
  server.registerResource(name, `note://${name}`, {}, async (uri) => ({ contents: [{ uri: uri.href, text: name }] }));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}
