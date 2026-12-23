import { loadRawConfig } from "./config.js";
import type { Config, ServerConfig } from "./config.js";
import { addMember, removeMember } from "./jsonc-edit.js";
import { log, parseKvPairs, readFileSafe, writeFileSafe, RESERVED_SERVER_NAME } from "./utils.js";
import { formatServer, formatListLine } from "./mcp-format.js";

export type AddOpts = {
  type: "stdio" | "http";
  command?: string;
  args?: string[];
  env: string[];
  url?: string;
  header: string[];
};

// --- subcommands ---

export function cmdList(configPath: string): void {
  const config = readConfig(configPath);
  const servers = Object.entries(config.mcpServers);

  if (servers.length === 0) {
    log("(no servers configured)");
    return;
  }

  for (const [name, srv] of servers) {
    log(formatListLine(name, srv));
  }
}

export function cmdGet(name: string, configPath: string): void {
  requireArg(name, "get requires a server name");

  const config = readConfig(configPath);
  const srv = requireServer(name, config);

  log(`name:  ${name}`);
  for (const line of formatServer(srv)) log(line);
}

export function cmdAdd(name: string, opts: AddOpts, configPath: string): void {
  requireArg(name, "add requires a server name");

  const config = readConfig(configPath);
  guardNotExists(name, config);

  const srv = opts.type === "http" ? buildHttpServer(opts) : buildStdioServer(opts);
  persistServer(name, srv, configPath);
}

export function cmdAddJson(name: string, jsonStr: string, configPath: string): void {
  requireArg(name, "add-json requires a name");
  requireArg(jsonStr, "add-json requires a JSON string");

  const config = readConfig(configPath);
  guardNotExists(name, config);

  persistServer(name, parseServerJson(jsonStr), configPath);
}

export function cmdRemove(name: string, configPath: string): void {
  requireArg(name, "remove requires a server name");

  const config = readConfig(configPath);
  requireServer(name, config);

  editConfig(configPath, (raw) => removeMember(raw, { section: "mcpServers", name }));
  log(`[mcp] removed '${name}'`);
}

// --- helpers ---

function die(message: string): never {
  log(`[mcp] ${message}`);
  process.exit(1);
}

function requireArg(value: string | undefined, message: string): void {
  if (!value) die(message);
}

function requireServer(name: string, config: Config): ServerConfig {
  const srv = config.mcpServers[name];
  if (!srv) die(`server '${name}' not found`);
  return srv;
}

function guardNotExists(name: string, config: Config): void {
  if (name === RESERVED_SERVER_NAME) die(`'${name}' is reserved for unimcp's own tools — pick another name`);
  if (config.mcpServers[name]) die(`server '${name}' already exists — remove it first`);
}

function buildStdioServer(opts: AddOpts): ServerConfig {
  if (!opts.command) die("--command is required for stdio servers");
  const env = kvPairsOrUndefined(opts.env);
  return {
    command: opts.command,
    ...(opts.args?.length && { args: opts.args }),
    ...(env && { env }),
  };
}

function buildHttpServer(opts: AddOpts): ServerConfig {
  if (!opts.url) die("--url is required for http servers");
  const headers = kvPairsOrUndefined(opts.header);
  return { type: "http", url: opts.url, ...(headers && { headers }) };
}

function readConfig(configPath: string): Config {
  try {
    return loadRawConfig(configPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { mcpServers: {} };
    throw new Error(`could not read config at ${configPath}: ${String(err)}`, { cause: err });
  }
}

/** Edits the file's own text: a loaded `Config` is reshaped (grants split into profiles), so saving one loses data. */
function editConfig(configPath: string, change: (raw: string) => string): void {
  writeFileSafe(configPath, change(readFileSafe(configPath) ?? "{}\n"));
}

function persistServer(name: string, srv: ServerConfig, configPath: string): void {
  editConfig(configPath, (raw) => addMember(raw, { section: "mcpServers", name }, srv));
  log(`[mcp] added '${name}'`);
}

function parseServerJson(jsonStr: string): ServerConfig {
  try {
    return JSON.parse(jsonStr) as ServerConfig;
  } catch {
    die(`invalid JSON: ${jsonStr}`);
  }
}

function kvPairsOrUndefined(pairs: string[]): Record<string, string> | undefined {
  return pairs.length > 0 ? parseKvPairs(pairs) : undefined;
}
