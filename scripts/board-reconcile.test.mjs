// Contrato del reconciliador único del tablero (PO, 2026-12-12). GraphQL se
// simula con un adaptador falsificable; las pruebas acreditan idempotencia,
// verificación canónica previa, read-after-write, mutaciones obsoletas y el
// corte ordenado ante rate limit real sin consumir cuota.
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Aislar el estado persistente (cola/cache) en un directorio temporal ANTES
// de importar el módulo: las pruebas jamás tocan la cola real.
const stateDir = mkdtempSync(path.join(tmpdir(), "board-reconcile-test-"));
process.env.STORE_OS_STATE_DIR = stateDir;
process.on("exit", () => rmSync(stateDir, { recursive: true, force: true }));
const queueFile = path.join(stateDir, "board-queue.json");
const { enqueue, enqueueOnDisk, saveQueueMerged, runOnce, syncFromCanonical, verifyFromCanonical, listIssuesWithStatus, RateLimitExhausted, runGraphql } = await import("./board-reconcile.mjs");

function fakeAdapters({ labelsByIssue, items, columns }) {
  const calls = [];
  let graphqlBudget = Infinity;
  const adapter = {
    exec() {
      throw new Error("usar graphql()");
    },
  };
  const graphqlImpl = (query, variables) => {
    calls.push({ query, variables });
    if (calls.length > graphqlBudget) {
      const error = new Error("gh: GraphQL: API rate limit exceeded");
      error.stderr = "GraphQL: API rate limit already exceeded";
      throw error;
    }
    if (query.includes("projectV2(number")) {
      return {
        user: {
          projectV2: {
            id: "PV_1",
            fields: {
              nodes: [
                { __typename: "ProjectV2SingleSelectField", id: "FIELD_1", name: "Status", options: columns },
              ],
            },
          },
        },
      };
    }
    if (query.includes("projectItems")) {
      const node = items[variables.number] ?? null;
      return { repository: { issue: { id: "ISSUE_" + variables.number, projectItems: { nodes: node ? [{ id: node.id, project: { id: "PV_1" }, fieldValues: { nodes: node.column ? [{ __typename: "ProjectV2ItemFieldSingleSelectValue", field: { name: "Status" }, name: node.column }] : [] } }] : [] } } } };
    }
    if (query.includes("addProjectV2ItemById")) {
      const number = Number(String(variables.contentId).replace("ISSUE_", ""));
      if (!items[number]) items[number] = { id: "ITEM_" + number, column: null };
      return { addProjectV2ItemById: { item: { id: items[number].id } } };
    }
    if (query.includes("updateProjectV2ItemFieldValue")) {
      const option = columns.find((o) => o.id === variables.optionId);
      for (const item of Object.values(items)) {
        if (item.id === variables.itemId) item.column = option.name;
      }
      return { updateProjectV2ItemFieldValue: { clientMutationId: null } };
    }
    throw new Error(`query no simulada: ${query.slice(0, 60)}`);
  };
  const rest = {
    getIssueLabels: (number) => [...(labelsByIssue[number] ?? [])],
  };
  const probe = { calls, setBudget: (n) => { graphqlBudget = n; } };
  // inyecta la implementación GraphQL en el adaptador exec
  adapter.exec = (cmd, args) => {
    if (cmd === "gh" && args[1] === "graphql") {
      const q = args[3].replace("query=", "");
      const v = {};
      for (let i = 4; i + 1 < args.length; i += 2) {
        if (args[i] === "-F" || args[i] === "-f") v[args[i + 1].split("=")[0]] = args[i + 1].slice(args[i + 1].indexOf("=") + 1);
      }
      return JSON.stringify({ data: graphqlImpl(q, v) });
    }
    throw new Error(`comando no simulado: ${cmd} ${args.join(" ")}`);
  };
  return { adapter, rest, probe };
}

const COLUMNS = ["Por iniciar", "En progreso", "Testing", "Por liberar", "Bloqueado", "Pendientes", "Done"].map(
  (name, i) => ({ id: `OPT_${i}`, name }),
);

function baseState() {
  return {
    labelsByIssue: { 632: ["status:por-liberar", "fin:F3"], 806: ["status:testing"] },
    items: { 632: { id: "ITEM_632", column: "Testing" }, 806: { id: "ITEM_806", column: "Testing" } },
    columns: COLUMNS,
  };
}

describe("runGraphql", () => {
  it("traduce el agotamiento real a RateLimitExhausted", () => {
    const adapter = {
      exec() {
        const error = new Error("gh failed");
        error.stderr = "GraphQL: API rate limit already exceeded for user";
        throw error;
      },
    };
    expect(() => runGraphql(adapter, "query { x }", {})).toThrowError(RateLimitExhausted);
  });
});

describe("cola", () => {
  it("encolar dos veces la misma issue actualiza en vez de duplicar", () => {
    const queue = { pending: [] };
    expect(enqueue(queue, { issue: 632, target: "por-liberar", evidence: "e1" })).toEqual({ queued: true, updated: false });
    expect(enqueue(queue, { issue: 632, target: "done", evidence: "e2" })).toEqual({ queued: false, updated: true });
    expect(queue.pending).toHaveLength(1);
    expect(queue.pending[0].target).toBe("done");
  });
});

describe("runOnce", () => {
  it("mueve el ítem, confirma con read-after-write y despacha", () => {
    const state = baseState();
    const { adapter, rest } = fakeAdapters(state);
    const queue = { pending: [{ issue: 632, target: "por-liberar", evidence: "QA12" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.moved).toEqual([{ issue: 632, column: "Por liberar" }]);
    expect(state.items[632].column).toBe("Por liberar");
    expect(queue.pending).toHaveLength(0);
  });

  it("no aplica una mutación obsoleta cuando la etiqueta canónica cambió", () => {
    const state = baseState();
    const { adapter, rest } = fakeAdapters(state);
    const queue = { pending: [{ issue: 632, target: "done", evidence: "obsoleta" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.moved).toEqual([]);
    expect(state.items[632].column).toBe("Testing");
    expect(queue.pending[0].target).toBe("por-liberar"); // re-objetivo canónico
  });

  it("confirma sin mutar cuando el tablero ya refleja el destino (idempotente)", () => {
    const state = baseState();
    state.items[806].column = "Testing";
    const { adapter, rest } = fakeAdapters(state);
    const queue = { pending: [{ issue: 806, target: "testing", evidence: "reintento" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.moved).toEqual([{ issue: 806, column: "Testing", confirmed: true }]);
    expect(queue.pending).toHaveLength(0);
  });

  it("corta ordenadamente ante rate limit real conservando los pendientes", () => {
    const state = baseState();
    const { adapter, rest, probe } = fakeAdapters(state);
    probe.setBudget(0); // la primera operación GraphQL ya está agotada
    const queue = { pending: [{ issue: 632, target: "por-liberar", evidence: "e" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.exhausted).toBe(true);
    expect(results.moved).toEqual([]);
    expect(queue.pending).toHaveLength(1);
    expect(state.items[632].column).toBe("Testing");
  });

  it("M1: se abstiene de mover cuando el estado canónico es desconocido", () => {
    // issue SIN etiqueta status:*: unknown ≠ valor; conservar en cola y
    // señalizar la divergencia sin tocar el tablero.
    const state = baseState();
    state.labelsByIssue[632] = ["fin:F3"]; // sin status:*
    const { adapter, rest } = fakeAdapters(state);
    const queue = { pending: [{ issue: 632, target: "por-liberar", evidence: "e" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.moved).toEqual([]);
    expect(results.skipped).toEqual([{ issue: 632, reason: "sin estado canónico" }]);
    expect(state.items[632].column).toBe("Testing"); // tablero intacto
    expect(queue.pending).toHaveLength(1); // conservada para reconciliación
  });

  it("verifica el estado canónico por REST antes de mover", () => {
    const state = baseState();
    state.labelsByIssue[632] = ["status:en-progreso"]; // regresión administrativa
    const { adapter, rest } = fakeAdapters(state);
    const queue = { pending: [{ issue: 632, target: "por-liberar", evidence: "e" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.moved).toEqual([]);
    expect(state.items[632].column).toBe("Testing"); // sin regresión del tablero
  });

  it("reutiliza el cache de field/opciones entre pasadas", () => {
    const state = baseState();
    const { adapter, rest, probe } = fakeAdapters(state);
    const cache = {};
    runOnce({ adapter, rest, queue: { pending: [{ issue: 632, target: "por-liberar", evidence: "" }] }, cache });
    const callsBefore = probe.calls.length;
    runOnce({ adapter, rest, queue: { pending: [{ issue: 806, target: "en-progreso", evidence: "" }] }, cache });
    const projectQueries = probe.calls.slice(callsBefore).filter((c) => c.query.includes("projectV2(number")).length;
    expect(projectQueries).toBe(0); // consultas incrementales, sin re-descubrir
  });


});
describe("syncFromCanonical (stateless)", () => {
  it("deriva el trabajo de etiqueta↔columna sin cola local y corrige divergencias", () => {
    const state = baseState();
    state.labelsByIssue[632] = ["status:por-liberar", "fin:F3"]; // tablero: Testing → divergente
    const { adapter, rest } = fakeAdapters(state);
    const results = syncFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [{ number: 632, labels: state.labelsByIssue[632] }, { number: 806, labels: state.labelsByIssue[806] }],
    });
    expect(results.moved).toEqual([{ issue: 632, column: "Por liberar" }]);
    expect(results.checked).toBe(1); // 806 ya sincronizada
    expect(state.items[632].column).toBe("Por liberar");
  });

  it("se abstiene ante canónico desconocido y ante cancelado (sin columna)", () => {
    const state = baseState();
    state.labelsByIssue[632] = ["fin:F3"]; // sin estado
    state.labelsByIssue[806] = ["status:cancelado"];
    state.items[806].column = "Done";
    const { adapter, rest } = fakeAdapters(state);
    const results = syncFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [{ number: 632, labels: state.labelsByIssue[632] }, { number: 806, labels: state.labelsByIssue[806] }],
    });
    expect(results.moved).toEqual([]);
    expect(results.skipped).toEqual([{ issue: 632, reason: "sin estado canónico" }]);
    expect(state.items[806].column).toBe("Done"); // cancelado no se toca
  });

  it("recupera todo lo pendiente tras pérdida de la cola (stateless)", () => {
    const state = baseState();
    state.labelsByIssue[806] = ["status:por-liberar"]; // tablero Testing → divergente
    const { adapter, rest } = fakeAdapters(state);
    // sin cola alguna: el trabajo se deriva por completo del canónico
    const results = syncFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [{ number: 632, labels: ["status:por-liberar"] }, { number: 806, labels: ["status:por-liberar"] }],
    });
    expect(results.moved).toHaveLength(2);
  });

  it("corta ordenadamente ante rate limit real y la siguiente ejecución reconvoca", () => {
    const state = baseState();
    const { adapter, rest, probe } = fakeAdapters(state);
    probe.setBudget(0);
    const results = syncFromCanonical({ adapter, rest, cache: {}, listIssues: () => [{ number: 632, labels: ["status:por-liberar"] }] });
    expect(results.exhausted).toBe(true);
    expect(results.moved).toEqual([]);
  });
});

// #900: encolado en disco desde issue-status y guardado fusionado ante
// escritores concurrentes: ninguna entrada se pierde ni se corrompe.
describe("cola en disco y escritores concurrentes (#900)", () => {
  it("enqueueOnDisk escribe la cola y deduplica por issue", () => {
    rmSync(queueFile, { force: true });
    expect(enqueueOnDisk({ issue: 555, target: "en-progreso", evidence: "e1", session: "t" })).toEqual({ queued: true, updated: false });
    expect(enqueueOnDisk({ issue: 555, target: "testing", evidence: "e2", session: "t" })).toEqual({ queued: false, updated: true });
    const saved = JSON.parse(readFileSync(queueFile, "utf8"));
    expect(saved.pending).toHaveLength(1);
    expect(saved.pending[0]).toMatchObject({ issue: 555, target: "testing", evidence: "e2" });
  });

  it("saveQueueMerged preserva entradas ajenas añadidas durante la operación", () => {
    rmSync(queueFile, { force: true });
    writeFileSync(queueFile, JSON.stringify({ pending: [{ issue: 777, target: "testing", evidence: "ajena" }] }), "utf8");
    const processed = { pending: [{ issue: 632, target: "por-liberar", evidence: "propia" }] };
    saveQueueMerged(processed, new Set([632]));
    const saved = JSON.parse(readFileSync(queueFile, "utf8"));
    expect(saved.pending.map((e) => e.issue).sort()).toEqual([632, 777]);
  });
});

// #900a: cobertura de issues ABIERTAS y CERRADAS. El caso #784: issue cerrada
// con status:done que seguía apareciendo en Testing porque `sync` sólo
// enumeraba abiertas. La etiqueta sigue siendo canónica; la columna debe
// alcanzar también a las cerradas (incluida Done).
describe("cobertura de issues cerradas (#900a)", () => {
  it("sync mueve una issue cerrada con status:done atascada en una columna previa", () => {
    const state = baseState();
    state.items[784] = { id: "ITEM_784", column: "Testing" }; // cerrada como done, tablero atascado
    state.labelsByIssue[784] = ["status:done"]; // canónico consistente para la re-verificación previa a mutar
    const { adapter, rest } = fakeAdapters(state);
    const results = syncFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [{ number: 784, labels: ["status:done"], state: "closed" }],
    });
    expect(results.moved).toEqual([{ issue: 784, column: "Done" }]);
    expect(state.items[784].column).toBe("Done");
  });

  it("confirma una issue cerrada ya sincronizada sin mutar el tablero", () => {
    const state = baseState();
    state.items[784] = { id: "ITEM_784", column: "Done" };
    const { adapter, rest } = fakeAdapters(state);
    const results = syncFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [{ number: 784, labels: ["status:done"], state: "closed" }],
    });
    expect(results.moved).toEqual([]);
    expect(results.checked).toBe(1);
    expect(state.items[784].column).toBe("Done");
  });
});

// #900a: el listado para sync cubre abiertas (paginadas) y cerradas por
// consulta acotada por etiqueta de estado — nunca un volcado completo de
// cerradas; `cancelado` se excluye porque no tiene columna canónica.
describe("listIssuesWithStatus (#900a)", () => {
  const openIssue = { number: 1, state: "open", labels: [{ name: "status:en-progreso" }] };
  const closedDone = { number: 784, state: "closed", labels: [{ name: "status:done" }] };
  const closedBlocked = { number: 700, state: "closed", labels: [{ name: "status:bloqueado" }] };
  const pr = { number: 5, state: "open", pull_request: {}, labels: [] };

  it("lista abiertas y cerradas por etiqueta, sin PRs y sin volcado de cerradas", () => {
    const paths = [];
    const isPage1 = (restPath) => /[?&]page=1$/.test(restPath); // exacto: evita page=10/100...
    const fetchPage = (restPath) => {
      paths.push(restPath);
      if (restPath.includes("state=open")) return isPage1(restPath) ? [openIssue, pr] : [];
      if (isPage1(restPath)) {
        if (restPath.includes("labels=status%3Abloqueado")) return [closedBlocked];
        if (restPath.includes("labels=status%3Adone")) return [closedDone];
      }
      return [];
    };
    const issues = listIssuesWithStatus(fetchPage);
    expect(issues).toEqual([
      { number: 1, state: "open", labels: ["status:en-progreso"] },
      { number: 700, state: "closed", labels: ["status:bloqueado"] },
      { number: 784, state: "closed", labels: ["status:done"] },
    ]);
    // cada consulta cerrada está acotada por una etiqueta de estado concreta
    expect(paths.filter((p) => p.includes("state=closed")).every((p) => p.includes("labels="))).toBe(true);
    // cancelado no se consulta: sin columna canónica, fuera del alcance del tablero
    expect(paths.some((p) => p.includes("labels=status%3Acancelado"))).toBe(false);
  });

  it("deduplica una issue listada dos veces (cierre concurrente durante el listado)", () => {
    let doneCalls = 0;
    const fetchPage = (restPath) => {
      if (restPath.includes("state=open")) return /[?&]page=1$/.test(restPath) ? [{ ...closedDone, state: "open" }] : [];
      if (restPath.includes("labels=status%3Adone") && /[?&]page=1$/.test(restPath) && (doneCalls += 1) === 1) return [closedDone];
      return [];
    };
    const issues = listIssuesWithStatus(fetchPage);
    expect(issues.filter((i) => i.number === 784)).toHaveLength(1);
  });
});

// #900b: incorporación automática de historias ausentes del Project (#784 se
// agregó a mano durante la reconciliación del 19-dic; ahora es automática).
describe("incorporación automática de historias ausentes (#900b)", () => {
  it("sync añade al Project una historia con estado canónico sin ítem y la coloca en su columna", () => {
    const state = baseState(); // 999 tiene estado canónico pero NO existe en el tablero
    state.labelsByIssue[999] = ["status:testing"]; // canónico consistente para la re-verificación previa a mutar
    const { adapter, rest } = fakeAdapters(state);
    const results = syncFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [{ number: 999, labels: ["status:testing"], state: "open" }],
    });
    expect(results.added).toEqual([{ issue: 999, column: "Testing" }]);
    expect(state.items[999]).toMatchObject({ id: "ITEM_999", column: "Testing" });
  });

  it("runOnce incorpora la historia ausente y despacha la entrada", () => {
    const state = baseState();
    state.labelsByIssue[999] = ["status:testing"]; // canónico verificable por REST
    const { adapter, rest } = fakeAdapters(state);
    const queue = { pending: [{ issue: 999, target: "testing", evidence: "e" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.added).toEqual([{ issue: 999, column: "Testing" }]);
    expect(state.items[999].column).toBe("Testing");
    expect(queue.pending).toHaveLength(0);
  });

  it("no incorpora una historia cancelada ausente (sin columna canónica)", () => {
    const state = baseState();
    const { adapter, rest } = fakeAdapters(state);
    const results = syncFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [{ number: 998, labels: ["status:cancelado"], state: "open" }],
    });
    expect(results.added).toEqual([]);
    expect(state.items[998]).toBeUndefined();
  });

  it("despacha como no-op una entrada con destino cancelado (sin columna)", () => {
    const state = baseState();
    state.labelsByIssue[998] = ["status:cancelado"];
    const { adapter, rest } = fakeAdapters(state);
    const queue = { pending: [{ issue: 998, target: "cancelado", evidence: "e" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.moved).toEqual([]);
    expect(results.skipped).toEqual([{ issue: 998, reason: "sin columna canónica" }]);
    expect(queue.pending).toHaveLength(0);
    expect(state.items[998]).toBeUndefined();
  });
});

// #900c: la cola drena sin perder entradas ante interrupciones transitorias de
// GraphQL (no confundidas con rate limit); la pasada continúa con el resto y
// la entrada afectada se reintenta en la siguiente corrida (fail-closed).
describe("drenado resiliente de la cola (#900c)", () => {
  it("runOnce conserva la entrada ante un fallo GraphQL transitorio y la siguiente pasada la drena", () => {
    const state = baseState();
    const { adapter, rest } = fakeAdapters(state);
    let graphqlCalls = 0;
    const healthy = adapter.exec.bind(adapter);
    adapter.exec = (...args) => {
      graphqlCalls += 1;
      if (graphqlCalls === 2) { // primera consulta de ítem: interrupción transitoria
        const error = new Error("gh: connection reset by peer");
        error.stderr = "connection reset by peer";
        throw error;
      }
      return healthy(...args);
    };
    const queue = { pending: [{ issue: 632, target: "por-liberar", evidence: "e" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.exhausted).toBe(false);
    expect(results.errors).toEqual([{ issue: 632, message: expect.stringMatching(/connection reset/) }]);
    expect(queue.pending).toHaveLength(1); // fail-closed: sin pérdida
    expect(state.items[632].column).toBe("Testing"); // tablero intacto
    const retry = runOnce({ adapter, rest, queue, cache: {} });
    expect(retry.moved).toEqual([{ issue: 632, column: "Por liberar" }]);
    expect(queue.pending).toHaveLength(0); // drenada
    expect(retry.errors).toEqual([]);
  });

  it("sync registra el error por issue y completa el resto de la pasada", () => {
    const state = baseState();
    state.labelsByIssue[806] = ["status:por-liberar"]; // 806 divergente también
    const { adapter, rest } = fakeAdapters(state);
    let itemQueries = 0;
    const healthy = adapter.exec.bind(adapter);
    adapter.exec = (...execArgs) => {
      const argv = execArgs[1] ?? [];
      const query = typeof argv[3] === "string" ? argv[3] : "";
      if (query.includes("projectItems") && (itemQueries += 1) === 1) {
        const error = new Error("gh: connection reset by peer");
        error.stderr = "connection reset by peer";
        throw error;
      }
      return healthy(...execArgs);
    };
    const results = syncFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [
        { number: 632, labels: state.labelsByIssue[632] },
        { number: 806, labels: state.labelsByIssue[806] },
      ],
    });
    expect(results.errors).toEqual([{ issue: 632, message: expect.stringMatching(/connection reset/) }]);
    expect(results.moved).toEqual([{ issue: 806, column: "Por liberar" }]); // la pasada continúa
    expect(state.items[806].column).toBe("Por liberar");
  });
});

// #900d: transiciones concurrentes durante la reconciliación no corrompen el
// estado: re-verificación canónica inmediatamente antes de cada mutación
// (último-canónico-gana) y conservación de la entrada sin mutación obsoleta.
describe("concurrencia durante la reconciliación (#900d)", () => {
  it("runOnce re-verifica la etiqueta justo antes de mutar y no aplica una mutación pisada", () => {
    const state = baseState();
    state.labelsByIssue[632] = ["status:por-liberar"];
    const { adapter, rest } = fakeAdapters(state);
    let labelReads = 0;
    const healthy = rest.getIssueLabels.bind(rest);
    rest.getIssueLabels = (number) => {
      labelReads += 1;
      if (labelReads === 2) return ["status:done"]; // Release aplicó done entre lectura y mutación
      return healthy(number);
    };
    const queue = { pending: [{ issue: 632, target: "por-liberar", evidence: "e" }] };
    const results = runOnce({ adapter, rest, queue, cache: {} });
    expect(results.moved).toEqual([]);
    expect(state.items[632].column).toBe("Testing"); // sin regresión del tablero
    expect(queue.pending).toHaveLength(1);
    expect(queue.pending[0].target).toBe("done"); // re-objetivo al canónico vigente
  });
});

// #900e: verificación efectiva del tablero tras cada sync — relectura de
// diferencia contra las etiquetas canónicas; se reporta la deriva con un
// informe legible por máquina en vez de declarar éxito sin evidencia.
describe("verificación post-sync (#900e)", () => {
  it("detecta la deriva sembrada: etiqueta done con tablero en Testing", () => {
    const state = baseState();
    state.labelsByIssue[632] = ["status:done", "fin:F3"]; // tablero sigue en Testing: deriva
    const { adapter, rest } = fakeAdapters(state);
    const report = verifyFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [
        { number: 632, labels: state.labelsByIssue[632] },
        { number: 806, labels: state.labelsByIssue[806] },
      ],
    });
    expect(report.ok).toBe(false);
    expect(report.checked).toBe(2);
    expect(report.drifts).toEqual([
      { issue: 632, canonical: "done", expected: "Done", actual: "Testing" },
    ]);
  });

  it("confirma el tablero sincronizado (ok sin deriva) tras un sync exitoso", () => {
    const state = baseState();
    state.labelsByIssue[632] = ["status:testing"]; // coincide con la columna
    const { adapter, rest } = fakeAdapters(state);
    const report = verifyFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [
        { number: 632, labels: state.labelsByIssue[632] },
        { number: 806, labels: state.labelsByIssue[806] },
      ],
    });
    expect(report).toMatchObject({ ok: true, checked: 2, drifts: [], exhausted: false });
  });

  it("reporta como deriva una historia canónica ausente del tablero", () => {
    const state = baseState();
    const { adapter, rest } = fakeAdapters(state);
    const report = verifyFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [{ number: 999, labels: ["status:testing"] }],
    });
    expect(report.ok).toBe(false);
    expect(report.drifts).toEqual([
      { issue: 999, canonical: "testing", expected: "Testing", actual: "sin ítem" },
    ]);
  });

  it("excluye del alcance lo sin estado canónico y lo cancelado (sin columna)", () => {
    const state = baseState();
    state.labelsByIssue[632] = ["fin:F3"]; // sin estado: dominio de la auditoría
    state.labelsByIssue[806] = ["status:cancelado"]; // sin columna
    const { adapter, rest } = fakeAdapters(state);
    const report = verifyFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [
        { number: 632, labels: state.labelsByIssue[632] },
        { number: 806, labels: state.labelsByIssue[806] },
      ],
    });
    expect(report).toMatchObject({ ok: true, checked: 0, drifts: [] });
  });

  it("corta ordenadamente ante rate limit y no afirma éxito sin evidencia", () => {
    const state = baseState();
    const { adapter, rest, probe } = fakeAdapters(state);
    probe.setBudget(0);
    const report = verifyFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [{ number: 632, labels: ["status:testing"] }],
    });
    expect(report.exhausted).toBe(true);
    expect(report.checked).toBe(0);
    expect(report.drifts).toEqual([]);
    expect(report.ok).toBe(false); // sin verificación completa no hay "ok"
  });

  it("un --max explícito que trunca marca ok:false aunque el tablero esté alineado (F1)", () => {
    const state = baseState();
    state.labelsByIssue[632] = ["status:testing"]; // alineado
    const { adapter, rest } = fakeAdapters(state);
    const report = verifyFromCanonical({
      adapter, rest, cache: {},
      listIssues: () => [
        { number: 632, labels: state.labelsByIssue[632] },
        { number: 806, labels: state.labelsByIssue[806] },
        { number: 999, labels: ["status:done"] },
      ],
      max: 2,
    });
    expect(report).toMatchObject({ ok: false, checked: 2, truncated: true, drifts: [], exhausted: false });
  });

  it("sin tope cubre todo el alcance: la deriva en la posición 102 ya no se pierde (F1)", () => {
    const state = baseState();
    const issues = [];
    for (let i = 0; i < 101; i++) {
      const number = 500 + i;
      state.items[number] = { id: `ITEM_${number}`, column: "En progreso" };
      state.labelsByIssue[number] = ["status:en-progreso"];
      issues.push({ number, labels: state.labelsByIssue[number] });
    }
    state.items[999] = { id: "ITEM_999", column: "Testing" };
    state.labelsByIssue[999] = ["status:done"]; // deriva real, tras el antiguo corte de 100
    issues.push({ number: 999, labels: state.labelsByIssue[999] });
    const { adapter, rest } = fakeAdapters(state);
    const report = verifyFromCanonical({ adapter, rest, cache: {}, listIssues: () => issues });
    expect(report.ok).toBe(false);
    expect(report.truncated).toBe(false);
    expect(report.checked).toBe(102);
    expect(report.drifts).toEqual([
      { issue: 999, canonical: "done", expected: "Done", actual: "Testing" },
    ]);
  });
});

