// #743 preparation — pure unit tests (node --test, no network, no emulators).
// Pins the fail-closed guards and the vercel.json parity of the LOCAL hosting
// emulator preview path, so any drift in either file fails these tests.
// Run: node --test scripts/hosting-preview-emulator.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ALLOWED_SERVICES,
  CONFIG_FILE,
  HOSTING_PORT,
  PROJECT_ID,
  REQUIRED_PORTS,
  buildEmulatorCommand,
  ciEnvironmentDetected,
  evaluateGuards,
  findPortConflicts,
  portsForServices,
} from "./hosting-preview-emulator.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const vercel = JSON.parse(readFileSync(resolve(ROOT, "vercel.json"), "utf8"));
const hostingPreview = JSON.parse(readFileSync(resolve(ROOT, CONFIG_FILE), "utf8"));

// ---------- config parity with vercel.json ----------

test("hosting preview config: rewrite order mirrors vercel.json (editar → catalogo → SPA fallback)", () => {
  const rewrites = hostingPreview.hosting.rewrites;
  assert.equal(rewrites.length, 3);
  assert.deepEqual([rewrites[0].source, rewrites[0].destination], ["/catalogo/*/editar", "/index.html"]);
  assert.deepEqual([rewrites[1].source, rewrites[1].destination], ["/catalogo/**", "/public.html"]);
  assert.deepEqual([rewrites[2].source, rewrites[2].destination], ["**", "/index.html"]);
  // vercel.json expresses the same order; the /catalogo/:slug/editar rule MUST
  // precede the /catalogo catch-all in both files or the editor route breaks.
  const vRewrites = vercel.rewrites.map((r) => [r.source, r.destination]);
  assert.deepEqual(vRewrites[0][1], "/index.html");
  assert.deepEqual(vRewrites[1][1], "/public.html");
  assert.deepEqual(vRewrites[2][1], "/index.html");
});

test("hosting preview config: serves the built dist and the same cache policy values as vercel.json", () => {
  assert.equal(hostingPreview.hosting.public, "dist");
  const headerValue = (source) => {
    const block = hostingPreview.hosting.headers.find((h) => h.source === source);
    assert.ok(block, `falta bloque de headers para ${source}`);
    return block.headers.find((h) => h.key === "Cache-Control")?.value;
  };
  assert.equal(headerValue("/assets/**"), "public, max-age=31536000, immutable");
  assert.equal(headerValue("/fonts/**"), "public, max-age=604800");
  assert.equal(headerValue("/images/**"), "public, max-age=604800");
  assert.equal(headerValue("/manifest.webmanifest"), "public, max-age=86400");
  assert.equal(headerValue("/icon.svg"), "public, max-age=86400");
  assert.equal(headerValue("/sw.js"), "no-cache");
});

test("hosting preview config: security headers are byte-identical to vercel.json's global block", () => {
  const vGlobal = vercel.headers.find((h) => h.source === "/(.*)");
  const fGlobal = hostingPreview.hosting.headers.find((h) => h.source === "**" && h.headers.some((x) => x.key === "Content-Security-Policy-Report-Only"));
  assert.ok(vGlobal && fGlobal);
  const toMap = (block) => Object.fromEntries(block.headers.map((h) => [h.key, h.value]));
  assert.deepEqual(toMap(fGlobal), toMap(vGlobal));
});

test("hosting preview config: no-cache catch-all precedes the specific cache blocks (Firebase merges with last-match winning)", () => {
  const headers = hostingPreview.hosting.headers;
  const noCacheIdx = headers.findIndex((h) => h.source === "**" && h.headers[0]?.key === "Cache-Control");
  const assetsIdx = headers.findIndex((h) => h.source === "/assets/**");
  assert.ok(noCacheIdx > -1 && assetsIdx > noCacheIdx, "el catch-all no-cache debe ir ANTES de /assets/** para que immutable gane");
  const swIdx = headers.findIndex((h) => h.source === "/sw.js");
  assert.ok(swIdx > noCacheIdx);
});

test("hosting preview config: emulator ports avoid 5000 (AirPlay) and mirror firebase.emulator.json backends", () => {
  assert.equal(hostingPreview.emulators.hosting.port, HOSTING_PORT);
  assert.equal(hostingPreview.emulators.auth.port, 9099);
  assert.equal(hostingPreview.emulators.firestore.port, 8080);
  assert.equal(hostingPreview.emulators.storage.port, 9199);
  assert.equal(hostingPreview.emulators.ui.port, 4001);
  assert.ok(!REQUIRED_PORTS.includes(5000), "el puerto 5000 está reservado por macOS AirPlay; no debe usarse");
  // Storage must use the EMULATOR rules file, never the real one.
  assert.equal(hostingPreview.storage.rules, "storage.rules.emulator");
});

test("main firebase.json stays hosting-free: this preparation adds NO deploy surface", () => {
  const mainFirebase = JSON.parse(readFileSync(resolve(ROOT, "firebase.json"), "utf8"));
  assert.ok(!("hosting" in mainFirebase), "firebase.json no debe declarar hosting en esta preparación");
});

test("CI never references the hosting preview config or launcher", () => {
  for (const wf of ["ci.yml", "release-window.yml", "pr-guards.yml", "status-labels-guard.yml"]) {
    const content = readFileSync(resolve(ROOT, ".github/workflows", wf), "utf8");
    assert.ok(!content.includes("hosting-preview"), `${wf} no debe referenciar el preview local`);
    assert.ok(!content.includes(CONFIG_FILE), `${wf} no debe usar ${CONFIG_FILE}`);
  }
});

// ---------- guard evaluation ----------

test("evaluateGuards blocks CI environments (fail-closed)", () => {
  const base = { distExists: true };
  assert.equal(evaluateGuards({ ...base, CI: "true" }, base).ok, false);
  assert.equal(evaluateGuards({ ...base, GITHUB_ACTIONS: "true" }, base).ok, false);
  // "false"/""/absent are NOT CI.
  assert.equal(evaluateGuards({}, { ...base, distExists: true }).ok, true);
  assert.equal(ciEnvironmentDetected({ CI: "false" }), false);
  assert.equal(ciEnvironmentDetected({}), false);
});

test("evaluateGuards blocks any deployed-environment marker and missing dist", () => {
  assert.equal(evaluateGuards({ VITE_VERCEL_ENV: "production" }, { distExists: true }).ok, false);
  assert.equal(evaluateGuards({ VITE_VERCEL_ENV: "preview" }, { distExists: true }).ok, false);
  assert.equal(evaluateGuards({}, { distExists: false }).ok, false);
  const ok = evaluateGuards({}, { distExists: true });
  assert.equal(ok.ok, true);
});

// ---------- emulator command construction (no deploy path) ----------

test("buildEmulatorCommand pins the dev project and the dedicated emulator config", () => {
  const argv = buildEmulatorCommand();
  assert.equal(argv[0], "emulators:start");
  assert.equal(argv[1], "--project");
  assert.equal(argv[2], PROJECT_ID);
  assert.equal(argv[3], "--config");
  assert.equal(argv[4], CONFIG_FILE);
  assert.equal(argv[6], "hosting,auth,firestore,storage");
});

test("buildEmulatorCommand refuses wrong project, main config, non-emulator services and missing hosting", () => {
  assert.throws(() => buildEmulatorCommand({ project: "store-os-f7cf8" }), /Proyecto no permitido/);
  assert.throws(() => buildEmulatorCommand({ configPath: "firebase.json" }), /Config no permitida/);
  assert.throws(() => buildEmulatorCommand({ configPath: "firebase.emulator.json" }), /Config no permitida/);
  assert.throws(() => buildEmulatorCommand({ services: ["hosting", "deploy"] }), /Servicio de emulador no permitido/);
  assert.throws(() => buildEmulatorCommand({ services: ["firestore"] }), /exige el emulador de Hosting/);
  assert.throws(() => buildEmulatorCommand({ services: [] }), /al menos un servicio/);
  assert.ok(!ALLOWED_SERVICES.includes("deploy"));
});

// ---------- port fail-closed ----------

test("findPortConflicts reports occupied ports and refuses unanswerable lsof (fail-closed)", async () => {
  const occupied = await findPortConflicts([HOSTING_PORT, 9099], async (port) =>
    port === HOSTING_PORT ? { occupied: true, verified: true, who: "node 1234" } : { occupied: false, verified: true }
  );
  assert.equal(occupied.ok, false);
  assert.deepEqual(occupied.conflicts.map((c) => c.port), [HOSTING_PORT]);

  const unanswerable = await findPortConflicts([HOSTING_PORT], async () => ({ occupied: false, verified: false, error: "boom" }));
  assert.equal(unanswerable.ok, false);
  assert.match(unanswerable.conflicts[0].who, /lsof no pudo verificar/);

  const allFree = await findPortConflicts([HOSTING_PORT, 9099], async () => ({ occupied: false, verified: true }));
  assert.equal(allFree.ok, true);
});

test("portsForServices reads exactly the ports the selected services will bind", () => {
  assert.deepEqual(portsForServices(hostingPreview, ["hosting", "auth", "firestore", "storage"]), [5005, 9099, 8080, 9199]);
  assert.deepEqual(portsForServices(hostingPreview, ["hosting", "auth", "firestore", "storage", "ui"]), [5005, 9099, 8080, 9199, 4001]);
  assert.throws(() => portsForServices(hostingPreview, ["nope"]), /Servicio desconocido/);
});
