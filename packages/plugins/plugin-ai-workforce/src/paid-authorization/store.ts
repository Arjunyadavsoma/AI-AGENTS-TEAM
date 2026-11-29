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
  /**
   * Serialized read-modify-write. All mutations MUST go through this so
   * concurrent grants/revokes (including from separate processes — CLI and
   * worker — or two store instances on one path) never lose updates. The file
   * store enforces in-process chaining plus a cross-process lock file with
   * stale-lock recovery; the lock is released even when the mutation throws.
   */
  update<T>(mutate: (file: PaidAuthorizationFile) => Promise<T> | T): Promise<T>;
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

  async update<T>(mutate: (file: PaidAuthorizationFile) => Promise<T> | T): Promise<T> {
    const result = await mutate(this.file);
    return result;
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
 *
 * update() serializes read-modify-write cycles: within one process via a
 * promise chain, across processes via a lock file (O_EXCL create, stale-lock
 * reclaim after 10s, hard timeout) so a CLI grant racing a worker revoke can
 * never drop an update.
 */
const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 20;

export class FileAuthorizationStore implements AuthorizationStore {
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  private lockPath(): string {
    return `${this.filePath}.lock`;
  }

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
    return {
      fileVersion: AUTHORIZATION_FILE_VERSION,
      records: file.records,
      audit: file.audit,
      seal: file.seal,
    };
  }

  async save(file: PaidAuthorizationFile): Promise<void> {
    const directory = path.dirname(this.filePath);
    await fs.mkdir(directory, { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
    await fs.rename(tmp, this.filePath);
  }

  async update<T>(mutate: (file: PaidAuthorizationFile) => Promise<T> | T): Promise<T> {
    const operation = async (): Promise<T> => {
      await this.acquireLock();
      try {
        const file = await this.load();
        const result = await mutate(file);
        await this.save(file);
        return result;
      } finally {
        await fs.rm(this.lockPath(), { force: true }).catch(() => {});
      }
    };
    // Serialize within this process; the lock file guards other processes and
    // other instances pointed at the same path.
    const next = this.writeChain.then(operation, operation);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  private async acquireLock(): Promise<void> {
    const deadline = Date.now() + LOCK_STALE_MS;
    for (;;) {
      try {
        await fs.writeFile(this.lockPath(), `${process.pid}\n`, { flag: "wx", mode: 0o600 });
        return;
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") throw error;
      }
      try {
        const stat = await fs.stat(this.lockPath());
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          // Stale lock (crashed holder): reclaim and retry immediately.
          await fs.rm(this.lockPath(), { force: true });
          continue;
        }
      } catch {
        continue; // lock vanished between create-attempt and stat — retry
      }
      if (Date.now() > deadline) {
        throw new AuthorizationStoreUnavailableError(
          this.filePath,
          `store lock held for over ${LOCK_STALE_MS}ms (stale lock at ${this.lockPath()})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }
}

/** Appends an audit entry durably (serialized, lock-protected). */
export async function appendAuditEntry(
  store: AuthorizationStore,
  entry: AuditEntry,
): Promise<void> {
  await store.update((file) => {
    file.audit.push(entry);
  });
}
