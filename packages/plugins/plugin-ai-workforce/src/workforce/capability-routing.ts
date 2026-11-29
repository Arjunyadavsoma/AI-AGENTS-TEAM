import { blueprintFor, ORG_TEMPLATE } from "./template.js";

/**
 * Phase 12 — capability-aware task routing: maps a task's required
 * capabilities (or its natural-language description) onto the workforce's
 * departments and roles. This is the routing the native agent tools use to
 * delegate work: the host agent states what the task needs, and the router
 * picks the workforce profile that owns those capabilities. Routing is a
 * pure function over the approved org template — no profile is invented.
 */

export interface RoutingCandidate {
  departmentId: string;
  departmentName: string;
  role: string;
  /** Role blueprint capabilities (tools the profile may use). */
  capabilities: string[];
  score: number;
}

/** Keywords each department owns (derived from the approved template's remit). */
const DEPARTMENT_CAPABILITIES: Record<string, string[]> = {
  research: ["research", "search", "sources", "citations", "literature", "verification", "evidence"],
  engineering: ["code", "implementation", "engineering", "refactor", "integration", "architecture", "api", "backend", "frontend", "bug", "feature", "migration", "docker", "deploy"],
  quality: ["test", "testing", "qa", "review", "quality", "regression", "audit", "release"],
  data: ["data", "analysis", "metrics", "forecast", "statistics", "telemetry", "usage"],
  documentation: ["documentation", "docs", "report", "writing", "summar", "knowledge", "changelog"],
  coordination: ["plan", "planning", "coordinate", "orchestrat", "delegate", "escalat", "schedule", "priority"],
};

/** The explicit capability tags a caller can pass (matched against role tools). */
const TOOL_CAPABILITY_MAP: Record<string, "generation" | "memory-write" | "memory-read" | "research"> = {
  generation: "generation",
  "memory-write": "memory-write",
  "memory-read": "memory-read",
  memory: "memory-read",
  research: "research",
};

export interface RoutingInput {
  /** Explicit capability requirements, e.g. ["research", "memory-read"]. */
  requiredCapabilities?: string[];
  /** Free-text task description (keyword-matched against department remits). */
  description?: string;
  /** An explicit department hint wins when valid. */
  departmentHint?: string;
}

export function routeToDepartment(input: RoutingInput): { departmentId: string; reason: string; candidates: RoutingCandidate[] } {
  const scores = new Map<string, { score: number; reasons: string[] }>();
  for (const department of ORG_TEMPLATE) {
    scores.set(department.departmentId, { score: 0, reasons: [] });
  }

  // 1. An explicit, valid department hint dominates.
  if (input.departmentHint && scores.has(input.departmentHint)) {
    const entry = scores.get(input.departmentHint)!;
    entry.score += 100;
    entry.reasons.push("explicit department hint");
  }

  // 2. Explicit capability requirements: tool tags map to blueprint tools;
  //    keyword tags map to department remits.
  for (const capability of input.requiredCapabilities ?? []) {
    const toolTag = TOOL_CAPABILITY_MAP[capability];
    if (toolTag) {
      for (const department of ORG_TEMPLATE) {
        if (department.roles.some((role) => blueprintTools(department.departmentId, role).includes(toolTag))) {
          const entry = scores.get(department.departmentId)!;
          entry.score += 25;
          entry.reasons.push(`requires ${capability}`);
        }
      }
      continue;
    }
    const keyword = capability.toLowerCase();
    for (const [departmentId, keywords] of Object.entries(DEPARTMENT_CAPABILITIES)) {
      if (keywords.some((entry) => entry.startsWith(keyword) || keyword.startsWith(entry))) {
        const entry = scores.get(departmentId)!;
        entry.score += 20;
        entry.reasons.push(`capability "${capability}" matches department remit`);
      }
    }
  }

  // 3. Description keywords (weak signal, many matches).
  const description = (input.description ?? "").toLowerCase();
  if (description.trim() !== "") {
    for (const [departmentId, keywords] of Object.entries(DEPARTMENT_CAPABILITIES)) {
      const hits = keywords.filter((keyword) => description.includes(keyword)).length;
      if (hits > 0) {
        const entry = scores.get(departmentId)!;
        entry.score += hits * 3;
        entry.reasons.push(`${hits} description keyword(s)`);
      }
    }
  }

  const ranked = [...scores.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .map(([departmentId, { score, reasons }]) => ({ departmentId, score, reasons }));
  const winner = ranked[0]!;
  // All-zero scores: no signal at all — coordination is the honest default.
  const defaultWinner = winner.score === 0 ? scores.get("coordination")! : winner;
  const winnerId = winner.score === 0 ? "coordination" : winner.departmentId;
  const template = ORG_TEMPLATE.find((department) => department.departmentId === winnerId)!;
  const reason =
    defaultWinner.reasons.length > 0
      ? `${template.name}: ${defaultWinner.reasons.join("; ")}`
      : `${template.name}: default (no matching signal)`;

  const candidates: RoutingCandidate[] = template.roles.map((role) => ({
    departmentId: template.departmentId,
    departmentName: template.name,
    role,
    capabilities: blueprintTools(template.departmentId, role),
    score: winner.score,
  }));
  return { departmentId: template.departmentId, reason, candidates };
}

/** The profile id the workforce instantiates for a department+role pair. */
export function profileIdFor(departmentId: string, role: string): string {
  return `${departmentId}:${role.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

function blueprintTools(departmentId: string, role: string): string[] {
  // The blueprint for (department, role) — mirrors the workforce service's
  // instantiation so routing never promises a capability a profile lacks.
  return blueprintFor(departmentId, role).defaultTools;
}
