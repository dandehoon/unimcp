import { expandEnvRefs, loadRawConfig } from "./config.js";
import type { Config, ServerConfig } from "./config.js";
import { addMember, removeMember } from "./jsonc-edit.js";
import { buildServer } from "./server-args.js";
import type { AddOpts, AddTarget } from "./server-args.js";
import { isPlainObject, log, parseJsonc, readFileSafe, writeFileSafe, RESERVED_SERVER_NAME } from "./utils.js";
import { formatServer, formatListLine } from "./mcp-format.js";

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

export type AddRequest = { name: string; target: AddTarget; opts: AddOpts };

export function cmdAdd({ name, target, opts }: AddRequest, configPath: string): void {
  requireArg(name, "add requires a server name");
  guardNotExists(name, readConfig(configPath));

  persistServer(name, parseTarget(target, opts), configPath);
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

  editConfig(configPath, (raw) => removeMember(raw, ["mcpServers", name]));
  log(`[mcp] removed '${name}'`);
}

/** Marks a server, named as `loadConfig` does, as OAuth, so the daemon connects it with the tokens a sign-in stored. */
export function markOAuth(name: string, configPath: string): void {
  // The file is read again because it may have changed while the browser was open.
  const servers = Object.entries(readConfig(configPath).mcpServers);
  const [key, srv] = servers.findLast(([k]) => expandEnvRefs(k) === name) ?? [];
  if (!key || !srv || !("url" in srv)) {
    log(`[mcp] '${name}' is no longer a URL server in ${configPath}, so it wasn't marked as OAuth`);
    return;
  }
  const path = ["mcpServers", key, "auth"];
  editConfig(configPath, (raw) => addMember(removeMember(raw, path), path, "oauth"));
  log(`[mcp] marked '${key}' as "auth": "oauth"`);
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
  const raw = readFileSafe(configPath) ?? "{}\n";
  if (!isPlainObject(parseJsonc(raw))) die(`config must be a JSON object: ${configPath}`);
  writeFileSafe(configPath, change(raw));
}

function persistServer(name: string, srv: ServerConfig, configPath: string): void {
  editConfig(configPath, (raw) => addMember(raw, ["mcpServers", name], srv));
  log(`[mcp] added '${name}'`);
}

function parseTarget(target: AddTarget, opts: AddOpts): ServerConfig {
  try {
    return buildServer(target, opts);
  } catch (err: unknown) {
    die((err as Error).message);
  }
}

function parseServerJson(jsonStr: string): ServerConfig {
  try {
    return JSON.parse(jsonStr) as ServerConfig;
  } catch {
    die(`invalid JSON: ${jsonStr}`);
  }
}
