import { describe, expect, test } from "bun:test";
import { buildServer } from "../src/server-args.js";
import type { AddOpts } from "../src/server-args.js";

const URL_ = "https://x.example/mcp";
const build = (words: string[], opts: Partial<AddOpts> = {}) =>
  buildServer({ commandOrUrl: words[0]!, args: words.slice(1) }, { env: [], header: [], ...opts });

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
    ["arguments after a URL", [URL_, "x"], {}, /no arguments/],
    ["env on a URL", [URL_], { env: ["K=v"] }, /--header/],
    ["header on a command", ["npx"], { header: ["K: v"] }, /--env/],
    ["bad port", [URL_], { callbackPort: "x" }, /port number/],
  ])("refuses %s", (_name, words, opts, message) => {
    expect(() => build(words, opts)).toThrow(message);
  });

  test("a malformed env or header fails without echoing it", () => {
    for (const opts of [{ env: ["s3cret"] }] ) expect(() => build(["npx"], opts)).toThrow(/^--env must be KEY=value$/);
    expect(() => build([URL_], { header: ["s3cret"] })).toThrow(/^--header must be "Key: value"$/);
  });
});
