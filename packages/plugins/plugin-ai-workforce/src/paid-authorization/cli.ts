import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PaidAuthorizer } from "./authorizer.js";
import { verifyStoreIntegrity } from "./signing.js";
import { FileAuthorizationStore, defaultPaidAuthorizationStorePath } from "./store.js";
import { PAID_AUTH_SIGNING_SECRET_ENV } from "./types.js";

/**
 * Operator CLI for paid-provider authorizations. Run from the built package:
 *
 *   pnpm --filter @paperclipai/plugin-ai-workforce run build
 *   node dist/paid-authorization/cli.js grant --provider cerebras \
 *     --principal "owner@example" --purpose "approved evaluation window" \
 *     [--models gpt-oss-120b] [--ttl-seconds 604800] [--store /path/to/store.json]
 *
 * The signing secret comes from the instance environment
 * (AWP_PAID_AUTH_SIGNING_SECRET) or --secret-stdin (read from stdin's first
 * line, so the secret never lands in shell history). Exit codes: 0 success /
 * authorized, 1 denial or failure, 2 usage error.
 */

const USAGE = `Usage:
  cli.js grant   --provider <id> --principal <who> --purpose <why> [--models a,b] [--ttl-seconds <n>] [options]
  cli.js revoke  --id <recordId> --by <who> [options]
  cli.js list    [--provider <id>] [options]
  cli.js verify  --provider <id> [--model <id>] [options]
  cli.js audit    [options]   (verify the audit hash chain; exit 1 on tamper)
Options:
  --store <path>       Authorization store path (default: ${defaultPaidAuthorizationStorePath()})
  --secret-stdin      Read the signing secret from stdin's first line
  --provider <id>      Provider id (grant / verify / list filter)
  --principal <who>    Granting principal for grant
  --by <who>           Revoking principal for revoke
  --purpose <why>      Purpose for grant
  --models <a,b>       Optional model scope for grant
  --ttl-seconds <n>    Lifetime for grant (default 7 days, max 30 days)
  --model <id>         Model scope check for verify
  --id <recordId>      Record id for revoke`;

interface CliFlags {
  [key: string]: string | true;
}

function parseArgs(argv: string[]): { command: string; flags: CliFlags } {
  const [command, ...rest] = argv;
  const flags: CliFlags = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument "${token}"`);
    const name = token.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[name] = next;
      i++;
    } else {
      flags[name] = true;
    }
  }
  return { command, flags };
}

function requireString(flags: CliFlags, name: string): string {
  const value = flags[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing required flag --${name}`);
  }
  return value;
}

async function readSecretFromStdin(): Promise<string | undefined> {
  const stream = process.stdin;
  if (stream.isTTY) return undefined;
  const firstLine = await new Promise<string>((resolve, reject) => {
    let data = "";
    const onData = (chunk: Buffer | string) => {
      data += chunk.toString();
      const newline = data.indexOf("\n");
      if (newline >= 0) {
        cleanup();
        resolve(data.slice(0, newline));
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(data);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    function cleanup() {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    }
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
  const trimmed = firstLine.trim();
  return trimmed === "" ? undefined : trimmed;
}

function output(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

async function main(argv: string[]): Promise<number> {
  let command: string;
  let flags: CliFlags;
  try {
    ({ command, flags } = parseArgs(argv));
  } catch (error) {
    process.stderr.write(`${String(error)}\n\n${USAGE}\n`);
    return 2;
  }

  if (!command || typeof flags.help === "string" || flags.help === true || command === "help") {
    process.stderr.write(`${USAGE}\n`);
    return command ? 0 : 2;
  }

  const storePath =
    typeof flags.store === "string" && flags.store.trim() !== "" ? flags.store : defaultPaidAuthorizationStorePath();
  const secret =
    flags["secret-stdin"] === true ? await readSecretFromStdin() : process.env[PAID_AUTH_SIGNING_SECRET_ENV];
  const authorizer = new PaidAuthorizer(new FileAuthorizationStore(storePath), {
    signingSecret: secret,
    actor: `cli:${os.userInfo().username}`,
  });

  try {
    if (command === "grant") {
      const record = await authorizer.grant({
        providerId: requireString(flags, "provider"),
        principal: requireString(flags, "principal"),
        purpose: requireString(flags, "purpose"),
        allowedModels:
          typeof flags.models === "string" && flags.models.trim() !== ""
            ? flags.models.split(",").map((model) => model.trim()).filter(Boolean)
            : undefined,
        ttlSeconds: typeof flags["ttl-seconds"] === "string" ? Number(flags["ttl-seconds"]) : undefined,
      });
      output({ granted: true, record, storePath });
      return 0;
    }
    if (command === "revoke") {
      const record = await authorizer.revoke({
        recordId: requireString(flags, "id"),
        by: requireString(flags, "by"),
      });
      output({ revoked: true, record, storePath });
      return 0;
    }
    if (command === "list") {
      const all = await authorizer.list();
      const provider = typeof flags.provider === "string" && flags.provider.trim() !== "" ? flags.provider : undefined;
      output({
        storePath,
        records: provider ? all.records.filter((record) => record.providerId === provider) : all.records,
        audit: all.audit,
      });
      return 0;
    }
    if (command === "verify") {
      const decision = await authorizer.verifyWithAudit(requireString(flags, "provider"), {
        modelId: typeof flags.model === "string" && flags.model.trim() !== "" ? flags.model : undefined,
      });
      output({ decision, storePath });
      return decision.authorized ? 0 : 1;
    }
    if (command === "audit") {
      if (!secret) {
        process.stderr.write("Failed: the audit command requires the signing secret (AWP_PAID_AUTH_SIGNING_SECRET or --secret-stdin)\n");
        return 1;
      }
      const all = await authorizer.list();
      const integrity = verifyStoreIntegrity(all, secret);
      output({
        storePath,
        integrity,
        audit: all.audit,
        seal: all.seal ?? null,
      });
      return integrity.auditChain.valid && integrity.fileSeal !== false ? 0 : 1;
    }
    process.stderr.write(`Unknown command "${command}".\n\n${USAGE}\n`);
    return 2;
  } catch (error) {
    process.stderr.write(`Failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

// CLI entrypoint guard: only run when executed directly (not imported).
const isDirectRun =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fs.realpathSync(path.resolve(new URL(import.meta.url).pathname));
if (isDirectRun) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`Unexpected failure: ${error instanceof Error ? error.stack : String(error)}\n`);
      process.exit(1);
    },
  );
}

export { main as runPaidAuthorizationCli };
