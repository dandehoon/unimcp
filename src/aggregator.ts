import { Client, ProtocolError, type Tool } from "@modelcontextprotocol/client";
import { type Config, type GrantRule, type Profile, type ServerConfig, type ToolFilter, isHttpServer } from "./config.js";
import { type NameMatcher, lockedPatterns, lockingGrant, nameGlob } from "./grants.js";
import { PROFILE_ARG, type ProfileGroup, expandProfiles, routeProfile, takesProfileArg, withNote, withProfileArg, withoutPinnedArgs } from "./profiles.js";
import { AuthRequiredError } from "./oauth.js";
import { type Content, EMPTY_CONTENT, listContent } from "./catalog.js";
import { substituteCommands } from "./substitute.js";
import { type Connected, StillStarting, connectStdio, withDetail } from "./stdio.js";
import { buildSSETransport, buildTransport, isAuthError, isTimeout, isTransportError, wasNotDelivered, withTimeout } from "./transport.js";
import { log, maskSecrets, RESERVED_SERVER_NAME, VERSION } from "./utils.js";

export const SEP = "__";
const CLIENT_NAME = "unimcp";
const CONNECT_TIMEOUT_MS = 30_000;
/** How long a `starting` local server may run before it counts as hung; a cold npx install can take minutes. */
const START_GIVE_UP_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = 60_000;
/** How long a server whose call timed out gets to answer a ping before it counts as gone. */
const PING_TIMEOUT_MS = 5_000;
const BACKOFF_BASE_MS = 1_000;
/** A down server is retried at this interval for as long as it stays down; `unimcp__refresh` retries it sooner. */
const BACKOFF_CAP_MS = 10 * 60_000;
/** How long a refresh waits before reporting; under the bridge's 60 s request timeout. */
export const REFRESH_WAIT_MS = 45_000;

/**
 * `startDeadlineMs`: how long a connect waits on a local server before leaving it `starting`.
 * `startGiveUpMs`: how long it may stay `starting` before it counts as hung and is stopped.
 * `onToolsChanged`: called when a server's listed tools change, e.g. one that was down comes up.
 * `onResourcesChanged`: the same for its resources, resource templates and skills.
 */
export type AggregatorOptions = {
  startDeadlineMs?: number;
  startGiveUpMs?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  callTimeoutMs?: number;
  refreshWaitMs?: number;
  onToolsChanged?: () => void;
  onResourcesChanged?: () => void;
};

/** `resolve`: the config with its `$(command)`s run, and the masking its errors need; it throws masked too. */
export type SignInTarget = { config: ServerConfig; resolve: () => Promise<{ srv: ServerConfig; mask: (text: string) => string }> };

/** `servers`: listed names to refresh, all when omitted. `clientFilter`: whose profiles count. */
export type RefreshOptions = { servers?: string[]; clientFilter?: ToolFilter };

/**
 * `idle`: a profile member not yet used — it connects on its first call.
 * `starting`: a local server still running past the connect deadline, left to finish (see connectStdio).
 */
export type UpstreamState = "connected" | "failed" | "reconnecting" | "disconnected" | "idle" | "starting";

export type UpstreamStatus = {
  name: string;
  state: UpstreamState;
  toolCount: number;
  connectedAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  reconnectAttempts: number;
  /** Down for want of OAuth tokens: retrying can't help until someone signs in. */
  needsAuth: boolean;
};

type UpstreamEntry = {
  name: string;
  client: Client;
  tools: Tool[];
  content: Content;
  config: ServerConfig;
  state: UpstreamState;
  connectedAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  reconnectAttempts: number;
  needsAuth: boolean;
  /** Values its last connect resolved (env, headers, OAuth secret), masked in its errors. */
  secrets: string[];
  /** Set on a profile member: reached only through its server's `profile` argument, never by its own name. */
  group?: string;
};

type AggregatedTool = Tool & { upstreamName: string; originalName: string };

/** `what`: names the request in a timeout error. */
type SendOptions<T> = { run: (client: Client) => Promise<T>; group?: ProfileGroup; what: string };

/** What an upstream lists, re-read apart: a slow resource listing must not hold up its tools. */
type Listing = "tools" | "content";
type Relist = { again: boolean; done: Promise<void> };

/**
 * An upstream whose resources and skills a client may see: a plain server, or a profile member
 * whose profile the client holds. `name` is the one its skill URIs carry. `skillsOnly`: a member or
 * a server with `pinArgs` — its other URIs reach past what its profile or pinned values confine
 * its tools to. `isVisible` judges an item by name, as a tool of that name would be.
 */
export type ContentSource = { name: string; skillsOnly: boolean; content: Content; isVisible: (itemName: string) => boolean };

const MATCH_ALL: NameMatcher[] = [() => true];
const MATCH_NONE: NameMatcher[] = [];
const patternCache = new Map<string, NameMatcher[]>();

function compilePatterns(patterns: string[]): NameMatcher[] {
  const key = patterns.join("\0");
  let compiled = patternCache.get(key);
  if (!compiled) {
    compiled = patterns.map(nameGlob);
    patternCache.set(key, compiled);
  }
  return compiled;
}

/** Checks whether a bare tool name passes a filter. */
export function matchesFilter(toolName: string, filter?: ToolFilter): boolean {
  const include = filter?.include ? compilePatterns(filter.include) : MATCH_ALL;
  const exclude = filter?.exclude ? compilePatterns(filter.exclude) : MATCH_NONE;
  return include.some((m) => m(toolName)) && !exclude.some((m) => m(toolName));
}

export class Aggregator {
  private upstreams: Map<string, UpstreamEntry> = new Map();
  private toolCache: AggregatedTool[] | null = null;
  private clientFilterCache = new Map<string, AggregatedTool[]>();
  private grants: Record<string, GrantRule[]> = {};
  private groups = new Map<string, ProfileGroup>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingReconnects = new Map<string, Promise<void>>();
  private relists: Record<Listing, Map<Client, Relist>> = { tools: new Map(), content: new Map() };
  private expandedValues: string[] = [];

  constructor(private readonly opts: AggregatorOptions = {}) {}

  async connect(config: Config): Promise<void> {
    this.grants = config.grants ?? {};
    this.expandedValues = config.expandedValues ?? [];
    const entries = Object.entries(config.mcpServers).filter(([name, srv]) => srv.enabled !== false && isValidName(name, config.profiles));
    for (const server of Object.keys(config.profiles ?? {})) {
      if (!config.mcpServers[server]) log(`[grants] profiles for unknown server '${server}' — ignored`);
    }
    await Promise.all(entries.map(([name, srv]) => {
      const profiles = config.profiles?.[name];
      return profiles ? this.connectGroup({ name, srv, profiles }) : this.connectOne(name, srv);
    }));
  }

  /** The first member connects now, for the tool schemas every member shares; the rest on first call. */
  private async connectGroup({ name, srv, profiles }: { name: string; srv: ServerConfig; profiles: Record<string, Profile> }): Promise<void> {
    let expanded: ReturnType<typeof expandProfiles>;
    try {
      expanded = expandProfiles(name, srv, profiles);
    } catch (err) {
      log(`[${name}] invalid profiles — skipped: ${(err as Error).message}`);
      return;
    }
    this.groups.set(name, expanded.group);
    for (const m of expanded.members) this.upstreams.set(m.name, { ...blankEntry(m.name, m.srv, "idle"), group: name });
    // Down the list until one connects: a failing profile must not leave the group with no tools to list.
    // A starting one stops the walk too: the next member runs the same command, and a second npx
    // install into the same cache dir is what corrupts it.
    for (const m of expanded.members) {
      await this.connectOne(m.name, m.srv, name);
      const state = this.upstreams.get(m.name)?.state;
      if (state === "connected" || state === "starting") return;
    }
  }

  private async connectOne(name: string, srv: ServerConfig, group?: string): Promise<void> {
    const entry: UpstreamEntry = { ...blankEntry(name, srv, "idle"), group };
    this.upstreams.set(name, entry);
    await this.track(name, () => this.connectEntry(entry, "connected"));
  }

  /** One connect attempt; a failed one is retried in the background until it succeeds. */
  private async connectEntry(entry: UpstreamEntry, verb: string): Promise<void> {
    try {
      if (this.adopt(entry, await this.connectClient(entry))) log(`[${entry.name}] ${verb} (${entry.tools.length} tools)`);
    } catch (err) {
      if (err instanceof StillStarting) return this.awaitStart(entry, err);
      if (entry.state === "disconnected") return;
      this.markFailed(entry, err);
      // Retrying can't help until the user authorizes; retryIfDown picks up their new tokens.
      if (!(err instanceof AuthRequiredError)) this.scheduleReconnect(entry.name);
    }
  }

  /** Takes on a connected client, closing the one it replaces; false when this aggregator is already done. */
  private adopt(entry: UpstreamEntry, result: Connected): boolean {
    if (entry.state === "disconnected") {
      void result.client.close().catch(() => {});
      return false;
    }
    const previous = entry.client;
    entry.client = result.client;
    entry.state = "connected";
    entry.needsAuth = false;
    entry.connectedAt = Date.now();
    entry.reconnectAttempts = 0;
    if (previous !== result.client) void previous.close().catch(() => {});
    this.watchClient(entry, result.client);
    this.setTools(entry, result.tools);
    // Detached: the server is usable on its tools alone, and says so when its content arrives.
    void this.relist(entry, result.client, "content");
    return true;
  }

  /** Takes the tools a server lists, telling clients when they changed. */
  private setTools(entry: UpstreamEntry, tools: Tool[]): void {
    const before = JSON.stringify(entry.tools);
    entry.tools = tools.filter((t) => matchesFilter(t.name, serverFilter(entry.config)));
    if (JSON.stringify(entry.tools) === before) return;
    this.invalidateCache();
    this.opts.onToolsChanged?.();
  }

  private setContent(entry: UpstreamEntry, content: Content): void {
    if (JSON.stringify(content) === JSON.stringify(entry.content)) return;
    entry.content = content;
    this.opts.onResourcesChanged?.();
  }

  /** One re-read in flight per client and listing; changes announced meanwhile get a single one after it, so the last answer is the newest. */
  private relist(entry: UpstreamEntry, client: Client, listing: Listing): Promise<void> {
    const relists = this.relists[listing];
    const inFlight = relists.get(client);
    if (inFlight) {
      inFlight.again = true;
      return inFlight.done;
    }
    const run: Relist = { again: false, done: Promise.resolve() };
    run.done = (async () => {
      do {
        run.again = false;
        await this.relistOnce(entry, client, listing);
      } while (run.again);
    })().finally(() => relists.delete(client));
    relists.set(client, run);
    return run.done;
  }

  /**
   * Re-reads a connected server's tools or content; one found gone meanwhile is marked down and
   * retried. Content that fails to list keeps what was listed last.
   */
  private async relistOnce(entry: UpstreamEntry, client: Client, listing: Listing): Promise<void> {
    const isLive = () => entry.client === client && entry.state === "connected";
    const label = `[${entry.name}]`;
    try {
      if (listing === "tools") {
        const tools = await listToolsWithin(client, label);
        if (isLive()) this.setTools(entry, tools);
      } else {
        const listed = listContent(client, { label, previous: entry.content });
        const { content, failures } = await withTimeout(listed, CONNECT_TIMEOUT_MS, `${label} resource listing timed out`);
        for (const err of failures) log(`${label} listing content failed, keeping the last:`, this.masked(entry, err));
        if (isLive()) this.setContent(entry, content);
      }
    } catch (err) {
      // A replaced or closed client's failure says nothing about the server: its successor reports for it.
      if (!isLive()) return;
      if (await isGone(client, err)) {
        this.markFailed(entry, err);
        this.scheduleReconnect(entry.name);
        return;
      }
      log(`[${entry.name}] listing ${listing} failed:`, this.masked(entry, err));
    }
  }

  /**
   * Records why a server is down. Its client stays open until a new one replaces it: the transport
   * reports a failed request before the call sees it, and closing then would hand the call
   * "Connection closed" instead of the error that says whether it is safe to send again.
   */
  private markFailed(entry: UpstreamEntry, err: unknown): void {
    // A server down for hours is retried again and again: log only when the reason changes.
    const reason = this.masked(entry, err);
    if (reason !== entry.lastError) log(`[${entry.name}] unavailable:`, reason);
    entry.state = "failed";
    entry.needsAuth = err instanceof AuthRequiredError;
    entry.lastError = reason;
    entry.lastErrorAt = Date.now();
  }

  /**
   * Leaves a slow local server running and takes it on when it answers. Registered as the entry's
   * in-flight attempt, so a call or retry waits on it instead of spawning a second copy.
   */
  private awaitStart(entry: UpstreamEntry, starting: StillStarting): void {
    const { name } = entry;
    const giveUpMs = this.opts.startGiveUpMs ?? START_GIVE_UP_MS;
    log(`[${name}] still starting after ${(this.opts.startDeadlineMs ?? CONNECT_TIMEOUT_MS) / 1_000} s — waiting for it`);
    entry.state = "starting";
    entry.client = starting.client; // so disconnect() stops it
    // A hung server would otherwise hold its process, and the daemon's idle shutdown, forever.
    let gaveUp = false;
    const giveUp = setTimeout(() => {
      gaveUp = true;
      void starting.client.close().catch(() => {});
    }, giveUpMs);
    const adoption = starting.ready.then(
      (result) => {
        if (this.adopt(entry, result)) log(`[${name}] connected after a slow start (${entry.tools.length} tools)`);
      },
      (err) => {
        // disconnect() closed it on reload or shutdown: this aggregator is done with it.
        if (entry.state === "disconnected") return;
        // Prefixed, not replaced: err carries the server's last stderr lines.
        const reason = gaveUp ? withDetail(`still starting after ${giveUpMs / 1_000} s — stopped`, `: ${err instanceof Error ? err.message : String(err)}`) : err;
        this.markFailed(entry, reason);
        this.scheduleReconnect(name);
      },
    ).finally(() => {
      clearTimeout(giveUp);
      if (this.pendingReconnects.get(name) === adoption) this.pendingReconnects.delete(name);
    });
    this.pendingReconnects.set(name, adoption);
  }

  private watchClient(entry: UpstreamEntry, client: Client): void {
    const onDown = (err?: Error) => {
      // Only the live client counts: a replaced or deliberately closed one going down is expected.
      if (entry.client !== client || entry.state !== "connected") return;
      this.markFailed(entry, err ?? new Error("connection closed"));
      this.scheduleReconnect(entry.name);
    };
    client.onerror = onDown;
    client.onclose = () => onDown();
    client.setNotificationHandler("notifications/tools/list_changed", () => this.relist(entry, client, "tools"));
    // Skills have no notice of their own: a server whose skills change says its resources did.
    client.setNotificationHandler("notifications/resources/list_changed", () => this.relist(entry, client, "content"));
  }

  private masked(entry: UpstreamEntry, err: unknown): string {
    return maskSecrets(String(err), [...entry.secrets, ...this.expandedValues]);
  }

  private scheduleReconnect(name: string): void {
    const entry = this.upstreams.get(name);
    if (!entry || this.reconnectTimers.has(name)) return;
    if (entry.state === "connected" || entry.state === "disconnected" || entry.state === "starting") return;
    entry.state = "reconnecting";
    const delay = Math.min((this.opts.backoffBaseMs ?? BACKOFF_BASE_MS) * 2 ** entry.reconnectAttempts, this.opts.backoffCapMs ?? BACKOFF_CAP_MS);
    entry.reconnectAttempts++;
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(name);
      void this.track(name, () => this.connectEntry(entry, "reconnected"));
    }, delay);
    this.reconnectTimers.set(name, timer);
  }

  private invalidateCache(): void {
    this.toolCache = null;
    this.clientFilterCache.clear();
  }

  private buildToolCache(): AggregatedTool[] {
    const listed = (name: string, tools: Tool[]) => tools.map((t) => ({
      ...t,
      name: `${name}${SEP}${t.name}`,
      upstreamName: name,
      originalName: t.name,
    }));
    const plain = [...this.upstreams.values()].filter((e) => !e.group)
      .flatMap((e) => listed(e.name, e.tools.map((t) => rewritten(t, e.config))));
    const grouped = [...this.groups.values()].flatMap((g) =>
      listed(g.name, this.groupTools(g).map((t) => rewritten(t, g.config))));
    return [...plain, ...grouped];
  }

  /** A group's tools, from whichever member has connected: they all run the same server. */
  private groupTools(group: ProfileGroup): Tool[] {
    const tools = [...this.upstreams.values()].find((e) => e.group === group.name && e.tools.length)?.tools ?? [];
    return tools.filter((t) => {
      if (!takesProfileArg(t)) return true;
      log(`[${group.name}] '${t.name}' takes its own 'profile' argument, which the selector would shadow — not listed`);
      return false;
    });
  }

  listTools(clientFilter?: ToolFilter): AggregatedTool[] {
    if (!this.toolCache) {
      this.toolCache = this.buildToolCache();
      this.clientFilterCache.clear();
    }
    const held = this.heldGrants(clientFilter);
    const locked = lockedPatterns(this.grants, held);
    const profiles = this.heldProfiles(held);
    const key = JSON.stringify([clientFilter?.include, clientFilter?.exclude, locked, profiles]);
    let cached = this.clientFilterCache.get(key);
    if (!cached) {
      cached = this.toolCache.filter((t) => isVisibleToClient({ tool: t, clientFilter, locked }))
        .flatMap((t) => this.withHeldProfiles(t, profiles));
      this.clientFilterCache.set(key, cached);
    }
    return cached;
  }

  /** Grant locks are the daemon's to apply: a client holds what it sends, plus the profiles the config grants everyone. */
  private heldGrants(clientFilter?: ToolFilter): Set<string> {
    const granted = [...this.groups.values()].flatMap((g) => g.granted);
    return new Set([...(clientFilter?.grants ?? []), ...granted]);
  }

  /** Each group's profiles the client holds the grant for: the only ones it sees or may pick. */
  private heldProfiles(held: Set<string>): Record<string, string[]> {
    return Object.fromEntries([...this.groups.values()].map((g) => [g.name, g.profiles.filter((p) => held.has(p))]));
  }

  /** A group tool with its selector listing the held profiles, or nothing when none is held. */
  private withHeldProfiles(tool: AggregatedTool, profiles: Record<string, string[]>): AggregatedTool[] {
    const group = this.groups.get(tool.upstreamName);
    if (!group) return [tool];
    const held = profiles[group.name];
    return held.length ? [withProfileArg(tool, { ...group, profiles: held }) as AggregatedTool] : [];
  }

  /** Whether a client may call a tool, judged by name: a server that is down lists no tools, yet calling one must still reach callTool's reconnect. */
  isCallable(prefixedName: string, clientFilter?: ToolFilter): boolean {
    const sep = prefixedName.indexOf(SEP);
    const config = sep > 0 ? this.listedConfig(prefixedName.slice(0, sep)) : undefined;
    if (!config) return false;
    const tool = { name: prefixedName, originalName: prefixedName.slice(sep + SEP.length) };
    const held = this.heldGrants(clientFilter);
    const group = this.groups.get(prefixedName.slice(0, sep));
    if (group && !group.profiles.some((p) => held.has(p))) return false;
    const locked = lockedPatterns(this.grants, held);
    return matchesFilter(tool.originalName, serverFilter(config)) && isVisibleToClient({ tool, clientFilter, locked });
  }

  /** The grant this call needs and the client lacks, if any: the profile it names, or an argument rule's. */
  lockingGrant(call: { name: string; args: Record<string, unknown>; clientFilter?: ToolFilter }): string | undefined {
    const held = this.heldGrants(call.clientFilter);
    const server = call.name.slice(0, call.name.indexOf(SEP));
    // Judged on the server prefix alone, never a glob over the tool name, so no tool name slips past it.
    const group = this.groups.get(server);
    const profile = call.args[PROFILE_ARG];
    if (group && typeof profile === "string" && group.profiles.includes(profile) && !held.has(profile)) return profile;
    // Judged on the arguments the upstream receives: a pinned value can't dodge a rule by being left out.
    const args = { ...call.args, ...this.listedConfig(server)?.pinArgs };
    return lockingGrant(this.grants, held, { name: call.name, args });
  }

  /**
   * The `note` of each server the client may see, one `server: note` line each. A server whose tools aren't known yet
   * (starting, down, awaiting sign-in) keeps its note: the bridge reads instructions once, so dropping it would lose it for the session.
   */
  instructions(clientFilter?: ToolFilter): string | undefined {
    const seen = new Set(this.listTools(clientFilter).map((t) => t.upstreamName));
    const known = new Set(this.toolCache?.map((t) => t.upstreamName));
    const profiles = this.heldProfiles(this.heldGrants(clientFilter));
    const names = [...this.groups.keys(), ...[...this.upstreams.values()].filter((e) => !e.group).map((e) => e.name)];
    const lines = names.flatMap((name) => {
      const note = this.listedConfig(name)?.note;
      const maySee = seen.has(name) || (!known.has(name) && profiles[name]?.length !== 0);
      return maySee && typeof note === "string" && note ? [`${name}: ${note}`] : [];
    });
    return lines.length ? lines.join("\n") : undefined;
  }

  /** Config of a server as clients see it: a group or a plain server, never a group's member. */
  private listedConfig(name: string): ServerConfig | undefined {
    const entry = this.upstreams.get(name);
    return this.groups.get(name)?.config ?? (entry && !entry.group ? entry.config : undefined);
  }

  async callTool(prefixedName: string, rawArgs: Record<string, unknown>): Promise<ReturnType<Client["callTool"]>> {
    const sep = prefixedName.indexOf(SEP);
    if (sep === -1) throw new Error(`Invalid tool name (missing separator): ${prefixedName}`);
    const listedName = prefixedName.slice(0, sep);
    const toolName = prefixedName.slice(sep + SEP.length);
    const group = this.groups.get(listedName);
    const { member: upstreamName, args } = group ? routeProfile(group, rawArgs) : { member: listedName, args: rawArgs };

    const upstream = this.upstreams.get(upstreamName);
    if (!upstream || (upstream.group && !group)) throw new Error(`Unknown upstream: ${upstreamName}`);
    // Pinned last: the client can't override what the config fixes.
    const call = (client: Client) => client.callTool({ name: toolName, arguments: { ...args, ...upstream.config.pinArgs } });
    return this.send(upstream, { run: call, group, what: "callTool" });
  }

  /** Sends a request to one upstream by the name `contentSources` gave it (a member's included). */
  async request<T>(name: string, run: (client: Client) => Promise<T>): Promise<T> {
    const upstream = this.upstreams.get(name);
    if (!upstream) throw new Error(`Unknown upstream: ${name}`);
    const group = upstream.group ? this.groups.get(upstream.group) : undefined;
    return this.send(upstream, { run, group, what: "request" });
  }

  /** Reconnects a down server first, and sends again once when the server provably never got it. */
  private async send<T>(upstream: UpstreamEntry, { run, group, what }: SendOptions<T>): Promise<T> {
    await this.ensureConnected(upstream, group);
    const client = upstream.client;
    const invoke = () => withTimeout(run(upstream.client), this.opts.callTimeoutMs ?? CALL_TIMEOUT_MS, `[${upstream.name}] ${what} timed out`);
    try {
      return await invoke();
    } catch (err) {
      if (!(await isGone(client, err))) throw err;
      if (upstream.client === client && upstream.state === "connected") this.markFailed(upstream, err);
      if (!wasNotDelivered(err)) {
        this.scheduleReconnect(upstream.name);
        throw err;
      }
      log(`[${upstream.name}] ${what} never reached the server — reconnecting to send it again`);
      await this.ensureConnected(upstream, group);
      return await invoke();
    }
  }

  /**
   * Upstreams whose resources and skills this client may see, in config order: by what each listed
   * last, as tools are, so a read of a server that is down still reaches `send`'s reconnect.
   */
  contentSources(clientFilter?: ToolFilter): ContentSource[] {
    const held = this.heldGrants(clientFilter);
    const locked = lockedPatterns(this.grants, held);
    return [...this.upstreams.values()]
      .filter((e) => isHeldBy(e, held))
      .map((e) => ({
        name: e.name,
        skillsOnly: Boolean(e.group || e.config.pinArgs),
        content: e.content,
        // Grants name a group's items by the group, as they do its tools.
        isVisible: (item: string) => matchesFilter(item, serverFilter(e.config))
          && isVisibleToClient({ tool: { name: `${e.group ?? e.name}${SEP}${item}`, originalName: item }, clientFilter, locked }),
      }));
  }

  /** Reconnects a server that is down before a call goes to it. */
  private async ensureConnected(upstream: UpstreamEntry, group?: ProfileGroup): Promise<void> {
    if (upstream.state === "connected") return;
    // Fail fast rather than hold the call for a minutes-long first install, or start a sibling
    // profile alongside it — starting, or still connecting toward it: both run the same command
    // into the same install dir.
    const busy = this.startingConflict(upstream, group);
    if (busy) throw new Error(`Upstream ${busy.name} is still starting (first install?) — retry shortly`);
    await this.onDemandReconnect(upstream);
    if ((upstream as UpstreamEntry).state === "connected") return;
    if (upstream.needsAuth) throw new AuthRequiredError(upstream.name);
    throw new Error(`Upstream ${upstream.name} is unavailable (reconnect failed)`);
  }

  /** The server itself still starting, or a local profile sibling starting or connecting: both run the same install. */
  private startingConflict(upstream: UpstreamEntry, group?: ProfileGroup): UpstreamEntry | undefined {
    return [...this.upstreams.values()].find((e) => e === upstream
      ? e.state === "starting"
      : group && e.group === group.name && "command" in e.config && (e.state === "starting" || this.pendingReconnects.has(e.name)));
  }

  getStatus(): UpstreamStatus[] {
    return [...this.upstreams.values()].map(({ name, state, tools, connectedAt, lastError, lastErrorAt, reconnectAttempts, needsAuth }) => ({
      name, state, toolCount: tools.length, connectedAt, lastError, lastErrorAt, reconnectAttempts, needsAuth,
    }));
  }

  /** A server down for want of OAuth tokens; undefined for any other. Its credentials resolve only on demand. */
  signInTarget(name: string): SignInTarget | undefined {
    const entry = this.upstreams.get(name);
    if (!entry?.needsAuth) return undefined;
    const resolve = async () => {
      let srv: ServerConfig;
      try {
        srv = await substituteCommands(entry.config);
      } catch (err) {
        throw new Error(this.masked(entry, err));
      }
      const secrets = [...resolvedSecrets(srv), ...entry.secrets, ...this.expandedValues];
      return { srv, mask: (text: string) => maskSecrets(text, secrets) };
    };
    return { config: entry.config, resolve };
  }

  /** Names clients know servers by: plain servers and profile groups, never a group's member. */
  listedServers(): string[] {
    return [...this.groups.keys(), ...[...this.upstreams.values()].filter((e) => !e.group).map((e) => e.name)];
  }

  /**
   * Reconnects the servers that are down, connects the held profiles not used yet, and re-reads the
   * tools of those connected, among the listed `names` (all by default; a group covers its members). Never restarts a healthy one:
   * other clients share it. A group's members go one at a time, as `connectGroup` does.
   */
  async refresh({ servers, clientFilter }: RefreshOptions = {}): Promise<UpstreamStatus[]> {
    const held = this.heldGrants(clientFilter);
    const targets = [...this.upstreams.values()].filter((e) => (!servers || servers.includes(e.group ?? e.name)) && isHeldBy(e, held));
    const lanes = Map.groupBy(targets, (e) => e.group ?? e.name);
    const work = Promise.all([...lanes.values()].map(async (lane) => {
      for (const entry of lane) await this.refreshEntry(entry);
    }));
    // Reports what it has by then; a slower server keeps connecting.
    let timer!: ReturnType<typeof setTimeout>;
    const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.opts.refreshWaitMs ?? REFRESH_WAIT_MS); });
    await Promise.race([work, waited]).finally(() => clearTimeout(timer));
    return this.getStatus().filter((s) => targets.some((t) => t.name === s.name));
  }

  private async refreshEntry(entry: UpstreamEntry): Promise<void> {
    if (entry.state === "connected") await Promise.all([this.relist(entry, entry.client, "tools"), this.relist(entry, entry.client, "content")]);
    if (entry.state !== "failed" && entry.state !== "reconnecting" && entry.state !== "idle") return;
    if (this.startingConflict(entry, entry.group ? this.groups.get(entry.group) : undefined)) return;
    // A profile not used yet connects too: until then the client gets none of its skills or resources.
    await (entry.state === "idle" ? this.onDemandReconnect(entry) : this.retryIfDown(entry.name));
  }

  /** Settles once no upstream is `starting`: each has connected, failed, or been given up on. */
  async whenStarted(): Promise<void> {
    const starting = [...this.upstreams.values()].filter((e) => e.state === "starting");
    await Promise.allSettled(starting.map((e) => this.pendingReconnects.get(e.name)));
  }

  /** Whether a connect is under way, a slow start included. A server only waiting for its next retry doesn't count. */
  isReconnecting(): boolean {
    return this.pendingReconnects.size > 0;
  }

  /** Reconnects a failed server now, e.g. once its OAuth tokens arrive. */
  async retryIfDown(name: string): Promise<void> {
    // An attempt already in flight may have read the store before the new tokens landed.
    await this.pendingReconnects.get(name);
    const entry = this.upstreams.get(name);
    if (entry?.state === "failed" || entry?.state === "reconnecting") await this.onDemandReconnect(entry);
  }

  /** Connects now, skipping the backoff wait. */
  private onDemandReconnect(entry: UpstreamEntry): Promise<void> {
    return this.track(entry.name, () => {
      const timer = this.reconnectTimers.get(entry.name);
      if (timer) { clearTimeout(timer); this.reconnectTimers.delete(entry.name); }
      entry.reconnectAttempts = 0;
      return this.connectEntry(entry, "reconnected on demand");
    });
  }

  /** Concurrent attempts share one, so a server never ends up with two live clients. */
  private track(name: string, run: () => Promise<void>): Promise<void> {
    const inFlight = this.pendingReconnects.get(name);
    if (inFlight) return inFlight;
    // Only its own slot: an attempt that ends in awaitStart has already put the adoption there.
    const attempt: Promise<void> = run().finally(() => {
      if (this.pendingReconnects.get(name) === attempt) this.pendingReconnects.delete(name);
    });
    this.pendingReconnects.set(name, attempt);
    return attempt;
  }

  private async connectClient(entry: UpstreamEntry): Promise<Connected> {
    const { name } = entry;
    const srv = await substituteCommands(entry.config);
    entry.secrets = resolvedSecrets(srv);
    if ("command" in srv) {
      const client = new Client({ name: CLIENT_NAME, version: VERSION });
      const secrets = [...entry.secrets, ...this.expandedValues];
      return connectStdio({ name, srv, client, deadlineMs: this.opts.startDeadlineMs ?? CONNECT_TIMEOUT_MS, secrets });
    }
    const client = new Client({ name: CLIENT_NAME, version: VERSION });
    const transport = buildTransport(name, srv);
    try {
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `[${name}] connect timed out`);
      return { client, tools: await listToolsWithin(client, `[${name}]`) };
    } catch (err) {
      try { await client.close(); } catch { /* ignore */ }
      if (isHttpServer(srv) && !isAuthError(err)) return this.connectViaSSE(name, srv);
      throw err;
    }
  }

  private async connectViaSSE(name: string, srv: ServerConfig): Promise<Connected> {
    log(`[${name}] StreamableHTTP failed, trying SSE fallback…`);
    const client = new Client({ name: CLIENT_NAME, version: VERSION });
    const transport = buildSSETransport(name, srv);
    try {
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `[${name}] SSE connect timed out`);
      const tools = await listToolsWithin(client, `[${name}] SSE`);
      log(`[${name}] connected via SSE fallback`);
      return { client, tools };
    } catch (err) {
      try { await client.close(); } catch { /* ignore */ }
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    // Attempts still in flight find their entry disconnected and drop what they connect.
    this.pendingReconnects.clear();
    for (const entry of this.upstreams.values()) entry.state = "disconnected";
    this.invalidateCache();
    const results = await Promise.allSettled(Array.from(this.upstreams.values(), ({ client }) => client.close()));
    this.upstreams.clear();
    for (const r of results) {
      if (r.status === "rejected") log("[aggregator] disconnect error:", r.reason);
    }
  }
}

// --- helpers ---

/** A tool as clients see it: pinned args hidden, the configured note appended. */
function rewritten(tool: Tool, srv: ServerConfig): Tool {
  return withNote(withoutPinnedArgs(tool, srv.pinArgs), srv.toolNotes);
}

/** Whether a failed call means the server is gone. A slow tool times out on a healthy server too, so a timeout pings it first. */
async function isGone(client: Client, err: unknown): Promise<boolean> {
  // Tokens expired with no refresh token: down until someone signs in, though the connection is up.
  if (err instanceof AuthRequiredError) return true;
  // The server answered: an error it returned, however worded, says nothing about the connection.
  if (err instanceof ProtocolError && !isTimeout(err)) return false;
  if (!isTimeout(err)) return isTransportError(err) || wasNotDelivered(err);
  try {
    await withTimeout(client.ping(), PING_TIMEOUT_MS, "ping timed out");
    return false;
  } catch {
    return true;
  }
}

function isValidName(name: string, profiles: Config["profiles"]): boolean {
  if (name === RESERVED_SERVER_NAME) {
    log(`[${name}] server name is reserved for unimcp's own tools — skipped`);
    return false;
  }
  // `.` joins a server and its profile in member names: `a.b` would collide with profile `b` of `a`.
  const shadowed = Object.keys(profiles ?? {}).find((server) => name.startsWith(`${server}.`));
  if (!name.includes(SEP) && !shadowed) return true;
  log(`[${name}] server name must not contain "${SEP}" or start with "${shadowed}." (a server with profiles) — skipped`);
  return false;
}

/** An entry with no live client: one that failed to connect, or a profile member not used yet. */
function blankEntry(name: string, config: ServerConfig, state: "failed" | "idle"): UpstreamEntry {
  return {
    name, client: new Client({ name: CLIENT_NAME, version: VERSION }), tools: [], content: EMPTY_CONTENT, config,
    state, connectedAt: null, lastError: null, lastErrorAt: null, reconnectAttempts: 0, needsAuth: false, secrets: [],
  };
}

async function listToolsWithin(client: Client, label: string): Promise<Tool[]> {
  return (await withTimeout(client.listTools(undefined, { cacheMode: "refresh" }), CONNECT_TIMEOUT_MS, `${label} listing timed out`)).tools;
}

/** A profile member counts only for a client holding its profile: the others aren't this client's to see or start. */
function isHeldBy(entry: UpstreamEntry, held: Set<string>): boolean {
  return !entry.group || held.has(entry.name.slice(entry.group.length + 1));
}

/** The values `$(command)` and the config filled into a server's credentials. */
function resolvedSecrets(srv: ServerConfig): string[] {
  return [
    ...Object.values("env" in srv ? srv.env ?? {} : {}),
    ...Object.values("headers" in srv ? srv.headers ?? {} : {}),
    ...("oauth" in srv && srv.oauth?.clientSecret ? [srv.oauth.clientSecret] : []),
  ];
}

type VisibilityCheck = { tool: { name: string; originalName: string }; clientFilter?: ToolFilter; locked: string[] };

function isVisibleToClient({ tool, clientFilter, locked }: VisibilityCheck): boolean {
  return matchesFilter(tool.originalName, clientFilter) && !compilePatterns(locked).some((m) => m(tool.name));
}

function serverFilter(srv: ServerConfig): ToolFilter | undefined {
  if (!srv.include && !srv.exclude) return undefined;
  return { include: srv.include, exclude: srv.exclude };
}
