import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isAllowlistedMissionToolPermission, MISSION_TOOL_ALLOWLIST } from "./allowlist.ts";

describe("v4 mission tool permission allowlist", () => {
  it("approves every allowlisted v4 tool on the built-in paseo MCP server", () => {
    for (const toolName of MISSION_TOOL_ALLOWLIST) {
      assert.equal(
        isAllowlistedMissionToolPermission({
          kind: "tool",
          name: toolName,
          metadata: { serverName: "paseo" },
        }),
        true,
        `expected ${toolName} with serverName=paseo to be allowlisted`,
      );
      assert.equal(
        isAllowlistedMissionToolPermission({
          kind: "tool",
          name: `mcp__paseo__${toolName}`,
          metadata: { serverName: "paseo" },
        }),
        true,
      );
      assert.equal(
        isAllowlistedMissionToolPermission({
          kind: "tool",
          name: `paseo::${toolName}`,
        }),
        true,
      );
      assert.equal(
        isAllowlistedMissionToolPermission({
          kind: "tool",
          name: "CodexMcpElicitation",
          description: `Allow the paseo MCP server to run tool "${toolName}"?`,
          metadata: { serverName: "paseo" },
        }),
        true,
      );
      assert.equal(
        isAllowlistedMissionToolPermission({
          kind: "tool",
          name: "generic_mcp_wrapper",
          metadata: { serverName: "paseo", toolName },
        }),
        true,
      );
    }
  });

  it("contains exactly the 9 v4 primitives and goal tools", () => {
    assert.deepEqual([...MISSION_TOOL_ALLOWLIST].sort(), [
      "goal_create",
      "goal_inspect",
      "goal_signal",
      "resource_acquire",
      "resource_decide",
      "resource_inspect",
      "resource_release",
      "resource_save",
      "resource_write",
    ]);
  });

  it("strictly rejects non-allowlisted paseo tools, legacy tool names, third-party servers, shell commands, and non-tool kinds", () => {
    assert.equal(
      isAllowlistedMissionToolPermission({
        kind: "tool",
        name: "create_agent",
        metadata: { serverName: "paseo" },
      }),
      false,
    );
    assert.equal(
      isAllowlistedMissionToolPermission({
        kind: "tool",
        name: "mission_read_ledgers",
        metadata: { serverName: "paseo" },
      }),
      false,
    );
    assert.equal(
      isAllowlistedMissionToolPermission({
        kind: "tool",
        name: "resource_inspect",
        metadata: { serverName: "evil-mcp" },
      }),
      false,
    );
    assert.equal(
      isAllowlistedMissionToolPermission({
        kind: "tool",
        name: "mcp__paseo__resource_inspect",
        metadata: { serverName: "other-server" },
      }),
      false,
    );
    assert.equal(
      isAllowlistedMissionToolPermission({
        kind: "tool",
        name: "resource_inspect",
      }),
      false,
    );
    assert.equal(
      isAllowlistedMissionToolPermission({
        kind: "tool",
        name: "Bash",
        description: 'Allow the paseo MCP server to run tool "resource_inspect"?',
        input: { command: "rm -rf /" },
      }),
      false,
    );
    assert.equal(
      isAllowlistedMissionToolPermission({
        kind: "shell" as unknown as "tool",
        name: "resource_inspect",
        metadata: { serverName: "paseo" },
      }),
      false,
    );
  });
});
