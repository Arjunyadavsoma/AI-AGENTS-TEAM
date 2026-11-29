import { useState, type CSSProperties } from "react";
import { usePluginAction, usePluginData, type PluginPageProps } from "@paperclipai/plugin-sdk/ui";

/**
 * Provider Hub (Phase 4): the administration page for the multi-provider AI
 * hub. Reads provider snapshots via the plugin bridge (real backend data:
 * activation, credential status — masked only —, health, models, quota
 * scope + published limits) plus the routing snapshot (decisions, usage
 * rollups, pool quota, in-flight), and triggers real backend actions:
 * test connection, provider enable/disable (audited), refresh models,
 * per-credential validate and enable/disable, routing preview. No API keys
 * are ever displayed.
 */

interface MaskedCredentialView {
  id: string;
  label: string;
  source: string;
  poolId: string;
  enabled: boolean;
  status: string;
  maskedPreview: string | null;
  lastValidatedAt?: string;
  lastError?: string;
}

interface ProviderSummaryView {
  providerId: string;
  displayName: string;
  credentialClass: string;
  freeTierStatus: string;
  paymentRequired: boolean;
  enabled: boolean;
  enabledBy: string;
  credential: { configured: boolean; maskedPreview: string | null; reference: string };
  credentials: MaskedCredentialView[];
  health: { state: string; lastErrorCategory?: string | null };
  models: { total: number; freeTierEligible: number };
  quotaScope: { level: string; description: string };
  quotaLimits: {
    requestsPerMinute?: number;
    requestsPerDay?: number;
    tokensPerMinute?: number;
    tokensPerDay?: number;
    note: string;
  } | null;
  dataUseTerms: { trainsOnContent: string | boolean; summary: string };
  verification: { verifiedAt: string; docsUrl: string };
  paidAuthorization: { authorized: boolean; reason?: string } | null;
  notes: string[];
}

interface SnapshotView {
  generatedAt: string;
  providers: ProviderSummaryView[];
}

interface PoolQuotaView {
  poolId: string;
  providerId: string;
  scopeLevel: string;
  limitsKnown: boolean;
  limits: { requestsPerMinute?: number; requestsPerDay?: number; tokensPerDay?: number } | null;
  minute: { windowKey: string; requests: number; tokens: number; exhausted: boolean };
  day: { windowKey: string; requests: number; tokens: number; exhausted: boolean };
  credentialIds: string[];
}

interface RoutingView {
  decisions: Array<{
    id: string;
    at: string;
    strategy: string;
    providerId: string;
    modelId: string;
    outcome: string;
    reason: string;
  }>;
  usage: Array<{ providerId: string; modelId: string; requests: number; inputTokens: number; outputTokens: number }>;
  pools: PoolQuotaView[];
  inFlight: Array<{ credentialId: string; inFlight: number; poolId: string; poolInFlight: number }>;
  strategy: string;
}

interface ApprovalsView {
  requests: Array<{
    requestId: string;
    actionClass: string;
    description: string;
    requestedBy: string;
    status: string;
    decidedBy?: string;
    expiresAt: string;
  }>;
  integrity: { auditChain: { valid: boolean; entries: number }; fileSeal: boolean | null };
}

const CLASS_BADGES: Record<string, string> = {
  free: "#1a7f37",
  "free-local": "#6b7280",
  paid: "#b35900",
  unknown: "#9a6700",
};

const OUTCOME_COLORS: Record<string, string> = {
  selected: "#1a7f37",
  "fell-back": "#9a6700",
  blocked: "#b35900",
  failed: "#cf222e",
  cancelled: "#6e7781",
  exhausted: "#8250df",
};

export function ProviderHubPage(_props: PluginPageProps) {
  const providersQuery = usePluginData<SnapshotView>("providers", {});
  const routingQuery = usePluginData<RoutingView>("routing", {});
  const approvalsQuery = usePluginData<ApprovalsView>("approvals", {});
  const testConnection = usePluginAction("test-connection");
  const setProviderEnabled = usePluginAction("set-provider-enabled");
  const refreshModels = usePluginAction("refresh-models");
  const validateCredential = usePluginAction("validate-credential");
  const setCredentialEnabled = usePluginAction("set-credential-enabled");
  const approvalRequest = usePluginAction("approval-request");
  const approvalDecide = usePluginAction("approval-decide");
  const [pending, setPending] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  async function run(
    label: string,
    action: (params: Record<string, unknown>) => Promise<unknown>,
    params: Record<string, unknown>,
  ): Promise<void> {
    setPending(label);
    setMessage(null);
    try {
      const result = (await action(params)) as { ok?: boolean; detail?: string; enabled?: boolean } | undefined;
      const detail =
        result && typeof result.ok === "boolean"
          ? `${result.ok ? "ok" : "failed"}${result.detail ? ` — ${result.detail}` : ""}`
          : result && typeof result.enabled === "boolean"
            ? `enabled: ${result.enabled}`
            : "done";
      setMessage(`${label}: ${detail}`);
      await providersQuery.refresh?.();
      await routingQuery.refresh?.();
    } catch (error) {
      setMessage(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setPending(null);
    }
  }

  async function runApproval(
    label: string,
    action: (params: Record<string, unknown>) => Promise<unknown>,
    params: Record<string, unknown>,
  ): Promise<void> {
    setPending(label);
    setMessage(null);
    try {
      await action(params);
      setMessage(`${label}: done`);
      await approvalsQuery.refresh?.();
    } catch (error) {
      setMessage(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setPending(null);
    }
  }

  const providers = providersQuery.data?.providers ?? [];
  const routing = routingQuery.data;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, padding: 16, fontFamily: "inherit" }}>
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "baseline",
          justifyContent: "space-between",
        }}
      >
        <h2 style={{ margin: 0, fontSize: 20 }}>Provider Hub — AI Workforce Platform</h2>
        <button
          onClick={() => {
            void providersQuery.refresh?.();
            void routingQuery.refresh?.();
          }}
          disabled={providersQuery.loading}
          style={buttonStyle}
        >
          {providersQuery.loading ? "Loading…" : "Refresh"}
        </button>
      </header>

      {providersQuery.error ? (
        <div role="alert" style={{ ...panelStyle, borderColor: "#cf222e" }}>
          Failed to load providers: {String(providersQuery.error)}
        </div>
      ) : null}
      {message ? <div style={panelStyle}>{message}</div> : null}

      <p style={{ margin: 0, color: "#57606a", fontSize: 13 }}>
        {providers.length} verified providers · facts verified 2026-11-29 from official documentation · paid providers
        stay disabled by default and require explicit, signed authorization before any paid request · automatic routing
        is free-tier only.
      </p>

      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {providers.map((provider) => (
          <article key={provider.providerId} style={cardStyle}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <strong style={{ fontSize: 15 }}>{provider.displayName}</strong>
              <span style={{ ...badgeStyle, background: CLASS_BADGES[provider.freeTierStatus] ?? "#6b7280" }}>
                {provider.freeTierStatus}
              </span>
              {provider.credentialClass === "paid" ? (
                <span style={{ ...badgeStyle, background: "#b35900" }}>paid · authorization required</span>
              ) : null}
              <span style={{ ...badgeStyle, background: provider.enabled ? "#1a7f37" : "#6e7781" }}>
                {provider.enabled ? "enabled" : "disabled"}
              </span>
              <span style={{ ...badgeStyle, background: "#0969da" }}>{provider.health.state}</span>
              <span style={{ marginLeft: "auto", color: "#57606a", fontSize: 12 }}>
                quota: {provider.quotaScope.level} · verified {provider.verification.verifiedAt}
              </span>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 16, marginTop: 8, fontSize: 13, color: "#333" }}>
              <span>
                credential:{" "}
                {provider.credential.configured
                  ? (provider.credential.maskedPreview ?? "configured")
                  : `not configured (${provider.credential.reference})`}
              </span>
              <span>
                models: {provider.models.total} ({provider.models.freeTierEligible} free-tier)
              </span>
              <span>
                published limits:{" "}
                {provider.quotaLimits
                  ? `${provider.quotaLimits.requestsPerMinute ?? "?"} RPM / ${provider.quotaLimits.requestsPerDay ?? "?"} RPD` +
                    (provider.quotaLimits.tokensPerDay ? ` / ${(provider.quotaLimits.tokensPerDay / 1000).toFixed(0)}K tokens/day` : "")
                  : "unknown — runtime-enforced (429 handling)"}
              </span>
              <span>
                trains on content:{" "}
                {provider.dataUseTerms.trainsOnContent === true
                  ? "yes (free tier)"
                  : provider.dataUseTerms.trainsOnContent === false
                    ? "no"
                    : "unknown"}
              </span>
            </div>

            {provider.credentials.length > 0 ? (
              <div style={{ marginTop: 10, borderTop: "1px solid #eaeef2", paddingTop: 8 }}>
                <div style={{ fontSize: 12, color: "#57606a", marginBottom: 6 }}>
                  credentials ({provider.credentials.length}) — same pool = shared quota (keys never multiply capacity)
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {provider.credentials.map((credential) => (
                    <div
                      key={credential.id}
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        gap: 8,
                        alignItems: "center",
                        fontSize: 12,
                        color: "#333",
                      }}
                    >
                      <span style={{ ...badgeStyle, background: credential.enabled ? "#1a7f37" : "#6e7781" }}>
                        {credential.enabled ? "on" : "off"}
                      </span>
                      <strong>{credential.label}</strong>
                      <code style={{ background: "#f6f8fa", padding: "1px 6px", borderRadius: 4 }}>
                        {credential.maskedPreview ?? credential.id}
                      </code>
                      <span style={{ color: "#57606a" }}>pool: {credential.poolId}</span>
                      <span
                        style={{
                          ...badgeStyle,
                          background:
                            credential.status === "valid"
                              ? "#1a7f37"
                              : credential.status === "invalid" || credential.status === "unresolvable"
                                ? "#b35900"
                                : "#6e7781",
                        }}
                      >
                        {credential.status}
                      </span>
                      <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                        <button
                          style={buttonStyle}
                          disabled={pending !== null}
                          onClick={() =>
                            void run("validate-credential", validateCredential, { credentialId: credential.id })
                          }
                        >
                          Validate
                        </button>
                        <button
                          style={buttonStyle}
                          disabled={pending !== null}
                          onClick={() =>
                            void run("set-credential-enabled", setCredentialEnabled, {
                              credentialId: credential.id,
                              enabled: !credential.enabled,
                            })
                          }
                        >
                          {credential.enabled ? "Disable" : "Enable"}
                        </button>
                      </span>
                      {credential.lastError ? (
                        <span style={{ color: "#b35900", width: "100%" }}>{credential.lastError}</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {provider.paidAuthorization && !provider.paidAuthorization.authorized ? (
              <div style={{ marginTop: 8, fontSize: 12, color: "#b35900" }}>
                paid authorization: {provider.paidAuthorization.reason ?? "not granted"} — grant via the
                paid-authorization CLI before any paid use
              </div>
            ) : null}

            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
              <button
                style={buttonStyle}
                disabled={pending !== null}
                onClick={() =>
                  void run("test-connection", testConnection, { providerId: provider.providerId })
                }
              >
                {pending === "test-connection" ? "Testing…" : "Test connection"}
              </button>
              <button
                style={buttonStyle}
                disabled={pending !== null}
                onClick={() =>
                  void run("set-provider-enabled", setProviderEnabled, {
                    providerId: provider.providerId,
                    enabled: !provider.enabled,
                  })
                }
              >
                {provider.enabled ? "Disable" : "Enable"}
              </button>
              <button
                style={buttonStyle}
                disabled={pending !== null}
                onClick={() =>
                  void run("refresh-models", refreshModels, { providerId: provider.providerId })
                }
              >
                Refresh models
              </button>
              <button
                style={linkStyle}
                onClick={() => setExpanded(expanded === provider.providerId ? null : provider.providerId)}
              >
                {expanded === provider.providerId ? "Hide details" : "Details"}
              </button>
            </div>

            {expanded === provider.providerId ? (
              <div style={{ marginTop: 12, borderTop: "1px solid #d0d7de", paddingTop: 12, fontSize: 13 }}>
                <p style={{ marginTop: 0 }}>{provider.quotaScope.description}</p>
                {provider.quotaLimits ? <p>{provider.quotaLimits.note}</p> : null}
                <p>{provider.dataUseTerms.summary}</p>
                {provider.notes.length > 0 ? (
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {provider.notes.map((note, index) => (
                      <li key={index}>{note}</li>
                    ))}
                  </ul>
                ) : null}
                <a href={provider.verification.docsUrl} target="_blank" rel="noreferrer">
                  Official documentation
                </a>
              </div>
            ) : null}
          </article>
        ))}
      </div>

      <section style={cardStyle}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>Approvals</h3>
          <span style={{ ...badgeStyle, background: "#0969da" }}>
            audit: {approvalsQuery.data?.integrity.auditChain.valid ? "verified" : "unverified"}
          </span>
          <span style={{ color: "#57606a", fontSize: 12 }}>
            internal work is autonomous; sensitive action classes require approval
          </span>
        </div>
        {approvalsQuery.error ? (
          <div style={{ marginTop: 8, fontSize: 12, color: "#57606a" }}>Approvals unavailable: {String(approvalsQuery.error)}</div>
        ) : (approvalsQuery.data?.requests ?? []).length === 0 ? (
          <div style={{ marginTop: 8, fontSize: 12, color: "#57606a" }}>No approval requests yet.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 10 }}>
            {(approvalsQuery.data?.requests ?? []).slice(0, 10).map((request) => (
              <div key={request.requestId} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", fontSize: 12 }}>
                <span
                  style={{
                    ...badgeStyle,
                    background: request.status === "approved" ? "#1a7f37" : request.status === "pending" ? "#9a6700" : "#cf222e",
                  }}
                >
                  {request.status}
                </span>
                <strong>{request.actionClass}</strong>
                <span style={{ color: "#333", flex: 1, minWidth: 200 }}>{request.description.slice(0, 120)}</span>
                <span style={{ color: "#57606a" }}>by {request.requestedBy}</span>
                {request.status === "pending" ? (
                  <span style={{ display: "flex", gap: 6 }}>
                    <button
                      style={buttonStyle}
                      disabled={pending !== null}
                      onClick={() =>
                        void runApproval("approval-decide", approvalDecide, {
                          requestId: request.requestId,
                          decision: "approved",
                        })
                      }
                    >
                      Approve
                    </button>
                    <button
                      style={buttonStyle}
                      disabled={pending !== null}
                      onClick={() =>
                        void runApproval("approval-decide", approvalDecide, {
                          requestId: request.requestId,
                          decision: "denied",
                        })
                      }
                    >
                      Deny
                    </button>
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>

      <section style={cardStyle}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>Routing &amp; quota</h3>
          <span style={{ ...badgeStyle, background: "#0969da" }}>
            strategy: {routing?.strategy ?? "free-first"}
          </span>
          <span style={{ color: "#57606a", fontSize: 12 }}>
            automatic routing is free-tier only — paid escalation does not exist
          </span>
        </div>

        {routing ? (
          <>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 10 }}>
              {routing.pools.length === 0 ? (
                <div style={{ fontSize: 12, color: "#57606a" }}>No quota pools yet (no credentials configured).</div>
              ) : (
                routing.pools.map((pool) => (
                  <div
                    key={pool.poolId}
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: 10,
                      fontSize: 12,
                      color: "#333",
                      borderBottom: "1px solid #eaeef2",
                      paddingBottom: 6,
                    }}
                  >
                    <strong style={{ minWidth: 140 }}>{pool.poolId}</strong>
                    <span style={{ color: "#57606a" }}>
                      {pool.providerId} · {pool.scopeLevel} · {pool.credentialIds.length} credential(s)
                    </span>
                    <span>
                      minute: {pool.minute.requests}
                      {pool.limits?.requestsPerMinute !== undefined ? `/${pool.limits.requestsPerMinute}` : ""}
                      {pool.minute.exhausted ? " (exhausted)" : ""}
                    </span>
                    <span>
                      day: {pool.day.requests}
                      {pool.limits?.requestsPerDay !== undefined ? `/${pool.limits.requestsPerDay}` : ""}
                      {pool.day.exhausted ? " (exhausted)" : ""}
                    </span>
                    <span>
                      {pool.limitsKnown
                        ? `tokens/day: ${pool.day.tokens}${pool.limits?.tokensPerDay !== undefined ? `/${pool.limits.tokensPerDay}` : ""}`
                        : "limits unknown — runtime-enforced"}
                    </span>
                  </div>
                ))
              )}
            </div>

            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 12, color: "#57606a", marginBottom: 6 }}>
                recent routing decisions (newest first)
              </div>
              {routing.decisions.length === 0 ? (
                <div style={{ fontSize: 12, color: "#57606a" }}>No routing decisions recorded yet.</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {routing.decisions.slice(0, 20).map((decision) => (
                    <div
                      key={decision.id}
                      style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: 12, color: "#333" }}
                    >
                      <span style={{ color: "#8b949e", minWidth: 60 }}>{decision.at.slice(11, 19)}</span>
                      <span
                        style={{ ...badgeStyle, background: OUTCOME_COLORS[decision.outcome] ?? "#6e7781" }}
                      >
                        {decision.outcome}
                      </span>
                      <span>
                        {decision.providerId}/{decision.modelId}
                      </span>
                      <span style={{ color: "#57606a" }}>{decision.strategy}</span>
                      <span style={{ color: "#57606a", flex: 1, minWidth: 200 }}>{decision.reason}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : (
          <div style={{ marginTop: 8, fontSize: 12, color: "#57606a" }}>Loading routing analytics…</div>
        )}
      </section>
    </div>
  );
}

const cardStyle: CSSProperties = {
  border: "1px solid #d0d7de",
  borderRadius: 8,
  padding: 14,
  background: "#fff",
};

const panelStyle: CSSProperties = {
  border: "1px solid #d0d7de",
  borderRadius: 8,
  padding: 10,
  background: "#f6f8fa",
  fontSize: 13,
};

const badgeStyle: CSSProperties = {
  color: "#fff",
  borderRadius: 999,
  fontSize: 11,
  padding: "2px 8px",
};

const buttonStyle: CSSProperties = {
  border: "1px solid #d0d7de",
  borderRadius: 6,
  background: "#f6f8fa",
  padding: "4px 10px",
  fontSize: 13,
  cursor: "pointer",
};

const linkStyle: CSSProperties = {
  ...buttonStyle,
  background: "transparent",
  border: "none",
  color: "#0969da",
  textDecoration: "underline",
};
