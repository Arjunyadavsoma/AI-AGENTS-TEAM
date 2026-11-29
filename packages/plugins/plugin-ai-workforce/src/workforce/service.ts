import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { ORG_TEMPLATE, blueprintFor, templateSummary } from "./template.js";
import {
  AdmissionDeniedError,
  ApprovalRequiredError,
  type AgentProfile,
  type ApprovalRequiredAction,
  type WorkforceTask,
} from "./types.js";

/**
 * Workforce service (Phase 7): per-company org-template instantiation,
 * agent profiles with explicit capabilities and boundaries, admission gates
 * (per-agent concurrency, per-task budget ceilings, sensitive-action
 * blocks) and a durable, atomic admission ledger: every external action is
 * admitted exactly once per (task, step) key — including across restarts.
 */

export interface WorkforceServiceOptions {
  /** State file (org + tasks + admissions). Default: ~/.paperclip/awp/workforce-state.json */
  statePath?: string | null;
  log?: (line: string) => void;
  /**
   * Phase 8 enforcement hook: returns "allow" when an approved, unexpired
   * request covers the action class. Without the hook (or when it denies),
   * gated action classes stay blocked fail-closed (Phase 7 behavior).
   */
  approvalEnforcement?: (companyId: string, actionClass: ApprovalRequiredAction) => "allow" | "deny";
}

export function defaultWorkforceStatePath(): string {
  return path.join(os.homedir(), ".paperclip", "awp", "workforce-state.json");
}

interface WorkforceState {
  fileVersion: 1;
  profiles: AgentProfile[];
  tasks: WorkforceTask[];
  admissions: Record<string, { agentId: string; admittedAt: string }>;
}

function emptyState(): WorkforceState {
  return { fileVersion: 1, profiles: [], tasks: [], admissions: {} };
}

export class WorkforceService {
  private state: WorkforceState;
  private readonly statePath: string | null;
  private readonly log: (line: string) => void;
  private readonly approvalEnforcement: WorkforceServiceOptions["approvalEnforcement"];
  private readonly inFlightByAgent = new Map<string, number>();

  constructor(options: WorkforceServiceOptions = {}) {
    this.statePath = options.statePath === undefined ? defaultWorkforceStatePath() : options.statePath;
    this.log = options.log ?? (() => undefined);
    this.approvalEnforcement = options.approvalEnforcement;
    this.state = emptyState();
  }

  /** Loads persisted state (restart recovery). */
  async load(): Promise<void> {
    if (!this.statePath) return;
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<WorkforceState>;
      if (Array.isArray(parsed.profiles) && Array.isArray(parsed.tasks) && parsed.admissions && typeof parsed.admissions === "object") {
        this.state = { fileVersion: 1, profiles: parsed.profiles, tasks: parsed.tasks, admissions: parsed.admissions };
        this.log(`workforce: state loaded (${this.state.profiles.length} profiles, ${this.state.tasks.length} tasks, ${Object.keys(this.state.admissions).length} admissions)`);
      }
    } catch {
      this.state = emptyState(); // missing/corrupt state starts fresh (fail-closed on admissions: nothing pre-admitted)
    }
  }

  private async save(): Promise<void> {
    if (!this.statePath) return;
    const directory = path.dirname(this.statePath);
    await fs.mkdir(directory, { recursive: true });
    const tmp = `${this.statePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, JSON.stringify(this.state, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, this.statePath);
  }

  // ─── Org template instantiation ──────────────────────────────────────────

  /** Instantiates the 6-department / 24-role organization for a company, on demand. */
  async instantiate(companyId: string): Promise<{ profiles: AgentProfile[]; departments: number; roles: number }> {
    if (this.state.profiles.some((profile) => profile.companyId === companyId)) {
      throw new AdmissionDeniedError(`workforce already instantiated for company "${companyId}"`);
    }
    const profiles: AgentProfile[] = [];
    for (const department of ORG_TEMPLATE) {
      for (const role of department.roles) {
        const blueprint = blueprintFor(department.departmentId, role);
        profiles.push({
          agentId: `${companyId}:${department.departmentId}:${role.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          companyId,
          departmentId: department.departmentId,
          name: `${role} (${department.name})`,
          role,
          responsibilities: [`Handle ${role.toLowerCase()} duties within the ${department.name} department.`],
          tools: blueprint.defaultTools,
          memoryAccess: { readScopes: ["shared"], writeScopes: ["shared"], maxTier: "public" },
          budget: { requestsPerTaskCeiling: blueprint.defaultRequestsPerTask },
          maxConcurrency: blueprint.defaultConcurrency,
          taskBoundaries: ["No external communications without approval", "No production access", "Paid API usage prohibited"],
          createdAt: new Date().toISOString(),
        });
      }
    }
    this.state.profiles.push(...profiles);
    await this.save();
    this.log(`workforce: instantiated ${profiles.length} agents across ${ORG_TEMPLATE.length} departments for company "${companyId}"`);
    return { profiles, departments: ORG_TEMPLATE.length, roles: profiles.length };
  }

  template(): { departments: typeof ORG_TEMPLATE; summary: ReturnType<typeof templateSummary> } {
    return { departments: ORG_TEMPLATE, summary: templateSummary() };
  }

  profiles(companyId: string): AgentProfile[] {
    return this.state.profiles.filter((profile) => profile.companyId === companyId);
  }

  profile(companyId: string, agentId: string): AgentProfile | undefined {
    return this.state.profiles.find((profile) => profile.companyId === companyId && profile.agentId === agentId);
  }

  // ─── Tasks ────────────────────────────────────────────────────────────────

  async createTask(companyId: string, agentId: string, title: string, description: string): Promise<WorkforceTask> {
    const profile = this.profile(companyId, agentId);
    if (!profile) throw new AdmissionDeniedError(`unknown agent "${agentId}" for this company`);
    const task: WorkforceTask = {
      taskId: randomUUID(),
      companyId,
      agentId,
      title,
      description,
      status: "queued",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      requestCount: 0,
    };
    this.state.tasks.push(task);
    await this.save();
    return task;
  }

  tasks(companyId: string): WorkforceTask[] {
    return this.state.tasks.filter((task) => task.companyId === companyId);
  }

  // ─── Admission gates (every external action passes through here) ─────────

  /**
   * Admission for one external action by an agent within a task. Gates:
   * 1. the profile exists (company-scoped);
   * 2. the tool is in the profile's allowed tools;
   * 3. the action class is not approval-gated (fail-closed until Phase 8);
   * 4. per-agent in-flight concurrency cap;
   * 5. per-task budget ceiling (external requests);
   * 6. the (task, step) idempotency key has not been admitted before —
   *    including in previous process lifetimes (durable ledger): no
   *    duplicate external actions after restart.
   */
  async admit(
    companyId: string,
    agentId: string,
    taskId: string,
    stepId: string,
    tool: AgentProfile["tools"][number],
    options: { actionClass?: ApprovalRequiredAction } = {},
  ): Promise<{ key: string; alreadyAdmitted: boolean }> {
    const profile = this.profile(companyId, agentId);
    if (!profile) throw new AdmissionDeniedError(`unknown agent "${agentId}" for this company`);
    if (!profile.tools.includes(tool)) {
      throw new AdmissionDeniedError(`agent "${agentId}" may not use tool "${tool}" (allowed: ${profile.tools.join(", ")})`);
    }
    if (options.actionClass) {
      // Phase 8 hook: an approved, unexpired request allows the gated class;
      // otherwise the action stays blocked fail-closed.
      if (this.approvalEnforcement?.(companyId, options.actionClass) !== "allow") {
        throw new ApprovalRequiredError(options.actionClass);
      }
      this.log(`workforce: gated action "${options.actionClass}" allowed by an approved request`);
    }
    const task = this.state.tasks.find((entry) => entry.taskId === taskId && entry.companyId === companyId);
    if (!task) throw new AdmissionDeniedError(`unknown task "${taskId}" for this company`);
    if (task.status === "budget-exceeded") {
      throw new AdmissionDeniedError(`task "${taskId}" exceeded its request ceiling (${profile.budget.requestsPerTaskCeiling})`);
    }

    // Idempotency: one admission per (task, step) key — durable across restarts.
    const key = `${companyId}/${taskId}/${stepId}`;
    if (this.state.admissions[key]) {
      return { key, alreadyAdmitted: true };
    }

    // Budget ceiling (external requests only; internal memory reads are free).
    if (tool === "generation" || tool === "research") {
      if (task.requestCount >= profile.budget.requestsPerTaskCeiling) {
        task.status = "budget-exceeded";
        task.updatedAt = new Date().toISOString();
        await this.save();
        throw new AdmissionDeniedError(
          `task "${taskId}" exceeded its request ceiling (${profile.budget.requestsPerTaskCeiling}) — budget cap enforcement`,
        );
      }
    }

    // Per-agent concurrency cap.
    const inFlight = this.inFlightByAgent.get(agentId) ?? 0;
    if (inFlight >= profile.maxConcurrency) {
      throw new AdmissionDeniedError(`agent "${agentId}" is at its concurrency cap (${profile.maxConcurrency})`);
    }

    this.state.admissions[key] = { agentId, admittedAt: new Date().toISOString() };
    if (tool === "generation" || tool === "research") {
      task.requestCount += 1;
    }
    task.status = task.status === "queued" || task.status === "admitted" ? "admitted" : task.status;
    task.updatedAt = new Date().toISOString();
    await this.save();
    return { key, alreadyAdmitted: false };
  }

  begin(agentId: string): void {
    this.inFlightByAgent.set(agentId, (this.inFlightByAgent.get(agentId) ?? 0) + 1);
  }

  end(agentId: string): void {
    const next = (this.inFlightByAgent.get(agentId) ?? 1) - 1;
    if (next <= 0) this.inFlightByAgent.delete(agentId);
    else this.inFlightByAgent.set(agentId, next);
  }

  async completeTask(companyId: string, taskId: string, result?: string): Promise<WorkforceTask> {
    const task = this.state.tasks.find((entry) => entry.taskId === taskId && entry.companyId === companyId);
    if (!task) throw new AdmissionDeniedError(`unknown task "${taskId}"`);
    task.status = "completed";
    task.result = result;
    task.updatedAt = new Date().toISOString();
    await this.save();
    return task;
  }

  async failTask(companyId: string, taskId: string, error: string): Promise<WorkforceTask> {
    const task = this.state.tasks.find((entry) => entry.taskId === taskId && entry.companyId === companyId);
    if (!task) throw new AdmissionDeniedError(`unknown task "${taskId}"`);
    task.status = "failed";
    task.lastError = error;
    task.updatedAt = new Date().toISOString();
    await this.save();
    return task;
  }

  /** Admissions ledger view (masked metadata only). */
  admissionCount(): number {
    return Object.keys(this.state.admissions).length;
  }
}
