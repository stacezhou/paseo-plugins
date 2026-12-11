import { getComputationStatusLabel, isComputationHealthy, isSessionActive } from "./computation.ts";
import type { BoundSession, ComputationTask, Goal, LiveSession } from "./contracts.ts";
import { hasActiveBackgroundWork, hasHealthyNativeHeartbeat } from "./native-heartbeat.ts";
import {
  boundSessionKey,
  getEffectiveBoundSessions,
  isLiveSessionError,
  isSessionErrorDismissed,
  makeSessionKey,
} from "./health.ts";

export type NodeExecutionStatus =
  | "active"
  | "permission"
  | "error"
  | "closed"
  | "offline"
  | "computation_fault"
  | "computation_completed"
  | "idle";

export interface EvaluatedNode {
  bound: BoundSession;
  key: string;
  live: LiveSession | undefined;
  status: NodeExecutionStatus;
  hasHealthyComputation: boolean;
  faultTask?: ComputationTask;
  completedTask?: ComputationTask;
}

export interface ExecutionTree {
  root: EvaluatedNode;
  subagents: EvaluatedNode[];
  nodes: EvaluatedNode[];
  active: boolean;
}

export interface InterruptionFinding {
  kind:
    | "permission"
    | "error"
    | "closed"
    | "offline"
    | "computation_fault"
    | "computation_completed"
    | "subagent_failed"
    | "subagent_stalled"
    | "session_stopped";
  scope: "goal" | "partial";
  sessionKey: string;
  serverId: string;
  agentId: string;
  label: string;
  summary: string;
  taskId?: string;
}

export interface GoalInterruptionEvaluation {
  state: "exempt" | "active" | "partial_attention" | "interrupted";
  hasActiveTree: boolean;
  activeTreeCount: number;
  totalTreeCount: number;
  hasOpenHumanQuestion: boolean;
  trees: ExecutionTree[];
  partialFindings: InterruptionFinding[];
  goalFinding: InterruptionFinding | null;
}

function sessionTasks(goal: Pick<Goal, "tasks">, sessionKey: string): ComputationTask[] {
  return goal.tasks.filter((task) => makeSessionKey(task.serverId, task.agentId) === sessionKey);
}

/** Layer 1: Classify a single Agent node combining session liveness & background computations. */
export function classifyAgentNode(
  goal: Pick<Goal, "tasks" | "recovery">,
  bound: BoundSession,
  live: LiveSession | undefined,
  nowMs: number,
): EvaluatedNode {
  const key = boundSessionKey(bound);
  const tasks = sessionTasks(goal, key);
  const healthyComp = tasks.some((task) => isComputationHealthy(task, nowMs));
  const faultTask = tasks.find(
    (task) => task.attentionAt && !task.acknowledgedAt && (task.status === "stalled" || task.status === "failed" || task.status === "canceled"),
  );
  const completedTask = tasks.find(
    (task) => task.attentionAt && !task.acknowledgedAt && task.status === "completed",
  );

  if (live && live.hostOnline) {
    if (live.attentionReason === "permission" || Boolean(live.pendingPermissionId)) {
      return { bound, key, live, status: "permission", hasHealthyComputation: healthyComp, faultTask, completedTask };
    }
    if (live.status === "running" || live.status === "initializing") {
      return { bound, key, live, status: "active", hasHealthyComputation: healthyComp, faultTask, completedTask };
    }
    if (isLiveSessionError(live) && !isSessionErrorDismissed(goal, key, live)) {
      return { bound, key, live, status: "error", hasHealthyComputation: false, faultTask, completedTask };
    }
    if (live.status === "closed") {
      return { bound, key, live, status: "closed", hasHealthyComputation: false, faultTask, completedTask };
    }
    if (healthyComp || live.computationActive) {
      return { bound, key, live, status: "active", hasHealthyComputation: true, faultTask, completedTask };
    }
    if (faultTask) {
      return { bound, key, live, status: "computation_fault", hasHealthyComputation: false, faultTask, completedTask };
    }
    if (completedTask) {
      return { bound, key, live, status: "computation_completed", hasHealthyComputation: false, faultTask, completedTask };
    }
    if (hasActiveBackgroundWork(live, nowMs)) {
      return { bound, key, live, status: "active", hasHealthyComputation: false };
    }
    if (hasHealthyNativeHeartbeat(live, nowMs)) {
      return { bound, key, live, status: "active", hasHealthyComputation: false };
    }
    return { bound, key, live, status: "idle", hasHealthyComputation: false, faultTask, completedTask };
  }

  if (isLiveSessionError(live) && !isSessionErrorDismissed(goal, key, live)) {
    return { bound, key, live, status: "error", hasHealthyComputation: false, faultTask, completedTask };
  }
  if (live && !live.hostOnline) {
    return { bound, key, live, status: "offline", hasHealthyComputation: false, faultTask, completedTask };
  }
  if (faultTask) {
    return { bound, key, live, status: "computation_fault", hasHealthyComputation: false, faultTask, completedTask };
  }
  if (completedTask) {
    return { bound, key, live, status: "computation_completed", hasHealthyComputation: false, faultTask, completedTask };
  }
  return { bound, key, live, status: "idle", hasHealthyComputation: false, faultTask, completedTask };
}

/** Layer 2: Group bound sessions & live descendants into parent-subagent execution trees. */
export function buildExecutionTrees(
  goal: Pick<Goal, "sessions" | "excludedSessions" | "tasks" | "recovery">,
  liveSessions: Readonly<Record<string, LiveSession>>,
  nowMs: number,
): ExecutionTree[] {
  const effective = getEffectiveBoundSessions(goal, liveSessions);
  if (effective.length === 0) return [];

  const nodesByKey = new Map<string, EvaluatedNode>();
  for (const bs of effective) {
    const key = boundSessionKey(bs);
    nodesByKey.set(key, classifyAgentNode(goal, bs, liveSessions[key], nowMs));
  }

  const rootKeys = new Set<string>();
  const childrenByParent = new Map<string, string[]>();

  for (const bs of effective) {
    const key = boundSessionKey(bs);
    const parentKey = bs.parentSessionKey ?? liveSessions[key]?.parentSessionKey ?? null;
    if (bs.role === "subagent" && parentKey && nodesByKey.has(parentKey)) {
      const list = childrenByParent.get(parentKey) ?? [];
      list.push(key);
      childrenByParent.set(parentKey, list);
    } else {
      rootKeys.add(key);
    }
  }

  const trees: ExecutionTree[] = [];
  for (const rootKey of rootKeys) {
    const root = nodesByKey.get(rootKey)!;
    const subagents: EvaluatedNode[] = [];
    const visited = new Set<string>([rootKey]);
    const queue = [rootKey];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const childKey of childrenByParent.get(cur) ?? []) {
        if (visited.has(childKey)) continue;
        visited.add(childKey);
        const childNode = nodesByKey.get(childKey);
        if (childNode) {
          subagents.push(childNode);
          queue.push(childKey);
        }
      }
    }
    const nodes = [root, ...subagents];
    const active = nodes.some((n) => n.status === "active" || isSessionActive(n.live, nowMs));
    trees.push({ root, subagents, nodes, active });
  }
  return trees;
}

function nodeLabel(node: EvaluatedNode): string {
  return node.live?.title || node.bound.title || node.bound.agentId.slice(0, 8);
}

function findingFromNode(node: EvaluatedNode, scope: "goal" | "partial"): InterruptionFinding | null {
  const label = nodeLabel(node);
  const base = {
    scope,
    sessionKey: node.key,
    serverId: node.bound.serverId,
    agentId: node.bound.agentId,
    label,
  };
  switch (node.status) {
    case "permission":
      return {
        ...base,
        kind: "permission",
        summary: node.live?.pendingPermissionTitle || `会话「${label}」等待权限放行`,
      };
    case "error":
      return {
        ...base,
        kind: "error",
        summary: node.live?.lastError || node.live?.lastSummary || `会话「${label}」运行报错`,
      };
    case "computation_fault": {
      const t = node.faultTask!;
      const tag = getComputationStatusLabel(t);
      return {
        ...base,
        kind: "computation_fault",
        taskId: t.id,
        summary: `「${t.title}」${tag}${t.message ? ` · ${t.message}` : ""}`,
      };
    }
    case "offline":
      return {
        ...base,
        kind: "offline",
        summary: `宿主机「${node.live?.hostLabel || node.bound.hostLabel || node.bound.serverId}」已离线，会话「${label}」失联`,
      };
    case "closed":
      return {
        ...base,
        kind: "closed",
        summary: `会话「${label}」已关闭退出`,
      };
    case "computation_completed": {
      const t = node.completedTask!;
      return {
        ...base,
        kind: "computation_completed",
        taskId: t.id,
        summary: `「${t.title}」计算完成，等待 Agent 跟进${t.message ? ` · ${t.message}` : ""}`,
      };
    }
    default:
      return null;
  }
}

export function hasOpenHumanAttention(goal: Pick<Goal, "openAttentions">): boolean {
  return (goal.openAttentions ?? []).some((a) => a.kind === "question" || a.kind === "review");
}

/** Layer 3: Aggregate execution trees across single-agent vs multi-agent goals. */
export function evaluateGoalInterruption(
  goal: Goal,
  liveSessions: Readonly<Record<string, LiveSession>>,
  nowMs = Date.now(),
  options: { hasActiveSubGoal?: boolean } = {},
): GoalInterruptionEvaluation {
  const hasOpenHumanQuestion = hasOpenHumanAttention(goal);
  if (goal.archivedAt || goal.status !== "in_progress") {
    return {
      state: "exempt",
      hasActiveTree: false,
      activeTreeCount: 0,
      totalTreeCount: 0,
      hasOpenHumanQuestion,
      trees: [],
      partialFindings: [],
      goalFinding: null,
    };
  }

  const trees = buildExecutionTrees(goal, liveSessions, nowMs);
  const activeTreeCount = trees.filter((t) => t.active).length;
  const hasActiveTree = activeTreeCount > 0 || Boolean(options.hasActiveSubGoal);

  if (hasActiveTree) {
    const partialFindings: InterruptionFinding[] = [];
    for (const tree of trees) {
      if (tree.active) {
        // Active tree: surface permission requests or faulted parent (orphan subagent risk).
        for (const node of tree.nodes) {
          if (node.status === "permission") {
            const f = findingFromNode(node, "partial");
            if (f) partialFindings.push(f);
          }
        }
        if (tree.root.status === "error" || tree.root.status === "offline" || tree.root.status === "computation_fault") {
          const f = findingFromNode(tree.root, "partial");
          if (f) partialFindings.push(f);
        }
      } else {
        // Inactive sibling tree while another tree keeps the goal active:
        // quiet idle/closed is normal; hard faults & permission blocks become partial attention alerts!
        const priorityNodes = [tree.root, ...tree.subagents];
        for (const node of priorityNodes) {
          if (
            node.status === "permission" ||
            node.status === "error" ||
            node.status === "offline" ||
            node.status === "computation_fault"
          ) {
            const f = findingFromNode(node, "partial");
            if (f) {
              partialFindings.push(f);
              break;
            }
          }
        }
      }
    }
    return {
      state: partialFindings.length > 0 ? "partial_attention" : "active",
      hasActiveTree: true,
      activeTreeCount,
      totalTreeCount: trees.length,
      hasOpenHumanQuestion,
      trees,
      partialFindings,
      goalFinding: null,
    };
  }

  // No active tree on the goal: find highest-priority interruption reason.
  const allNodes = trees.flatMap((t) => t.nodes);
  const pickByStatus = (status: NodeExecutionStatus) => allNodes.find((n) => n.status === status);

  const urgentNode =
    pickByStatus("permission") ??
    pickByStatus("error") ??
    pickByStatus("computation_fault") ??
    pickByStatus("offline") ??
    pickByStatus("computation_completed");

  if (urgentNode) {
    return {
      state: "interrupted",
      hasActiveTree: false,
      activeTreeCount: 0,
      totalTreeCount: trees.length,
      hasOpenHumanQuestion,
      trees,
      partialFindings: [],
      goalFinding: findingFromNode(urgentNode, "goal"),
    };
  }

  // If waiting on a human question/review, do not classify idle sessions as unexpected interruption.
  if (hasOpenHumanQuestion) {
    return {
      state: "exempt",
      hasActiveTree: false,
      activeTreeCount: 0,
      totalTreeCount: trees.length,
      hasOpenHumanQuestion: true,
      trees,
      partialFindings: [],
      goalFinding: null,
    };
  }

  const closedNode = pickByStatus("closed");
  if (closedNode) {
    return {
      state: "interrupted",
      hasActiveTree: false,
      activeTreeCount: 0,
      totalTreeCount: trees.length,
      hasOpenHumanQuestion: false,
      trees,
      partialFindings: [],
      goalFinding: findingFromNode(closedNode, "goal"),
    };
  }

  return {
    state: "active",
    hasActiveTree: false,
    activeTreeCount: 0,
    totalTreeCount: trees.length,
    hasOpenHumanQuestion: false,
    trees,
    partialFindings: [],
    goalFinding: null,
  };
}
