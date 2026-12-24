#!/usr/bin/env node
// #940 — Trazabilidad de publicación como único escritor compartido.
//
// El problema: la acreditación (tags release/<versión>, release/last con force,
// release-window/AAAA-MM-DD y GitHub Release) vivía SOLO en release-window.yml.
// Los despachos directos de ci.yml con release_production=true (incluido Sev-1,
// #885) publicaban a producción sin dejar tags ni Release → release/last stale
// y guard de ventana roto.
//
// Este script ES la escritura de trazabilidad: idempotente, fail-closed ante
// conflicto de SHA y testable sin red (las funciones puras reciben los refs ya
// leídos). La ventana (#940) y el despacho directo de ci.yml lo invocan igual,
// así no hay segundo escritor con reglas distintas.
//
// Modos:
//   --apply   ejecuta el plan (git tag/push + gh release create). Sale 1 ante
//             conflicto de SHA (nunca sobreescribe un tag de versión distinto).
//   --guard   modo consulta para el guard de la ventana: exit 0 cuando el tag
//             release/<versión> ya acredita el SHA del candidato (no-op
//             acreditado), exit 1 en cualquier otro caso (la ventana decide).
//   --plan    imprime el plan JSON sin ejecutar nada (pruebas/diagnóstico).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SHA_RE = /^[0-9a-f]{40}$/i;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** git ls-remote → Map ref → SHA peelado (prefiere ^{} para tags anotados). */
export function parseLsRemote(output) {
  const refs = new Map();
  for (const line of String(output ?? "").split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const sha = line.slice(0, tab).trim();
    const ref = line.slice(tab + 1).trim();
    if (!/^[0-9a-f]{40}$/.test(sha) || !ref) continue;
    if (ref.endsWith("^{}")) {
      const base = ref.slice(0, -3);
      refs.set(base, sha); // peeled wins over the raw (possibly object) id
    } else if (!refs.has(ref)) {
      refs.set(ref, sha);
    }
  }
  return refs;
}

/** Clasifica el tag release/<versión> frente al SHA del candidato. */
export function classifyVersionTag(remoteRefs, versionRef, candidateSha) {
  const fullRef = versionRef.startsWith("refs/tags/") ? versionRef : `refs/tags/${versionRef}`;
  const existing = remoteRefs.get(fullRef);
  if (!existing) return "create";
  if (existing.toLowerCase() === candidateSha.toLowerCase()) return "no-op";
  return "conflict";
}

/**
 * Plan puro de trazabilidad para un candidato. Nunca toca la red ni el repo.
 * release/<versión>: create | no-op | conflict (fail-closed).
 * release/last y release-window/<fecha>: update con force salvo que ya apunten
 * al candidato (no-op) — moverlos es su semántica histórica.
 * GitHub Release: create si no existe; no-op si ya está (idempotente).
 */
export function planTraceability({ candidateSha, version, localDate, remoteRefs, githubReleaseExists = false }) {
  if (!SHA_RE.test(String(candidateSha ?? ""))) throw new Error("candidateSha inválido (se espera SHA completo de 40 hex)");
  if (!VERSION_RE.test(String(version ?? ""))) throw new Error("version inválida (se espera semver estricto X.Y.Z)");
  if (!DATE_RE.test(String(localDate ?? ""))) throw new Error("localDate inválida (se espera AAAA-MM-DD)");
  if (!(remoteRefs instanceof Map)) throw new Error("remoteRefs debe ser un Map ref→sha");

  const versionRef = `refs/tags/release/${version}`;
  const versionAction = classifyVersionTag(remoteRefs, versionRef, candidateSha);
  const movable = (ref) => {
    const fullRef = ref.startsWith("refs/tags/") ? ref : `refs/tags/${ref}`;
    return remoteRefs.get(fullRef)?.toLowerCase() === candidateSha.toLowerCase() ? "no-op" : "update";
  };
  const actions = [
    { ref: `release/${version}`, action: versionAction, kind: "tag" },
    { ref: "refs/tags/release/last", action: movable("refs/tags/release/last"), kind: "tag-force" },
    { ref: `release-window/${localDate}`, action: movable(`release-window/${localDate}`), kind: "tag-force" },
    { ref: `gh-release:release/${version}`, action: githubReleaseExists ? "no-op" : "create", kind: "gh-release" },
  ];
  const conflict =
    versionAction === "conflict"
      ? `el tag release/${version} ya existe apuntando a ${remoteRefs.get(versionRef)} y el candidato es ${candidateSha}; la trazabilidad no sobreescribe en silencio — revisa el runbook de recuperación parcial antes de actuar`
      : null;
  return { ok: conflict === null, conflict, actions };
}

/**
 * Guard de la ventana (#940 contrato 2): el tag release/<versión> ya presente
 * con el SHA del candidato acredita que la publicación ya ocurrió → la ventana
 * puede concluir SIN LIBERAR de forma acreditada (no-op con evidencia) en vez
 * de dejar tags stale.
 */
export function evaluateTraceabilityGuard({ version, candidateSha, remoteRefs }) {
  if (!VERSION_RE.test(String(version ?? "")) || !SHA_RE.test(String(candidateSha ?? ""))) {
    return { accredited: false, reason: "entrada inválida para el guard de trazabilidad" };
  }
  const tagged = remoteRefs.get(`refs/tags/release/${version}`);
  if (tagged && tagged.toLowerCase() === candidateSha.toLowerCase()) {
    return {
      accredited: true,
      reason: `release/${version} ya acredita al candidato ${candidateSha.slice(0, 12)} (trazabilidad existente)`,
    };
  }
  if (tagged) {
    return {
      accredited: false,
      reason: `release/${version} existe pero apunta a ${tagged.slice(0, 12)}, no al candidato ${candidateSha.slice(0, 12)}`,
    };
  }
  return { accredited: false, reason: `sin tag release/${version} en el remoto` };
}

/**
 * Fuente de comparación para release-components-report (#940 contrato 4):
 * resuelve SHA y estados de release/last y release/<versión> desde los refs
 * del remoto, para que el informe deje de decir «desconocido» cuando los tags
 * existen. Solo lectura; nunca inventa SHAs.
 */
export function resolveReportRefs({ candidateSha, version, remoteRefs }) {
  if (!SHA_RE.test(String(candidateSha ?? ""))) throw new Error("candidateSha inválido");
  if (!VERSION_RE.test(String(version ?? ""))) throw new Error("version inválida");
  const previousSha = remoteRefs.get("refs/tags/release/last") ?? "";
  const releaseTagSha = remoteRefs.get(`refs/tags/release/${version}`) ?? "";
  return {
    previousSha,
    previousShaStatus: previousSha ? "observado" : "desconocido",
    releaseTagSha,
    releaseTagShaStatus: releaseTagSha ? "observado" : "desconocido",
  };
}

function lsRemoteTags() {
  const patterns = ["refs/tags/release/*"];
  const out = execFileSync("git", ["ls-remote", "origin", ...patterns], { encoding: "utf8" });
  return parseLsRemote(out);
}

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Nombre corto del tag: GitHub rechaza `git push ... refs/tags/X` como fuente suelta (GH014). */
export function shortTagName(ref) {
  return ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : ref;
}

/**
 * Comandos git para acreditar un tag (puro, sin ejecutar). El push usa SIEMPRE
 * el nombre corto del tag — nunca un argumento-fuente que empiece con `refs/`,
 * porque el remoto lo rechaza con GH014 (bug observado en run 51454987547).
 */
export function tagCommandArgs({ kind, version, ref, candidateSha }) {
  const tagName = kind === "tag" ? `release/${version}` : shortTagName(ref);
  return [
    kind === "tag" ? ["git", ["tag", tagName, candidateSha]] : ["git", ["tag", "-f", tagName, candidateSha]],
    kind === "tag"
      ? ["git", ["push", "origin", tagName]]
      : ["git", ["push", "-f", "origin", tagName]],
  ];
}

function apply(plan, { version, candidateSha, localDate, notesFile }) {
  // Conflicto → falla cerrada ANTES de mutar nada (no hay escritura parcial).
  if (!plan.ok) throw new Error(`Conflicto de trazabilidad: ${plan.conflict}`);
  const summary = [];
  for (const action of plan.actions) {
    if (action.action === "no-op") {
      summary.push(`${action.ref}: no-op (ya acredita al candidato)`);
      continue;
    }
    if (action.kind === "tag" || action.kind === "tag-force") {
      for (const [cmd, args] of tagCommandArgs({ kind: action.kind, version, ref: action.ref, candidateSha })) {
        run(cmd, args);
      }
    } else if (action.kind === "gh-release") {
      const notes = notesFile
        ? run("node", ["-e", `const r=JSON.parse(require('fs').readFileSync(${JSON.stringify(notesFile)},'utf8'));const v=r.find(x=>x.version===${JSON.stringify(version)});process.stdout.write('# '+(v?.title??v??'')+'\\n'+(Array.isArray(v?.notes)?v.notes.map(n=>'- '+n).join('\\n'):''))`])
        : `Release ${version}`;
      run("gh", ["release", "create", `release/${version}`, "--target", candidateSha, "--title", `Release ${version} (${localDate})`, "--notes", notes]);
    }
    summary.push(`${action.ref}: ${action.action}`);
  }
  return summary;
}

function main(argv) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const version = JSON.parse(readFileSync(`${root}/package.json`, "utf8")).version;
  const candidateSha = process.env.CANDIDATE_SHA || process.env.SHA || "";
  const localDate = process.env.RELEASE_LOCAL_DATE || run("bash", ["-c", "TZ=America/Mexico_City date '+%F'"]);
  const notesFile = process.env.RELEASE_NOTES_FILE || "src/releases/releases.json";
  const remoteRefs = lsRemoteTags();

  if (argv.includes("--guard")) {
    const guard = evaluateTraceabilityGuard({ version, candidateSha, remoteRefs });
    console.log(guard.reason);
    process.exitCode = guard.accredited ? 0 : 1;
    return;
  }
  const githubReleaseExists = (() => {
    try {
      run("gh", ["release", "view", `release/${version}`]);
      return true;
    } catch {
      return false;
    }
  })();
  const plan = planTraceability({ candidateSha, version, localDate, remoteRefs, githubReleaseExists });
  if (argv.includes("--plan")) {
    console.log(JSON.stringify(plan, null, 2));
    process.exitCode = plan.ok ? 0 : 1;
    return;
  }
  if (!argv.includes("--apply")) throw new Error("uso: node scripts/release-traceability.mjs --apply | --plan | --guard");
  if (!plan.ok) {
    console.error(`✖ Trazabilidad no ejecutada: ${plan.conflict}`);
    process.exitCode = 1;
    return;
  }
  for (const line of apply(plan, { version, candidateSha, localDate, notesFile })) console.log(`✔ ${line}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`✖ ${err.message}`);
    process.exitCode = 1;
  }
}
