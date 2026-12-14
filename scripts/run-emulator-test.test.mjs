import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const runner = join(root, 'scripts/run-emulator-test.sh');

async function startEmulatorStub() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  return { server, port: server.address().port };
}

function run(port, marker, extraEnv = {}) {
  return spawnSync('bash', [runner, 'firestore', 'node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GCLOUD_PROJECT: 'store-os-dev',
      ...(port ? { FIRESTORE_EMULATOR_HOST: `127.0.0.1:${port}` } : {}),
      ...extraEnv,
    },
    timeout: 5000,
  });
}

test('aborts before launching the test command when a required emulator host is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-os-emulator-guard-'));
  const marker = join(dir, 'test-started');
  try {
    const result = run(undefined, marker);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /FIRESTORE_EMULATOR_HOST/);
    assert.throws(() => readFileSync(marker));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('aborts before launching the test command when a declared emulator is unavailable', async () => {
  const { server, port } = await startEmulatorStub();
  await new Promise((resolve) => server.close(resolve));
  const dir = mkdtempSync(join(tmpdir(), 'store-os-emulator-guard-'));
  const marker = join(dir, 'test-started');
  try {
    const result = run(port, marker);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /emulator is unavailable/);
    assert.throws(() => readFileSync(marker));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('starts a Node test only after a required loopback endpoint is reachable', async () => {
  const { server, port } = await startEmulatorStub();
  const dir = mkdtempSync(join(tmpdir(), 'store-os-emulator-guard-'));
  const marker = join(dir, 'test-started');
  try {
    const result = run(port, marker);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(readFileSync(marker, 'utf8'), 'started');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});


test('fails closed when ambient node options could preload code before the guard', async () => {
  const { server, port } = await startEmulatorStub();
  const dir = mkdtempSync(join(tmpdir(), 'store-os-emulator-guard-'));
  const marker = join(dir, 'test-started');
  try {
    const result = run(port, marker, { NODE_OPTIONS: '--require=/tmp/untrusted-preload.cjs' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /NODE_OPTIONS must be empty/);
    assert.throws(() => readFileSync(marker));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
