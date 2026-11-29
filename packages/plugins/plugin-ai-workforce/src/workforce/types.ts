import type { DataTier } from "../classification/tiers.js";

/**
 * Phase 7 — workforce and parallel execution.
 *
 * The organization template instantiates per company ON DEMAND: six
 * departments, twenty-four roles. Every agent profile carries explicit
 * responsibilities, tools, permissions, budgets, memory access and task
 * boundaries — never unrestricted access. Admission gates guard execution:
 * per-agent concurrency, per-credential/pool concurrency (the Phase 4
 * routing engine enforces those), per-task budget ceilings, and a durable
 * admission ledger that makes external actions idempotent across restarts
 * (no duplicate external actions after a restart — ever).
 *
 * Sensitive action classes (external communications, public publishing,
 * production deployment, destructive operations, financial commitments, paid
 * API usage, production data changes) are gated fail-closed: they are
 * blocked with an explicit "approval required" error until the Phase 8
 * approval center provides the enforcement hook.
 */

export type WorkforceTool = "generation" | "memory-write" | "memory-read" | "research";

/** Action classes that require human approval (enforced fail-closed until Phase 8). */
export const APPROVAL_REQUIRED_ACTIONS = [
  "external-communication",
  "public-publishing",
  "production-deployment",
  "destructive-operation",
  "financial-commitment",
  "paid-api-usage",
  "production-data-change",
] as const;
export type ApprovalRequiredAction = (typeof APPROVAL_REQUIRED_ACTIONS)[number];

export interface AgentProfile {
  agentId: string;
  companyId: string;
  departmentId: string;
  name: string;
  role: string;
  /** What this agent is responsible for (explicit, human-readable). */
  responsibilities: string[];
  /** Platform tools this agent may use (everything else is out of scope). */
  tools: WorkforceTool[];
  /** Memory access: scopes the agent may read/write, plus tier ceilings. */
  memoryAccess: { readScopes: Array<"shared" | "agent-private">; writeScopes: Array<"shared" | "agent-private">; maxTier: DataTier };
  /** Per-task request ceiling (external requests the agent may make per task). */
  budget: { requestsPerTaskCeiling: number };
  /** Per-agent concurrency cap. */
  maxConcurrency: number;
  /** Task boundaries: what the agent must never do. */
  taskBoundaries: string[];
  createdAt: string;
}

export interface Department {
  departmentId: string;
  name: string;
  roles: string[];
}

export type TaskStatus = "queued" | "admitted" | "running" | "completed" | "failed" | "budget-exceeded";

export interface WorkforceTask {
  taskId: string;
  companyId: string;
  agentId: string;
  title: string;
  description: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  /** External requests admitted for this task (budget ledger). */
  requestCount: number;
  result?: string;
  lastError?: string;
}

export class AdmissionDeniedError extends Error {
  constructor(public readonly reason: string) {
    super(`Workforce admission denied: ${reason}`);
    this.name = "AdmissionDeniedError";
  }
}

export class ApprovalRequiredError extends Error {
  constructor(public readonly action: ApprovalRequiredAction) {
    super(
      `Action class "${action}" requires human approval — it is blocked by policy until the Phase 8 approval center enforces it.`,
    );
    this.name = "ApprovalRequiredError";
  }
}

export interface AdmissionRecord {
  /** Idempotency key: companyId/taskId/stepId — one admission, ever. */
  key: string;
  agentId: string;
  admittedAt: string;
}
