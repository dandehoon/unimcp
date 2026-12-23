import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadRawConfig } from "../src/config.js";
import { addMember, removeMember } from "../src/jsonc-edit.js";
import { cmdAdd, cmdAddJson, cmdRemove, markOAuth } from "../src/mcp.js";
import { parseJsonc } from "../src/utils.js";

const CONFIG = `{
  // servers, by team
  "mcpServers": {
    "db": { "command": "db-mcp", "args": ["{uri}"] }, // one per profile
    /* kept: { "x": 1, } */
    "docs": { "type": "http", "url": "https://docs.example/mcp" }
  },
  "grants": {
    // read-only copy
    "staging": { "server": "db", "vars": { "uri": "\${STAGING_URI}" }, "granted": true },
    "prod": { "server": "db", "vars": { "uri": "\${PROD_URI}" }, "description": "live" },
    "write": ["docs__write_*"]
  }
}
`;

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "unimcp-mcp-"));
  file = path.join(dir, "unimcp.json");
  writeFileSync(file, CONFIG);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("add, add-json, remove", () => {
  test("keep profile grants, comments and formatting", () => {
    const before = loadRawConfig(file);

    cmdAdd({ name: "a", target: { commandOrUrl: "a-mcp", args: [], words: ["a", "a-mcp"] }, opts: { env: [], header: [] } }, file);
    expectOnlyServersChanged(["db", "docs", "a"]);
    cmdAddJson("b", '{ "command": "b-mcp", "args": ["-y"] }', file);
    expectOnlyServersChanged(["db", "docs", "a", "b"]);
    expect(loadRawConfig(file).profiles).toEqual(before.profiles);

    cmdRemove("a", file);
    expectOnlyServersChanged(["db", "docs", "b"]);
    cmdRemove("b", file);
    expect(readFileSync(file, "utf-8")).toBe(CONFIG);
  });

  test("markOAuth touches only its server", () => {
    markOAuth("docs", file);
    expect(readFileSync(file, "utf-8")).toBe(CONFIG.replace('/mcp" }', '/mcp", "auth": "oauth" }'));
  });

  test("markOAuth finds a name written with ${VAR}, and replaces another auth value", () => {
    writeFileSync(file, '{"mcpServers": {"d-${UNIMCP_T}": {"url": "u", "auth": ""}}}');
    process.env.UNIMCP_T = "x";
    try {
      markOAuth("d-x", file);
    } finally {
      delete process.env.UNIMCP_T;
    }
    expect(readFileSync(file, "utf-8")).toBe('{"mcpServers": {"d-${UNIMCP_T}": {"url": "u", "auth": "oauth" }}}');
  });

  test("markOAuth leaves the file alone when the server is gone or runs a command", () => {
    markOAuth("gone", file);
    markOAuth("db", file);
    expect(readFileSync(file, "utf-8")).toBe(CONFIG);
  });

  test("add creates a missing file", () => {
    const missing = path.join(dir, "new", "unimcp.json");
    cmdAddJson("a", '{ "command": "a" }', missing);
    expect(readFileSync(missing, "utf-8")).toBe('{\n  "mcpServers": {\n    "a": {\n      "command": "a"\n    }\n  }\n}\n');
  });
});

describe("jsonc-edit", () => {
  const at = (name: string) => ["s", name];

  test.each([
    ['{}', { s: { n: 1 } }],
    ['{"g": 1}', { g: 1, s: { n: 1 } }],
    ['{"s": {}}', { s: { n: 1 } }],
    ['{"s": {"a": "}, //"}}', { s: { a: "}, //", n: 1 } }],
    ['{\n\t"s": {\n\t\t"a": 1, // last\n\t},\n}', { s: { a: 1, n: 1 } }],
    ['{\n  "s": {\n    "a": 1 // no comma\n    // end\n  }\n}', { s: { a: 1, n: 1 } }],
    ['{ "x": { "s": { "no": 1 } }, "s": { /* { */ } }', { x: { s: { no: 1 } }, s: { n: 1 } }],
  ])("adds to %j", (raw, expected) => {
    expect(parseJsonc(addMember(raw, at("n"), 1))).toEqual(expected);
  });

  test.each([
    ['{"s": {"n": 1}}', '{"s": {}}'],
    ['{"s": {"n": 1, "a": 2}}', '{"s": {"a": 2}}'],
    ['{"s": {"a": 2, "n": {"n": [1, 2]}}}', '{"s": {"a": 2 }}'],
    ['{\n  "s": {\n    "a": 1, // a\n    "n": 2 // n\n  }\n}', '{\n  "s": {\n    "a": 1 // a\n  }\n}'],
    ['{\n  "s": {\n    "n": 2, // n\n    "a": 1,\n  }\n}', '{\n  "s": {\n    "a": 1,\n  }\n}'],
    ['{"s": {"a": 1}}', '{"s": {"a": 1}}'],
    ['{"s": {"n": 1, "a": 2, "n": 3}}', '{"s": {"a": 2 }}'],
  ])("removes from %j", (raw, expected) => {
    expect(removeMember(raw, at("n"))).toBe(expected);
  });

  test("adds to a nested one-line object in place", () => {
    expect(addMember('{\n  "s": {\n    "a": { "url": "u" } // a\n  }\n}', ["s", "a", "auth"], "oauth"))
      .toBe('{\n  "s": {\n    "a": { "url": "u", "auth": "oauth" } // a\n  }\n}');
  });

  test("indents like the file", () => {
    expect(addMember('{\n\t"s": {\n\t\t"a": 1\n\t}\n}', at("n"), { k: 1 }))
      .toBe('{\n\t"s": {\n\t\t"a": 1,\n\t\t"n": {\n\t\t\t"k": 1\n\t\t}\n\t}\n}');
  });
});

// --- helpers ---

/** The file still starts and ends as written, holds these servers, and has gained no key. */
function expectOnlyServersChanged(servers: string[]): void {
  const raw = readFileSync(file, "utf-8");
  const parsed = parseJsonc(raw) as Record<string, Record<string, unknown>>;
  expect(Object.keys(parsed)).toEqual(["mcpServers", "grants"]);
  expect(Object.keys(parsed["mcpServers"]!)).toEqual(servers);
  expect(raw.startsWith(CONFIG.slice(0, CONFIG.indexOf('"docs"')))).toBe(true);
  expect(raw.endsWith(CONFIG.slice(CONFIG.indexOf('  "grants"')))).toBe(true);
}
