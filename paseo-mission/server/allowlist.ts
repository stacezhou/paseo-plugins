export interface PermissionRequestLike {
  kind: string;
  name: string;
  title?: string;
  description?: string;
  input?: unknown;
  metadata?: unknown;
}

export const MISSION_TOOL_ALLOWLIST = new Set<string>([
  "resource_inspect",
  "resource_save",
  "resource_acquire",
  "resource_write",
  "resource_decide",
  "resource_release",
  "goal_inspect",
  "goal_create",
  "goal_signal",
]);

const CODEX_PASEO_MCP_DESC = /^Allow the paseo MCP server to run tool "([a-z0-9_]+)"\??$/;
const PREFIXED_PASEO_TOOL = /^(?:mcp__)?paseo(?:::|__|:|\/|\.)([a-z0-9_]+)$/;

function readStringField(obj: Record<string, unknown> | undefined, key: string): string | null {
  const value = obj?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Strictly matches ONLY the 9 state/resource-ledger tools owned by `paseo-mission`
 * on Paseo's built-in `paseo` MCP server. Never auto-approves shell, file edits,
 * other built-in Paseo MCP tools, or third-party MCP servers.
 */
export function isAllowlistedMissionToolPermission(request: PermissionRequestLike): boolean {
  if (request.kind !== "tool") return false;

  const meta = request.metadata as Record<string, unknown> | undefined;
  const input = request.input as Record<string, unknown> | undefined;
  const serverName = readStringField(meta, "serverName");
  const isPaseoServer = serverName === "paseo";

  const prefixedMatch = PREFIXED_PASEO_TOOL.exec(request.name.trim());
  if (prefixedMatch && MISSION_TOOL_ALLOWLIST.has(prefixedMatch[1])) {
    return !serverName || isPaseoServer;
  }

  if (!isPaseoServer) return false;
  if (MISSION_TOOL_ALLOWLIST.has(request.name.trim())) return true;

  const explicitTool = readStringField(meta, "toolName") ?? readStringField(input, "toolName");
  if (explicitTool && MISSION_TOOL_ALLOWLIST.has(explicitTool)) return true;

  if (request.name === "CodexMcpElicitation" && typeof request.description === "string") {
    const descMatch = CODEX_PASEO_MCP_DESC.exec(request.description.trim());
    if (descMatch && MISSION_TOOL_ALLOWLIST.has(descMatch[1])) return true;
  }

  return false;
}
