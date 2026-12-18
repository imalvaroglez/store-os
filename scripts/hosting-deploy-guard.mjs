// #746 preparation — PURE decision matrix for the FUTURE Firebase Hosting
// deploy wiring. This stub changes NO workflow today: it encodes, as tested
// logic, the fail-closed gate the real ci.yml change must implement, so the
// future workflow edit mirrors reviewed behavior instead of inventing it.
//
// Rules (from issue #746 acceptance criteria, PO architecture 2026-12):
//   - Production hosting deploys: ONLY the existing manual authorized path
//     (workflow_dispatch on main with release_production=true), targeting
//     store-os-f7cf8 under the Production environment.
//   - Pushes and schedules can NEVER publish Production. Push-to-main keeps
//     publishing ONLY a dev Preview (store-os-dev), like today's Vercel job.
//   - PR previews use ONLY store-os-dev (synthetic/anonymous data surface).
//   - Anything unrecognized or mismatched is denied (fail-closed).
"use strict";

export const DEV_PROJECT = "store-os-dev";
export const PROD_PROJECT = "store-os-f7cf8";

/**
 * @param {object} context
 * @param {string} context.eventName     push | pull_request | merge_group | workflow_dispatch | schedule
 * @param {string} context.refName       branch ref ('main' required for deploys)
 * @param {boolean} [context.releaseProduction] workflow_dispatch input release_production
 * @param {boolean} [context.deployChanged] env-select deploy-changed output
 * @param {string} [context.project]     Firebase project the job would target
 * @param {string} [context.environment] GitHub environment the job would run under
 * @returns {{allowed: boolean, target: "preview"|"production"|null, project: string|null, reason: string}}
 */
export function evaluateHostingDeploy(context) {
  const { eventName, refName = "", releaseProduction = false, deployChanged = true, project = null, environment = null } = context ?? {};

  if (!deployChanged) {
    return { allowed: false, target: null, project: null, reason: "sin cambios de runtime/deploy (env-select deploy-changed=false), nada que publicar" };
  }
  if (refName !== "main") {
    return { allowed: false, target: null, project: null, reason: `ref '${refName}' no es main: los deploy jobs exigen main` };
  }
  if (eventName === "schedule") {
    return { allowed: false, target: null, project: null, reason: "los schedules jamás publican (AC #746)" };
  }
  if (eventName === "push") {
    return requirePreview({ project, environment, note: "push a main → solo Preview dev (como el deploy Vercel actual)" });
  }
  if (eventName === "workflow_dispatch") {
    if (releaseProduction === true) {
      if (project !== PROD_PROJECT) {
        return { allowed: false, target: null, project, reason: `release_production=true exige proyecto ${PROD_PROJECT}; recibido '${project}'` };
      }
      if (environment !== "Production") {
        return { allowed: false, target: null, project, reason: `release_production=true exige environment 'Production'; recibido '${environment}'` };
      }
      return { allowed: true, target: "production", project: PROD_PROJECT, reason: "vía manual autorizada existente (release_production=true en main)" };
    }
    return requirePreview({ project, environment, note: "workflow_dispatch sin release_production → solo Preview dev" });
  }
  if (eventName === "pull_request" || eventName === "merge_group") {
    return requirePreview({ project, environment, note: "PR preview solo store-os-dev (AC #746)" });
  }
  return { allowed: false, target: null, project: null, reason: `evento no reconocido '${eventName}': fail-closed` };
}

function requirePreview({ project, environment, note }) {
  if (project !== DEV_PROJECT) {
    return { allowed: false, target: null, project, reason: `Preview exige proyecto ${DEV_PROJECT}; recibido '${project}'` };
  }
  if (environment !== null && environment !== "Preview") {
    return { allowed: false, target: null, project, reason: `Preview exige environment 'Preview'; recibido '${environment}'` };
  }
  return { allowed: true, target: "preview", project: DEV_PROJECT, reason: note };
}

/**
 * Fail-closed probe resolution for the release guard / posdeploy check: the
 * origin being probed MUST be the same origin the deploy mutates. Today the
 * probe is hard-coded to the Vercel origin; after the (#745 phase-3) cutover
 * commit both must point at the Hosting origin in the same commit.
 */
export function resolveProbeTarget({ target, vercelOrigin = "https://store-os-alpha.vercel.app", hostingOrigin = null }) {
  if (target === "production") {
    if (!hostingOrigin) return { ok: false, reason: "origen Hosting de producción sin configurar: no se sondea contra una página desconocida" };
    if (typeof hostingOrigin !== "string" || !/^https:\/\/[a-z0-9.-]+$/.test(hostingOrigin)) {
      return { ok: false, reason: `origen Hosting inválido: '${hostingOrigin}'` };
    }
    return { ok: true, url: hostingOrigin, reason: "probe ↔ deploy apuntan al mismo origen Hosting" };
  }
  if (target === "preview") {
    return { ok: true, url: vercelOrigin, reason: "el guard de producción sigue en Vercel mientras Vercel sea el origen vigente (pre-corte)" };
  }
  return { ok: false, reason: `target desconocido '${target}': fail-closed` };
}
