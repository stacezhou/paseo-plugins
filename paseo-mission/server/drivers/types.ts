import type { PaseoApi } from "@getpaseo/client";
import type {
  Goal,
  GrantContext,
  Resource,
  ResourceItem,
  ResourceOperation,
  ResourcePolicy,
  WritePreview,
} from "../../shared/contracts.ts";
import type { PaseoAgentAdapter } from "../paseo-client.ts";

export type AgentLifecycleEvent =
  | { type: "turn.after"; agentId: string; outcome: "completed" | "failed" | "canceled"; errorMessage?: string }
  | { type: "closed"; agentId: string }
  | { type: "archived"; agentId: string }
  | { type: "permission.after"; agentId: string };

export interface DriverRuntime {
  adapter: PaseoAgentAdapter;
  defaultWorkDir: string;
  now: () => Date;
  id: () => string;
  updateGrantState(opId: string, patch: Record<string, unknown>): Promise<void>;
  blockOwner(ownerId: string, detail: { kind: "permission" | "escalation" | "guardrail"; summary: string; options?: string[] }): Promise<void>;
  unblockPermission(ownerId: string): Promise<void>;
  getGoal(ownerId: string): Goal | null;
  getAutoApprove(): boolean;
}

export interface AcquireArgs {
  resource: Resource;
  item: ResourceItem;
  operation: ResourceOperation;
  goal: Goal | null;
  upstreamContext: GrantContext;
  previousHandle: ResourceOperation | null;
  relay: boolean;
  runtime: DriverRuntime;
  paseo?: PaseoApi;
}

export interface ReleaseArgs {
  resource: Resource;
  item: ResourceItem | null;
  operation: ResourceOperation;
  runtime: DriverRuntime;
}

export interface WriteArgs {
  resource: Resource;
  item: ResourceItem | null;
  operation: ResourceOperation;
  sourceHandle: ResourceOperation | null;
  payload: Record<string, unknown>;
  runtime: DriverRuntime;
}

export interface HandleActionArgs {
  resource: Resource;
  item: ResourceItem | null;
  operation: ResourceOperation;
  action: string;
  payload?: Record<string, unknown>;
  runtime: DriverRuntime;
  paseo?: PaseoApi;
}

export interface ResourceDriver {
  readonly type: string;
  readonly label: string;
  readonly description: string;
  /** Lower values acquire earlier so workspace/env contexts flow cleanly into consumers like agent-session. */
  readonly acquireOrder?: number;
  readonly defaultPolicy: ResourcePolicy;

  onAcquire?(args: AcquireArgs): Promise<{
    grantState?: Record<string, unknown>;
    context?: GrantContext;
  }>;
  onRelease?(args: ReleaseArgs): Promise<void>;
  previewWrite?(args: WriteArgs): Promise<WritePreview>;
  applyWrite?(args: WriteArgs): Promise<Record<string, unknown>>;
  onAgentEvent?(event: AgentLifecycleEvent, args: { resource: Resource; operation: ResourceOperation; runtime: DriverRuntime; paseo?: PaseoApi }): Promise<void>;
  onTick?(activeHandles: { resource: Resource; operation: ResourceOperation }[], runtime: DriverRuntime, paseo?: PaseoApi): Promise<void>;
  onHandleAction?(args: HandleActionArgs): Promise<void>;
}
