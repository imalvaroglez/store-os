// Emulator roundtrips for the component-scoped monthly copies (refs #647).
// Synthetic data only, project store-os-dev on 127.0.0.1. Each capture publishes
// only after its candidate archive restores into fresh dedicated verification
// emulators (ports 18xxx); verify/restore never touch production or iCloud.
import { trash } from './trash.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { DEV, fileHash, json } from './core.mjs';
import { connect, EMULATORS, validateTarget } from './cloud.mjs';
import { checkRecoveryIdentity } from './verification.mjs';

function keygen(output) {
  try { execFileSync('age-keygen', ['-pq=false', '-o', output], { stdio: 'ignore' }); }
  catch { execFileSync('age-keygen', ['-o', output]); }
}
const recipientOf = (key) => execFileSync('age-keygen', ['-y', key], { encoding: 'utf8' }).trim();

const cli = fileURLToPath(new URL('./component-cli.mjs', import.meta.url));
const password = 'SyntheticRecovery123!';
async function runNode(args, env = process.env) {
  env = { ...env }; delete env.NODE_TEST_CONTEXT; // Child test runners must execute independently.
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8'); child.stderr.on('data', data => { stderr += data; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  return { code, stdout, stderr };
}
async function invoke(configFile, action, args = []) {
  const result = await runNode([cli, action, '--config', configFile, ...args]);
  return { ...result, result: result.code === 0 && result.stdout.trim() ? JSON.parse(result.stdout) : null };
}
async function success(configFile, action, args) {
  const result = await invoke(configFile, action, args);
  assert.equal(result.code, 0, `${action} failed: ${result.stderr || result.stdout}`);
  return result.result;
}
async function wipeAccounts() {
  assert((await fetch(`http://${EMULATORS.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/${DEV}/accounts`, { method: 'DELETE' })).ok);
}
async function wipeDocuments() {
  assert((await fetch(`http://${EMULATORS.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${DEV}/databases/(default)/documents`, { method: 'DELETE' })).ok);
}

test('auth component copy captures, verifies in dedicated emulators and restores accounts', { timeout: 420000 }, async t => {
  Object.assign(process.env, EMULATORS);
  const root = await mkdtemp(path.join(os.tmpdir(), 'store-os-components-auth-'));
  t.after(() => trash(root));
  const config = { projectId: DEV, bucket: `${DEV}.firebasestorage.app`, home: path.join(root, 'home'), destination: path.join(root, 'copies'), firebase: execFileSync('/usr/bin/which', ['firebase'], { encoding: 'utf8' }).trim(), age: execFileSync('/usr/bin/which', ['age'], { encoding: 'utf8' }).trim(), maxUsers: 10, notifications: false };
  validateTarget(config, true); await mkdir(config.home, { recursive: true });
  const client = await connect(config);
  t.after(async () => { try { await client.close(); } catch { /* already closed */ } });
  await wipeAccounts(); await wipeDocuments(); await client.bucket.deleteFiles();
  await client.auth.createUser({ uid: 'fixture-owner', email: 'owner@example.test', password, emailVerified: true });
  await client.auth.setCustomUserClaims('fixture-owner', { fixtureRole: 'owner' });
  await client.auth.createUser({ uid: 'fixture-member', email: 'member@example.test' });
  const key = path.join(root, 'identity');
  keygen(key);
  config.recipient = recipientOf(key);
  await checkRecoveryIdentity(config, key);
  const configFile = path.join(root, 'config.json');
  const writeConfig = async extra => json(configFile, { ...config, ...extra });
  await writeConfig({});
  const report = await success(configFile, 'preflight', ['--component', 'auth']);
  assert.equal(report.users, 2); assert.equal(report.passwordConfigurationAvailable, true);
  await writeConfig({ reviewedPreflightSha256: report.approvalSha256 });
  const capture = await success(configFile, 'capture', ['--component', 'auth']);
  assert(capture.completed); assert(capture.archive.startsWith('backup-auth-'));
  assert.equal(capture.verification.restoreVerified, true);
  assert.equal(capture.verification.sourceProjectId, DEV);
  const state = JSON.parse(await readFile(path.join(config.home, 'auth-state.json'), 'utf8'));
  assert.equal(state.verification.counts.users, 2);
  const archive = path.join(config.destination, 'auth', capture.archive);
  assert.equal(await fileHash(archive), state.sha256);
  // A verification and a manual restore into wiped local emulators, both from the published archive.
  await wipeAccounts();
  const verified = await success(configFile, 'verify', ['--component', 'auth', '--archive', archive, '--identity', key]);
  assert.equal(verified.verified, true); assert.equal(verified.counts.users, 2);
  const restored = await success(configFile, 'restore', ['--component', 'auth', '--archive', archive, '--identity', key]);
  assert.equal(restored.verified, true);
  assert.deepEqual((await client.auth.getUser('fixture-owner')).customClaims, { fixtureRole: 'owner' });
  const login = await fetch(`http://${EMULATORS.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fixture`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.test', password, returnSecureToken: true }) });
  assert(login.ok, 'fixture password must remain usable after component restore');
  // A tampered archive fails closed and leaves the emulators empty.
  await wipeAccounts();
  await writeFile(archive, Buffer.concat([await readFile(archive), Buffer.from('tampered')]));
  const rejected = await invoke(configFile, 'verify', ['--component', 'auth', '--archive', archive, '--identity', key]);
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.stderr, /Respaldos de componentes: [A-Z_]+/);
  assert.equal((await client.users()).length, 0);
});

test('storage component copy inventories objects, verifies bytes and restores metadata', { timeout: 420000 }, async t => {
  Object.assign(process.env, EMULATORS);
  const root = await mkdtemp(path.join(os.tmpdir(), 'store-os-components-storage-'));
  t.after(() => trash(root));
  const config = { projectId: DEV, bucket: `${DEV}.firebasestorage.app`, home: path.join(root, 'home'), destination: path.join(root, 'copies'), firebase: execFileSync('/usr/bin/which', ['firebase'], { encoding: 'utf8' }).trim(), age: execFileSync('/usr/bin/which', ['age'], { encoding: 'utf8' }).trim(), maxStorageBytes: 100000, notifications: false };
  validateTarget(config, true); await mkdir(config.home, { recursive: true });
  const client = await connect(config);
  let ownsFixtures = false;
  t.after(async () => {
    try { if (ownsFixtures) await client.bucket.deleteFiles(); }
    finally { try { await client.close(); } catch { /* already closed */ } }
  });
  await wipeAccounts(); await wipeDocuments(); await client.bucket.deleteFiles();
  ownsFixtures = true;
  const compressed = gzipSync(Buffer.from('compressed fixture'));
  await client.bucket.file('folder/photo.txt').save(Buffer.from('sample photo'), { metadata: { contentType: 'text/plain', cacheControl: 'private, max-age=60', customTime: '2026-12-18T12:00:00Z', metadata: { storeId: 'fixture' } } });
  await client.bucket.file('folder/compressed.txt.gz').save(compressed, { metadata: { contentType: 'text/plain', contentEncoding: 'gzip' } });
  const key = path.join(root, 'identity');
  keygen(key);
  config.recipient = recipientOf(key);
  await checkRecoveryIdentity(config, key);
  const configFile = path.join(root, 'config.json');
  const writeConfig = async extra => json(configFile, { ...config, ...extra });
  await writeConfig({});
  const report = await success(configFile, 'preflight', ['--component', 'storage']);
  assert.equal(report.objects, 2); assert.equal(report.storageBytes, Buffer.from('sample photo').length + compressed.length);
  await writeConfig({ reviewedPreflightSha256: report.approvalSha256 });
  const capture = await success(configFile, 'capture', ['--component', 'storage']);
  assert(capture.completed); assert(capture.archive.startsWith('backup-storage-'));
  assert.equal(capture.verification.restoreVerified, true);
  const archive = path.join(config.destination, 'storage', capture.archive);
  await client.bucket.deleteFiles();
  assert.equal((await client.files()).length, 0);
  const verified = await success(configFile, 'verify', ['--component', 'storage', '--archive', archive, '--identity', key]);
  assert.equal(verified.verified, true); assert.equal(verified.counts.objects, 2);
  await success(configFile, 'restore', ['--component', 'storage', '--archive', archive, '--identity', key]);
  assert.deepEqual((await client.bucket.file('folder/compressed.txt.gz').download({ decompress: false }))[0], compressed);
  assert.equal((await client.bucket.file('folder/photo.txt').download())[0].toString(), 'sample photo');
  const [metadata] = await client.bucket.file('folder/photo.txt').getMetadata();
  assert.equal(metadata.contentType, 'text/plain'); assert.equal(metadata.cacheControl, 'private, max-age=60');
  assert.equal(metadata.metadata.storeId, 'fixture');
  const [compressedMetadata] = await client.bucket.file('folder/compressed.txt.gz').getMetadata();
  assert.equal(compressedMetadata.contentEncoding, 'gzip');
  // The firebase-tools Storage emulator silently drops customTime on every write path
  // (upload and metadata PATCH, verified against firebase-tools 15.22.1), so a restored
  // customTime cannot be proven here. The restore payload and its verification, including
  // customTime, are pinned at unit level in components.test.mjs; capture still stores
  // whatever the source reports, so no information is lost from the archive.
});
