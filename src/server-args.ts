import type { OAuthConfig, ServerConfig } from "./config.js";

export type AddOpts = {
  transport?: string;
  env: string[];
  header: string[];
  clientId?: string;
  callbackPort?: string;
};

/** What to run or connect to, as given on the command line. */
export type AddTarget = { commandOrUrl: string; args: string[] };

/** The config entry for `unimcp add`: an http(s) URL is an http server, anything else a stdio command. */
export function buildServer(target: AddTarget, opts: AddOpts): ServerConfig {
  const isUrl = /^https?:\/\//i.test(target.commandOrUrl);
  const transport = opts.transport ?? (isUrl ? "http" : "stdio");
  if (transport === "stdio") return buildStdioServer(target, opts);
  if (transport !== "http" && transport !== "sse") throw new Error(`unknown transport '${transport}' — use stdio, http or sse`);
  if (!isUrl) throw new Error(`an ${transport} server needs an http(s) URL, got '${target.commandOrUrl}'`);
  return buildRemoteServer(transport, target, opts);
}

// --- helpers ---

function buildStdioServer({ commandOrUrl, args }: AddTarget, opts: AddOpts): ServerConfig {
  if (opts.header.length || opts.clientId || opts.callbackPort) {
    throw new Error("--header, --client-id and --callback-port are for a URL; a command takes --env");
  }
  return {
    command: commandOrUrl,
    ...(args.length && { args }),
    ...(opts.env.length && { env: Object.fromEntries(opts.env.map(parseEnv)) }),
  };
}

function buildRemoteServer(type: "http" | "sse", { commandOrUrl, args }: AddTarget, opts: AddOpts): ServerConfig {
  if (args.length) throw new Error(`a URL takes no arguments, got '${args.join(" ")}'`);
  if (opts.env.length) throw new Error("--env is for a command; a URL takes --header");
  const oauth = buildOAuth(opts);
  return {
    type,
    url: commandOrUrl,
    ...(opts.header.length && { headers: Object.fromEntries(opts.header.map(parseHeader)) }),
    ...(oauth && { oauth }),
  };
}

function buildOAuth({ clientId, callbackPort }: AddOpts): OAuthConfig | undefined {
  if (clientId === undefined && callbackPort === undefined) return undefined;
  const port = callbackPort === undefined ? undefined : Number(callbackPort);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65_536)) {
    throw new Error(`--callback-port must be a port number, got '${callbackPort}'`);
  }
  return { ...(clientId !== undefined && { clientId }), ...(port !== undefined && { callbackPort: port }) };
}

// The errors name the flag and not the value, which may be a secret.
function parseEnv(pair: string): [string, string] {
  const eq = pair.indexOf("=");
  if (eq < 1) throw new Error("--env must be KEY=value");
  return [pair.slice(0, eq), pair.slice(eq + 1)];
}

/** `Key: value` or `Key=value`; a header name holds neither character, so the first one splits. */
function parseHeader(pair: string): [string, string] {
  const match = /^([^:=\s]+)\s*[:=]\s*(.*)$/.exec(pair);
  if (!match) throw new Error('--header must be "Key: value"');
  return [match[1]!, match[2]!];
}
