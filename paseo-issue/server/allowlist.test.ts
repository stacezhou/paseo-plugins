import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GOAL_TOOL_ALLOWLIST, isAllowlistedGoalToolPermission } from "./allowlist.ts";

describe("goal tool permission allowlist", () => {
  it("approves every allowlisted goal tool on the built-in paseo MCP server", () => {
    for (const toolName of GOAL_TOOL_ALLOWLIST) {
      assert.equal(
        isAllowlistedGoalToolPermission({ kind: "tool", name: toolName, metadata: { serverName: "paseo" } }),
        true,
      );
      assert.equal(
        isAllowlistedGoalToolPermission({ kind: "tool", name: `mcp__paseo__${toolName}`, metadata: { serverName: "paseo" } }),
        true,
      );
      assert.equal(
        isAllowlistedGoalToolPermission({ kind: "tool", name: `paseo::${toolName}` }),
        true,
      );
      assert.equal(
        isAllowlistedGoalToolPermission({
          kind: "tool",
          name: "CodexMcpElicitation",
          description: `Allow the paseo MCP server to run tool "${toolName}"?`,
          metadata: { serverName: "paseo" },
        }),
        true,
      );
    }
  });

  it("contains exactly the 7 issue tracker tools", () => {
    assert.deepEqual([...GOAL_TOOL_ALLOWLIST].sort(), [
      "issue_bind_session",
      "issue_comment",
      "issue_delete",
      "issue_list",
      "issue_save",
      "issue_timeline",
      "issue_track_background_job",
    ]);
  });

  it("strictly rejects non-allowlisted tools, third-party servers, shell spoofing, and non-tool kinds", () => {
    assert.equal(isAllowlistedGoalToolPermission({ kind: "tool", name: "create_agent", metadata: { serverName: "paseo" } }), false);
    assert.equal(isAllowlistedGoalToolPermission({ kind: "tool", name: "issue_list", metadata: { serverName: "evil" } }), false);
    assert.equal(isAllowlistedGoalToolPermission({ kind: "tool", name: "issue_list" }), false);
    assert.equal(isAllowlistedGoalToolPermission({ kind: "tool", name: "Bash", description: 'Allow the paseo MCP server to run tool "issue_list"?' }), false);
    assert.equal(isAllowlistedGoalToolPermission({ kind: "shell", name: "issue_list", metadata: { serverName: "paseo" } }), false);
  });
});
