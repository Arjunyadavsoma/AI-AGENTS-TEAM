import { describe, expect, it } from "vitest";

import { blueprintFor, ORG_TEMPLATE } from "./template.js";
import { profileIdFor, routeToDepartment } from "./capability-routing.js";

/**
 * Phase 12 — capability-aware task routing: pure functions over the approved
 * org template, so routing never promises a capability a profile lacks.
 */
describe("capability routing", () => {
  it("routes an explicit department hint to that department", () => {
    const routing = routeToDepartment({ departmentHint: "quality", description: "anything" });
    expect(routing.departmentId).toBe("quality");
    expect(routing.reason).toContain("explicit department hint");
    expect(routing.candidates.length).toBe(ORG_TEMPLATE.find((d) => d.departmentId === "quality")!.roles.length);
  });

  it("ignores invalid department hints and falls back to the description signal", () => {
    const routing = routeToDepartment({ departmentHint: "nonexistent", description: "write the user guide and knowledge base article" });
    expect(routing.departmentId).toBe("documentation");
  });

  it("routes capability tags through the role blueprints (no invented capabilities)", () => {
    const routing = routeToDepartment({ requiredCapabilities: ["research"], description: "" });
    expect(routing.departmentId).toBe("research");
    for (const candidate of routing.candidates) {
      // Every candidate role actually holds the promised capability.
      expect(candidate.capabilities).toContain("research");
      const blueprint = blueprintFor(candidate.departmentId, candidate.role);
      expect(blueprint.defaultTools).toEqual(candidate.capabilities);
    }
  });

  it("routes memory-read capability to a department whose profiles can read memory", () => {
    const routing = routeToDepartment({ requiredCapabilities: ["memory-read"], description: "" });
    expect(routing.candidates.every((candidate) => candidate.capabilities.includes("memory-read"))).toBe(true);
  });

  it("keyword-matches the description against department remits", () => {
    expect(routeToDepartment({ description: "fix the failing regression tests" }).departmentId).toBe("quality");
    expect(routeToDepartment({ description: "refactor the backend API module" }).departmentId).toBe("engineering");
    expect(routeToDepartment({ description: "collect usage metrics and report" }).departmentId).toBe("data");
  });

  it("falls back to coordination with an honest default reason", () => {
    const routing = routeToDepartment({ description: "" });
    expect(routing.departmentId).toBe("coordination");
    expect(routing.reason).toContain("default");
  });

  it("builds profile ids matching the workforce instantiation convention", () => {
    expect(profileIdFor("engineering", "Implementation Engineer")).toBe("engineering:implementation-engineer");
  });
});
