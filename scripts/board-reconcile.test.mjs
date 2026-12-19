// Contrato del reconciliador único del tablero (PO, 2026-12-12). GraphQL se
// simula con un adaptador falsificable; las pruebas acreditan idempotencia,
// verificación canónica previa, read-after-write, mutaciones obsoletas y el
// corte ordenado ante rate limit real sin consumir cuota.
import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Aislar el estado persistente (cola/cache) en un directorio temporal ANTES
// de importar el módulo: las pruebas jamás tocan la cola real.
const stateDir = mkdtempSync(path.join(tmpdir(), "board-reconcile-test-"));
process.env.STORE_OS_STATE_DIR = stateDir;
process.on("exit", () => rmSync(stateDir, { recursive: true, force: true }));
const {
  enqueue,
  enqueueOnDisk,
  saveQueueMerged,
  runOnce,
  syncFromCanonical,
  RateLimitExhausted,
  runGraphql,
} = await import("./board-reconcile.mjs");

const queueFile = path.join(stateDir, "board-queue.json");
function readQueueFile() {
  return JSON.parse(readFileSync(queueFile, "utf8"));
}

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
      return { repository: { issue: { projectItems: { nodes: node ? [{ id: node.id, project: { id: "PV_1" }, fieldValues: { nodes: [{ __typename: "ProjectV2ItemFieldSingleSelectValue", field: { name: "Status" }, name: node.column }] } }] : [] } } } };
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
        if (args[i] === "-F") v[args[i + 1].split("=")[0]] = args[i + 1].slice(args[i + 1].indexOf("=") + 1);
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

// #900: encolar directamente en disco desde issue-status.mjs, sin GraphQL ni
// corrida manual del reconciliador; escritura atómica tolerante a enqueues
// concurrentes.
describe("cola en disco (encolado automático desde issue-status)", () => {
  it("enqueueOnDisk persiste la entrada y es idempotente por issue", () => {
    expect(enqueueOnDisk({ issue: 900, target: "en-progreso", evidence: "transición REST", session: "test" }))
      .toEqual({ queued: true, updated: false });
    expect(enqueueOnDisk({ issue: 900, target: "testing", evidence: "transición REST 2", session: "test" }))
      .toEqual({ queued: false, updated: true });
    const saved = readQueueFile();
    expect(saved.pending).toHaveLength(1);
    expect(saved.pending[0]).toMatchObject({ issue: 900, target: "testing", session: "test", evidence: "transición REST 2" });
    expect(saved.pending[0].createdAt).toBeTruthy();
  });

  it("saveQueueMerged conserva entradas ajenas encoladas durante la operación y no revive las despachadas", () => {
    writeFileSync(queueFile, JSON.stringify({ pending: [] }), "utf8"); // aislamiento: cola vacía
    enqueueOnDisk({ issue: 801, target: "en-progreso", evidence: "e", session: "test" });
    // La operación cargó con #801 conocido y la despachó (pending vacío)...
    const known = new Set([801]);
    // ...mientras otra sesión encolaba #802 concurrentemente al archivo.
    enqueueOnDisk({ issue: 802, target: "testing", evidence: "concurrente", session: "otra" });
    saveQueueMerged({ pending: [] }, known);
    const saved = readQueueFile();
    expect(saved.pending.map((e) => e.issue)).toEqual([802]); // 801 despachada no revive; 802 ajena se conserva
  });

  it("la escritura de la cola es atómica: sin archivos temporales residuales", () => {
    enqueueOnDisk({ issue: 803, target: "por-iniciar", evidence: "", session: "t" });
    expect(readQueueFile().pending.map((e) => e.issue)).toContain(803);
    expect(readdirSync(stateDir).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  it("ante una cola corrupta en disco falla sin sobrescribirla (consistencia)", () => {
    writeFileSync(queueFile, "{corrupto", "utf8");
    expect(() => enqueueOnDisk({ issue: 804, target: "testing", evidence: "", session: "t" })).toThrow();
    expect(readFileSync(queueFile, "utf8")).toBe("{corrupto"); // intacta para diagnóstico
    expect(existsSync(queueFile)).toBe(true);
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

