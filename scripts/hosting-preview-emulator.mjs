#!/usr/bin/env node
// #743 preparation — LOCAL, opt-in Firebase Hosting EMULATOR preview launcher.
//
// Scope guards (PO authorization, 2026-12-18 preparation):
//   - LOCAL ONLY: refuses to run inside CI (CI/GITHUB_ACTIONS) or with any
//     deployed-environment marker (VITE_VERCEL_ENV).
//   - EMULATOR ONLY: the Firebase CLI is always invoked with an explicit
//     `--project store-os-dev` and the dedicated emulator-only config
//     firebase.hosting-preview.emulator.json — never firebase.json, never the
//     production alias, never `deploy`. This script contains no deploy path.
//   - FAIL CLOSED on ports: every port the selected emulator stack needs is
//     probed with lsof first; if any is occupied (or lsof cannot answer)
//     nothing starts. Port 5000 is deliberately avoided (macOS reserves it
//     for AirPlay), so this can coexist with `npm run dev` style workflows.
//
// Usage:
//   node scripts/hosting-preview-emulator.mjs --check             # guards + ports only
//   node scripts/hosting-preview-emulator.mjs                     # guards + ports + emulators:start
//   node scripts/hosting-preview-emulator.mjs --only hosting,auth # subset (hosting required)
//
// Build first (the emulator serves ./dist, it never builds):
//   npm run build                                       # static-only preview (local .env)
//   VITE_FIREBASE_EMULATOR=true npm run build           # preview WITH login against local emulators
// See docs/hosting-emulator-preview.md for the full command matrix and the
// documented emulator-vs-real-service differences.
"use strict";

import { spawnSync, execFile } from "node:child_process";
import { accessSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PROJECT_ID = "store-os-dev";
export const CONFIG_FILE = "firebase.hosting-preview.emulator.json";
export const HOSTING_PORT = 5005;
// Ports this stack may bind: hosting, auth, firestore, storage, emulator UI.
export const REQUIRED_PORTS = [HOSTING_PORT, 9099, 8080, 9199, 4001];
export const ALLOWED_SERVICES = ["hosting", "auth", "firestore", "storage", "ui"];

/** True when any CI marker is present. CI=true / GITHUB_ACTIONS=true block startup. */
export function ciEnvironmentDetected(env) {
  const truthy = (v) => v !== undefined && v !== "" && v !== "false" && v !== "0";
  return truthy(env.CI) || truthy(env.GITHUB_ACTIONS);
}

/**
 * Fail-closed guard evaluation. Returns { ok:false, reason } whenever the
 * hosting preview must NOT start.
 */
export function evaluateGuards(env, { distExists }) {
  if (ciEnvironmentDetected(env)) {
    return { ok: false, reason: "CI detectado (CI/GITHUB_ACTIONS): el preview de Hosting es solo local y opt-in." };
  }
  if (env.VITE_VERCEL_ENV) {
    return {
      ok: false,
      reason: `VITE_VERCEL_ENV='${env.VITE_VERCEL_ENV}' presente: el emulador solo se usa en desarrollo local (check-env.cjs lo prohíbe junto a VITE_FIREBASE_EMULATOR).`,
    };
  }
  if (!distExists) {
    return {
      ok: false,
      reason:
        "Falta dist/index.html. Construye primero: `npm run build` (con VITE_FIREBASE_EMULATOR=true si quieres login contra emuladores).",
    };
  }
  return { ok: true, reason: "guards ok" };
}

/** Build the exact `firebase emulators:start` argv. Fails closed on anything
 *  that is not the emulator-only config + dev project. No deploy path exists. */
export function buildEmulatorCommand({ services = ["hosting", "auth", "firestore", "storage"], configPath = CONFIG_FILE, project = PROJECT_ID } = {}) {
  const requested = services.filter(Boolean);
  for (const svc of requested) {
    if (!ALLOWED_SERVICES.includes(svc)) {
      throw new Error(`Servicio de emulador no permitido: '${svc}'. Permitidos: ${ALLOWED_SERVICES.join(", ")}.`);
    }
  }
  if (requested.length === 0) throw new Error("Se requiere al menos un servicio ('hosting' como mínimo).");
  if (!requested.includes("hosting")) {
    throw new Error("El preview exige el emulador de Hosting ('hosting') entre los servicios.");
  }
  const base = configPath.split("/").pop();
  if (base !== CONFIG_FILE) {
    throw new Error(`Config no permitida: '${base}'. Este preview solo usa ${CONFIG_FILE} (nunca firebase.json).`);
  }
  if (project !== PROJECT_ID) {
    throw new Error(`Proyecto no permitido: '${project}'. Solo '${PROJECT_ID}' (emulador local, cero costo).`);
  }
  return ["emulators:start", "--project", PROJECT_ID, "--config", CONFIG_FILE, "--only", requested.join(",")];
}

/** Ports that the selected services will bind, read from the emulator config. */
export function portsForServices(configJson, services) {
  const emulators = configJson?.emulators ?? {};
  const ports = [];
  for (const svc of services) {
    if (!ALLOWED_SERVICES.includes(svc)) throw new Error(`Servicio desconocido: ${svc}`);
    if (svc === "ui" && emulators.ui?.enabled === false) continue;
    const port = emulators[svc]?.port;
    if (!Number.isInteger(port)) {
      throw new Error(`El config de emuladores no declara puerto para '${svc}'.`);
    }
    ports.push(port);
  }
  return ports;
}

/**
 * Probe every required port with lsof. Returns { ok, conflicts:[{port,who}] }.
 * Fail-closed: an lsof error (anything other than the standard "nothing
 * found" exit 1) counts as an unanswerable check and blocks startup.
 */
export async function findPortConflicts(ports, runLsof = defaultLsof) {
  const conflicts = [];
  for (const port of ports) {
    const result = await runLsof(port);
    if (result.occupied) conflicts.push({ port, who: result.who ?? "" });
    else if (!result.verified) {
      return {
        ok: false,
        conflicts: [{ port, who: `lsof no pudo verificar el puerto ${port}: ${result.error ?? "error desconocido"}` }],
      };
    }
  }
  return { ok: conflicts.length === 0, conflicts };
}

function defaultLsof(port) {
  return new Promise((resolvePromise) => {
    execFile("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }, (err, stdout, stderr) => {
      if (err && err.code === 1) {
        resolvePromise({ occupied: false, verified: true }); // nothing listening
        return;
      }
      if (err) {
        resolvePromise({ occupied: false, verified: false, error: (stderr || err.message).trim() });
        return;
      }
      const firstLine = String(stdout).split("\n").filter(Boolean)[1] ?? "";
      resolvePromise({ occupied: true, verified: true, who: firstLine.trim() });
    });
  });
}

function loadConfigOrExit(root) {
  try {
    return JSON.parse(readFileSync(resolve(root, CONFIG_FILE), "utf8"));
  } catch (err) {
    console.error(`✖ [hosting-preview] No se pudo leer ${CONFIG_FILE}: ${err.message}`);
    process.exit(1);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args.includes("--check") ? "check" : "start";
  const onlyArg = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
  const services = onlyArg ? onlyArg.split(",").filter(Boolean) : ["hosting", "auth", "firestore", "storage"];
  const root = process.cwd();

  let distExists = false;
  try {
    accessSync(resolve(root, "dist", "index.html"));
    distExists = true;
  } catch {
    distExists = false;
  }
  const guards = evaluateGuards(process.env, { distExists });
  if (!guards.ok) {
    console.error(`✖ [hosting-preview] BLOQUEADO: ${guards.reason}`);
    process.exit(1);
  }

  try {
    const argv = buildEmulatorCommand({ services });
    const configJson = loadConfigOrExit(root);
    const ports = portsForServices(configJson, services);
    const { ok, conflicts } = await findPortConflicts(ports);
    if (!ok) {
      console.error("✖ [hosting-preview] PUERTO OCUPADO — fail-closed, no se inicia nada:");
      for (const { port, who } of conflicts) console.error(`  - ${port}: ${who || "ocupado"}`);
      console.error("  Libera los puertos o detén la otra instancia de emuladores; no se fuerza ningún arranque.");
      process.exit(1);
    }
    console.log(`✓ [hosting-preview] guards ok (local, opt-in, proyecto ${PROJECT_ID}, config ${CONFIG_FILE})`);
    console.log(`✓ [hosting-preview] puertos libres: ${ports.join(", ")}`);
    if (mode === "check") {
      console.log("Modo --check: todo listo para `node scripts/hosting-preview-emulator.mjs`.");
      return;
    }
    console.log(`▶ firebase ${argv.join(" ")}`);
    const child = spawnSync("firebase", argv, { stdio: "inherit" });
    process.exit(child.status ?? 1);
  } catch (err) {
    console.error(`✖ [hosting-preview] BLOQUEADO: ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
