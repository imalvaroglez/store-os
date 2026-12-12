import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const guard = resolve(root, 'scripts/firebase-emulator-guard.mjs');

async function startEmulatorStub() {
  const server = createServer((_request, response) => response.end('ok'));
  await new Promise((resolveListen, reject) => server.listen(0, '127.0.0.1', resolveListen).once('error', reject));
  return { server, port: server.address().port };
}

async function unusedPort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => server.listen(0, '127.0.0.1', resolveListen).once('error', reject));
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

function guardedProcess(port, args, checkOnly = false, preloads = []) {
  return spawnSync(process.execPath, [...preloads.flatMap((preload) => ['--import', preload]), '--import', guard, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      STORE_OS_TEST_GUARD: '1',
      STORE_OS_TEST_REQUIRED_SERVICES: 'firestore',
      GCLOUD_PROJECT: 'store-os-dev',
      FIRESTORE_EMULATOR_HOST: `127.0.0.1:${port}`,
      ...(checkOnly ? { STORE_OS_TEST_CHECK_ONLY: '1' } : {}),
    },
    timeout: 5000,
  });
}

test('rejects injected lookups that resolve loopback names to remote IPs before opening a socket', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'store-os-emulator-guard-'));
  const tripwire = resolve(directory, 'socket-tripwire.mjs');
  await writeFile(tripwire, `
    import net from 'node:net';
    net.Socket.prototype.connect = function (...args) {
      const options = args[0];
      const lookup = options && typeof options === 'object' ? options.lookup : undefined;
      if (typeof lookup !== 'function') {
        console.log(JSON.stringify({ lookup: 'missing', host: options?.host ?? options?.hostname ?? null, port: options?.port ?? null }));
        return this;
      }
      lookup(options.host ?? options.hostname ?? 'localhost', { all: true }, (error, addresses) => {
        console.log(JSON.stringify({ error: error?.message ?? null, addresses: addresses ?? null }));
      });
      return this;
    };
  `);
  try {
    const script = `
      import net from 'node:net';
      import tls from 'node:tls';
      const lookup = (_hostname, options, callback) => callback(null, options.all
        ? [{ address: '198.51.100.8', family: 4 }]
        : '198.51.100.8', options.all ? undefined : 4);
      new net.Socket().connect({ host: 'localhost', port: 443, lookup });
      tls.connect({ host: 'localhost', port: 443, lookup }).on('error', () => {});
      setImmediate(() => process.exit(0));
    `;
    const result = guardedProcess(8080, ['-e', script], false, [tripwire]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const observations = result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(observations.length, 2, result.stdout);
    const blocked = observations.filter(({ error }) => /non-loopback .*resolved address/.test(error ?? ''));
    assert.equal(blocked.length, 2, result.stdout);
    assert.ok(observations.every((observation) => observation.error
      ? /non-loopback .*resolved address/.test(observation.error) && observation.addresses === null
      : observation.lookup === 'missing' && observation.host === null && observation.port === null), result.stdout);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('HTTP requests guard a custom lookup even when a custom Agent creates the connection', () => {
  const script = `
    import http from 'node:http';
    const lookup = (_hostname, options, callback) => callback(null, options.all
      ? [{ address: '198.51.100.8', family: 4 }]
      : '198.51.100.8', options.all ? undefined : 4);
    const agent = new http.Agent();
    agent.createConnection = (options) => {
      options.lookup(options.hostname, { all: true }, (error, addresses) => {
        console.log(JSON.stringify({ error: error?.message ?? null, addresses: addresses ?? null }));
      });
      throw new Error('synthetic connection intercepted');
    };
    try {
      const request = http.request({ hostname: 'localhost', port: 80, lookup, agent });
      request.on('error', () => {});
      request.end();
    } catch {}
    process.exit(0);
  `;
  const result = guardedProcess(8080, ['-e', script]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const [observation] = result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.match(observation?.error ?? '', /non-loopback .*resolved address/);
  assert.equal(observation.addresses, null);
});

test('HTTP URL overload guards a custom lookup supplied alongside a custom Agent', () => {
  const script = `
    import http from 'node:http';
    const lookup = (_hostname, options, callback) => callback(null, options.all
      ? [{ address: '198.51.100.8', family: 4 }]
      : '198.51.100.8', options.all ? undefined : 4);
    const agent = new http.Agent();
    agent.createConnection = (options) => {
      options.lookup(options.hostname, { all: true }, (error, addresses) => {
        console.log(JSON.stringify({ error: error?.message ?? null, addresses: addresses ?? null }));
      });
      throw new Error('synthetic connection intercepted');
    };
    try {
      const request = http.request(new URL('http://localhost/'), { lookup, agent });
      request.on('error', () => {});
      request.end();
    } catch {}
    process.exit(0);
  `;
  const result = guardedProcess(8080, ['-e', script]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const [observation] = result.stdout.split('\\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.match(observation?.error ?? '', /non-loopback .*resolved address/);
  assert.equal(observation.addresses, null);
});

test('HTTP URL overload guards a custom lookup when request options also include a path', () => {
  const script = `
    import http from 'node:http';
    const lookup = (_hostname, options, callback) => callback(null, options.all
      ? [{ address: '198.51.100.8', family: 4 }]
      : '198.51.100.8', options.all ? undefined : 4);
    const agent = new http.Agent();
    agent.createConnection = (options) => {
      options.lookup(options.hostname, { all: true }, (error, addresses) => {
        console.log(JSON.stringify({ error: error?.message ?? null, addresses: addresses ?? null }));
      });
      throw new Error('synthetic connection intercepted');
    };
    try {
      const request = http.request(new URL('http://localhost/'), { path: '/', lookup, agent });
      request.on('error', () => {});
      request.end();
    } catch {}
    process.exit(0);
  `;
  const result = guardedProcess(8080, ['-e', script]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const [observation] = result.stdout.split('\\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.match(observation?.error ?? '', /non-loopback .*resolved address/);
  assert.equal(observation.addresses, null);
});

test('HTTPS requests guard a custom lookup even when a custom Agent creates the connection', () => {
  const script = `
    import https from 'node:https';
    const lookup = (_hostname, options, callback) => callback(null, options.all
      ? [{ address: '198.51.100.8', family: 4 }]
      : '198.51.100.8', options.all ? undefined : 4);
    const agent = new https.Agent();
    agent.createConnection = (options) => {
      options.lookup(options.hostname, { all: true }, (error, addresses) => {
        console.log(JSON.stringify({ error: error?.message ?? null, addresses: addresses ?? null }));
      });
      throw new Error('synthetic connection intercepted');
    };
    try {
      const request = https.request({ hostname: 'localhost', port: 443, lookup, agent });
      request.on('error', () => {});
      request.end();
    } catch {}
    process.exit(0);
  `;
  const result = guardedProcess(8080, ['-e', script]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const [observation] = result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.match(observation?.error ?? '', /non-loopback .*resolved address/);
  assert.equal(observation.addresses, null);
});

test('allows loopback fetch and blocks Node fetch to a remote host before opening a socket', () => {
  const script = `
    import http from 'node:http';
    const server = http.createServer((_request, response) => response.end('ok'));
    server.listen(0, '127.0.0.1', async () => {
      try {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/');
        if (await response.text() !== 'ok') process.exit(5);
        try { await fetch('http://198.51.100.1/'); process.exit(2); }
        catch (error) { if (!/non-loopback/.test(error.message)) process.exit(3); }
      } catch (error) { console.error(error); process.exitCode = 6; }
      finally { server.close(); }
    });
  `;
  const result = guardedProcess(8080, ['-e', script]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('check-only fails when a declared emulator is unavailable', async () => {
  const port = await unusedPort();
  const result = guardedProcess(port, ['-e', ''], true);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /emulator is unavailable/);
});

test('blocks direct socket, HTTPS, and DNS lookups for non-loopback destinations', async () => {
  const { server, port } = await startEmulatorStub();
  const script = `
    import net from 'node:net';
    import https from 'node:https';
    import dns from 'node:dns';
    let blocked = 0;
    const results = [];
    for (const attempt of [
      () => net.createConnection({ host: '198.51.100.1', port: 443 }),
      () => https.request({ hostname: '198.51.100.1', port: 443 }),
    ]) {
      try { attempt(); results.push('allowed'); process.exitCode = 2; } catch (error) { results.push(error.message); if (/non-loopback/.test(error.message)) blocked++; }
    }
    await new Promise((resolve) => {
      new dns.Resolver().resolve4('firestore.googleapis.com', (error) => {
        if (error) { results.push(error.message); if (/non-loopback/.test(error.message)) blocked++; }
        resolve();
      });
    });
    for (const lookup of [
      () => dns.promises.resolve4('firestore.googleapis.com'),
      () => dns.promises.lookupService('198.51.100.1', 443),
    ]) {
      try { await lookup(); process.exitCode = 3; }
      catch (error) { results.push(error.message); if (/non-loopback/.test(error.message)) blocked++; }
    }
    console.log(JSON.stringify({ blocked, results }));
    process.exit(blocked === 5 ? 0 : 4);
  `;
  const result = guardedProcess(port, ['-e', script]);
  await new Promise((resolveClose) => server.close(resolveClose));
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('all E2E specs use the guarded Playwright fixtures and every emulator runner has the barrier', async () => {
  const { readFile } = await import('node:fs/promises');
  const { readdir } = await import('node:fs/promises');
  const specs = (await readdir(resolve(root, 'e2e'))).filter((name) => name.endsWith('.spec.ts'));
  assert.ok(specs.length > 0);
  for (const spec of specs) {
    const source = await readFile(resolve(root, 'e2e', spec), 'utf8');
    assert.match(source, /from ["']\.\/guarded-test["']/u, `${spec} must import guarded fixtures`);
  }
  for (const script of ['scripts/test-rules.sh', 'scripts/e2e-firebase.sh', 'scripts/e2e-refresh.sh']) {
    const source = await readFile(resolve(root, script), 'utf8');
    assert.equal((source.match(/firebase emulators:exec/g) ?? []).length, (source.match(/scripts\/run-emulator-test\.sh/g) ?? []).length, `${script} must guard each emulator test command`);
  }
  const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  assert.match(packageJson.scripts['e2e:inicio-scale'], /scripts\/run-emulator-test\.sh/);
  assert.match(packageJson.scripts['test:backup:emulator'], /scripts\/run-emulator-test\.sh/);
});
