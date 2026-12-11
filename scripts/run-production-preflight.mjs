#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { collectPreflightEvidence } from "./preflight-cloud-functions.mjs";

const PROJECT = process.env.PREFLIGHT_PROJECT || "";
const SHA = process.env.PREFLIGHT_SHA || "";
const OUTPUT = process.env.GITHUB_STEP_SUMMARY || "/dev/stdout";
const CONTRACT = JSON.parse(readFileSync(new URL("./functions-contract.json", import.meta.url), "utf8"));
const SOURCE = readFileSync(new URL("../functions/src/index.mjs", import.meta.url), "utf8");

function run(command) {
  const output = execFileSync(command[0], command.slice(1), {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return output;
}

function readJson(command) { return JSON.parse(run(command)); }

function main() {
  const { evidence, result, runtimeCount } = collectPreflightEvidence({
    project: PROJECT, sha: SHA, contract: CONTRACT, source: SOURCE,
    read: (args) => {
      const command = ["gcloud", ...args];
      if (args[0] === "services") return run(command);
      return readJson(command);
    },
  });
  const summary = [
    `## Preflight de funciones (${PROJECT})`,
    `- SHA candidato: \`${SHA}\``,
    `- Inventario, APIs, runtime, región e IAM: ${result.ok ? "verificados" : "revisar fallos"}`,
    `- Identidades de ejecución verificadas: ${runtimeCount}; los valores no se imprimen.`,
    "- Probe callable predeploy: pendiente después del deploy; no se invocan callables en este job.",
    "- Funciones nuevas: el probe postdeploy existente corre antes de deploy-rules.",
    result.ok ? "- Resultado: **APROBADO**" : `- Resultado: **BLOQUEADO** (${result.failures.join(", ")})`,
    "",
  ].join("\n");
  if (OUTPUT === "/dev/stdout") process.stdout.write(summary);
  else writeFileSync(OUTPUT, readFileSync(OUTPUT, "utf8") + summary);
  if (!result.ok) process.exitCode = 1;
  void evidence;
}

try { main(); } catch (error) {
  const safeMessage = String(error?.message || error).replace(/[^A-Za-z0-9_.:-]/g, " ").slice(0, 180);
  process.stderr.write(`Preflight bloqueado: ${safeMessage}\n`);
  process.exitCode = 1;
}
