import test from "node:test";
import assert from "node:assert/strict";
import {
  parseLsRemote,
  classifyVersionTag,
  planTraceability,
  evaluateTraceabilityGuard,
  resolveReportRefs,
} from "./release-traceability.mjs";
import { buildReleaseComponentReport } from "./release-components-report.mjs";

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER = "cccccccccccccccccccccccccccccccccccccccc";

test("parseLsRemote prefiere el SHA peelado (^{}) sobre el crudo (annotated tags)", () => {
  const refs = parseLsRemote(
    `${OTHER}\trefs/tags/release/last\n${SHA}\trefs/tags/release/last^{}\n`
  );
  assert.equal(refs.get("refs/tags/release/last"), SHA);
});

test("parseLsRemote ignora líneas malformadas", () => {
  const refs = parseLsRemote("linea-sin-tab\n\nx\ty\tz\n");
  assert.equal(refs.size, 0);
});

test("classifyVersionTag: ausente → create", () => {
  assert.equal(classifyVersionTag(new Map(), "release/1.48.0", SHA), "create");
});

test("classifyVersionTag: mismo SHA → no-op (idempotencia)", () => {
  const refs = new Map([["refs/tags/release/1.48.0", SHA]]);
  assert.equal(classifyVersionTag(refs, "release/1.48.0", SHA), "no-op");
});

test("classifyVersionTag: otro SHA → conflicto (nunca sobreescribe en silencio)", () => {
  const refs = new Map([["refs/tags/release/1.48.0", OTHER]]);
  assert.equal(classifyVersionTag(refs, "release/1.48.0", SHA), "conflict");
});

const emptyRefs = () => new Map();

test("planTraceability: despacho directo sin trazabilidad previa genera el plan completo", () => {
  const plan = planTraceability({
    candidateSha: SHA,
    version: "1.48.0",
    localDate: "2026-12-23",
    remoteRefs: emptyRefs(),
  });
  const actions = Object.fromEntries(plan.actions.map((a) => [a.ref, a.action]));
  assert.deepEqual(actions, {
    "release/1.48.0": "create",
    "refs/tags/release/last": "update",
    "release-window/2026-12-23": "update",
    "gh-release:release/1.48.0": "create",
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.conflict, null);
});

test("planTraceability: segundo plan con el mismo SHA es no-op total (idempotencia verificable)", () => {
  const input = { candidateSha: SHA, version: "1.48.0", localDate: "2026-12-23" };
  const after = planTraceability({
    ...input,
    remoteRefs: new Map([
      ["refs/tags/release/1.48.0", SHA],
      ["refs/tags/release/last", SHA],
      ["refs/tags/release-window/2026-12-23", SHA],
    ]),
    githubReleaseExists: true,
  });
  assert.ok(after.actions.every((a) => a.action === "no-op"), "todas las acciones deben ser no-op");
  assert.equal(after.ok, true);
});

test("planTraceability: release/last stale (apunta a otro SHA) se actualiza; el tag de versión con otro SHA es conflicto", () => {
  const plan = planTraceability({
    candidateSha: SHA,
    version: "1.48.0",
    localDate: "2026-12-23",
    remoteRefs: new Map([
      ["refs/tags/release/1.48.0", OTHER],
      ["refs/tags/release/last", SHA2],
    ]),
  });
  assert.equal(plan.ok, false);
  assert.match(plan.conflict, /release\/1\.48\.0/);
  assert.match(plan.conflict, /no sobreescribe/);
  const byRef = Object.fromEntries(plan.actions.map((a) => [a.ref, a.action]));
  assert.equal(byRef["refs/tags/release/last"], "update");
});

test("planTraceability rechaza entradas inválidas", () => {
  assert.throws(() => planTraceability({ candidateSha: "nope", version: "1.48.0", localDate: "2026-12-23", remoteRefs: emptyRefs() }));
  assert.throws(() => planTraceability({ candidateSha: SHA, version: "", localDate: "2026-12-23", remoteRefs: emptyRefs() }));
  assert.throws(() => planTraceability({ candidateSha: SHA, version: "1.48.0", localDate: "23-12-2026", remoteRefs: emptyRefs() }));
});

test("evaluateTraceabilityGuard: tag de versión con el SHA del candidato → no-op acreditado", () => {
  const guard = evaluateTraceabilityGuard({
    version: "1.48.0",
    candidateSha: SHA,
    remoteRefs: new Map([["refs/tags/release/1.48.0", SHA]]),
  });
  assert.equal(guard.accredited, true);
  assert.match(guard.reason, /1\.48\.0/);
  assert.match(guard.reason, new RegExp(SHA.slice(0, 12)));
});

test("evaluateTraceabilityGuard: tag apuntando a otro SHA NO acredita (deja que la ventana decida)", () => {
  const guard = evaluateTraceabilityGuard({
    version: "1.48.0",
    candidateSha: SHA,
    remoteRefs: new Map([["refs/tags/release/1.48.0", OTHER]]),
  });
  assert.equal(guard.accredited, false);
});

test("evaluateTraceabilityGuard: sin tag no acredita", () => {
  assert.equal(
    evaluateTraceabilityGuard({ version: "1.48.0", candidateSha: SHA, remoteRefs: emptyRefs() }).accredited,
    false
  );
});

test("resolveReportRefs llena SHA y estados desde los tags, resolviendo «desconocido»", () => {
  const resolved = resolveReportRefs({
    candidateSha: SHA,
    version: "1.48.0",
    remoteRefs: new Map([
      ["refs/tags/release/last", SHA2],
      ["refs/tags/release/1.48.0", SHA],
    ]),
  });
  assert.equal(resolved.previousSha, SHA2);
  assert.equal(resolved.previousShaStatus, "observado");
  assert.equal(resolved.releaseTagSha, SHA);
  assert.equal(resolved.releaseTagShaStatus, "observado");
});

test("resolveReportRefs sin tags reporta «desconocido» sin inventar SHAs", () => {
  const resolved = resolveReportRefs({ candidateSha: SHA, version: "1.48.0", remoteRefs: emptyRefs() });
  assert.equal(resolved.previousSha, "");
  assert.equal(resolved.previousShaStatus, "desconocido");
  assert.equal(resolved.releaseTagShaStatus, "desconocido");
});

test("#940 contrato 4: el informe resuelve «desconocido» cuando los tags existen (fuente de comparación)", () => {
  const remoteRefsRaw = `${SHA2}\trefs/tags/release/last\n${SHA}\trefs/tags/release/1.48.0\n`;
  const report = buildReleaseComponentReport({
    candidateSha: SHA,
    candidateVersion: "1.48.0",
    project: "store-os-f7cf8",
    remoteRefsRaw,
  });
  assert.equal(report.previousSha, SHA2);
  assert.equal(report.previousShaStatus, "observado");
  assert.equal(report.releaseTag, "release/1.48.0");
  assert.equal(report.releaseTagSha, SHA);
  assert.equal(report.releaseTagShaStatus, "observado");
});

test("#940 contrato 4: sin tags ni salida cruda el informe mantiene «desconocido»", () => {
  const report = buildReleaseComponentReport({
    candidateSha: SHA,
    candidateVersion: "1.48.0",
    project: "store-os-f7cf8",
  });
  assert.equal(report.previousShaStatus, "desconocido");
  assert.equal(report.releaseTagShaStatus, "desconocido");
});

test("#940 contrato 4: los estados aportados por CI no se sobreescriben con la resolución por tags", () => {
  const remoteRefsRaw = `${SHA2}\trefs/tags/release/last\n`;
  const report = buildReleaseComponentReport({
    candidateSha: SHA,
    candidateVersion: "1.48.0",
    project: "store-os-f7cf8",
    previousShaStatus: "ausente",
    remoteRefsRaw,
  });
  assert.equal(report.previousShaStatus, "ausente");
});

test("#940: el plan preserva el orden de tags — versión, luego release/last y release-window con force", () => {
  const plan = planTraceability({
    candidateSha: SHA,
    version: "1.48.0",
    localDate: "2026-12-23",
    remoteRefs: emptyRefs(),
  });
  assert.deepEqual(
    plan.actions.map((a) => `${a.ref}:${a.kind}:${a.action}`),
    [
      "release/1.48.0:tag:create",
      "refs/tags/release/last:tag-force:update",
      "release-window/2026-12-23:tag-force:update",
      "gh-release:release/1.48.0:gh-release:create",
    ]
  );
});

test("#940: release/last y release-window ya acreditando al candidato son no-op (idempotencia por tag)", () => {
  const plan = planTraceability({
    candidateSha: SHA,
    version: "1.48.0",
    localDate: "2026-12-23",
    remoteRefs: new Map([
      ["refs/tags/release/last", SHA],
      ["refs/tags/release-window/2026-12-23", SHA],
    ]),
    githubReleaseExists: true,
  });
  const forced = plan.actions.filter((a) => a.kind === "tag-force");
  assert.ok(forced.length === 2 && forced.every((a) => a.action === "no-op"));
});
