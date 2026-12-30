import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleMcp } from "../../src/web/mcp.js";

const request = (method: string, params: Record<string, unknown> = {}, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});
const call = (version: string | null, method: string, params: Record<string, unknown> = {}) =>
  handleMcp(request(method, params), {
    header: (name) =>
      name === "mcp-protocol-version"
        ? version
        : name === "mcp-method"
          ? method
          : name === "mcp-name"
            ? typeof params["name"] === "string"
              ? params["name"]
              : ""
            : null,
    status: (input) => JSON.stringify(input),
  });

describe("stateless MCP status", () => {
  it("supports initialization, discovery and calls at old and new protocol versions", () => {
    assert.equal(call("2025-11-25", "initialize", { protocolVersion: "2025-11-25" }).status, 200);
    assert.equal(
      call("2026-07-28", "tools/list", {
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
      }).status,
      200,
    );
    assert.equal(
      call("2025-11-25", "tools/call", { name: "hail_status", arguments: {} }).status,
      200,
    );
  });
  it("notifies without an id and rejects unknown tools and methods", () => {
    const note = handleMcp(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { header: () => null, status: () => "x" },
    );
    assert.equal(note.status, 202);
    assert.equal(
      (call(null, "tools/call", { name: "other" }).body as { error: { code: number } }).error.code,
      -32602,
    );
    assert.equal((call(null, "unknown").body as { error: { code: number } }).error.code, -32601);
  });
  it("validates arguments and returns private access denial as an error result", () => {
    const answer = (given: unknown) =>
      (
        call(null, "tools/call", { name: "hail_status", arguments: given }).body as {
          result: { isError: boolean; content: { text: string }[] };
        }
      ).result;
    for (const given of [
      { extra: true },
      { number: "7" },
      { number: 1.5 },
      { repository: "marked text" },
      { repository: "" },
      [],
      null,
    ]) {
      const { isError, content } = answer(given);
      assert.equal(isError, true);
      assert.match(content[0]?.text ?? "", /^Give nothing, or/u);
      assert.doesNotMatch(content[0]?.text ?? "", /marked/u);
    }
    const good = { repository: "widgets", number: 7 };
    assert.deepEqual(answer(good), {
      ...{ content: [{ type: "text", text: JSON.stringify(good) }], isError: false },
    });
    assert.equal(answer({ number: 7 }).content[0]?.text, '{"number":7}');
    const denied = handleMcp(request("tools/call", { name: "hail_status", arguments: {} }), {
      header: () => null,
      status: () => null,
    });
    assert.equal(
      (denied.body as { result: { isError: boolean; content: { text: string }[] } }).result.isError,
      true,
    );
    assert.match(JSON.stringify(denied.body), /may not read Hail's status/u);
  });
  it("rejects unsupported versions and checks modern headers", () => {
    assert.equal(
      call("2040-01-01", "tools/list", {
        _meta: { "io.modelcontextprotocol/protocolVersion": "2040-01-01" },
      }).status,
      400,
    );
    const mismatch = handleMcp(request("tools/list"), {
      header: (name) =>
        name === "mcp-protocol-version" ? "2026-07-28" : name === "mcp-method" ? "ping" : null,
      status: () => "x",
    });
    assert.equal(mismatch.status, 400);
  });
});
