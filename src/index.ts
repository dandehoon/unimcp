import { existsSync } from "fs";
import path from "path";
import { Command, Option } from "commander";
import { startManagedServer } from "./server.js";
import { ensureDaemon } from "./daemon.js";
import { runBridge } from "./bridge.js";
import { runSetup, TARGETS } from "./setup.js";
import { runCollect } from "./collect.js";
import { resolveMcpFile, computeEnvHash } from "./config.js";
import { runStatus } from "./status.js";
import { runStop } from "./stop.js";
import { zshCompletion } from "./completion.js";
import { dropClientGrants, editClientGrants, readClientGrants } from "./client-grants.js";
import { runAuth } from "./auth.js";
import { cmdList, cmdGet, cmdAdd, cmdAddJson, cmdRemove } from "./mcp.js";
import type { AddOpts } from "./server-args.js";
import { log, splitCommaSeparated, collectRepeatable } from "./utils.js";

const LOCAL_MCP_FILE = path.join(process.cwd(), "unimcp.json");

const LOCAL_FILE_EXISTS = existsSync(LOCAL_MCP_FILE);
const ENV_CONFIG = process.env.UNIMCP_CONFIG;

const ADD_EXAMPLES = `
Examples:
  unimcp add docs https://docs.example/mcp
  unimcp add api https://api.example/mcp -H 'Authorization: Bearer \${API_TOKEN}'
  unimcp add github -e GITHUB_TOKEN='\${GITHUB_TOKEN}' -- npx -y @modelcontextprotocol/server-github`;

const program = new Command();

program
  .name("unimcp")
  .description("MCP aggregator — merges upstream MCP servers into one endpoint")
  .option("--mcp-file <path>", "Config file path")
  .addOption(new Option("--env-hash <hash>", "Env hash override (internal)").hideHelp())
  .option("--http", "Start as managed HTTP server")
  .option("--daemon", "Alias for --http")
  .option("--port <number>", "Port for the HTTP server (default: UNIMCP_PORT env or 4848)")
  .option("--host <string>", "Host for the HTTP server (default: UNIMCP_HOST env or 127.0.0.1)")
  .action(async (opts: { mcpFile?: string; envHash?: string; http?: boolean; daemon?: boolean; port?: string; host?: string }) => {
    const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.UNIMCP_PORT ?? process.env.PORT ?? 4848);
    const host = opts.host ?? process.env.UNIMCP_HOST ?? "127.0.0.1";
    const configPath = resolveConfigPath(opts.mcpFile);
    const envHash = resolveEnvHash(opts.envHash, configPath);

    if (opts.http ?? opts.daemon) {
      await startManagedServer({ port, host, configPath, envHash });
      return;
    }

    // An MCP client always speaks over pipes, so a terminal on stdin means a person ran it: show
    // the status instead of starting a bridge that would sit waiting for JSON-RPC.
    if (process.stdin.isTTY) {
      await runStatus({ envHash, host, configPath });
      return;
    }

    const actualPort = await ensureDaemon({ port, host, configPath, envHash });
    await runBridge({ port: actualPort, host, configPath, envHash });
  });

program
  .command("status")
  .description("Show running daemon info and loaded tools")
  .action(async (_opts, cmd) => {
    const g = globalOpts(cmd);
    const configPath = resolveConfigPath(g.mcpFile);
    const envHash = resolveEnvHash(g.envHash, configPath);
    await runStatus({ envHash, host: process.env.UNIMCP_HOST ?? "127.0.0.1", configPath });
  });

program
  .command("setup")
  .description("Register unimcp in client editor configs")
  .option("--global", "Write to user-level config files")
  .option("--target <ids>", `Comma-separated targets: ${TARGETS.map((t) => t.id).join(",")}`, splitCommaSeparated)
  .action(async (opts: { global?: boolean; target?: string[] }) => {
    await runSetup({ isGlobal: opts.global ?? false, targets: opts.target ?? null });
  });

program
  .command("collect")
  .description("Merge client MCP configs and print to stdout")
  .option("--save", "Write output to --mcp-file path")
  .option("-o, --output <path>", "Write output to file")
  .action((opts: { save?: boolean; output?: string }, cmd) => {
    runCollect({
      save: opts.save ?? false,
      outputPath: opts.output ?? null,
      mcpFilePath: resolveConfigPath(globalOpts(cmd).mcpFile),
    });
  });

program
  .command("list")
  .description("List all servers in unimcp.json")
  .action((_opts, cmd) => {
    cmdList(resolveConfigPath(globalOpts(cmd).mcpFile));
  });

program
  .command("get <name>")
  .description("Show details for one server")
  .action((name: string, _opts, cmd) => {
    cmdGet(name, resolveConfigPath(globalOpts(cmd).mcpFile));
  });

program
  .command("add <name> <commandOrUrl> [args...]")
  .description("Add a server: a URL (http), or a command after -- (stdio)")
  .option("-t, --transport <type>", "stdio, http or sse (default: http for a URL, else stdio)")
  .option("-e, --env <KEY=value>", "Env variable for a command; repeatable", collectRepeatable, [] as string[])
  .option("-H, --header <header>", 'Request header for a URL, "Key: value"; repeatable', collectRepeatable, [] as string[])
  .option("--client-id <id>", "OAuth client ID for a URL")
  .option("--callback-port <port>", "OAuth callback port for a URL")
  .addHelpText("after", ADD_EXAMPLES)
  .showHelpAfterError(ADD_EXAMPLES.trim())
  .action((name: string, commandOrUrl: string, args: string[], opts: AddOpts, cmd) => {
    const words = process.argv.slice(process.argv.indexOf("add", 2) + 1);
    cmdAdd({ name, target: { commandOrUrl, args, words }, opts }, resolveConfigPath(globalOpts(cmd).mcpFile));
  });

program
  .command("add-json <name> <json>")
  .description("Add a server from a JSON string")
  .action((name: string, json: string, _opts, cmd) => {
    cmdAddJson(name, json, resolveConfigPath(globalOpts(cmd).mcpFile));
  });

program
  .command("remove <name>")
  .description("Remove a server")
  .action((name: string, _opts, cmd) => {
    cmdRemove(name, resolveConfigPath(globalOpts(cmd).mcpFile));
  });

program
  .command("auth <name>")
  .alias("login")
  .description("Sign in to a remote server in the browser and store its tokens")
  .option("--browser", "open a browser even when this looks like a remote shell")
  .option("--no-browser", "print the URL and accept the pasted redirect instead of opening a browser (default over SSH)")
  .option("--allow-http", "accept a plain http authorization URL even for an https server (testing)")
  .action(async (name: string, opts: { browser?: boolean; allowHttp?: boolean }, cmd) => {
    const configPath = resolveConfigPath(globalOpts(cmd).mcpFile);
    await runAuth({ name, configPath, useBrowser: opts.browser, allowHttp: opts.allowHttp });
  });

// --- helpers ---

type GlobalOpts = { mcpFile?: string; envHash?: string };

function globalOpts(cmd: Command): GlobalOpts {
  return cmd.optsWithGlobals() as GlobalOpts;
}

function resolveConfigPath(flagPath?: string): string {
  return resolveMcpFile({
    flagPath,
    envConfig: ENV_CONFIG,
    localFileExists: LOCAL_FILE_EXISTS,
    localFilePath: LOCAL_MCP_FILE,
  });
}

function resolveEnvHash(flagHash: string | undefined, configPath: string): string {
  if (flagHash && /^[0-9a-f]{8}$/.test(flagHash)) return flagHash;
  return computeEnvHash(configPath);
}

program
  .command("stop <id>")
  .description("Stop the daemon whose ID starts with <id> (see `status`)")
  .action((id: string) => {
    runStop({ id });
  });

program
  .command("shutdown")
  .description("Stop every running daemon")
  .action(() => {
    runStop({ all: true });
  });

program
  .command("restart [id]")
  .description("Restart daemon — stops then respawns on next bridge connection")
  .option("--all", "Restart all daemons (stops all; next client connection respawns)")
  .action((id: string | undefined, opts: { all?: boolean }, cmd) => {
    const g = globalOpts(cmd);
    const configPath = resolveConfigPath(g.mcpFile);
    const envHash = resolveEnvHash(g.envHash, configPath);
    const stopped = runStop({ envHash, id, all: opts.all });
    if (stopped > 0) log("[restart] daemon(s) stopped — will respawn on next client connection");
    else log("[restart] no running daemons to restart");
  });

program
  .command("grant <pid> [edits...]")
  .description("Edit the grants a client process holds (+name or name adds, -name removes; put them after --) and print them")
  .option("--drop", "Remove all the client's grants")
  .action((pid: string, edits: string[], opts: { drop?: boolean }) => {
    if (!/^[1-9]\d*$/.test(pid)) throw new Error(`[grant] <pid> must be a process id, got '${pid}'`);
    if (opts.drop) return dropClientGrants(Number(pid));
    const held = edits.length ? editClientGrants(Number(pid), edits) : readClientGrants(Number(pid));
    if (held.length) process.stdout.write(`${held.join("\n")}\n`);
  });

program
  .command("completion")
  .description("Print the zsh completion script")
  .action(() => {
    process.stdout.write(zshCompletion(program));
  });

program.parseAsync(process.argv).catch((err) => {
  log(String(err));
  process.exit(1);
});
