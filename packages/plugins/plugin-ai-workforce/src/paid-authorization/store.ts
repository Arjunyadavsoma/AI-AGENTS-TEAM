import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  AUTHORIZATION_FILE_VERSION,
  type AuditEntry,
  type PaidAuthorizationFile,
} from "./types.js";

export class AuthorizationStoreUnavailableError extends Error {
  constructor(public readonly storePath: string, public readonly cause: unknown) {
    super(`Paid-authorization store at "${storePath}" is unavailable or corrupt: ${String(cause)}`);
    this.name = "AuthorizationStoreUnavailableError";
  }
}

export interface AuthorizationStore {
  load(): Promise<PaidAuthorizationFile>;
  save(file: PaidAuthorizationFile): Promise<void>;
}

export function emptyAuthorizationFile(): PaidAuthorizationFile {
  return { fileVersion: AUTHORIZATION_FILE_VERSION, records: [], audit: [] };
}

/** In-memory store for tests and ephemeral use. */
export class MemoryAuthorizationStore implements AuthorizationStore {
  private file: PaidAuthorizationFile = emptyAuthorizationFile();

  async load(): Promise<PaidAuthorizationFile> {
    return this.file;
  }

  async save(file: PaidAuthorizationFile): Promise<void> {
    this.file = file;
  }

  get snapshot(): Readonly<PaidAuthorizationFile> {
    return this.file;
  }
}

/** Default store location, alongside Paperclip's own instance state. */
export function defaultPaidAuthorizationStorePath(): string {
  return path.join(os.homedir(), ".paperclip", "awp", "paid-authorizations.json");
}

/**
 * File-backed store. Records and audit entries live in one JSON document,
 * written atomically (temp file + rename) with owner-only permissions (0600).
 * A missing file is an empty store; a corrupt file is an unavailable store —
 * callers fail closed.
 */
export class FileAuthorizationStore implements AuthorizationStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<PaidAuthorizationFile> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return emptyAuthorizationFile();
      throw new AuthorizationStoreUnavailableError(this.filePath, error);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new AuthorizationStoreUnavailableError(this.filePath, error);
    }
    const file = parsed as PaidAuthorizationFile;
    if (
      file === null ||
      typeof file !== "object" ||
      !Array.isArray(file.records) ||
      !Array.isArray(file.audit)
    ) {
      throw new AuthorizationStoreUnavailableError(this.filePath, "invalid store shape");
    }
    return { fileVersion: AUTHORIZATION_FILE_VERSION, records: file.records, audit: file.audit };
  }

  async save(file: PaidAuthorizationFile): Promise<void> {
    const directory = path.dirname(this.filePath);
    await fs.mkdir(directory, { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, this.filePath);
  }
}

/** Appends an audit entry durably. */
export async function appendAuditEntry(
  store: AuthorizationStore,
  entry: AuditEntry,
): Promise<void> {
  const file = await store.load();
  file.audit.push(entry);
  await store.save(file);
}
