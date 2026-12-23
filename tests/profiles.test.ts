import { describe, test, expect } from "bun:test";
import type { Tool } from "@modelcontextprotocol/client";
import type { Profile, ServerConfig } from "../src/config.js";
import { expandProfiles, findServer, owningServer, routeProfile, withNote, withProfileArg, withoutPinnedArgs } from "../src/profiles.js";
import { Aggregator } from "../src/aggregator.js";

const mongo: ServerConfig = {
  command: "npx",
  args: ["mongodb-mcp-server", "--app", "{app}"],
  env: { TELEMETRY: "off", URI: "{uri}" },
  exclude: ["connect"],
  pinArgs: { connectionId: "preconfigured" },
};
const profiles = {
  alpha: { vars: { uri: "$(pass show alpha)", app: "a" }, description: "orders, prod" },
  beta: { vars: { uri: "$(pass show beta)", app: "b" } },
};

const find: Tool = {
  name: "find",
  inputSchema: { type: "object", properties: { connectionId: { type: "string" }, collection: { type: "string" } }, required: ["connectionId", "collection"] },
};

describe("expandProfiles", () => {
  test("one member per profile, with every {var} filled from it", () => {
    const { group, members } = expandProfiles("mongo", mongo, profiles);
    expect(group).toMatchObject({ name: "mongo", profiles: ["alpha", "beta"] });
    expect(members.map((m) => m.name)).toEqual(["mongo.alpha", "mongo.beta"]);
    expect(members[0].srv).toMatchObject({ args: ["mongodb-mcp-server", "--app", "a"], env: { TELEMETRY: "off", URI: "$(pass show alpha)" } });
    expect(members[1].srv).toMatchObject({ args: ["mongodb-mcp-server", "--app", "b"], env: { URI: "$(pass show beta)" } });
    expect(members[0].srv).toMatchObject({ exclude: ["connect"], pinArgs: { connectionId: "preconfigured" } });
  });

  test("rejects a var the profile doesn't set, and a pinned selector", () => {
    expect(() => expandProfiles("mongo", mongo, { alpha: { vars: { uri: "x" } } })).toThrow(/profile 'alpha' sets no "app" var/);
    expect(() => expandProfiles("s", { command: "x", pinArgs: { profile: "a" } }, { a: { vars: {} } })).toThrow(/pinned/);
  });
});

describe("findServer", () => {
  const config = { mcpServers: { mongo, plain: { command: "y" } }, profiles: { mongo: profiles } };

  test("finds a plain server and a profile member, never the bare group", () => {
    expect(findServer(config, "plain")).toEqual({ command: "y" });
    expect(findServer(config, "mongo.beta")).toMatchObject({ env: { URI: "$(pass show beta)" } });
    expect(findServer(config, "mongo")).toBeUndefined();
    expect(findServer(config, "mongo.nope")).toBeUndefined();
    expect(findServer(config, "mongo.constructor")).toBeUndefined();
  });

  test("owningServer names the entry behind a plain server, dotted or not, and a member", () => {
    const dotted = { mcpServers: { ...config.mcpServers, "a.b": { command: "z" } } };
    expect(["plain", "a.b", "mongo.beta"].map((name) => owningServer(dotted, name))).toEqual(["plain", "a.b", "mongo"]);
  });
});

describe("tool schema rewrites", () => {
  test("pinned args leave the schema; `profile` joins it, required, listing every profile", () => {
    const { group } = expandProfiles("mongo", mongo, profiles);
    const tool = withProfileArg(withoutPinnedArgs(find, mongo.pinArgs), group);
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(["profile", "collection"]);
    expect(tool.inputSchema.required).toEqual(["profile", "collection"]);
    expect(tool.inputSchema.properties?.profile).toMatchObject({ enum: ["alpha", "beta"], description: "Which mongo profile to use\n- alpha: orders, prod" });
  });
});

describe("withNote", () => {
  test("appends the tool's note to its description; other tools are untouched", () => {
    const tool = { ...find, description: "Find documents." };
    expect(withNote(tool, { find: "Default to limit 10." }).description).toBe("Find documents.\n\nDefault to limit 10.");
    expect(withNote({ ...find, description: undefined }, { find: "Note." }).description).toBe("Note.");
    expect(withNote(tool, { other: "x" })).toBe(tool);
    expect(withNote(tool, undefined)).toBe(tool);
  });
});

describe("routeProfile", () => {
  const { group } = expandProfiles("mongo", mongo, profiles);

  test("routes by `profile` and strips it", () => {
    expect(routeProfile(group, { profile: "beta", collection: "orders" })).toEqual({ member: "mongo.beta", args: { collection: "orders" } });
  });

  test("refuses a missing or unknown profile", () => {
    expect(() => routeProfile(group, { collection: "orders" })).toThrow(/one of your mongo profiles/);
    expect(() => routeProfile(group, { profile: "prod" })).not.toThrow(/alpha|beta/);
  });
});

describe("Aggregator profile groups", () => {
  type Call = { name: string; arguments: Record<string, unknown> };
  function aggregatorWithGroup(tools: Tool[] = [find], groupProfiles: Record<string, Profile> = profiles): { agg: Aggregator; calls: { member: string; call: Call }[] } {
    const agg = new Aggregator();
    const calls: { member: string; call: Call }[] = [];
    const { group, members } = expandProfiles("mongo", mongo, groupProfiles);
    // Private, and only filled by live connections; seed them directly.
    const internals = agg as unknown as { upstreams: Map<string, unknown>; groups: Map<string, unknown> };
    internals.groups.set("mongo", group);
    for (const m of members) {
      const client = { callTool: async (call: Call) => { calls.push({ member: m.name, call }); return { content: [] }; } };
      internals.upstreams.set(m.name, { name: m.name, client, tools, config: m.srv, state: "connected", group: "mongo" });
    }
    return { agg, calls };
  }

  const both = { grants: ["alpha", "beta"] };

  test("lists the group once, never its members", () => {
    const { agg } = aggregatorWithGroup();
    expect(agg.listTools(both).map((t) => t.name)).toEqual(["mongo__find"]);
    expect(agg.isCallable("mongo__find", both)).toBe(true);
    expect(agg.isCallable("mongo.main__find", both)).toBe(false);
    expect(agg.isCallable("mongo__connect", both)).toBe(false);
  });

  test("a client sees the group only with a profile granted, and picks only from its own", () => {
    const { agg } = aggregatorWithGroup();
    expect(agg.listTools()).toEqual([]);
    expect(agg.isCallable("mongo__find")).toBe(false);
    const [tool] = agg.listTools({ grants: ["beta"] });
    expect(tool.inputSchema.properties?.profile).toMatchObject({ enum: ["beta"] });
    expect(tool).toMatchObject({ upstreamName: "mongo", originalName: "find" });
    expect(agg.isCallable("mongo__find", { grants: ["beta"] })).toBe(true);
    expect(agg.listTools(both)[0].inputSchema.properties?.profile).toMatchObject({ enum: ["alpha", "beta"] });
  });

  test("the group's note reaches only a client holding one of its profiles", () => {
    const { agg } = aggregatorWithGroup();
    const group = (agg as unknown as { groups: Map<string, { config: ServerConfig }> }).groups.get("mongo")!;
    group.config = { ...group.config, note: "Read only." };
    expect(agg.instructions({ grants: ["beta"] })).toBe("mongo: Read only.");
    expect(agg.instructions()).toBeUndefined();
  });

  test("leaves out a tool whose own `profile` argument the selector would shadow", () => {
    const own: Tool = { name: "use", inputSchema: { type: "object", properties: { profile: { type: "string" } } } };
    const { agg } = aggregatorWithGroup([find, own]);
    expect(agg.listTools(both).map((t) => t.name)).toEqual(["mongo__find"]);
  });

  test("routes a call to its member with the pinned args, which the client can't override", async () => {
    const { agg, calls } = aggregatorWithGroup();
    await agg.callTool("mongo__find", { profile: "beta", collection: "orders", connectionId: "evil" });
    expect(calls).toEqual([{ member: "mongo.beta", call: { name: "find", arguments: { collection: "orders", connectionId: "preconfigured" } } }]);
  });

  test("a member can't be called by its own name", async () => {
    const { agg } = aggregatorWithGroup();
    await expect(agg.callTool("mongo.main__find", {})).rejects.toThrow(/Unknown upstream/);
  });

  test("a granted profile is held by every client, alongside the ones it asks for", () => {
    const { agg } = aggregatorWithGroup([find], { ...profiles, alpha: { ...profiles.alpha, granted: true } });
    expect(agg.listTools()[0].inputSchema.properties?.profile).toMatchObject({ enum: ["alpha"] });
    expect(agg.isCallable("mongo__find")).toBe(true);
    expect(agg.lockingGrant({ name: "mongo__find", args: { profile: "alpha" } })).toBeUndefined();
    expect(agg.lockingGrant({ name: "mongo__find", args: { profile: "beta" } })).toBe("beta");
    expect(agg.listTools({ grants: ["beta"] })[0].inputSchema.properties?.profile).toMatchObject({ enum: ["alpha", "beta"] });
  });

  test("an unheld profile refuses the call, naming its grant, whatever the tool name", () => {
    const { agg } = aggregatorWithGroup();
    for (const name of ["mongo__find", "mongo__db/find"]) {
      const call = { name, args: { profile: "beta" } };
      expect(agg.lockingGrant({ ...call, clientFilter: { grants: ["alpha"] } })).toBe("beta");
      expect(agg.lockingGrant({ ...call, clientFilter: { grants: ["beta"] } })).toBeUndefined();
    }
  });
});
