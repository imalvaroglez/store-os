import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { discoverRulesTestFiles, validateRulesTestManifest } from "./rules-test-manifest.mjs";

const manifestUrl = new URL("./rules-test-manifest.json", import.meta.url);

test("checked-in manifest covers every rules emulator suite in the composed checkout", async () => {
  const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));
  const discovered = await discoverRulesTestFiles(new URL("..", import.meta.url));
  const result = validateRulesTestManifest(manifest, discovered);

  assert.deepEqual(result.errors, []);
  assert.equal(result.suites.length, discovered.length);
  assert.ok(result.suites.every((suite) => suite.required === true));
});

test("manifest accepts the Admin SDK capacity-rejection suite only on Firestore emulator runner", () => {
  const suite = { file: "functions/src/pointStock.capacity.emulator.test.mjs", runner: "functions-node", required: true };
  const accepted = validateRulesTestManifest({ version: 1, suites: [suite] }, [suite.file]);
  assert.deepEqual(accepted.errors, []);

  const rejected = validateRulesTestManifest(
    { version: 1, suites: [{ ...suite, file: "functions/src/../pointStock.capacity.emulator.test.mjs" }] },
    [],
  );
  assert.match(rejected.errors.join("\n"), /invalid suite file path/);
});

test("callable-backed incident suites require the Functions emulator", async () => {
  const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));
  const runners = new Map(manifest.suites.map((suite) => [suite.file, suite.runner]));

  for (const file of [
    "src/app/firebase/incidents.emulator.test.ts",
    "src/app/firebase/incidentsNoChange.emulator.test.ts",
    "src/app/firebase/cancelledRefund.emulator.test.ts",
  ]) {
    assert.equal(runners.get(file), "functions", `${file} invokes trusted callables`);
  }
});

test("an existing but undeclared rules suite fails manifest parity", () => {
  const result = validateRulesTestManifest(
    { version: 1, suites: [{ file: "src/app/firebase/a.emulator.test.ts", runner: "firestore", required: true }] },
    ["src/app/firebase/a.emulator.test.ts", "src/app/firebase/newSuite.emulator.test.ts"],
  );

  assert.match(result.errors.join("\n"), /newSuite\.emulator\.test\.ts.*not declared/);
});

test("a declared mandatory suite missing from the composed tree is an error", () => {
  const result = validateRulesTestManifest(
    { version: 1, suites: [{ file: "src/app/firebase/deleted.emulator.test.ts", runner: "firestore", required: true }] },
    [],
  );

  assert.match(result.errors.join("\n"), /deleted\.emulator\.test\.ts.*does not exist/);
});

test("duplicate files and optional rules suites fail closed", () => {
  const result = validateRulesTestManifest(
    { version: 1, suites: [
      { file: "src/app/firebase/a.emulator.test.ts", runner: "firestore", required: true },
      { file: "src/app/firebase/a.emulator.test.ts", runner: "firestore", required: true },
      { file: "src/app/firebase/b.emulator.test.ts", runner: "storage", required: false },
    ] },
    ["src/app/firebase/a.emulator.test.ts", "src/app/firebase/b.emulator.test.ts"],
  );

  assert.match(result.errors.join("\n"), /duplicate/);
  assert.match(result.errors.join("\n"), /must be mandatory/);
});

test("manifest paths cannot inject shell syntax into the emulator runner", () => {
  const result = validateRulesTestManifest(
    { version: 1, suites: [{ file: "src/app/firebase/a.test.ts; touch /tmp/unsafe", runner: "firestore", required: true }] },
    [],
  );

  assert.match(result.errors.join("\n"), /invalid suite file path/);
});

test("CLI lists the full manifest even through a symlinked checkout", async t => {
  const {mkdtemp, symlink, rm} = await import("node:fs/promises");
  const {tmpdir} = await import("node:os");
  const {execFileSync} = await import("node:child_process");
  const {join} = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "manifest-link-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  await symlink(new URL(".", import.meta.url), join(root,"scripts"), "dir");
  const lines = execFileSync(process.execPath,[join(root,"scripts","rules-test-manifest.mjs"),"--list"],{encoding:"utf8"});
  assert.equal(lines.trim().split("\n").length, JSON.parse(await readFile(manifestUrl)).suites.length);
});
