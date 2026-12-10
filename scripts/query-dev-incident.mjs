#!/usr/bin/env node
import { execFileSync } from "node:child_process";

const options = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const match = /^--(store|from|to|code|operation-id)=(.+)$/.exec(arg);
  if (!match) throw new Error(`Argumento inválido: ${arg.split("=", 1)[0]}`);
  return [match[1], match[2]];
}));
for (const key of ["store", "from", "to", "code"]) {
  if (!options[key]) throw new Error(`Falta --${key}`);
}
if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.store)) throw new Error("Tienda inválida.");
for (const key of ["from", "to"]) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options[key]) || Number.isNaN(Date.parse(`${options[key]}T00:00:00Z`))) {
    throw new Error(`Fecha inválida en --${key}; usa AAAA-MM-DD UTC.`);
  }
}
if (options.from > options.to) throw new Error("--from debe ser anterior o igual a --to.");
if (!/^(?:validation\.(?:product|purchase|receiving|order)\.[a-z_]{1,48}|(?:firestore|functions|storage)\/[a-z-]{1,40}|unknown)$/.test(options.code)) {
  throw new Error("Código de error inválido.");
}
if (options["operation-id"] && !/^op_[a-f0-9]{16,32}$/.test(options["operation-id"])) {
  throw new Error("operation-id inválido.");
}
const filter = [
  '(jsonPayload.eventType="store_os_incident" OR jsonPayload.eventType="store_os_operational_event")',
  `jsonPayload.storeId="${options.store}"`,
  `jsonPayload.errorCode="${options.code}"`,
  `timestamp >= "${options.from}T00:00:00Z"`,
  `timestamp < "${new Date(Date.parse(`${options.to}T00:00:00Z`) + 86_400_000).toISOString()}"`,
  ...(options["operation-id"] ? [`jsonPayload.operationId="${options["operation-id"]}"`] : []),
].join(" AND ");

try {
  const raw = execFileSync("gcloud", ["logging", "read", filter, "--project=store-os-dev", "--format=json", "--order=asc", "--limit=1000"], { encoding: "utf8" });
  const entries = JSON.parse(raw);
  const safe = entries.map(({ timestamp, severity, jsonPayload = {} }) => ({
    timestamp,
    severity,
    eventType: jsonPayload.eventType,
    storeId: jsonPayload.storeId,
    operatorId: jsonPayload.operatorId,
    sessionId: jsonPayload.sessionId,
    operationId: jsonPayload.operationId,
    operation: jsonPayload.operation,
    stage: jsonPayload.stage,
    event: jsonPayload.type,
    reason: jsonPayload.reason,
    elapsedMs: jsonPayload.elapsedMs,
    durationMs: jsonPayload.durationMs,
    sequence: jsonPayload.sequence,
    errorCode: jsonPayload.errorCode,
    appVersion: jsonPayload.appVersion,
    buildSha: jsonPayload.buildSha,
  }));
  process.stdout.write(`${JSON.stringify({ entries: safe, truncated: safe.length === 1000 }, null, 2)}\n`);
} catch (error) {
  process.stderr.write("No se pudieron consultar incidentes dev. Verifica gcloud, proyecto y permiso logging.logEntries.list.\n");
  process.exitCode = 1;
}
