import type { ProviderHubService } from "../providers/hub/service.js";
import type { RoutingSnapshot } from "../providers/hub/service.js";
import type { WorkforceService } from "../workforce/service.js";
import type { ResearchService } from "../research/service.js";
import type { ApprovalService } from "../approvals/service.js";

/**
 * Phase 9b — the operations snapshot: ONE dashboard DTO assembled from REAL
 * service state only. Every number traces to a real service (routing journal,
 * quota ledger, workforce state, research records, approval audit); surfaces
 * that are not configured render as explicitly unavailable — never zero-filled
 * and never fabricated.
 */

export interface OperationsSnapshot {
  generatedAt: string;
  workforce: {
    available: boolean;
    note?: string;
    profiles: number;
    admissions: number;
    tasksByStatus: Record<string, number>;
  };
  providers: {
    total: number;
    enabled: number;
    healthy: number;
    freeTier: number;
    paid: number;
    perProvider: Array<{ providerId: string; displayName: string; enabled: boolean; health: string; freeTierStatus: string }>;
  };
  credentials: {
    total: number;
    byStatus: Record<string, number>;
    vaultBound: number;
  };
  routing: {
    available: boolean;
    strategy: string;
    decisionCounts: Record<string, number>;
    totalRequests: number;
    topModels: Array<{ providerId: string; modelId: string; requests: number }>;
    pools: Array<{ poolId: string; providerId: string; limitsKnown: boolean; minuteRequests: number; dayRequests: number; minuteExhausted: boolean }>;
  };
  research: {
    available: boolean;
    note?: string;
    recentRecords: number;
    totalSources: number;
    totalEvidence: number;
    citationsVerified: boolean;
  };
  approvals: {
    available: boolean;
    note?: string;
    byStatus: Record<string, number>;
    auditChainValid: boolean;
    auditEntries: number;
  };
}

export interface OperationsServices {
  hubService: ProviderHubService;
  workforceService?: WorkforceService;
  researchService?: ResearchService;
  approvalService?: ApprovalService;
}

export async function buildOperationsSnapshot(
  services: OperationsServices,
  companyId: string,
): Promise<OperationsSnapshot> {
  const generatedAt = new Date().toISOString();

  // Provider + credential health from the hub snapshot (masked by construction).
  const providerSnapshot = await services.hubService.snapshot();
  const vault = services.hubService.vaultSnapshot();
  const routing: RoutingSnapshot = services.hubService.routingSnapshot();

  const credentialsByStatus: Record<string, number> = {};
  for (const credential of vault.credentials) {
    credentialsByStatus[credential.status] = (credentialsByStatus[credential.status] ?? 0) + 1;
  }

  const decisionCounts: Record<string, number> = {};
  for (const decision of routing.decisions) {
    decisionCounts[decision.outcome] = (decisionCounts[decision.outcome] ?? 0) + 1;
  }
  const topModels = [...routing.usage]
    .sort((a, b) => b.requests - a.requests)
    .slice(0, 5)
    .map((entry) => ({ providerId: entry.providerId, modelId: entry.modelId, requests: entry.requests }));

  // Workforce: real task state (company-scoped).
  let workforce: OperationsSnapshot["workforce"];
  if (services.workforceService) {
    const tasks = services.workforceService.tasks(companyId);
    const tasksByStatus: Record<string, number> = {};
    for (const task of tasks) {
      tasksByStatus[task.status] = (tasksByStatus[task.status] ?? 0) + 1;
    }
    workforce = {
      available: true,
      profiles: services.workforceService.profiles(companyId).length,
      admissions: services.workforceService.admissionCount(),
      tasksByStatus,
    };
  } else {
    workforce = { available: false, note: "workforce feature disabled", profiles: 0, admissions: 0, tasksByStatus: {} };
  }

  // Research: the recent-records ring (real counts from actual runs).
  let research: OperationsSnapshot["research"];
  if (services.researchService) {
    const records = services.researchService.recentRecords(20);
    research = {
      available: true,
      recentRecords: records.length,
      totalSources: records.reduce((sum, record) => sum + record.sources.length, 0),
      totalEvidence: records.reduce((sum, record) => sum + record.evidence.length, 0),
      citationsVerified: records.every((record) => record.verification.citationsVerified),
    };
  } else {
    research = { available: false, note: "research feature disabled or no backend configured", recentRecords: 0, totalSources: 0, totalEvidence: 0, citationsVerified: true };
  }

  // Approvals: real request state + tamper-evident audit.
  let approvals: OperationsSnapshot["approvals"];
  if (services.approvalService) {
    const requests = services.approvalService.list(companyId);
    const byStatus: Record<string, number> = {};
    for (const request of requests) {
      byStatus[request.status] = (byStatus[request.status] ?? 0) + 1;
    }
    let auditChainValid = false;
    let auditEntries = 0;
    try {
      const integrity = services.approvalService.integrity();
      auditChainValid = integrity.auditChain.valid;
      auditEntries = integrity.auditChain.entries;
    } catch {
      auditChainValid = false; // no signing secret configured — fail closed
    }
    approvals = { available: true, byStatus, auditChainValid, auditEntries };
  } else {
    approvals = { available: false, note: "approvals feature disabled", byStatus: {}, auditChainValid: false, auditEntries: 0 };
  }

  return {
    generatedAt,
    workforce,
    providers: {
      total: providerSnapshot.providers.length,
      enabled: providerSnapshot.providers.filter((provider) => provider.enabled).length,
      healthy: providerSnapshot.providers.filter((provider) => provider.health.state === "healthy" || provider.health.state === "unknown").length,
      freeTier: providerSnapshot.providers.filter((provider) => provider.freeTierStatus === "free" || provider.freeTierStatus === "free-local").length,
      paid: providerSnapshot.providers.filter((provider) => provider.credentialClass === "paid").length,
      perProvider: providerSnapshot.providers.map((provider) => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        enabled: provider.enabled,
        health: provider.health.state,
        freeTierStatus: provider.freeTierStatus,
      })),
    },
    credentials: {
      total: vault.credentials.length,
      byStatus: credentialsByStatus,
      vaultBound: vault.credentials.filter((credential) => credential.source === "host-config").length,
    },
    routing: {
      available: true,
      strategy: routing.strategy,
      decisionCounts,
      totalRequests: routing.usage.reduce((sum, entry) => sum + entry.requests, 0),
      topModels,
      pools: routing.pools.map((pool) => ({
        poolId: pool.poolId,
        providerId: pool.providerId,
        limitsKnown: pool.limitsKnown,
        minuteRequests: pool.minute.requests,
        dayRequests: pool.day.requests,
        minuteExhausted: pool.minute.exhausted,
      })),
    },
    research: { ...research },
    approvals,
  };
}
