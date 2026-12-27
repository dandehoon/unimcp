import type { Transport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ProtocolError, SdkError, SdkErrorCode, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { type ServerConfig, isHttpServer, isSseServer, isOAuthServer } from "./config.js";
import { AuthRequiredError, FileOAuthProvider } from "./oauth.js";

// Upstream transports, and the error shapes and timeout the aggregator judges them by.

export function buildTransport(name: string, srv: ServerConfig): Transport {
  if (isSseServer(srv)) {
    return buildSSETransport(name, srv);
  }
  if (isHttpServer(srv)) {
    return new StreamableHTTPClientTransport(new URL(srv.url), {
      fetch: unpooledFetch,
      requestInit: { headers: srv.headers },
      authProvider: isOAuthServer(srv) ? new FileOAuthProvider({ name, srv }) : undefined,
    });
  }
  return new StdioClientTransport({
    command: srv.command,
    args: srv.args ?? [],
    env: { ...process.env, ...srv.env } as Record<string, string>,
    // Piped, not inherited, so stdio.ts can keep its last lines for the error when it dies on start.
    stderr: "pipe",
  });
}

export function buildSSETransport(name: string, srv: ServerConfig): SSEClientTransport {
  const headers = "headers" in srv ? srv.headers : undefined;
  const url = new URL((srv as { url: string }).url);
  return new SSEClientTransport(url, {
    fetch: unpooledFetch,
    eventSourceInit: headers ? { fetch: (input, init) => unpooledFetch(input, { ...init, headers: withHeaders(init?.headers, headers) }) } : undefined,
    requestInit: headers ? { headers } : undefined,
    authProvider: isOAuthServer(srv) ? new FileOAuthProvider({ name, srv }) : undefined,
  });
}

/**
 * A new connection for every request. A pooled one stays tied to the address its host had when it opened,
 * so after a network change (a VPN coming up, say) every retry would go back to the old address and keep
 * that connection alive. Bun skips its pool on `keepalive: false`; Node only heeds the header.
 */
function unpooledFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return fetch(input, { ...init, keepalive: false, headers: withHeaders(init?.headers, { connection: "close" }) });
}

/** The SDK passes a `Headers` instance, which object spread would empty — dropping its bearer token. */
function withHeaders(base: HeadersInit | undefined, extra: Record<string, string>): Headers {
  const merged = new Headers(base);
  for (const [k, v] of Object.entries(extra)) merged.set(k, v);
  return merged;
}

export function isAuthError(err: unknown): boolean {
  if (err instanceof AuthRequiredError) return true;
  const msg = String(err).toLowerCase();
  return msg.includes("unauthorized") || msg.includes("forbidden") ||
    msg.includes("401") || msg.includes("403");
}

export class TimeoutError extends Error {}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The code a v1-SDK server (a proxy, say) answers a timed-out request with; v2 has no name for it. */
const UPSTREAM_REQUEST_TIMEOUT = -32001;

/** Our deadline, the SDK's own request timeout, or an upstream's: the server may be slow rather than gone. */
export function isTimeout(err: unknown): boolean {
  return err instanceof TimeoutError
    || (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout)
    || (err instanceof ProtocolError && err.code === UPSTREAM_REQUEST_TIMEOUT);
}

const NOT_DELIVERED = ["econnrefused", "unable to connect", "not connected", "session not found", "no valid session", "session-id header is required", "server not initialized"];

/** The server never ran the request — refused, or rejected for a session it no longer knows — so sending it again can't run it twice. */
export function wasNotDelivered(err: unknown): boolean {
  // A JSON-RPC error is the server's answer, whatever its text says (a tool's own "ECONNREFUSED", say).
  if (err instanceof ProtocolError) return false;
  // Node's fetch hides the socket error in `cause`, behind a bare "fetch failed".
  const msg = `${String(err)} ${String((err as { cause?: unknown } | null)?.cause ?? "")}`.toLowerCase();
  return NOT_DELIVERED.some((p) => msg.includes(p));
}

export function isTransportError(err: unknown): boolean {
  const msg = String(err).toLowerCase();
  return msg.includes("econnrefused") || msg.includes("econnreset") ||
    msg.includes("epipe") || msg.includes("timed out") || msg.includes("fetch failed") ||
    msg.includes("unable to connect") || msg.includes("socket hang up") || msg.includes("network error") ||
    msg.includes("session not found") || msg.includes("no valid session") ||
    msg.includes("session-id header is required") || msg.includes("server not initialized") ||
    msg.includes("streamable http error") || msg.includes("posting to endpoint") ||
    msg.includes("http error") || msg.includes("unauthorized") || msg.includes("forbidden") ||
    msg.includes("401") || msg.includes("403") || msg.includes("500") ||
    msg.includes("502") || msg.includes("503") || msg.includes("504");
}
