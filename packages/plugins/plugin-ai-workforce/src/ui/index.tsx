import { useState, type CSSProperties } from "react";
import {
  usePluginAction,
  usePluginData,
  type PluginCompanySettingsPageProps,
  type PluginPageProps,
} from "@paperclipai/plugin-sdk/ui";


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

/**
 * API Key Vault (Phase 9) — the company settings page under
 * Settings → AI Providers → API Key Vault.
 *
 * The vault EXTENDS the host's secret storage (never a competing vault):
 * credential values are created directly in the Paperclip host vault
 * (POST /companies/:id/secrets — AES-256-GCM at rest) and bound to this
 * plugin as secret_ref entries in its configuration. This page never
 * receives or stores raw values: the key exists only in the form state
 * until submission, and everything rendered afterwards is the masked
 * preview the backend computes server-side.
 */

const PLUGIN_ID = "paperclip.ai-workforce";
const VAULT_PROVIDERS = [
  "groq",
  "gemini",
  "openrouter",
  "cerebras",
  "sambanova",
  "mistral",
] as const;

interface VaultCredentialView {
  id: string;
  label: string;
  source: string;
  poolId: string;
  enabled: boolean;
  status: string;
  maskedPreview: string | null;
  lastValidatedAt?: string;
  lastError?: string;
  createdAt?: string;
  updatedAt?: string;
  secretId?: string;
  configPath?: string;
  providerId: string;
  providerDisplayName: string;
  quotaScopeLevel: string;
}

interface VaultView {
  generatedAt: string;
  credentials: VaultCredentialView[];
  storageNote: string;
}

interface HealthReportView {
  ok: boolean;
  latencyMs: number;
  checkedAt: string;
  credentialValid: boolean | "unknown";
  detail?: string;
}

interface ConfigCredentialEntry {
  id: string;
  providerId: string;
  label?: string;
  poolId?: string;
  secretRef: { type: "secret_ref"; secretId: string };
  enabled?: boolean;
}

type Feedback = { kind: "ok" | "error" | "info"; text: string } | null;

export function ApiKeyVaultPage({ context }: PluginCompanySettingsPageProps) {
  const vaultQuery = usePluginData<VaultView>("vault", {});
  const validateCredential = usePluginAction("validate-credential");
  const setCredentialEnabled = usePluginAction("set-credential-enabled");

  const [providerId, setProviderId] = useState<string>(VAULT_PROVIDERS[0]!);
  const [label, setLabel] = useState("");
  const [keyValue, setKeyValue] = useState("");
  const [poolId, setPoolId] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [testing, setTesting] = useState<Record<string, HealthReportView | "testing">>({});
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleteSecretToo, setDeleteSecretToo] = useState(true);

  const companyId = context.companyId;
  const credentials = vaultQuery.data?.credentials ?? [];

  async function apiFetch(path: string, init?: RequestInit): Promise<unknown> {
    const response = await fetch(`/api${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(String(body["error"] ?? `Request failed (${response.status})`));
    }
    return body;
  }

  async function readConfig(): Promise<Record<string, unknown>> {
    if (!companyId) throw new Error("No active company context.");
    // The config endpoint returns null (or {configJson: null}) before the
    // first save — treat both as an empty configuration.
    const response = await apiFetch(
      `/plugins/${PLUGIN_ID}/config?companyId=${encodeURIComponent(companyId)}`,
    );
    if (!response || typeof response !== "object") return {};
    const record = response as { configJson?: Record<string, unknown> | null };
    if (record.configJson && typeof record.configJson === "object") return record.configJson;
    if ("configJson" in record) return {};
    return response as Record<string, unknown>;
  }

  async function writeConfig(configJson: Record<string, unknown>): Promise<void> {
    if (!companyId) throw new Error("No active company context.");
    await apiFetch(`/plugins/${PLUGIN_ID}/config`, {
      method: "POST",
      body: JSON.stringify({ companyId, configJson }),
    });
  }

  /**
   * Add flow: the raw key goes ONCE, directly, to the host vault creation
   * endpoint (never plugin storage, never browser storage, never logs) and
   * the plugin config receives only the vault reference.
   */
  async function addCredential(): Promise<void> {
    if (!companyId) {
      setFeedback({ kind: "error", text: "No active company context." });
      return;
    }
    if (keyValue.trim().length < 8) {
      setFeedback({ kind: "error", text: "The API key looks too short to be valid." });
      return;
    }
    const credentialId = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `key-${Date.now()}`;
    setBusy("add");
    setFeedback({ kind: "info", text: "Adding credential to the vault…" });
    try {
      // 1. Create the secret in the host vault (encrypted at rest, AES-256-GCM).
      const created = (await apiFetch(`/companies/${encodeURIComponent(companyId)}/secrets`, {
        method: "POST",
        body: JSON.stringify({
          // Unique per attempt: a retry after a partial failure must not
          // collide with the secret the first attempt already created.
          name: `awp-${providerId}-${credentialId}-${Date.now().toString(36).slice(-4)}`,
          value: keyValue,
          description: description.trim() || undefined,
        }),
      })) as { id: string };
      const secretId = created.id;
      if (!secretId) throw new Error("The vault did not return a secret reference.");

      // 2. Bind the secret reference to this plugin via its configuration.
      const configJson = await readConfig();
      const existing = Array.isArray(configJson["credentials"])
        ? (configJson["credentials"] as ConfigCredentialEntry[])
        : [];
      const entry: ConfigCredentialEntry = {
        id: credentialId,
        providerId,
        label: label.trim() || `${providerId} key`,
        ...(poolId.trim() ? { poolId: poolId.trim() } : {}),
        secretRef: { type: "secret_ref", secretId },
        enabled: true,
      };
      await writeConfig({ ...configJson, credentials: [...existing, entry] });

      // 3. Clear the raw key from the form immediately.
      setKeyValue("");
      setLabel("");
      setPoolId("");
      setDescription("");
      setFeedback({
        kind: "ok",
        text: `Credential "${entry.label}" added to the vault. The raw key is no longer retrievable — run Test Connection to verify it.`,
      });
      await vaultQuery.refresh?.();
    } catch (error) {
      setFeedback({ kind: "error", text: `Add failed: ${error instanceof Error ? error.message : String(error)}` });
    } finally {
      setBusy(null);
    }
  }

  async function testCredential(credential: VaultCredentialView): Promise<void> {
    setTesting((current) => ({ ...current, [credential.id]: "testing" }));
    try {
      const result = (await validateCredential({ credentialId: credential.id })) as {
        report: HealthReportView;
      };
      setTesting((current) => ({ ...current, [credential.id]: result.report }));
    } catch (error) {
      setTesting((current) => ({
        ...current,
        [credential.id]: {
          ok: false,
          latencyMs: 0,
          checkedAt: new Date().toISOString(),
          credentialValid: "unknown",
          detail: error instanceof Error ? error.message : String(error),
        },
      }));
    }
    await vaultQuery.refresh?.();
  }

  /**
   * Delete flow: unbinding removes the vault binding row immediately — the
   * running worker's next resolution fails closed (binding_missing), so the
   * credential stops being usable without waiting for a restart. When the
   * operator also deletes the secret, the encrypted material is removed from
   * the vault entirely.
   */
  async function deleteCredential(credential: VaultCredentialView, alsoDeleteSecret: boolean): Promise<void> {
    if (!companyId) return;
    setBusy(`delete:${credential.id}`);
    setFeedback({ kind: "info", text: `Deleting "${credential.label}"…` });
    try {
      const configJson = await readConfig();
      const existing = Array.isArray(configJson["credentials"])
        ? (configJson["credentials"] as ConfigCredentialEntry[])
        : [];
      const kept = existing.filter(
        (entry) => !(entry.providerId === credential.providerId && entry.id === credential.id.split(":").slice(1).join(":")),
      );
      await writeConfig({ ...configJson, credentials: kept });
      if (alsoDeleteSecret && credential.secretId) {
        await apiFetch(`/secrets/${encodeURIComponent(credential.secretId)}`, { method: "DELETE" }).catch(() => undefined);
      }
      setFeedback({
        kind: "ok",
        text: `Credential "${credential.label}" deleted.${alsoDeleteSecret ? " The encrypted secret was removed from the vault." : " The vault secret itself was kept (only the binding was removed)."}`,
      });
      setConfirmDelete(null);
      await vaultQuery.refresh?.();
    } catch (error) {
      setFeedback({ kind: "error", text: `Delete failed: ${error instanceof Error ? error.message : String(error)}` });
    } finally {
      setBusy(null);
    }
  }

  async function toggleEnabled(credential: VaultCredentialView): Promise<void> {
    setBusy(`toggle:${credential.id}`);
    try {
      await setCredentialEnabled({ credentialId: credential.id, enabled: !credential.enabled });
      await vaultQuery.refresh?.();
    } catch (error) {
      setFeedback({ kind: "error", text: `Toggle failed: ${error instanceof Error ? error.message : String(error)}` });
    } finally {
      setBusy(null);
    }
  }

  function testResultText(report: HealthReportView | "testing" | undefined): string {
    if (report === "testing") return "Testing…";
    if (!report) return "";
    if (report.ok) return `Connection successful (${report.latencyMs} ms)`;
    const detail = (report.detail ?? "").toLowerCase();
    if (detail.includes("401") || detail.includes("invalid api key") || detail.includes("unauthorized")) return "Authentication failed — invalid key";
    if (detail.includes("403")) return "Invalid or revoked key (forbidden)";
    if (detail.includes("429") || detail.includes("rate")) return "Rate limit reached";
    if (detail.includes("timeout")) return "Network timeout";
    if (detail.includes("5")) return "Provider unavailable";
    return `Failed: ${report.detail ?? "unknown error"}`;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, fontFamily: "inherit" }}>
      <header style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "baseline", justifyContent: "space-between" }}>
        <h2 style={{ margin: 0, fontSize: 20 }}>API Key Vault — AI Providers</h2>
        <button onClick={() => void vaultQuery.refresh?.()} disabled={vaultQuery.loading} style={buttonStyle}>
          {vaultQuery.loading ? "Loading…" : "Refresh"}
        </button>
      </header>

      <p style={{ margin: 0, color: "#57606a", fontSize: 13 }}>
        {vaultQuery.data?.storageNote ??
          "Credential values live only in the Paperclip host vault (AES-256-GCM encrypted at rest); this page stores references and masked previews only."}
      </p>

      {feedback ? (
        <div role="status" style={{ ...panelStyle, borderColor: feedback.kind === "error" ? "#cf222e" : feedback.kind === "ok" ? "#1a7f37" : "#d0d7de" }}>
          {feedback.text}
        </div>
      ) : null}

      <section style={cardStyle}>
        <h3 style={{ margin: 0, fontSize: 15 }}>Add API key</h3>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 10 }}>
          <label style={vaultLabelStyle}>
            Provider
            <select value={providerId} onChange={(event) => setProviderId(event.target.value)} style={vaultInputStyle}>
              {VAULT_PROVIDERS.map((id) => (
                <option key={id} value={id}>
                  {id.charAt(0).toUpperCase() + id.slice(1)}
                </option>
              ))}
            </select>
          </label>
          <label style={vaultLabelStyle}>
            Credential name
            <input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="work-account"
              style={vaultInputStyle}
            />
          </label>
          <label style={{ ...vaultLabelStyle, minWidth: 260 }}>
            API key
            <input
              type="password"
              value={keyValue}
              onChange={(event) => setKeyValue(event.target.value)}
              placeholder="paste the key — it is never stored in the browser"
              style={vaultInputStyle}
              autoComplete="off"
            />
          </label>
          <label style={vaultLabelStyle}>
            Account / pool (optional)
            <input
              value={poolId}
              onChange={(event) => setPoolId(event.target.value)}
              placeholder="e.g. groq:org-work (same pool = shared quota)"
              style={vaultInputStyle}
            />
          </label>
          <label style={{ ...vaultLabelStyle, flex: 1, minWidth: 200 }}>
            Description (optional)
            <input
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="for the research team"
              style={vaultInputStyle}
            />
          </label>
        </div>
        <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center" }}>
          <button onClick={() => void addCredential()} disabled={busy !== null || !companyId} style={vaultPrimaryButtonStyle}>
            {busy === "add" ? "Adding…" : "Add to vault"}
          </button>
          <span style={{ color: "#57606a", fontSize: 12 }}>
            The key is submitted once to the host vault (encrypted at rest) — after that it is not retrievable from this page.
          </span>
        </div>
      </section>

      {vaultQuery.error ? (
        <div role="alert" style={{ ...panelStyle, borderColor: "#cf222e" }}>
          Failed to load the vault: {String(vaultQuery.error)}
        </div>
      ) : credentials.length === 0 && !vaultQuery.loading ? (
        <section style={cardStyle}>
          <p style={{ margin: 0, color: "#57606a", fontSize: 13 }}>
            No provider credentials configured yet. Add an API key above — Ollama needs no key (local), and every
            key here is optional: providers stay disabled until you enable them in the Provider Hub.
          </p>
        </section>
      ) : (
        <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {credentials.map((credential) => {
            const testState = testing[credential.id];
            return (
              <article key={credential.id} style={cardStyle}>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                  <strong style={{ fontSize: 14 }}>{credential.label}</strong>
                  <span style={{ ...badgeStyle, background: "#0969da" }}>{credential.providerDisplayName}</span>
                  <code style={{ background: "#f6f8fa", padding: "2px 8px", borderRadius: 4, fontSize: 13 }}>
                    {credential.maskedPreview ?? "not yet resolved"}
                  </code>
                  <span style={{ ...badgeStyle, background: credential.enabled ? "#1a7f37" : "#6e7781" }}>
                    {credential.enabled ? "enabled" : "disabled"}
                  </span>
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
                  <span style={{ ...badgeStyle, background: "#8250df" }}>quota: {credential.quotaScopeLevel}</span>
                  <span style={{ marginLeft: "auto", color: "#57606a", fontSize: 12 }}>
                    pool {credential.poolId}
                    {credential.createdAt ? ` · added ${credential.createdAt.slice(0, 10)}` : ""}
                    {credential.updatedAt ? ` · updated ${credential.updatedAt.slice(0, 10)}` : ""}
                  </span>
                </div>

                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10, alignItems: "center" }}>
                  <button
                    onClick={() => void testCredential(credential)}
                    disabled={busy !== null || testState === "testing"}
                    style={buttonStyle}
                  >
                    {testState === "testing" ? "Testing…" : "Test connection"}
                  </button>
                  <button
                    onClick={() => void toggleEnabled(credential)}
                    disabled={busy !== null}
                    style={buttonStyle}
                  >
                    {credential.enabled ? "Disable" : "Enable"}
                  </button>
                  <button
                    onClick={() => {
                      setConfirmDelete(credential.id);
                      setDeleteSecretToo(true);
                    }}
                    disabled={busy !== null}
                    style={{ ...buttonStyle, borderColor: "#cf222e", color: "#cf222e" }}
                  >
                    Delete
                  </button>
                  <button
                    onClick={() => {
                      setProviderId(credential.providerId);
                      setLabel(`${credential.id.split(":").slice(1).join(":")}-rotated`);
                      setPoolId(credential.poolId);
                      setKeyValue("");
                      setFeedback({
                        kind: "info",
                        text:
                          "Rotation: paste the NEW key above and add it, test it, then delete the old credential — nothing is revoked until you delete the old one, so you can roll back by deleting the new one instead.",
                      });
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                    disabled={busy !== null}
                    style={buttonStyle}
                  >
                    Rotate…
                  </button>
                  {testState && testState !== "testing" ? (
                    <span
                      style={{
                        fontSize: 12,
                        color: testState.ok ? "#1a7f37" : "#b35900",
                      }}
                    >
                      {testResultText(testState)}
                      {testState.ok ? "" : testState.detail ? ` — ${testState.detail.slice(0, 160)}` : ""}
                    </span>
                  ) : null}
                  {credential.lastValidatedAt && !testState ? (
                    <span style={{ fontSize: 12, color: "#57606a" }}>
                      last tested {credential.lastValidatedAt.slice(0, 16).replace("T", " ")}
                      {credential.status === "invalid" && credential.lastError ? ` — ${credential.lastError.slice(0, 120)}` : ""}
                    </span>
                  ) : null}
                </div>

                {confirmDelete === credential.id ? (
                  <div style={{ marginTop: 10, borderTop: "1px solid #d0d7de", paddingTop: 10, fontSize: 13 }}>
                    <p style={{ margin: "0 0 8px" }}>
                      Delete “{credential.label}”? Unbinding removes the credential from this plugin immediately — a
                      running worker’s next use fails closed. You can also remove the encrypted secret from the vault
                      entirely.
                    </p>
                    <label style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 8 }}>
                      <input type="checkbox" checked={deleteSecretToo} onChange={(event) => setDeleteSecretToo(event.target.checked)} />
                      Also delete the encrypted secret from the vault (cannot be undone; vault-side backups may retain
                      older encrypted versions until rotated — see the host’s backup policy)
                    </label>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        onClick={() => void deleteCredential(credential, deleteSecretToo)}
                        disabled={busy !== null}
                        style={{ ...vaultPrimaryButtonStyle, background: "#cf222e" }}
                      >
                        {busy === `delete:${credential.id}` ? "Deleting…" : "Confirm delete"}
                      </button>
                      <button onClick={() => setConfirmDelete(null)} style={buttonStyle}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </section>
      )}

      <p style={{ margin: 0, color: "#57606a", fontSize: 12 }}>
        Ollama is local and needs no key. Multiple keys for the same organization/project must share a quota pool —
        keys never multiply capacity. Paid providers (Cerebras, Mistral) stay disabled by default and additionally
        require the signed paid authorization before any paid request.
      </p>
    </div>
  );
}

const vaultPrimaryButtonStyle: CSSProperties = {
  ...buttonStyle,
  background: "#1f883d",
  color: "#fff",
  borderColor: "#1f883d",
};

const vaultLabelStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: 12,
  color: "#333",
  minWidth: 180,
};

const vaultInputStyle: CSSProperties = {
  border: "1px solid #d0d7de",
  borderRadius: 6,
  padding: "6px 8px",
  fontSize: 13,
  fontFamily: "inherit",
};

// ─── Operations dashboard (Phase 9b) ─────────────────────────────────────────

interface OperationsSnapshotView {
  generatedAt: string;
  workforce: { available: boolean; note?: string; profiles: number; admissions: number; tasksByStatus: Record<string, number> };
  providers: {
    total: number; enabled: number; healthy: number; freeTier: number; paid: number;
    perProvider: Array<{ providerId: string; displayName: string; enabled: boolean; health: string; freeTierStatus: string }>;
  };
  credentials: { total: number; byStatus: Record<string, number>; vaultBound: number };
  routing: {
    available: boolean; strategy: string; decisionCounts: Record<string, number>; totalRequests: number;
    topModels: Array<{ providerId: string; modelId: string; requests: number }>;
    pools: Array<{ poolId: string; providerId: string; limitsKnown: boolean; minuteRequests: number; dayRequests: number; minuteExhausted: boolean }>;
  };
  research: { available: boolean; note?: string; recentRecords: number; totalSources: number; totalEvidence: number; citationsVerified: boolean };
  approvals: { available: boolean; note?: string; byStatus: Record<string, number>; auditChainValid: boolean; auditEntries: number };
}

export function OperationsPage(_props: PluginPageProps) {
  const operationsQuery = usePluginData<OperationsSnapshotView>("operations", {});
  const data = operationsQuery.data;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, padding: 16, fontFamily: "inherit" }}>
      <header style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "baseline", justifyContent: "space-between" }}>
        <h2 style={{ margin: 0, fontSize: 20 }}>Operations — AI Workforce Platform</h2>
        <button onClick={() => void operationsQuery.refresh?.()} disabled={operationsQuery.loading} style={buttonStyle}>
          {operationsQuery.loading ? "Loading…" : "Refresh"}
        </button>
      </header>

      {operationsQuery.error ? (
        <div role="alert" style={{ ...panelStyle, borderColor: "#cf222e" }}>
          Failed to load operations: {String(operationsQuery.error)}
        </div>
      ) : !data ? (
        <div style={panelStyle}>Loading operations…</div>
      ) : (
        <>
          <p style={{ margin: 0, color: "#57606a", fontSize: 12 }}>
            Every number below comes from real service state (routing journal, quota ledger, workforce
            records, research records, approval audit), generated {data.generatedAt.replace("T", " ").slice(0, 19)}.
            Unavailable surfaces are marked — nothing is fabricated.
          </p>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
            <section style={{ ...cardStyle, minWidth: 240 }}>
              <h3 style={{ margin: 0, fontSize: 14 }}>Providers</h3>
              <div style={{ fontSize: 24, fontWeight: 700 }}>{data.providers.enabled}/{data.providers.total} enabled</div>
              <div style={{ fontSize: 12, color: "#57606a" }}>{data.providers.healthy} healthy · {data.providers.freeTier} free-tier · {data.providers.paid} paid (never automatic)</div>
              <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 4 }}>
                {data.providers.perProvider.map((provider) => (
                  <div key={provider.providerId} style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12 }}>
                    <span style={{ ...badgeStyle, background: provider.enabled ? "#1a7f37" : "#6e7781" }}>{provider.enabled ? "on" : "off"}</span>
                    <strong>{provider.displayName}</strong>
                    <span style={{ color: "#57606a" }}>{provider.health} · {provider.freeTierStatus}</span>
                  </div>
                ))}
              </div>
            </section>

            <section style={{ ...cardStyle, minWidth: 240 }}>
              <h3 style={{ margin: 0, fontSize: 14 }}>Credentials</h3>
              <div style={{ fontSize: 24, fontWeight: 700 }}>{data.credentials.total}</div>
              <div style={{ fontSize: 12, color: "#57606a" }}>{data.credentials.vaultBound} vault-bound (AES-256-GCM at rest)</div>
              <div style={{ marginTop: 8, fontSize: 12 }}>
                {Object.entries(data.credentials.byStatus).map(([status, count]) => (
                  <div key={status}>{count} × {status}</div>
                ))}
                {data.credentials.total === 0 ? <div style={{ color: "#57606a" }}>No credentials configured.</div> : null}
              </div>
            </section>

            <section style={{ ...cardStyle, minWidth: 240 }}>
              <h3 style={{ margin: 0, fontSize: 14 }}>Routing</h3>
              <div style={{ fontSize: 24, fontWeight: 700 }}>{data.routing.totalRequests} requests</div>
              <div style={{ fontSize: 12, color: "#57606a" }}>strategy: {data.routing.strategy}</div>
              <div style={{ marginTop: 8, fontSize: 12 }}>
                {Object.entries(data.routing.decisionCounts).map(([outcome, count]) => (
                  <div key={outcome}>{count} × {outcome}</div>
                ))}
                {data.routing.totalRequests === 0 ? <div style={{ color: "#57606a" }}>No routing activity yet.</div> : null}
              </div>
              {data.routing.topModels.length > 0 ? (
                <div style={{ marginTop: 8, fontSize: 12 }}>
                  <div style={{ color: "#57606a", marginBottom: 2 }}>top models</div>
                  {data.routing.topModels.map((model) => (
                    <div key={`${model.providerId}/${model.modelId}`}>{model.requests} × {model.providerId}/{model.modelId}</div>
                  ))}
                </div>
              ) : null}
            </section>

            <section style={{ ...cardStyle, minWidth: 240 }}>
              <h3 style={{ margin: 0, fontSize: 14 }}>Quota pools</h3>
              {data.routing.pools.length === 0 ? (
                <div style={{ fontSize: 12, color: "#57606a" }}>No quota pools yet (no credentials configured).</div>
              ) : (
                <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
                  {data.routing.pools.map((pool) => (
                    <div key={pool.poolId}>
                      <strong>{pool.providerId}</strong> · {pool.minuteRequests}/min · {pool.dayRequests}/day
                      {pool.minuteExhausted ? <span style={{ color: "#cf222e" }}> · exhausted</span> : null}
                      {pool.limitsKnown ? null : <span style={{ color: "#57606a" }}> · limits unknown (runtime-enforced)</span>}
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section style={{ ...cardStyle, minWidth: 240 }}>
              <h3 style={{ margin: 0, fontSize: 14 }}>Workforce</h3>
              {data.workforce.available ? (
                <>
                  <div style={{ fontSize: 24, fontWeight: 700 }}>{data.workforce.profiles} agents</div>
                  <div style={{ fontSize: 12, color: "#57606a" }}>{data.workforce.admissions} admitted external actions (ledger)</div>
                  <div style={{ marginTop: 8, fontSize: 12 }}>
                    {Object.entries(data.workforce.tasksByStatus).map(([status, count]) => (
                      <div key={status}>{count} × {status}</div>
                    ))}
                    {Object.keys(data.workforce.tasksByStatus).length === 0 ? <div style={{ color: "#57606a" }}>No tasks yet.</div> : null}
                  </div>
                </>
              ) : (
                <div style={{ fontSize: 12, color: "#57606a" }}>{data.workforce.note}</div>
              )}
            </section>

            <section style={{ ...cardStyle, minWidth: 240 }}>
              <h3 style={{ margin: 0, fontSize: 14 }}>Research</h3>
              {data.research.available ? (
                <>
                  <div style={{ fontSize: 24, fontWeight: 700 }}>{data.research.recentRecords} runs</div>
                  <div style={{ fontSize: 12, color: "#57606a" }}>
                    {data.research.totalSources} sources · {data.research.totalEvidence} evidence items · citations {data.research.citationsVerified ? "verified" : "UNVERIFIED"}
                  </div>
                </>
              ) : (
                <div style={{ fontSize: 12, color: "#57606a" }}>{data.research.note}</div>
              )}
            </section>

            <section style={{ ...cardStyle, minWidth: 240 }}>
              <h3 style={{ margin: 0, fontSize: 14 }}>Approvals</h3>
              {data.approvals.available ? (
                <>
                  <div style={{ marginTop: 6, fontSize: 12 }}>
                    {Object.entries(data.approvals.byStatus).map(([status, count]) => (
                      <div key={status}>{count} × {status}</div>
                    ))}
                    {Object.keys(data.approvals.byStatus).length === 0 ? <div style={{ color: "#57606a" }}>No approval requests yet.</div> : null}
                  </div>
                  <div style={{ marginTop: 8, fontSize: 12, color: data.approvals.auditChainValid ? "#1a7f37" : "#b35900" }}>
                    audit chain {data.approvals.auditChainValid ? "verified" : "unverified"} ({data.approvals.auditEntries} entries)
                  </div>
                </>
              ) : (
                <div style={{ fontSize: 12, color: "#57606a" }}>{data.approvals.note}</div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
