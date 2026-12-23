import type { OAuthConfig, ServerConfig } from "./config.js";

export type AddOpts = {
  transport?: string;
  env: string[];
  header: string[];
  clientId?: string;
  callbackPort?: string;
};

/** What to run or connect to; `words` is everything typed after `add`. */
export type AddTarget = { commandOrUrl: string; args: string[]; words: string[] };

/**
 * The config entry for `unimcp add`: an http(s) URL is an http server, anything else a stdio command.
 * Errors leave out the values given, which may be secrets.
 */
export function buildServer(target: AddTarget, opts: AddOpts): ServerConfig {
  const isUrl = /^https?:\/\//i.test(target.commandOrUrl);
  const startsWithRef = target.commandOrUrl.startsWith("${");
  if (startsWithRef && !opts.transport) throw new Error("a ${VAR} at the start can be a URL or a command — add -t http or -t stdio");
  const transport = opts.transport ?? (isUrl ? "http" : "stdio");
  if (transport === "stdio") return buildStdioServer(target, opts);
  if (transport !== "http" && transport !== "sse") throw new Error(`unknown transport '${transport}' — use stdio, http or sse`);
  if (!isUrl && !startsWithRef) throw new Error(`an ${transport} server needs an http(s) URL`);
  return buildRemoteServer(transport, target, opts);
}

// --- helpers ---

function buildStdioServer(target: AddTarget, opts: AddOpts): ServerConfig {
  const { commandOrUrl, args } = target;
  if (!commandOrUrl) throw new Error("the command is empty");
  if (opts.header.length || opts.clientId || opts.callbackPort) {
    throw new Error("--header, --client-id and --callback-port are for a URL; a command takes --env");
  }
  if (mixesOptions(target)) {
    throw new Error("put -- right before the command, after unimcp's own options, and repeat -e for each variable: unimcp add <name> -e A=1 -e B=2 -- <command> [args...]");
  }
  return {
    command: commandOrUrl,
    ...(args.length && { args }),
    ...(opts.env.length && { env: Object.fromEntries(opts.env.map(parseEnv)) }),
  };
}

/** Whether options were given and the command isn't what follows `--`: one meant for the command may have been read as ours. */
function mixesOptions({ args, words }: AddTarget): boolean {
  const separator = words.indexOf("--");
  const before = separator === -1 ? words : words.slice(0, separator);
  return before.some((w) => w.startsWith("-")) && words.length - before.length - 1 !== args.length + 1;
}

function buildRemoteServer(type: "http" | "sse", { commandOrUrl, args }: AddTarget, opts: AddOpts): ServerConfig {
  if (args.length) throw new Error("a URL takes no arguments — quote a header that has spaces: -H 'Key: value'");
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
