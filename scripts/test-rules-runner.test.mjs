import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("rules runner reports the exact required suite when its emulator command fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "store-os-rules-runner-"));
  try {
    const fakeFirebase = join(directory, "firebase");
    await writeFile(fakeFirebase, "#!/bin/sh\nexit 23\n");
    await chmod(fakeFirebase, 0o755);
    const result = spawnSync("bash", ["scripts/test-rules.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const manifest = JSON.parse(await readFile("scripts/rules-test-manifest.json", "utf8"));

    assert.equal(result.status, 23, output);
    assert.ok(output.includes(`RULES SUITE FAILURE: ${manifest.suites[0].file} (exit 23)`), output);
    assert.doesNotMatch(output, /RULES SUITES COMPLETE/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rules runner invokes every manifest suite exactly once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "store-os-rules-runner-"));
  const logPath = join(directory, "calls.log");
  try {
    const fakeFirebase = join(directory, "firebase");
    await writeFile(fakeFirebase, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$RULES_RUN_LOG\"\n");
    await chmod(fakeFirebase, 0o755);
    const result = spawnSync("bash", ["scripts/test-rules.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, RULES_RUN_LOG: logPath },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const manifest = JSON.parse(await readFile("scripts/rules-test-manifest.json", "utf8"));
    const calls = (await readFile(logPath, "utf8")).trim().split("\n");
    const started = [...output.matchAll(/^RUN REQUIRED RULES SUITE \[(firestore|functions|functions-node|storage)\] (.+)$/gm)];

    assert.equal(result.status, 0, output);
    assert.equal(calls.length, manifest.suites.length);
    assert.equal(started.length, manifest.suites.length);
    assert.deepEqual(started.map((match) => match[2]).sort(), manifest.suites.map((suite) => suite.file).sort());
    assert.equal(new Set(started.map((match) => match[2])).size, manifest.suites.length);
    const capacityCall = calls.find((line) => line.includes("pointStock.capacity.emulator.test.mjs"));
    assert.match(capacityCall ?? "", /--only firestore .*node --test functions\/src\/pointStock\.capacity\.emulator\.test\.mjs/);
    assert.equal(calls.filter((call) => call.includes('firebase-emulator-guard.integration.mjs')).length, 1);
    assert.match(output, new RegExp(`RULES SUITES COMPLETE: ${manifest.suites.length}/${manifest.suites.length} mandatory suites executed successfully\\.`));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rules runner keeps suite inventory readable when an emulator command consumes stdin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "store-os-rules-runner-"));
  const logPath = join(directory, "calls.log");
  try {
    const fakeFirebase = join(directory, "firebase");
    await writeFile(fakeFirebase, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$RULES_RUN_LOG\"\ncat >/dev/null\n");
    await chmod(fakeFirebase, 0o755);
    const result = spawnSync("bash", ["scripts/test-rules.sh"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, RULES_RUN_LOG: logPath },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const manifest = JSON.parse(await readFile("scripts/rules-test-manifest.json", "utf8"));
    const calls = (await readFile(logPath, "utf8")).trim().split("\n");

    assert.equal(result.status, 0, output);
    assert.equal(calls.length, manifest.suites.length);
    assert.match(output, new RegExp(`RULES SUITES COMPLETE: ${manifest.suites.length}/${manifest.suites.length} mandatory suites executed successfully\\.`));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
