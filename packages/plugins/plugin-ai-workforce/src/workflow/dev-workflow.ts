import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type { ProviderHubService } from "../providers/hub/service.js";
import type { WorkforceService } from "../workforce/service.js";
import type { ApprovalService } from "../approvals/service.js";
import { profileIdFor, routeToDepartment } from "../workforce/capability-routing.js";

/**
 * Phase 12 — the autonomous development workflow. Orchestrates an approved
 * development task through real stages with REAL provider work (generation
 * through the free-tier-only hub) and honest stage states:
 *
 *   created → planning → executing → reviewing → ready-for-review
 *                              ↘ blocked-no-provider (fail-closed, exact reason)
 *
 * Roles are CONFIGURABLE (config `workflow.devRoles`), defaulting to the ten
 * required roles mapped onto the approved org template's departments. Every
 * subtask executes through the workforce's admission gates (tool scope,
 * per-agent concurrency, per-task budgets, idempotency ledger). Verification
 * runs through an injectable executor (the host agent's environment runs
 * commands); without one the stage records "verification-pending" — never a
 * fabricated pass. Protected actions (merge/publish) create approval-gated
 * requests and are NOT executed by the workflow itself.
 */

export const DEFAULT_DEV_ROLES = [
  "planner",
  "researcher",
  "architect",
  "frontend-engineer",
  "backend-engineer",
  "ai-ml-engineer",
  "qa-engineer",
  "security-reviewer",
  "code-reviewer",
  "release-manager",
] as const;
export type DevRole = (typeof DEFAULT_DEV_ROLES)[number];

/** Defaults map each role onto the org template department that owns its remit. */
export const DEFAULT_ROLE_ROUTING: Record<DevRole, string> = {
  planner: "coordination",
  researcher: "research",
  architect: "engineering",
  "frontend-engineer": "engineering",
  "backend-engineer": "engineering",
  "ai-ml-engineer": "engineering",
  "qa-engineer": "quality",
  "security-reviewer": "quality",
  "code-reviewer": "quality",
  "release-manager": "coordination",
};

export interface DevWorkflowRoleConfig {
  roles?: Partial<Record<DevRole, string>>;
  maxConcurrentSubtasks?: number;
}

export interface VerificationCheckResult {
  check: string;
  ok: boolean;
  detail: string;
}

export interface VerificationExecutor {
  /** Runs the workflow's verification checks (tests, typecheck, build, security). */
  run(checks: string[], context: { companyId: string; workflowId: string }): Promise<VerificationCheckResult[]>;
}

export interface DevWorkflowRecord {
  workflowId: string;
  companyId: string;
  title: string;
  description: string;
  status: "created" | "planning" | "executing" | "reviewing" | "ready-for-review" | "blocked-no-provider" | "failed";
  createdAt: string;
  updatedAt: string;
  plan: { summary: string; subtasks: Array<{ subtaskId: string; role: DevRole; departmentId: string; agentId: string; title: string; status: "queued" | "running" | "completed" | "failed" | "skipped"; output: string | null; error?: string }> };
  verification: { checks: string[]; results: VerificationCheckResult[] | null; state: "pending-executor" | "passed" | "failed" };
  review: { reviewerRole: DevRole; summary: string | null; findings: string[]; verdict: string | null };
  changeSet: { summary: string; files: string[]; notes: string[] };
  approval: { requestId: string | null; actionClass: string | null; requested: boolean };
  audit: Array<{ at: string; stage: string; detail: string }>;
}

export interface DevWorkflowServiceOptions {
  hubService: ProviderHubService;
  workforceService: WorkforceService;
  approvalService?: ApprovalService;
  roles?: DevWorkflowRoleConfig;
  verificationExecutor?: VerificationExecutor;
  statePath?: string | null;
  log?: (line: string) => void;
}

export class DevWorkflowService {
  private readonly hub: ProviderHubService;
  private readonly workforce: WorkforceService;
  private readonly approvals: ApprovalService | undefined;
  private readonly verificationExecutor: VerificationExecutor | undefined;
  private readonly roleDepartments: Record<DevRole, string>;
  private readonly maxConcurrent: number;
  private readonly statePath: string | null;
  private readonly log: (line: string) => void;
  private state: { workflows: DevWorkflowRecord[] } = { workflows: [] };
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: DevWorkflowServiceOptions) {
    this.hub = options.hubService;
    this.workforce = options.workforceService;
    this.approvals = options.approvalService;
    this.verificationExecutor = options.verificationExecutor;
    this.roleDepartments = { ...DEFAULT_ROLE_ROUTING, ...(options.roles?.roles ?? {}) } as Record<DevRole, string>;
    this.maxConcurrent = options.roles?.maxConcurrentSubtasks ?? 3;
    this.statePath = options.statePath === undefined ? path.join(os.homedir(), ".paperclip", "awp", "dev-workflows.json") : options.statePath;
    this.log = options.log ?? (() => undefined);
  }

  async load(): Promise<void> {
    if (!this.statePath) return;
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      this.state = JSON.parse(raw) as { workflows: DevWorkflowRecord[] };
    } catch {
      // fresh state
    }
  }

  list(companyId: string): DevWorkflowRecord[] {
    return this.state.workflows.filter((workflow) => workflow.companyId === companyId);
  }

  get(companyId: string, workflowId: string): DevWorkflowRecord | undefined {
    return this.state.workflows.find((workflow) => workflow.companyId === companyId && workflow.workflowId === workflowId);
  }

  /**
   * Runs the full lifecycle for one approved development task. Generation
   * stages are real provider calls through the free-tier hub; without a
   * usable credential the workflow fails closed to blocked-no-provider with
   * the exact routing reason (never a fabricated plan).
   */
  async createDevTask(
    companyId: string,
    requestedBy: string,
    title: string,
    description: string,
    options: { contextNotes?: string; requestPublishApproval?: boolean } = {},
  ): Promise<DevWorkflowRecord> {
    const now = new Date().toISOString();
    const workflow: DevWorkflowRecord = {
      workflowId: randomUUID(),
      companyId,
      title,
      description,
      status: "planning",
      createdAt: now,
      updatedAt: now,
      plan: { summary: null as unknown as string, subtasks: [] },
      verification: { checks: ["tests", "typecheck", "build", "security"], results: null, state: "pending-executor" },
      review: { reviewerRole: "code-reviewer", summary: null, findings: [], verdict: null },
      changeSet: { summary: "", files: [], notes: [] },
      approval: { requestId: null, actionClass: null, requested: false },
      audit: [{ at: now, stage: "created", detail: `requested by ${requestedBy}` }],
    };
    this.state.workflows.push(workflow);
    await this.persist();
    this.log(`dev-workflow ${workflow.workflowId}: created for company ${companyId}`);

    // ── Planning stage (real generation; fail-closed without a provider) ──
    workflow.status = "planning";
    await this.persist();
    let planOutput: string | null = null;
    try {
      const outcome = await this.hub.routeAndGenerateText({
        request: {
          messages: [
            {
              role: "user",
              content: [
                `Development task: ${title}`,
                `Description: ${description}`,
                options.contextNotes ? `Repository context: ${options.contextNotes}` : "",
                "Produce an implementation plan: numbered steps, each with the owning role and the files or areas touched. Be concrete and brief.",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          ],
        },
      });
      if (!outcome.ok || !outcome.content) {
        throw new Error(outcome.detail ?? "generation returned no content");
      }
      planOutput = outcome.content;
      workflow.audit.push({ at: new Date().toISOString(), stage: "planning", detail: `routed via ${outcome.providerId}/${outcome.modelId}` });
    } catch (error) {
      workflow.status = "blocked-no-provider";
      workflow.audit.push({
        at: new Date().toISOString(),
        stage: "planning",
        detail: `blocked: ${error instanceof Error ? error.message : String(error)}`,
      });
      await this.persist();
      return workflow;
    }
    workflow.plan.summary = planOutput!;

    // ── Assignment: capability-aware routing over the org template ────────
    const subtaskSpecs = this.deriveSubtasks(workflow);
    for (const spec of subtaskSpecs) {
      const routing = routeToDepartment({ departmentHint: this.roleDepartments[spec.role], description: spec.title });
      // The workforce instantiates profiles as {companyId}:{department}:{role-slug}.
      const agentId = `${companyId}:${profileIdFor(routing.departmentId, routing.candidates[0]?.role ?? spec.role)}`;
      workflow.plan.subtasks.push({
        subtaskId: randomUUID(),
        role: spec.role,
        departmentId: routing.departmentId,
        agentId,
        title: spec.title,
        status: "queued",
        output: null,
      });
    }
    workflow.status = "executing";
    await this.persist();

    // ── Concurrent execution through the workforce's admission gates ──────
    const subtasks = workflow.plan.subtasks;
    let failures = 0;
    for (let index = 0; index < subtasks.length; index += this.maxConcurrent) {
      const batch = subtasks.slice(index, index + this.maxConcurrent);
      await Promise.all(
        batch.map(async (subtask) => {
          subtask.status = "running";
          await this.persist();
          try {
            // Real admission: tool scope, budget, idempotency ledger.
            const task = await this.workforce.createTask(companyId, subtask.agentId, subtask.title, `dev-workflow ${workflow.workflowId}`);
            await this.workforce.admit(companyId, subtask.agentId, task.taskId, `devwf:${workflow.workflowId}:${subtask.subtaskId}`, "generation");
            const outcome = await this.hub.routeAndGenerateText({
              request: {
                messages: [
                  {
                    role: "user",
                    content: [
                      `You are the ${subtask.role.replace(/-/g, " ")} for the task "${title}".`,
                      `Your subtask: ${subtask.title}`,
                      planOutput ? `Plan:\n${planOutput}` : "",
                      "Produce the concrete change for this subtask (files, code or notes). Be brief.",
                    ]
                      .filter(Boolean)
                      .join("\n"),
                  },
                ],
              },
            });
            if (!outcome.ok || !outcome.content) {
              throw new Error(outcome.detail ?? "generation returned no content");
            }
            subtask.output = outcome.content;
            subtask.status = "completed";
            await this.workforce.completeTask(companyId, task.taskId, `completed: ${subtask.title}`);
          } catch (error) {
            subtask.status = "failed";
            subtask.error = error instanceof Error ? error.message : String(error);
            failures += 1;
          }
          await this.persist();
        }),
      );
    }
    workflow.audit.push({
      at: new Date().toISOString(),
      stage: "executing",
      detail: `${subtasks.length - failures}/${subtasks.length} subtasks completed (concurrency ${this.maxConcurrent})`,
    });

    // ── Verification (injectable executor; honest pending without one) ────
    if (this.verificationExecutor) {
      try {
        const results = await this.verificationExecutor.run(workflow.verification.checks, { companyId, workflowId: workflow.workflowId });
        workflow.verification.results = results;
        workflow.verification.state = results.every((result) => result.ok) ? "passed" : "failed";
      } catch (error) {
        workflow.verification.state = "failed";
        workflow.verification.results = [
          { check: "executor", ok: false, detail: error instanceof Error ? error.message : String(error) },
        ];
      }
    }
    // else: state stays "pending-executor" — reported honestly, never a fake pass.

    // ── Review stage (real generation by the code-reviewer role) ──────────
    workflow.status = "reviewing";
    await this.persist();
    try {
      const reviewerDepartment = this.roleDepartments[workflow.review.reviewerRole];
      const reviewerAgentId = `${companyId}:${profileIdFor(
        reviewerDepartment,
        routeToDepartment({ departmentHint: reviewerDepartment, description: "code review" }).candidates[0]?.role ?? "Code Reviewer",
      )}`;
      const reviewTask = await this.workforce.createTask(companyId, reviewerAgentId, `Review: ${title}`, `dev-workflow ${workflow.workflowId}`);
      await this.workforce.admit(companyId, reviewerAgentId, reviewTask.taskId, `devwf:${workflow.workflowId}:review`, "generation");
      const outputs = subtasks.filter((subtask) => subtask.output).map((subtask) => `${subtask.role}: ${subtask.output!.slice(0, 400)}`);
      const outcome = await this.hub.routeAndGenerateText({
        request: {
          messages: [
            {
              role: "user",
              content: [
                `Review the following change set for the task "${title}".`,
                outputs.join("\n\n") || "(no subtask output available)",
                "List findings and give a verdict (approve / request-changes). Be brief.",
              ].join("\n"),
            },
          ],
        },
      });
      if (outcome.ok && outcome.content) {
        workflow.review.summary = outcome.content.slice(0, 2000);
        workflow.review.verdict = outcome.content.toLowerCase().includes("request-changes") ? "request-changes" : "approve";
        await this.workforce.completeTask(companyId, reviewTask.taskId, "review completed");
      } else {
        workflow.review.verdict = "review-unavailable";
        workflow.audit.push({ at: new Date().toISOString(), stage: "reviewing", detail: `review generation failed: ${outcome.detail ?? "no content"}` });
      }
    } catch (error) {
      workflow.review.verdict = "review-unavailable";
      workflow.audit.push({
        at: new Date().toISOString(),
        stage: "reviewing",
        detail: `review failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    // ── Change set + protected-action gating ──────────────────────────────
    workflow.changeSet.summary = `${subtasks.filter((subtask) => subtask.status === "completed").length} subtask change(s) for "${title}"`;
    workflow.changeSet.files = this.deriveFiles(planOutput ?? "");
    workflow.changeSet.notes = [
      `verification: ${workflow.verification.state}`,
      `review verdict: ${workflow.review.verdict ?? "pending"}`,
    ];
    if (options.requestPublishApproval && this.approvals) {
      try {
        const request = await this.approvals.createRequest({
          companyId,
          actionClass: "public-publishing",
          description: `Merge/publish change set for dev workflow ${workflow.workflowId}: ${title}`,
          requestedBy,
        });
        workflow.approval = { requestId: request.requestId, actionClass: "public-publishing", requested: true };
        workflow.audit.push({ at: new Date().toISOString(), stage: "approval", detail: `approval request ${request.requestId} created (workflow does NOT merge by itself)` });
      } catch (error) {
        workflow.audit.push({
          at: new Date().toISOString(),
          stage: "approval",
          detail: `approval request failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }

    workflow.status = failures === subtasks.length && subtasks.length > 0 ? "failed" : "ready-for-review";
    workflow.updatedAt = new Date().toISOString();
    await this.persist();
    this.log(`dev-workflow ${workflow.workflowId}: ${workflow.status}`);
    return workflow;
  }

  /** Derives subtask titles from the plan (one per numbered step, capped at 6). */
  private deriveSubtasks(workflow: DevWorkflowRecord): Array<{ role: DevRole; title: string }> {
    const steps = (workflow.plan.summary ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^\d+[.)]/.test(line))
      .map((line) => line.replace(/^\d+[.)]\s*/, ""))
      .filter((line) => line.length > 0)
      .slice(0, 6);
    if (steps.length === 0) {
      return [{ role: "backend-engineer", title: `Implement: ${workflow.title}` }];
    }
    const roleForStep = (step: string, index: number): DevRole => {
      const routing = routeToDepartment({ description: step });
      const map: Record<string, DevRole> = {
        research: "researcher",
        engineering: index === 0 ? "architect" : "backend-engineer",
        quality: "qa-engineer",
        data: "backend-engineer",
        documentation: "backend-engineer",
        coordination: "planner",
      };
      return map[routing.departmentId] ?? "backend-engineer";
    };
    return steps.map((step, index) => ({ role: roleForStep(step, index), title: step.slice(0, 160) }));
  }

  /** Extracts file paths mentioned in the plan for the reviewable change set. */
  private deriveFiles(plan: string): string[] {
    const matches = plan.match(/[\w./-]+\.(?:ts|tsx|js|json|md|ya?ml|py|sql)/g) ?? [];
    return [...new Set(matches)].slice(0, 20);
  }

  private async persist(): Promise<void> {
    if (!this.statePath) return;
    const snapshot = JSON.stringify(this.state, null, 2);
    this.writeChain = this.writeChain.then(async () => {
      try {
        await fs.mkdir(path.dirname(this.statePath!), { recursive: true });
        const temporary = `${this.statePath}.${process.pid}.tmp`;
        await fs.writeFile(temporary, snapshot, { encoding: "utf8", mode: 0o600 });
        await fs.rename(temporary, this.statePath!);
      } catch (error) {
        this.log(`dev-workflow: state persist failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    await this.writeChain;
  }
}

