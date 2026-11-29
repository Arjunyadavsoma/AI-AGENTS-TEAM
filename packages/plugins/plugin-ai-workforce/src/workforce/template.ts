import type { Department } from "./types.js";

/**
 * The approved organization template (roadmap Phase 7): six departments,
 * twenty-four roles, instantiated per company on demand. Every role maps to
 * a profile skeleton with explicit tools, budgets, memory access and task
 * boundaries — the service instantiates profiles from these definitions.
 */

export const ORG_TEMPLATE: Department[] = [
  {
    departmentId: "research",
    name: "Research",
    roles: ["Primary Researcher", "Source Verifier", "Literature Analyst", "Citation Editor"],
  },
  {
    departmentId: "engineering",
    name: "Software Engineering",
    roles: ["Implementation Engineer", "Systems Architect", "Integration Specialist", "Refactoring Engineer"],
  },
  {
    departmentId: "quality",
    name: "Quality and Review",
    roles: ["Code Reviewer", "Testing Engineer", "QA Analyst", "Release Auditor"],
  },
  {
    departmentId: "data",
    name: "Data and Analysis",
    roles: ["Data Analyst", "Metrics Engineer", "Forecasting Analyst", "Data Quality Steward"],
  },
  {
    departmentId: "documentation",
    name: "Documentation and Reporting",
    roles: ["Technical Writer", "Documentation Curator", "Reporting Agent", "Knowledge Editor"],
  },
  {
    departmentId: "coordination",
    name: "Coordination",
    roles: ["Task Coordinator", "Planning Orchestrator", "Escalation Manager", "Workforce Auditor"],
  },
];

export interface RoleBlueprint {
  departmentId: string;
  role: string;
  defaultTools: Array<"generation" | "memory-write" | "memory-read" | "research">;
  defaultConcurrency: number;
  defaultRequestsPerTask: number;
}

/** Tool and budget defaults per department (profiles instantiate from these). */
export function blueprintFor(departmentId: string, role: string): RoleBlueprint {
  const byDepartment: Record<string, Omit<RoleBlueprint, "departmentId" | "role">> = {
    research: { defaultTools: ["research", "memory-write", "memory-read", "generation"], defaultConcurrency: 1, defaultRequestsPerTask: 6 },
    engineering: { defaultTools: ["generation", "memory-read", "memory-write"], defaultConcurrency: 1, defaultRequestsPerTask: 4 },
    quality: { defaultTools: ["generation", "memory-read"], defaultConcurrency: 2, defaultRequestsPerTask: 3 },
    data: { defaultTools: ["generation", "memory-read", "memory-write"], defaultConcurrency: 1, defaultRequestsPerTask: 4 },
    documentation: { defaultTools: ["generation", "memory-read", "memory-write"], defaultConcurrency: 2, defaultRequestsPerTask: 3 },
    coordination: { defaultTools: ["generation", "memory-read"], defaultConcurrency: 2, defaultRequestsPerTask: 3 },
  };
  const base = byDepartment[departmentId] ?? byDepartment["coordination"]!;
  return { departmentId, role, ...base };
}

export function templateSummary(): { departments: number; roles: number } {
  return {
    departments: ORG_TEMPLATE.length,
    roles: ORG_TEMPLATE.reduce((sum, department) => sum + department.roles.length, 0),
  };
}
