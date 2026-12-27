// The fetch every upstream request goes through, OAuth sign-in included.

/** undici's slots for its global agent; the newest a runtime fills is its native one. */
const AGENT_SLOTS = ["undici.globalDispatcher.2", "undici.globalDispatcher.1"];

type AgentClass = new (opts: { allowH2: boolean; pipelining: number }) => object;

let nodeAgent: Promise<object | undefined> | undefined;

/**
 * A new connection for every request. A pooled one stays tied to the address its host had when it opened,
 * so after a network change (a VPN coming up, say) every retry would go back to the old address and keep
 * that connection alive. Bun skips its pool on `keepalive: false`; Node needs an agent of its own.
 */
export async function unpooledFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const headers = withHeaders(init?.headers, { connection: "close" });
  const dispatcher = process.versions.bun ? undefined : await (nodeAgent ??= buildNodeAgent());
  return fetch(input, { ...init, keepalive: false, headers, ...(dispatcher && { dispatcher }) });
}

/** The SDK passes a `Headers` instance, which object spread would empty — dropping its bearer token. */
export function withHeaders(base: HeadersInit | undefined, extra: Record<string, string>): Headers {
  const merged = new Headers(base);
  for (const [k, v] of Object.entries(extra)) merged.set(k, v);
  return merged;
}

// --- helpers ---

/**
 * An agent that keeps no connection and speaks HTTP/1.1 only: Node 26 negotiates HTTP/2, which ignores
 * `connection: close` and puts every request on one connection. Node doesn't export its agent class, so it
 * is taken from the global agent; a Node that moves it falls back to the header alone.
 */
async function buildNodeAgent(): Promise<object | undefined> {
  await fetch("data:,"); // the global agent exists only after a first fetch
  const slots = globalThis as unknown as Record<symbol, object | undefined>;
  const current = AGENT_SLOTS.map((slot) => slots[Symbol.for(slot)]).find(Boolean);
  return current && new (current.constructor as AgentClass)({ allowH2: false, pipelining: 0 });
}
