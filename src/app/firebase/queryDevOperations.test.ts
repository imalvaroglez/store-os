import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const queryScript = join(repoRoot, "scripts/query-dev-operations.mjs");
const queryIncidentScript = join(repoRoot, "scripts/query-dev-incident.mjs");

function runQuery(script: string, args: string[], output: unknown[] = []) {
  const temp = mkdtempSync(join(tmpdir(), "store-os-query-test-"));
  const bin = join(temp, "bin");
  const argsPath = join(temp, "gcloud-args.json");
  mkdirSync(bin);
  const fakeGcloud = join(bin, "gcloud");
  writeFileSync(fakeGcloud, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.GCLOUD_ARGS_PATH, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(process.env.GCLOUD_OUTPUT);\n`);
  chmodSync(fakeGcloud, 0o755);
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GCLOUD_ARGS_PATH: argsPath,
      GCLOUD_OUTPUT: JSON.stringify(output),
    },
  });
  let gcloudArgs: string[] | undefined;
  try {
    const contents = readFileSync(argsPath, "utf8");
    gcloudArgs = JSON.parse(contents);
  } catch {}
  rmSync(temp, { recursive: true, force: true });
  return { ...result, gcloudArgs };
}

describe("consulta cronológica de operaciones dev", () => {
  it("rechaza fechas de calendario imposibles antes de invocar gcloud", () => {
    const result = runQuery(queryScript, ["--store=store_olivia", "--from=2026-02-30", "--to=2026-03-01"]);

    expect(result.status).not.toBe(0);
    expect(result.gcloudArgs).toBeUndefined();
  });

  it("rechaza una fecha imposible en la consulta por código antes de invocar gcloud", () => {
    const result = runQuery(queryIncidentScript, ["--store=store_olivia", "--from=2026-02-30", "--to=2026-03-01", "--code=firestore/permission-denied"]);

    expect(result.status).not.toBe(0);
    expect(result.gcloudArgs).toBeUndefined();
  });

  it("consulta por tienda, intervalo UTC y código en Dev y solo imprime campos permitidos", () => {
    const result = runQuery(queryIncidentScript, [
      "--store=store_olivia", "--from=2026-12-01", "--to=2026-12-02", "--code=validation.order.archived_product",
    ], [{
      timestamp: "2026-12-01T18:30:00Z",
      severity: "WARNING",
      jsonPayload: {
        eventType: "store_os_operational_event",
        storeId: "store_olivia",
        operatorId: "abcdef0123456789abcdef01",
        sessionId: `ses_${"a".repeat(32)}`,
        operationId: `op_${"b".repeat(32)}`,
        operation: "order",
        stage: "validation",
        type: "order_validation_rejected",
        reason: "archived_product",
        errorCode: "validation.order.archived_product",
        sequence: 2,
        elapsedMs: 3500,
        durationMs: 250,
        appVersion: "1.32.0",
        buildSha: "abcdef1234567",
        customerNote: "private note must not be returned",
      },
    }]);

    expect(result.status).toBe(0);
    expect(result.gcloudArgs).toContain("--project=store-os-dev");
    expect(result.gcloudArgs).toContain('--limit=1000');
    expect(result.gcloudArgs?.[2]).toContain('jsonPayload.storeId="store_olivia"');
    expect(result.gcloudArgs?.[2]).toContain('jsonPayload.errorCode="validation.order.archived_product"');
    expect(result.gcloudArgs?.[2]).toContain('timestamp >= "2026-12-01T00:00:00Z"');
    expect(result.gcloudArgs?.[2]).toContain('timestamp < "2026-12-03T00:00:00.000Z"');
    const report = JSON.parse(result.stdout ?? "{}");
    expect(report.entries[0]).toMatchObject({
      timestamp: "2026-12-01T18:30:00Z",
      event: "order_validation_rejected",
      errorCode: "validation.order.archived_product",
      operationId: `op_${"b".repeat(32)}`,
      sequence: 2,
      buildSha: "abcdef1234567",
    });
    expect(result.stdout).not.toContain("private note must not be returned");
  });
});
