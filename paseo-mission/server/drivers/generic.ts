import type { GrantContext } from "../../shared/contracts.ts";
import type { ResourceDriver } from "./types.ts";

/** Built-in zero-assumption generic ledger driver (supports shared & exclusive acquire, optional write record). */
export const genericDriver: ResourceDriver = {
  type: "generic",
  label: "通用资源",
  description: "零预设资源账本：记录全部、空闲、已分配（共享/独占）与待审批，批准时注入说明与环境变量。",
  acquireOrder: 50,
  defaultPolicy: {
    allowedModes: ["shared", "exclusive"],
    defaultMode: "exclusive",
    defaultLifetime: "transient",
    defaultAcquire: false,
    approval: { shared: "auto", exclusive: "auto", write: "disabled" },
  },

  async onAcquire({ resource, item, operation }) {
    const context: GrantContext = {};
    if (item.env && Object.keys(item.env).length > 0) {
      context.env = { ...item.env };
    }
    const modeTag = operation.mode === "shared" ? "shared" : "exclusive";
    const desc = item.description.trim() ? ` — ${item.description.trim()}` : "";
    context.promptHints = [
      `[${resource.name}] ${item.name} (opId: \`${operation.id}\`, mode: ${modeTag})${desc}`,
    ];
    return { context };
  },

  async previewWrite({ resource, item, operation, payload }) {
    const summary = typeof payload.summary === "string" && payload.summary.trim()
      ? payload.summary.trim()
      : operation.reason || `向 ${resource.name}${item ? ` / ${item.name}` : ""} 写入变更`;
    return {
      opId: operation.id,
      driverType: "generic",
      summary,
      details: payload,
      warnings: [],
      canApply: true,
    };
  },

  async applyWrite({ payload, runtime }) {
    return { appliedAt: runtime.now().toISOString(), payload };
  },
};
