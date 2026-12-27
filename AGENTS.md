# AGENTS.md — unimcp

Coding agent reference for the **unimcp** repository: a TypeScript MCP aggregator that merges multiple upstream MCP servers into a single stdio/HTTP endpoint.

---

## Project layout

```
src/
  index.ts        # Commander CLI entry — routes to bridge, daemon, server, setup, collect, auth, grant, completion, mcp/status/stop; a terminal on stdin means `status`
  config.ts       # Config types, JSONC loader, grants/profiles parsing, ${VAR} expansion (skips servers and profiles with unset vars), env-hash, pidFilePath, CONFIG_DIR, header constants
  aggregator.ts   # Upstream client manager — connect, merge tools, route calls, in-flight reconnect
  catalog.ts      # What an upstream lists besides tools: resources, resource templates, skills
  resources.ts    # Resource/skill URI routing — `skill://<server>/…` rewrite, first-owner URIs, visibility by item name
  content.ts      # resources/* and skills/* handlers: served by the daemon, forwarded by the bridge
  transport.ts    # Upstream transports (stdio / StreamableHTTP / SSE), transport and auth error checks, withTimeout
  unpooled-fetch.ts # `fetch` that opens a new connection per upstream request, under Bun and Node
  client-grants.ts # `grants/<pid>` per client process: `unimcp grant` edits, stale and exited-client files ignored or pruned
  stdio.ts        # Starting a stdio upstream — no kill deadline (StillStarting), stderr kept and masked for the error
  refresh.ts      # `unimcp__refresh` tool — schema, argument checks, report
  server.ts       # Managed HTTP daemon — /health /status /mcp, sessions, idle shutdown, hot reload, port fallback
  daemon.ts       # Daemon spawn / supervisor — detached process, PID file, health-check loop
  bridge.ts       # Stdio ↔ HTTP bridge (default mode) — auto-reconnect, forwards UNIMCP_INCLUDE/EXCLUDE and held grants as headers
  grants.ts       # Held grants (env + watched files), the globs they leave locked, argument-rule locks, the file watcher
  profiles.ts     # Profile groups — expand profile grants into members ({var} fill), selector/pinned-arg schema rewrites, call routing
  substitute.ts   # `$(command)` substitution in env/headers/oauth.clientSecret, run as an upstream connects
  oauth.ts        # File-backed OAuthClientProvider (~/.config/unimcp/oauth/<name>.<urlHash>.json), AuthRequiredError
  auth.ts         # `auth <name>` command — browser OAuth flow with a localhost callback
  auth-callback.ts # Waits for the OAuth redirect: localhost listener, or the redirect URL pasted on stdin
  browser.ts      # Local-browser check and URL opener shared by `auth` and sign-in.ts
  sign-in.ts      # Daemon-run OAuth sign-in: a browser-bound start link for the agent, redirect taken on the callback port
  setup.ts        # `setup` command — register unimcp in client configs
  setup-inject.ts # Per-client entry writers (JSONC sections, Codex TOML table); never overwrite a file that fails to parse
  collect.ts      # `collect` command — read MCP configs from all clients, merge, output
  status.ts       # `status` command — list running daemons + loaded tools
  stop.ts         # `stop <id>` (ID prefix), `shutdown` (all), `restart` (ID prefix, current context, or --all)
  completion.ts   # `completion` command — zsh script generated from the commander tree
  mcp.ts          # `list` / `get` / `add` / `add-json` / `remove` server CRUD
  server-args.ts  # `add` command line → server entry (a URL is http, anything else stdio)
  jsonc-edit.ts   # Adds or removes one member in a JSONC file's text, leaving the rest as written
  mcp-format.ts   # CLI pretty-printer for server entries
  utils.ts        # Shared utilities (log, writeFileSafe, tryUnlink, identity constants, glob splitters)
bin/
  unimcp.js       # npm launcher: dynamic-imports dist/unimcp.js (the bundled output)
tests/
  *.test.ts       # bun test — unit tests, plus stdio-start (spawns fixtures/stdio-server.ts)
.github/
  workflows/
    ci.yml        # Type check + unit tests on push/PR to main
    codeql.yml    # CodeQL static analysis
    scorecard.yml # OSSF Scorecard
unimcp.json       # Server config (gitignored — user-created, not committed)
.env              # Secrets (gitignored)
tsconfig.json     # Strict ESNext, moduleResolution: Bundler, noEmit
package.json      # pnpm project, scripts below
```

### Architecture at a glance

Three process types. `index.ts` is the single binary entrypoint; CLI flags decide which role it plays.

```mermaid
flowchart TB
    subgraph cli_p["MCP client process"]
        ed[editor / agent]
    end

    subgraph bridge_p["unimcp bridge — spawned per client (default mode)"]
        direction LR
        idx1["index.ts<br/>(no --http)"]
        idx1 --> dmn["daemon.ts<br/><i>ensureDaemon()</i>"]
        idx1 --> br["bridge.ts<br/><i>runBridge()</i>"]
    end

    subgraph daemon_p["unimcp daemon — single detached process"]
        direction LR
        idx2["index.ts --http"]
        idx2 --> srv["server.ts<br/><i>startManagedServer()</i>"]
        srv --> agg["aggregator.ts"]
        srv -. chokidar watch .-> hr[/hot reload/]
        srv -. "0 sessions for 30s" .-> idle[/idle shutdown/]
    end

    subgraph up["upstream MCP servers"]
        u1[stdio]
        u2[HTTP / SSE]
    end

    ed <-- "stdio JSON-RPC" --> idx1
    dmn -. "spawn detached if<br/>PID file missing or /health fails" .-> idx2
    br -- "HTTP /mcp<br/>X-Tools-Include / -Exclude / -Grants" --> srv
    agg -- "MCP Client" --> u1
    agg -- "MCP Client" --> u2
```

- `index.ts` parses CLI and dispatches: default = `ensureDaemon → runBridge`; `--http` = `startManagedServer` (the daemon itself).
- `daemon.ts` runs **in the bridge process** as a client-side supervisor. It reads the PID file at `~/.config/unimcp/daemon.<envHash>.pid`, probes `/health`, and `spawn`s a detached `index.ts --http` process if nothing is alive.
- `server.ts` runs **in the daemon process** — owns the HTTP listener, session counter, hot reload, idle shutdown, and writes the PID file once it's bound to a port.
- `aggregator.ts` holds the upstream `Client` instances and merges their tools as `serverName__toolName`. It is owned by `server.ts` and swapped wholesale on config reload.
- `bridge.ts` connects to the daemon with `StreamableHTTPClientTransport`, retries with cooldown on transport errors, and re-invokes `ensureDaemon` if the daemon has died.

---

## Commands

```bash
# Development (no compile step — bun runs TS natively)
pnpm dev            # piped stdin: ensure daemon + bridge; a terminal on stdin prints status instead
pnpm http           # HTTP mode: managed server on :4848
pnpm daemon         # --daemon, an alias for --http
pnpm collect        # print merged config from all editors to stdout
pnpm register       # register unimcp in Claude Code, Copilot, OpenCode, Cursor

# Type checking and tests
pnpm typecheck      # tsc --noEmit — must pass before any commit
pnpm test           # bun test tests/ — run unit tests

# Build & install
pnpm bundle         # bun build --target=node → dist/unimcp.js (what the npm package runs)
pnpm build          # bun build --compile --minify → dist/unimcp
pnpm install-bin    # build + cp dist/unimcp /usr/local/bin/unimcp + zsh completion into /usr/local/share/zsh/site-functions
```

Tests are unit-level; `stdio-start.test.ts` spawns `tests/fixtures/stdio-server.ts` and `unpooled-fetch.test.ts` runs the fetch under `node` (needs `openssl`), nothing beyond loopback. Before committing: `pnpm typecheck` (zero errors) and `pnpm test` (all pass); smoke test: `printf '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}\n' | timeout 20 pnpm dev 2>/dev/null`

---

## TypeScript conventions

### Module system

- **ESM only** — `"type": "module"` in `package.json`
- All local imports use `.js` extension even for `.ts` source files:
  ```ts
  import { loadConfig } from './config.js'; // ✅
  import { loadConfig } from './config.ts'; // ❌
  import { loadConfig } from './config'; // ❌
  ```
- The SDK is v2, split by role: `@modelcontextprotocol/client` (`/stdio`, `/ext/skills`), `@modelcontextprotocol/server` (`/stdio`), `@modelcontextprotocol/node` (Node HTTP transport), `@modelcontextprotocol/core/ext/skills` (skills schemas):
  ```ts
  import { Client, type Tool } from '@modelcontextprotocol/client';
  import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
  ```

### Import ordering

1. Node built-ins (`fs`, `http`, `child_process`, `path`)
2. Third-party packages (`chokidar`, `minimatch`, SDK)
3. Local files (`./config.js`, `./aggregator.js`)

Use `import type` for type-only imports.

### TypeScript strictness

- `strict: true` — no implicit any, strict null checks, etc.
- All function parameters and return types must be inferrable; explicit annotations where inference is insufficient
- Unused destructured variables prefixed with `_` (e.g., `{ upstreamName: _u, ...tool }`)
- Use `ReturnType<typeof X>` over manually duplicating types (e.g., `ReturnType<typeof setTimeout>`)

### Types and interfaces

- Use `type` aliases, not `interface`, for object shapes
- Export types with `export type`; never export bare `interface`
- Union types for discriminated variants: `type ServerConfig = StdioServer | HttpServer`
- Type guards via explicit functions: `function isHttpServer(s: ServerConfig): s is HttpServer`
- Options objects for functions with more than 2 parameters:
  ```ts
  // ✅
  export async function startManagedServer(
    opts: ManagedServerOptions,
  ): Promise<void>;
  // ❌
  export async function startManagedServer(
    port: number,
    host: string,
    configPath: string,
  );
  ```

---

## Code style

### File size

- Each file has a single clear responsibility
- Keep files under ~150 lines; extract helpers when approaching that limit

### Function design

- Functions do one thing; max ~50 lines
- Early return to reduce nesting — avoid deep if/else chains
- **Flow functions** only coordinate; zero domain logic
- **Worker functions** execute one task; never acquire a second responsibility
- Helper functions that are not part of a public API go below a `// --- helpers ---` comment at the bottom of the file

### Naming

- `camelCase` for variables, functions, parameters
- `PascalCase` for types and classes
- `SCREAMING_SNAKE_CASE` for module-level constants, with `_` separators in numbers: `const IDLE_TIMEOUT_MS = 30_000`
- Boolean variables: `is*`, `has*`, `use*` prefixes

### Async/await

- Always `await` Promises; never fire-and-forget unless intentionally detached (daemon spawn)
- Concurrent independent work: `await Promise.all([...])`, not sequential awaits
- `.catch()` only at the top-level entry point (`main().catch(...)`)

---

## Error handling

- On error: **either return it or log it — never both, never omit**. Breaks the flow → throw; flow continues → log and continue
- Upstream connection failures are non-fatal: logged, server skipped
- MCP protocol errors are wrapped in `ProtocolError(ProtocolErrorCode.InternalError, String(err))`; on resource and skill reads an upstream's own `ProtocolError` passes through

---

## Logging

- **All logs go to `stderr`** via `log()` (`utils.ts`) — stdout is reserved for MCP JSON-RPC. Never `console.log`
- Prefix with `[moduleName]` or `[serverName]`: `[server]`, `[bridge]`, `[context7]`

---

## MCP SDK patterns

### Server (per-request, stateless HTTP mode)

```ts
const server = new Server({ name, version }, { capabilities: { tools: {}, ...CONTENT_CAPABILITIES } });
// capabilities MUST be set at construction for their handlers to work
server.setRequestHandler("tools/list", async () => ({ tools: [...] }));
server.setRequestHandler("tools/call", async (req) => { ... });
// A method outside the core spec takes its schemas: server.setRequestHandler(SKILLS_LIST_METHOD, { params, result }, handler)
const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
await server.connect(transport);
await transport.handleRequest(req, res);
```

Upstream clients are built in `transport.ts` (`buildTransport`, `buildSSETransport`).

### Tool naming

- Aggregated tools are `serverName__toolName` (`SEP`); parse with `indexOf(SEP)` + `slice`, not `split` — tool names may contain `__`

---

## Key architectural rules

- **This repo is public — keep the author's setup out of it.** Code, comments, tests, docs, commit messages and PR text use generic examples: no real server names, hosts, connection strings, tokens, internal URLs, company or project names, personal paths, or numbers measured on one machine. Describe the general case ("a cold `npx` install can take minutes"), not the incident that prompted it
- **Anything an upstream emits is shown masked.** Its stderr reaches `lastError` → `/status`, `unimcp status` and `unimcp__refresh` only through `stdio.ts`, masked against the server's `env` values and every `${VAR}` value the config expanded (`Config.expandedValues`); `$(command)` failures name the command, never its output
- `unimcp.json` is **gitignored** — never commit it; it is user-local
- `.env` is **gitignored** and not auto-loaded; secrets come from the shell environment. `${VAR}` is expanded from `process.env` at load (`loadConfig()`; `loadRawConfig()` leaves it intact); a server or profile referencing an unset or empty var is **skipped entirely**
- Config resolution: `--mcp-file` / `UNIMCP_CONFIG` > `./unimcp.json` > `DEFAULT_MCP_FILE` (`resolveMcpFile()` in `config.ts`). The file may contain comments and trailing commas (JSONC)
- Daemon pid file `~/.config/unimcp/daemon.<envHash>.pid` holds `"<pid>:<port>"`
  - `envHash` (`computeEnvHash()`): 8-hex SHA-256 over the config's absolute path, the unimcp version, and every referenced `${VAR}`'s value (unset → `""`). Any change → a separate daemon; clients with the same hash share one

### Key constants
```
DEFAULT_MCP_FILE = ~/.config/unimcp/unimcp.json          (config.ts)
CONFIG_DIR       = ~/.config/unimcp                     (config.ts)
PID_FILE         = ~/.config/unimcp/daemon.<envHash>.pid (pidFilePath() in config.ts)
OAUTH_DIR        = ~/.config/unimcp/oauth               (oauth.ts)
CLIENT_GRANTS    = ~/.config/unimcp/grants/<pid>        (clientGrantsPath() in client-grants.ts)
SYSTEM_BIN_PATH  = /usr/local/bin/unimcp                (setup.ts)
CLIENT_NAME      = "unimcp"                             (aggregator.ts; version is VERSION from package.json, utils.ts)
IDLE_TIMEOUT_MS  = 30_000                               (server.ts)
SPAWN_WAIT_MS    = 15_000                               (daemon.ts)
SEP              = "__"                                 (aggregator.ts)
RESERVED_SERVER_NAME = "unimcp"                         (aggregator.ts)
PROFILE_ARG      = "profile"                            (profiles.ts)
```

- The daemon is a **shared background process** — `pnpm dev` bridges to it rather than spawning upstreams per client
- **Auto port fallback**: server tries `preferredPort` (default 4848); if `EADDRINUSE`, falls back to port 0 (OS-assigned); actual port written to pid file so bridge always discovers the right port
- `NodeStreamableHTTPServerTransport` must be created **per request** (stateless: `sessionIdGenerator: undefined`). This serves the 2025 protocol era, as the bridge, the stdio side and upstream clients (`versionNegotiation` left at `legacy`) all speak; skills work in it
- Upstream stdio servers inherit `{ ...process.env, ...srv.env }` — merge, not replace
- Reconnect on hot-reload: disconnect old aggregator before replacing with new one

### Per-client tool filtering

- The bridge forwards `UNIMCP_INCLUDE` / `UNIMCP_EXCLUDE` (comma-separated globs) as `X-Tools-Include` / `X-Tools-Exclude`; the daemon parses them into a `ToolFilter` for `aggregator.listTools(clientFilter?)`. A tool must pass both the server's `include`/`exclude` and the client filter; no filter = all tools. Direct HTTP callers set the headers themselves
- Grants (`grants.ts`): the config's top-level `grants` maps a grant to `server__tool` globs. The bridge sends the grants it holds (`UNIMCP_GRANTS` + `UNIMCP_GRANTS_FILE` + `grants/<client pid>` in the config dir, written by `unimcp grant`) as `X-Tools-Grants`; the aggregator hides the globs of every grant not held — matched against the *prefixed* name, unlike include/exclude — so a request without the header holds nothing, and `tools/call` rejects a hidden tool. The bridge watches the grants files, reconnects with the new header on change, and sends `tools/list_changed` and `resources/list_changed`
- The daemon rejects `tools/call` for any tool its client filter hides (`aggregator.isCallable`, judged by name so a down server's tools still reach the reconnect)
- A grant rule may be `{ tool, args }` instead of a glob: it hides nothing, and `tools/call` is refused (`aggregator.lockingGrant`, naming the grant) when an unheld grant's rule matches the prefixed name and every one of its `args` equals the call's (pinned args included, so omitting a pinned value can't dodge a rule). A call no rule matches is open
- Profiles (`profiles.ts`): `parseGrants` turns a `{ server, vars, description?, granted? }` grant into `config.profiles[server][grant]`
  - A server with profiles becomes one upstream per profile, `<server>.<profile>` (also its OAuth store key), with `{var}`s in `command`/`args`/`env`/`url`/`headers`/`oauth` filled from the profile; a missing var skips the group. Server names containing `__` or colliding with a member name are skipped
  - Members are never listed or callable by their own name. The group lists the first connected member's tools once, with a required `profile` enum of the profiles the client holds (descriptions in the argument's description); a tool with its own `profile` argument is left out. `callTool` routes by it and strips it
  - `aggregator.lockingGrant` refuses a call naming an unheld profile, matched on the server prefix (a glob would let a `/` in a tool name slip past). A client holding none sees no group tools; a `granted: true` profile is held by every client (`aggregator.heldGrants`)
  - `connect()` tries members in order until one succeeds or is `starting`; the rest stay `idle` and connect on first call, or on a `unimcp__refresh` from a client holding their profile
- A stdio upstream gets no kill deadline (`stdio.ts`): one still running after 30 s is left `starting` (usually a first `npx` install) and adopted when it answers, or stopped after 10 min as hung. Nothing starts a second copy into the same install dir meanwhile: calls to it, or to a profile sibling starting or connecting, fail fast, and a config reload waits for it (`whenStarted`). A failed start's `lastError` carries the child's last stderr lines, masked (see above); its stderr is also forwarded to the daemon's own, as an inherited stream would be
- A down upstream is retried in the background with backoff capped at 10 min, for as long as it stays down (auth failures wait for `retryIfDown`); a call to it reconnects inline first. A failed call is sent again once, after a reconnect, only when the upstream provably never ran it (`wasNotDelivered`: refused, unknown session); a timed-out call (our deadline, the SDK's, or an upstream's `-32001`) counts as a dead upstream only if a ping fails too, and the bridge never resends one. An upstream's own `tools/list_changed` re-lists that server. When a server's tools change, the daemon sends `tools/list_changed` down each bridge's GET stream and the bridge forwards it
- Every upstream HTTP request opens its own connection (`unpooledFetch` in `unpooled-fetch.ts`), OAuth sign-in and HTTP/2-capable servers included: a pooled one keeps the address its host had when it opened, so after a network change retries would stay on the wrong one
- `unimcp__refresh({ servers? })` (`refresh.ts`, always listed, outside filters and grants): reconnects the named servers that are down — all when omitted or empty, a group covering the members whose profile the client holds — skipping the backoff, connects the `idle` members whose profile the client holds, and re-lists connected ones (bypassing the SDK's response cache); it never restarts a healthy one (the daemon is shared). After at most 45 s, plus up to 10 s to start a sign-in (under the bridge's 60 s request timeout), it returns each server's state, `lastError` when down, `needsSignIn` for one needing OAuth sign-in — with a `signIn` link (or its error) only when `servers` names it — and the client's tools; slower connects carry on. `unimcp` is a reserved server name (`unimcp add` refuses it, the daemon skips it)
- An upstream's `tools/list_changed` re-lists its tools, and its `resources/list_changed` its content, each with one re-read in flight per client, plus one more if another arrives meanwhile
- `lastError` is masked in `markFailed`, whatever the transport, against `Config.expandedValues` and the `env`/`headers`/`oauth.clientSecret` values its last connect resolved (`$(command)` output included), so a failed `$(command)` keeps its name
- Resources and skills (`catalog.ts`, `resources.ts`, `content.ts`): an upstream's resources, templates and skills (SEP-2640, via `SkillsClient`; only `skill://` ones) are listed after it connects, apart from its tools so a slow listing can't hold them up, and re-listed on its `resources/list_changed`; a change sends `resources/list_changed` down each bridge. Each listing (resources, templates, skills) stands alone: one that fails keeps what it listed last, the others still update. Like tools, a down server's content stays listed, and a read of it reconnects inline
  - A `skill://<path>` URI is served as `skill://<server>/<path>` (a profile member's as `skill://<server>.<profile>/…`), so servers' skills never collide; bytes, digests, frontmatter and the last path segment stay as served. Other URIs pass unchanged, and the first server in config order listing one owns it; a profile member, or a server with `pinArgs`, serves only its `skill://` URIs (the rest reach past what its profile or pins confine its tools to)
  - An item is filtered like a tool of its name (a skill's `name`, a resource's or template's `name`): server `include`/`exclude` and client include/exclude on the bare name, grant globs on `<server>__<name>` (a group's members by the group). A read is routed only to a URI an upstream listed — a listed resource, a file under a listed skill, a template match — and with no `.`/`..` segment (the upstream would resolve it past what was judged), else `-32602`. Argument-rule grants (`{ tool, args }`) don't apply to resources
  - No `directoryRead`: a skill's `resources` lists its files. `skills/list` answers `ttlMs: 0`, `cacheScope: "private"`
- `pinArgs` (any server): removed from the listed schemas and spread over the call's arguments last, so the client can't override them
- `$(command)` (`substitute.ts`) runs in `connectClient`, on every connect and reconnect, and in `auth`; only in `env`, `headers` and `oauth.clientSecret` (never `command`/`args`: argv is visible in `ps`). Errors name the command and exit code, never its output
- Grants are a guardrail, not a security boundary: the daemon trusts the claimed `X-Tools-Grants`. Grant globs are literal (`nonegate`, `nocomment`); empty lists/patterns are rejected at load
- A loopback-bound daemon answers only requests whose `Host` is a loopback name (DNS rebinding guard); the host comes from `--host`/`UNIMCP_HOST` only, never the generic `HOST`

### OAuth servers

- An HTTP/SSE server with `"auth": "oauth"` or an `oauth` block (`clientId`, `clientSecret`, `scopes`, `callbackPort`, `openBrowser`; default port 4849) gets a `FileOAuthProvider`. A `url` without `type` is HTTP.
- `unimcp auth <name>` (alias `login`) runs the browser flow and writes tokens, then adds `"auth": "oauth"` to a `url` server configured without it (over SSH, on Linux with no display, or with `--no-browser` it prints the URL, `--browser` forces it open, `--allow-http` accepts an `http:` authorization URL for testing (otherwise https only); on a TTY stdin the redirect URL may be pasted either way). Without tokens the daemon's connect fails with `AuthRequiredError` (no retry loop; a connected server whose tokens expire beyond refresh counts as down too) and connects when it sees the token file change (`retryIfDown`). Refresh is the SDK's, on 401.
- Sign-in from the agent (`sign-in.ts`): a server failed with `AuthRequiredError` is `needsAuth`. `unimcp__refresh` naming it, or a call to it, starts a sign-in in the daemon and returns a `http://localhost:<callbackPort>/start?k=…` link; with `oauth.openBrowser: true` the daemon also opens it. The link redirects to the consent page and sets a cookie the callback requires, so a consent URL leaked through an agent can't bind someone else's account (login CSRF). Discovery gets 10 s; the listener waits 5 min, and the daemon doesn't idle out meanwhile. One sign-in per callback port at a time (the redirect names no server); a second gets an error naming the first, and `unimcp auth` on that port is told the daemon holds it. A config reload that changes the server's `url` replaces its waiting sign-in. Over SSH the daemon starts none (the redirect can't reach it): `unimcp auth` there, with its paste path
- An authorization URL must be https, or http when the server's own `url` is http or `unimcp auth --allow-http` is given (`assertAuthorizationUrl`)
- No `clientId` → dynamic client registration; servers without DCR (e.g. Slack) need `clientId`/`clientSecret`.

### Per-server fields

- `include` / `exclude`: globs on the unprefixed tool name, applied before aggregation. In every name glob (`nameGlob`) `*` spans a `/`, as resource names often hold one
- `enabled: false`: skipped in `aggregator.connect()` without removing the config
- `note`: guidance on the whole server; the daemon sends it as a `<server>: <note>` line of its MCP `instructions` to each client that sees one of the server's tools, or may (tools not known yet: starting, down, awaiting sign-in). The bridge passes the daemon's on at startup, so a changed note or grant reaches a client when its bridge restarts
- `toolNotes`: guidance appended to one tool's description, keyed by the unprefixed tool name; follows hot reload like the tool list

---

## Collect command

`unimcp collect` merges MCP configs from installed editors into `{ "mcpServers": … }`: stdout, `-o <file>`, or `--save` (to the resolved config file, replacing only `mcpServers`). Files are read as JSONC (comments, trailing commas); an entry named `unimcp` is dropped. Sources, last-write-wins:
1. Claude Code user (`~/.claude.json` → `mcpServers`)
2. `.mcp.json` in cwd (`mcpServers`)
3. Cursor global (`~/.cursor/mcp.json` → `mcpServers`)
4. VS Code / Copilot global (`~/Library/.../Code/User/mcp.json` → `servers`, remapped)
5. OpenCode global (`~/.config/opencode/opencode.json[c]` → `mcp.servers`, and the older `mcp.<name>`; remapped, disabled skipped)
6. Antigravity global (`~/.gemini/config/mcp_config.json` → `mcpServers`, `serverUrl` → `url`, disabled skipped)

Codex (`config.toml`) is not collected — it would need a TOML parser.

---

## Setup / registration

`unimcp setup` (or `pnpm register`) registers the binary in editor configs — `/usr/local/bin/unimcp` if installed, else the running binary, or runtime + script under node/bun:

**Local mode (default):** writes the local path of every target that has one (table below) in the current directory. Always creates/updates.

**Global mode (`--global`):** writes to user-level config files. Only updates if the config file already exists. Use `--target` to force-create.

| Target            | Local path (cwd)    | Global path                                      | Key          | Type value         |
| ----------------- | ------------------- | ------------------------------------------------ | ------------ | ------------------ |
| `claude`          | `.mcp.json`         | `~/.claude.json`                                 | `mcpServers` | `"stdio"`          |
| `cursor`          | `.cursor/mcp.json`  | `~/.cursor/mcp.json`                             | `mcpServers` | `"stdio"`          |
| `copilot`         | `.vscode/mcp.json`  | `~/Library/.../Code/User/mcp.json`               | `servers`    | `"stdio"`          |
| `opencode`        | _(none)_            | `~/.config/opencode/opencode.json[c]`            | `mcp` (pre-v2 shape, still loaded by v2) | `"local"` |
| `codex`           | `.codex/config.toml` | `~/.codex/config.toml`                          | `[mcp_servers.unimcp]` | _(none)_  |
| `antigravity`     | `.agents/mcp_config.json` | `~/.gemini/config/mcp_config.json`         | `mcpServers` | _(none)_           |

- **Dedup**: skips a target if `"unimcp"` key already exists (OpenCode: `mcp` or v2 `mcp.servers`; Codex: any table, dotted or inline key at or under `mcp_servers.unimcp`)
- A JSON file that fails to parse is skipped and left untouched; a JSONC file that is rewritten loses its comments
- **`--global --target=claude,copilot`**: force-write global even if file doesn't exist
- OpenCode is global only here; a Codex project config applies only to trusted projects

---

## npm package

- `@dandehoon/unimcp`, public. `bin/unimcp.js` dynamic-imports `dist/unimcp.js`, so that bundle must exist at publish time
- `engines.node` requires a patched Node (`^22.23.4 || ^24.22.1 || >=26.12.1`); CI pins Bun 1.4.4

### Release process (manual — no CI publish)

```bash
# 1. Bump version in package.json (semver)
# 2. Verify clean
pnpm typecheck && pnpm test

# 3. Commit, tag (signed), push
git commit -am "chore: release vX.Y.Z"
git tag -a vX.Y.Z -m "vX.Y.Z"
git push && git push --tags

# 4. Build bundle + publish (requires `npm login` with publish rights)
pnpm bundle                       # produces dist/unimcp.js
pnpm publish --no-git-checks
```

Recommended hardening: add `"prepublishOnly": "pnpm bundle"` so a forgotten bundle can't ship a broken `bin`.
