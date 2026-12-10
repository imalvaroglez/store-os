#!/usr/bin/env node
import { execFileSync } from "node:child_process";

const options = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const match = /^--(store|from|to|operator|operation-id|code)=(.+)$/.exec(arg);
  if (!match) throw new Error(`Argumento inválido: ${arg.split("=", 1)[0]}`);
  return [match[1], match[2]];
}));
for (const key of ["store", "from", "to"]) if (!options[key]) throw new Error(`Falta --${key}`);
if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.store)) throw new Error("Tienda inválida.");
for (const key of ["from", "to"]) if (!/^\d{4}-\d{2}-\d{2}$/.test(options[key]) || Number.isNaN(Date.parse(`${options[key]}T00:00:00Z`))) throw new Error(`Fecha inválida en --${key}; usa AAAA-MM-DD UTC.`);
if (options.from > options.to) throw new Error("--from debe ser anterior o igual a --to.");
if (options.operator && !/^[a-f0-9]{24}$/.test(options.operator)) throw new Error("Identificador seudónimo de operadora inválido.");
if (options["operation-id"] && !/^op_[a-f0-9]{16,32}$/.test(options["operation-id"])) throw new Error("operation-id inválido.");
if (options.code && !/^(?:validation\.(?:product|purchase|receiving|order)\.[a-z_]{1,48}|(?:firestore|functions|storage)\/[a-z-]{1,40}|unknown)$/.test(options.code)) throw new Error("Código de error inválido.");
const until = new Date(Date.parse(`${options.to}T00:00:00Z`) + 86_400_000).toISOString();
const filter = [
  'jsonPayload.eventType="store_os_operational_event"',
  `jsonPayload.storeId="${options.store}"`,
  `timestamp >= "${options.from}T00:00:00Z"`,
  `timestamp < "${until}"`,
  ...(options.operator ? [`jsonPayload.operatorId="${options.operator}"`] : []),
  ...(options["operation-id"] ? [`jsonPayload.operationId="${options["operation-id"]}"`] : []),
  ...(options.code ? [`jsonPayload.errorCode="${options.code}"`] : []),
].join(" AND ");
try {
  const raw = execFileSync("gcloud", ["logging", "read", filter, "--project=store-os-dev", "--format=json", "--order=asc", "--limit=10000"], { encoding: "utf8" });
  const entries = JSON.parse(raw).map(({ timestamp, jsonPayload: p = {} }) => ({
    timestamp, storeId: p.storeId, operatorId: p.operatorId, sessionId: p.sessionId,
    operation: p.operation, operationId: p.operationId, sequence: p.sequence, elapsedMs: p.elapsedMs,
    event: p.type, reason: p.reason, stage: p.stage, errorCode: p.errorCode, durationMs: p.durationMs,
    productId: p.productId, variantId: p.variantId, sizeId: p.sizeId,
    productStatus: p.productStatus, attempt: p.attempt, appVersion: p.appVersion, buildSha: p.buildSha,
  }));
  entries.sort((a, b) => a.operationId === b.operationId
    ? a.sequence - b.sequence
    : a.timestamp.localeCompare(b.timestamp) || a.operationId.localeCompare(b.operationId));
  process.stdout.write(`${JSON.stringify({ entries, truncated: entries.length === 10000 }, null, 2)}\n`);
} catch {
  process.stderr.write("No se pudo consultar la cronología dev. Verifica gcloud, proyecto y permiso logging.logEntries.list.\n");
  process.exitCode = 1;
}
