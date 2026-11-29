import { PROVIDER_CREDENTIAL_ENV_VARS } from "./definitions.js";
import type { AdapterSecret } from "./types.js";

/**
 * Credential resolution (spec section 8). Credentials NEVER live in plugin
 * configuration and adapters receive them only at execution time. Phase 3
 * resolves credentials from the instance environment — the same
 * secrets-at-instance-level pattern upstream uses (BETTER_AUTH_SECRET,
 * PAPERCLIP_TOOL_ACTION_SIGNING_SECRET); Phase 4 layers the full
 * connections/secrets registry on top of this same resolver interface.
 *
 * Secrets are read per call (rotation-compatible), never logged, and the UI
 * only ever sees the masked preview.
 */

export function maskSecret(secret: string): string {
  if (secret.length < 12) return "••••••••";
  return `${secret.slice(0, 4)}••••••••${secret.slice(-4)}`;
}

export interface CredentialResolver {
  /** Resolve the execution-time credential for a provider. */
  resolve(providerId: string): AdapterSecret;
}

export interface EnvCredentialResolverOptions {
  /** Environment to read; defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Audit callback: provider + reference only, never the secret value. */
  onAccess?: (providerId: string, reference: string) => void;
}

export class EnvCredentialResolver implements CredentialResolver {
  private readonly env: Record<string, string | undefined>;
  private readonly onAccess: EnvCredentialResolverOptions["onAccess"];

  constructor(options: EnvCredentialResolverOptions = {}) {
    this.env = options.env ?? process.env;
    this.onAccess = options.onAccess;
  }

  resolve(providerId: string): AdapterSecret {
    const envVar = PROVIDER_CREDENTIAL_ENV_VARS[providerId];
    if (!envVar) {
      // Local providers (Ollama) use no credential by design.
      const secret: AdapterSecret = {
        providerId,
        reference: "local (no credential)",
        maskedPreview: null,
      };
      this.onAccess?.(providerId, secret.reference);
      return secret;
    }
    const value = this.env[envVar];
    const reference = `env:${envVar}`;
    this.onAccess?.(providerId, reference);
    if (!value || value.trim() === "") {
      return { providerId, reference, maskedPreview: null };
    }
    return { providerId, reference, maskedPreview: maskSecret(value), secret: value };
  }
}
