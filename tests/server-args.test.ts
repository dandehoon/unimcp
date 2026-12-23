import { describe, expect, test } from "bun:test";
import { buildServer } from "../src/server-args.js";
import type { AddOpts } from "../src/server-args.js";

const URL_ = "https://x.example/mcp";
const build = (words: string[], opts: Partial<AddOpts> = {}) =>
  buildServer({ commandOrUrl: words[0]!, args: words.slice(1), words: ["name", "--", ...words] }, { env: [], header: [], ...opts });

describe("buildServer", () => {
  test("a URL is http, anything else a stdio command", () => {
    expect(build([URL_])).toEqual({ type: "http", url: URL_ });
    expect(build(["npx", "-y", "a,b"], { env: ["K=a=b"] })).toEqual({ command: "npx", args: ["-y", "a,b"], env: { K: "a=b" } });
    expect(build(["my-server"])).toEqual({ command: "my-server" });
  });

  test("an explicit transport wins", () => {
    expect(build([URL_], { transport: "sse" })).toEqual({ type: "sse", url: URL_ });
    expect(build([URL_], { transport: "stdio" })).toEqual({ command: URL_ });
  });

  test("a leading ${VAR} needs a transport, since it can be a URL or a command", () => {
    expect(() => build(["${BASE}/mcp"])).toThrow(/-t http or -t stdio/);
    expect(build(["${BASE}/mcp"], { transport: "http" })).toEqual({ type: "http", url: "${BASE}/mcp" });
    expect(build(["${BIN}/x"], { transport: "stdio" })).toEqual({ command: "${BIN}/x" });
  });

  test.each<[string, string[], string[], boolean]>([
    ["no options", ["n", "npx", "pkg"], ["npx", "pkg"], true],
    ["options before --", ["n", "-e", "A=1", "--", "npx", "-y"], ["npx", "-y"], true],
    ["a second -- for the command", ["n", "-e", "A=1", "--", "npx", "--", "-y"], ["npx", "--", "-y"], true],
    ["an option after the command", ["n", "docker", "run", "-e", "A=1", "img"], ["docker", "run", "img"], false],
    ["a second value after -e", ["n", "-e", "A=1", "B=2", "--", "npx"], ["B=2", "npx"], false],
  ])("command with %s", (_name, words, [command, ...args], isAccepted) => {
    const run = () => buildServer({ commandOrUrl: command!, args, words }, { env: [], header: [] });
    if (isAccepted) expect(run()).toEqual({ command: command!, ...(args.length && { args }) });
    else expect(run).toThrow(/put -- right before the command/);
  });

  test("reads a header as 'Key: value' or Key=value", () => {
    expect(build([URL_], { header: ["Authorization: Bearer a=b:c", "X-Key=v:1"] }))
      .toEqual({ type: "http", url: URL_, headers: { Authorization: "Bearer a=b:c", "X-Key": "v:1" } });
  });

  test("takes OAuth client settings", () => {
    expect(build([URL_], { clientId: "c", callbackPort: "5000" }))
      .toEqual({ type: "http", url: URL_, oauth: { clientId: "c", callbackPort: 5000 } });
  });

  test.each<[string, string[], Partial<AddOpts>, RegExp]>([
    ["unknown transport", [URL_], { transport: "ws" }, /unknown transport/],
    ["http without a URL", ["npx"], { transport: "http" }, /needs an http\(s\) URL/],
    ["arguments after a URL, not echoed", [URL_, "s3cret"], {}, /^(?!.*s3cret).*no arguments/],
    ["an empty command", [""], {}, /empty/],
    ["env on a URL", [URL_], { env: ["K=v"] }, /--header/],
    ["header on a command", ["npx"], { header: ["K: v"] }, /--env/],
    ["bad port", [URL_], { callbackPort: "x" }, /port number/],
  ])("refuses %s", (_name, words, opts, message) => {
    expect(() => build(words, opts)).toThrow(message);
  });

  test("a malformed env or header fails without echoing it", () => {
    expect(() => build(["npx"], { env: ["s3cret"] })).toThrow(/^--env must be KEY=value$/);
    expect(() => build([URL_], { header: ["s3cret"] })).toThrow(/^--header must be "Key: value"$/);
  });
});
