#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { collectPreflightEvidence } from "./preflight-cloud-functions.mjs";

const PROJECT = process.env.PREFLIGHT_PROJECT || "";
const SHA = process.env.PREFLIGHT_SHA || "";
const OUTPUT = process.env.GITHUB_STEP_SUMMARY || "/dev/stdout";
const CONTRACT = JSON.parse(readFileSync(new URL("./functions-contract.json", import.meta.url), "utf8"));
const ENTRY_SOURCE = readFileSync(new URL("../functions/src/index.mjs", import.meta.url), "utf8");

function sourceCallableNames() {
  const declarations = [...ENTRY_SOURCE.matchAll(/^export\s*\{([^}]+)\}\s*from\s*["']([^"']+)["'];?\s*$/gm)];
  const names = [];
  for (const [, exportList, module] of declarations) {
    const moduleSource = readFileSync(new URL(`../functions/src/${module}`, import.meta.url), "utf8");
    for (const item of exportList.split(",")) {
      const parts = item.trim().split(/\s+as\s+/);
      if (parts.length > 2 || !parts.every((part) => /^[A-Za-z][A-Za-z0-9_]*$/.test(part))) throw new Error("candidate-export-syntax-unsupported");
      const name = parts.at(-1);
      const declaration = new RegExp(`^export\\s+const\\s+${parts[0]}\\s*=\\s*onCall\\(`, "m");
      if (!declaration.test(moduleSource)) throw new Error(`candidate-callable-source-mismatch:${name}`);
      names.push(name);
    }
  }
  const sorted = [...names].sort();
  // Dev-only experimental callables declared in environmentExceptions (#895)
  // are exported onCall from the shared source but are never deployed to
  // production by the explicit deploy list — the candidate contract excludes
  // them exactly as the deployed-side collector does.
  const exceptions = new Set(CONTRACT.environmentExceptions.map((entry) => entry.name));
  const candidate = sorted.filter((name) => !exceptions.has(name));
  if (JSON.stringify(candidate) !== JSON.stringify([...CONTRACT.callables].sort())) throw new Error("candidate-callable-contract-mismatch");
  return candidate;
}

function run(command) {
  const output = execFileSync(command[0], command.slice(1), {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 90_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return output;
}

function readJson(command) { return JSON.parse(run(command)); }

function main() {
  const checkoutSha = run(["git", "rev-parse", "HEAD"]).trim();
  if (SHA !== checkoutSha) throw new Error("candidate-sha-does-not-match-checkout");
  const { evidence, result, runtimeCount } = collectPreflightEvidence({
    project: PROJECT, sha: SHA, contract: CONTRACT, sourceCallables: sourceCallableNames(),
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
    `- Configuración de runtime verificada para ${runtimeCount} callable(s); los valores no se imprimen.`,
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
