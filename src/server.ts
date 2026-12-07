import http from "http";
import { existsSync } from "fs";
import { watch } from "chokidar";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { ProtocolError, ProtocolErrorCode, Server } from "@modelcontextprotocol/server";
import { loadConfig, type ToolFilter, HEADER_TOOLS_INCLUDE, HEADER_TOOLS_EXCLUDE, HEADER_TOOLS_GRANTS, CONFIG_DIR, pidFilePath } from "./config.js";
import { Aggregator, type AggregatorOptions } from "./aggregator.js";
import { CONTENT_CAPABILITIES, serveContent } from "./content.js";
import { AuthRequiredError, watchTokenStore } from "./oauth.js";
import { REFRESH_TOOL, callRefresh } from "./refresh.js";
import { SignIns } from "./sign-in.js";
import { log, tryUnlink, splitCommaSeparated, writeFileSafe, PERMS_PRIVATE, MCP_SERVER_IDENTITY } from "./utils.js";

const IDLE_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 60_000;
const FORCE_EXIT_TIMEOUT_MS = 5_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export type ManagedServerOptions = {
  port: number;
  host: string;
  configPath: string;
  envHash: string;
};

type McpServerDeps = { aggregator: Aggregator; signIns: SignIns; clientFilter?: ToolFilter };

function buildMcpServer({ aggregator, signIns, clientFilter }: McpServerDeps): Server {
  const server = new Server(
    MCP_SERVER_IDENTITY,
    { capabilities: { tools: { listChanged: true }, ...CONTENT_CAPABILITIES }, instructions: aggregator.instructions(clientFilter) }
  );
  serveContent(server, { aggregator, clientFilter, signInError: (name) => signInError({ aggregator, signIns, server: name }) });

  server.setRequestHandler("tools/list", async () => ({
    tools: [...aggregator.listTools(clientFilter).map(({ upstreamName: _u, originalName: _o, ...tool }) => tool), REFRESH_TOOL],
  }));

  server.setRequestHandler("tools/call", async (req) => {
    const { name, arguments: args } = req.params;
    // Outside filters and grants: it is how a client recovers the tools those leave it.
    if (name === REFRESH_TOOL.name) return callRefresh({ aggregator, args: args ?? {}, clientFilter, signIns });
    // A filtered-out or grant-locked tool is absent, not merely unlisted: knowing its name isn't enough.
    if (!aggregator.isCallable(name, clientFilter)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool not available to this client: ${name}`);
    }
    const grant = aggregator.lockingGrant({ name, args: args ?? {}, clientFilter });
    if (grant) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${name} with these arguments needs the '${grant}' grant`);
    try {
      return await aggregator.callTool(name, args ?? {});
    } catch (err) {
      if (err instanceof AuthRequiredError) throw await signInError({ aggregator, signIns, server: err.server });
      throw new ProtocolError(ProtocolErrorCode.InternalError, String(err));
    }
  });

  return server;
}

/** Tells the agent how the user signs in: the link this daemon is waiting on, or why there is none. */
async function signInError({ aggregator, signIns, server }: Omit<McpServerDeps, "clientFilter"> & { server: string }): Promise<ProtocolError> {
  const link = await signIns.link(aggregator, server);
  if (!link) return new ProtocolError(ProtocolErrorCode.InternalError, `${server} has its OAuth tokens now — call again`);
  const how = "url" in link
    ? `give the user this sign-in link as a clickable markdown link, then call again once they have approved: ${link.url}`
    : `sign-in could not start (${link.error}); or run in a terminal: unimcp auth ${server}`;
  return new ProtocolError(ProtocolErrorCode.InternalError, `${server} needs OAuth sign-in — ${how}`);
}

export async function startManagedServer(opts: ManagedServerOptions): Promise<void> {
  if (!existsSync(opts.configPath)) {
    log(`[server] config file not found: ${opts.configPath}`);
    process.exit(1);
  }

  const pidFile = pidFilePath(opts.envHash);
  let watcher: ReturnType<typeof watch> | null = null;
  let aggregator: Aggregator | null = null;
  let activeSessions = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveReady: () => void = () => {};
  const readyPromise = new Promise<void>((r) => { resolveReady = r; });
  let isShuttingDown = false;
  // Each bridge holds a GET stream open: the one way to tell it, unasked, that the tools changed.
  const sessionServers = new Set<Server>();
  // Outlives config reloads: a user may be mid-sign-in when the aggregator is swapped.
  const signIns = new SignIns();
  const notifyToolsChanged = () => {
    for (const s of sessionServers) s.sendToolListChanged().catch((err) => log("[server] tools/list_changed failed:", String(err)));
  };
  const notifyResourcesChanged = () => {
    for (const s of sessionServers) s.sendResourceListChanged().catch((err) => log("[server] resources/list_changed failed:", String(err)));
  };
  const notices = { onToolsChanged: notifyToolsChanged, onResourcesChanged: notifyResourcesChanged };

  function scheduleShutdown() {
    if (idleTimer) return;
    const scheduledAt = Date.now();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (Date.now() - scheduledAt < IDLE_TIMEOUT_MS - 500) {
        log("[server] timer fired early (possible sleep) — rescheduling");
        scheduleShutdown();
        return;
      }
      if (signIns.isPending()) {
        log("[server] a sign-in is waiting for its browser — deferring shutdown");
        scheduleShutdown();
        return;
      }
      if (aggregator?.isReconnecting()) {
        log("[server] aggregator reconnecting — deferring shutdown");
        scheduleShutdown();
        return;
      }
      log(`[server] no active sessions for ${IDLE_TIMEOUT_MS / 1_000} s — shutting down`);
      tryUnlink(pidFile);
      aggregator?.disconnect().catch((err) => log("[server] disconnect error:", String(err))).finally(() => process.exit(0));
      setTimeout(() => process.exit(0), FORCE_EXIT_TIMEOUT_MS).unref();
    }, IDLE_TIMEOUT_MS);
  }

  function cancelShutdown() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  const httpServer = http.createServer(async (req, res) => {
    if (!isAllowedHost(req, opts.host)) {
      res.writeHead(403).end("Forbidden host");
      return;
    }

    // envHash is the daemon's identity, not decoration: a bridge whose pid file went stale can
    // reach a daemon built from another session's secrets on the same fixed port, so it must be
    // able to tell whose daemon answered.
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, envHash: opts.envHash }));
      return;
    }

    if (req.url === "/status") {
      const status = {
        pid: process.pid,
        uptime: Math.floor(process.uptime()),
        activeSessions,
        upstreams: aggregator?.getStatus() ?? [],
      };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(status));
      return;
    }

    if (req.url !== "/mcp") {
      res.writeHead(404).end("Not found");
      return;
    }

    // Only SSE GET streams indicate a connected client; POST requests are individual tool calls.
    // Bun fires req.on("close") at request-body-end (not TCP close), so for POSTs it fires
    // immediately — before the response is written. Counting POSTs would decrement activeSessions
    // to 0 after every tool call and arm the shutdown timer mid-flight, AND calling
    // transport?.close() on a POST tears down the transport while the response is still being sent.
    const isSession = req.method === "GET";
    if (isSession) {
      activeSessions++;
      cancelShutdown();
    }

    let transport: NodeStreamableHTTPServerTransport | null = null;
    let mcpServer: Server | null = null;
    let isClosed = false;
    // Use req.on("close") instead of res.on("close") — Bun does not fire res close events.
    req.on("close", () => {
      if (isSession) {
        isClosed = true;
        if (mcpServer) sessionServers.delete(mcpServer);
        activeSessions--;
        if (activeSessions === 0) scheduleShutdown();
        try { transport?.close(); } catch { /* not yet connected */ }
      }
    });

    let readyTimer!: ReturnType<typeof setTimeout>;
    const ready = await Promise.race([
      readyPromise.then(() => true),
      new Promise<false>((r) => { readyTimer = setTimeout(() => r(false), READY_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(readyTimer));

    if (!ready) {
      res.writeHead(503).end("Service Unavailable — upstream connections still initializing");
      return;
    }

    if (!aggregator) {
      res.writeHead(503).end("Service Unavailable — upstream connections failed");
      return;
    }

    const clientFilter = parseToolFilterHeaders(req);
    mcpServer = buildMcpServer({ aggregator, signIns, clientFilter });
    transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    await mcpServer.connect(transport);
    if (isSession && !isClosed) sessionServers.add(mcpServer);
    await transport.handleRequest(req, res);
  });

  const boundPort = await listenWithFallback(httpServer, opts.port, opts.host);

  writeFileSafe(pidFile, `${process.pid}:${boundPort}`, PERMS_PRIVATE);
  log(`[server] listening on http://${opts.host}:${boundPort}/mcp`);

  let initializing = true;
  let isReloading = false;
  // `unimcp auth <name>` writes tokens from another process. Events arriving mid-build would reach
  // an aggregator that is about to be replaced, so they wait for the build to finish.
  const tokenEvents = new Set<string>();
  const flushTokenEvents = () => {
    if (!aggregator || initializing || isReloading) return;
    for (const name of tokenEvents) void aggregator.retryIfDown(name);
    tokenEvents.clear();
  };
  const closeTokenWatcher = watchTokenStore((name) => { tokenEvents.add(name); flushTokenEvents(); });

  try {
    const initial = await buildAggregator(opts.configPath, notices);
    aggregator = initial.aggregator;
  } catch (err) {
    log("[server] initial aggregator build failed:", String(err));
    log("[server] running with 0 tools — fix config and it will hot-reload");
    aggregator = new Aggregator();
  } finally {
    initializing = false;
    flushTokenEvents();
    resolveReady();
    if (activeSessions === 0) scheduleShutdown();
  }

  const handleReload = async () => {
    if (isReloading || initializing) return;
    isReloading = true;
    log("[server] config changed — reloading");
    try {
      // The new aggregator would start a second copy of a still-starting server into the same
      // install dir. The wait is bounded by the give-up; the build then reads the latest file.
      await aggregator?.whenStarted();
      const next = await buildAggregator(opts.configPath, notices);
      // Swap reference first so new requests hit the fresh aggregator immediately,
      // then tear down the old one (eliminates race window and simultaneous live connections).
      const old = aggregator;
      aggregator = next.aggregator;
      log(`[server] reloaded — ${next.toolCount} tools`);
      notifyToolsChanged();
      notifyResourcesChanged();
      await old?.disconnect();
    } catch (err) {
      log("[server] reload failed:", String(err));
    } finally {
      isReloading = false;
      flushTokenEvents();
    }
  };
  watcher = watch(opts.configPath, { ignoreInitial: true });
  watcher.on("change", handleReload).on("add", handleReload);

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  async function shutdown(signal: string) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    log(`[server] ${signal} — shutting down`);
    tryUnlink(pidFile);
    await aggregator?.disconnect();
    await Promise.all([watcher?.close(), closeTokenWatcher()]);
    httpServer.close();
    process.exit(0);
  }
}

// --- helpers ---

type ListNotices = Pick<AggregatorOptions, "onToolsChanged" | "onResourcesChanged">;

async function buildAggregator(configPath: string, notices: ListNotices): Promise<{ aggregator: Aggregator; toolCount: number }> {
  const config = loadConfig(configPath);
  const aggregator = new Aggregator(notices);
  await aggregator.connect(config);
  const toolCount = aggregator.listTools().length;
  log(`[server] ${toolCount} tools ready`);
  return { aggregator, toolCount };
}

function listenWithFallback(
  server: http.Server,
  preferredPort: number,
  host: string
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code !== "EADDRINUSE") {
        reject(err);
        return;
      }
      log(`[server] port ${preferredPort} in use — using OS-assigned port`);
      server.listen(0, host, () => {
        resolve((server.address() as { port: number }).port);
      });
    };

    server.once("error", onError);

    server.listen(preferredPort, host, () => {
      server.removeListener("error", onError);
      resolve((server.address() as { port: number }).port);
    });
  });
}

/** DNS rebinding guard: a web page that rebinds its own hostname to 127.0.0.1 still sends that
 *  hostname, so a loopback daemon answers only requests addressed to a loopback name. */
function isAllowedHost(req: http.IncomingMessage, bindHost: string): boolean {
  if (!LOOPBACK_HOSTS.has(bindHost)) return true;
  try {
    return LOOPBACK_HOSTS.has(new URL(`http://${req.headers.host}`).hostname);
  } catch {
    return false;
  }
}

function parseToolFilterHeaders(req: http.IncomingMessage): ToolFilter | undefined {
  const include = req.headers[HEADER_TOOLS_INCLUDE] as string | undefined;
  const exclude = req.headers[HEADER_TOOLS_EXCLUDE] as string | undefined;
  const grants = req.headers[HEADER_TOOLS_GRANTS] as string | undefined;
  if (!include && !exclude && !grants) return undefined;
  const filter: ToolFilter = {};
  if (include) filter.include = splitCommaSeparated(include);
  if (exclude) filter.exclude = splitCommaSeparated(exclude);
  if (grants) filter.grants = splitCommaSeparated(grants);
  return filter;
}
