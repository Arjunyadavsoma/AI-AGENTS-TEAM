import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Runtime provider-activation state (the Provider Hub's enable/disable
 * controls). Overrides are explicit operator actions — recorded with who and
 * when — layered OVER the configuration defaults. Enabling a paid provider
 * here is activation only, never authorization: the eligibility machine still
 * requires an explicit paid-authorization record for any paid execution.
 */

export interface ProviderActivationEntry {
  enabled: boolean;
  updatedAt: string;
  updatedBy: string;
}

export type ProviderActivationStateFile = Record<string, ProviderActivationEntry>;

export interface ProviderActivationStore {
  /** null = no runtime override (fall back to configuration default). */
  get(providerId: string): Promise<ProviderActivationEntry | null>;
  set(providerId: string, enabled: boolean, updatedBy: string): Promise<ProviderActivationEntry>;
  all(): Promise<ProviderActivationStateFile>;
}

export class MemoryActivationStore implements ProviderActivationStore {
  private readonly state: ProviderActivationStateFile = {};

  async get(providerId: string): Promise<ProviderActivationEntry | null> {
    return this.state[providerId] ?? null;
  }

  async set(providerId: string, enabled: boolean, updatedBy: string): Promise<ProviderActivationEntry> {
    const entry: ProviderActivationEntry = { enabled, updatedAt: new Date().toISOString(), updatedBy };
    this.state[providerId] = entry;
    return entry;
  }

  async all(): Promise<ProviderActivationStateFile> {
    return { ...this.state };
  }
}

export function defaultProviderStatePath(): string {
  return path.join(os.homedir(), ".paperclip", "awp", "provider-state.json");
}

/** File-backed activation store; atomic writes, owner-only permissions. */
export class FileActivationStore implements ProviderActivationStore {
  constructor(private readonly filePath: string) {}

  private async load(): Promise<ProviderActivationStateFile> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return {};
      throw error;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Provider activation state at "${this.filePath}" is corrupt`);
    }
    return parsed as ProviderActivationStateFile;
  }

  private async save(state: ProviderActivationStateFile): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, this.filePath);
  }

  async get(providerId: string): Promise<ProviderActivationEntry | null> {
    const state = await this.load();
    return state[providerId] ?? null;
  }

  async set(providerId: string, enabled: boolean, updatedBy: string): Promise<ProviderActivationEntry> {
    const state = await this.load();
    const entry: ProviderActivationEntry = { enabled, updatedAt: new Date().toISOString(), updatedBy };
    state[providerId] = entry;
    await this.save(state);
    return entry;
  }

  async all(): Promise<ProviderActivationStateFile> {
    return this.load();
  }
}
