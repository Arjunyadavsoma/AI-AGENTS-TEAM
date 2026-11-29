import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Phase 10 — backup and restore of the plugin's durable state. The
 * file-backed stores (activation state, paid authorizations, approvals,
 * workforce state, research records, task queue) are exported into a single
 * JSON archive and restored verbatim. The archive contains no credential
 * material: every store carries references and masked metadata only.
 */

export interface BackupArchive {
  fileVersion: 1;
  createdAt: string;
  pluginId: string;
  files: Record<string, string>;
}

/** The plugin's durable state files (relative names, absolute default paths). */
export function durableStateFiles(runtimeConfig: { providerStatePath?: string; paidAuthorizationStorePath?: string; approvalStorePath?: string; workforceStatePath?: string; researchRecordPath?: string; }): Record<string, string> {
  return {
    "provider-state.json": runtimeConfig.providerStatePath ?? defaultAwPath("provider-state.json"),
    "paid-authorizations.json": runtimeConfig.paidAuthorizationStorePath ?? defaultAwPath("paid-authorizations.json"),
    "approvals.json": runtimeConfig.approvalStorePath ?? defaultAwPath("approvals.json"),
    "workforce-state.json": runtimeConfig.workforceStatePath ?? defaultAwPath("workforce-state.json"),
    "research-records.jsonl": runtimeConfig.researchRecordPath ?? defaultAwPath("research-records.jsonl"),
    "task-queue.jsonl": defaultAwPath("task-queue.jsonl"),
  };
}

function defaultAwPath(fileName: string): string {
  return path.join(os.homedir(), ".paperclip", "awp", fileName);
}

export function defaultBackupDir(): string {
  return path.join(os.homedir(), ".paperclip", "awp", "backups");
}

/** Creates a backup archive of every durable state file that exists. */
export async function createBackup(
  runtimeConfig: Parameters<typeof durableStateFiles>[0],
  options: { backupDir?: string } = {},
): Promise<{ backupPath: string; files: string[]; createdAt: string }> {
  const files = durableStateFiles(runtimeConfig);
  const createdAt = new Date().toISOString();
  const contents: Record<string, string> = {};
  const included: string[] = [];
  for (const [name, filePath] of Object.entries(files)) {
    try {
      contents[name] = await fs.readFile(filePath, "utf8");
      included.push(name);
    } catch {
      // absent files are skipped — a backup records only what exists
    }
  }
  const archive: BackupArchive = { fileVersion: 1, createdAt, pluginId: "paperclip.ai-workforce", files: contents };
  const backupDir = options.backupDir ?? defaultBackupDir();
  await fs.mkdir(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `awp-backup-${createdAt.replace(/[:.]/g, "-")}.json`);
  await fs.writeFile(backupPath, JSON.stringify(archive, null, 2) + "\n", { mode: 0o600 });
  return { backupPath, files: included, createdAt };
}

/**
 * Restores durable state from an archive. The current files are preserved
 * as a pre-restore safety copy first; restore then writes the archived
 * contents verbatim. Returns the restored file list.
 */
export async function restoreBackup(
  backupPath: string,
  runtimeConfig: Parameters<typeof durableStateFiles>[0],
): Promise<{ restored: string[]; safetyCopyDir: string | null }> {
  const archive = JSON.parse(await fs.readFile(backupPath, "utf8")) as BackupArchive;
  if (archive.fileVersion !== 1 || typeof archive.files !== "object" || archive.files === null) {
    throw new Error(`Invalid backup archive "${backupPath}"`);
  }
  if (archive.pluginId !== "paperclip.ai-workforce") {
    throw new Error(`Backup archive is for a different plugin ("${archive.pluginId}")`);
  }
  const files = durableStateFiles(runtimeConfig);
  // Safety copy of any current state (restore must be reversible).
  let safetyCopyDir: string | null = null;
  const current: Record<string, string> = {};
  for (const name of Object.keys(archive.files)) {
    const target = files[name];
    if (!target) continue;
    try {
      current[name] = await fs.readFile(target, "utf8");
    } catch {
      // no current file — nothing to preserve
    }
  }
  if (Object.keys(current).length > 0) {
    safetyCopyDir = path.join(path.dirname(backupPath), `pre-restore-${Date.now()}`);
    await fs.mkdir(safetyCopyDir, { recursive: true });
    for (const [name, content] of Object.entries(current)) {
      await fs.writeFile(path.join(safetyCopyDir, name), content, { mode: 0o600 });
    }
  }
  const restored: string[] = [];
  for (const [name, content] of Object.entries(archive.files)) {
    const target = files[name];
    if (!target) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, { mode: 0o600 });
    restored.push(name);
  }
  return { restored, safetyCopyDir };
}
