import { trash } from './trash.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileHash, json, readJson, atomicJson, exists } from './core.mjs';
import { DEV } from './core.mjs';
import { captureGate, componentDestination, componentFingerprint, componentMaxAgeHours, componentPreflightFile, componentState, componentStateFile, componentStatus, dailyStatus, firestoreLedgerFile, firestoreStatus, parseComponentArgs, preflightComponent, recordFirestoreCheck, runComponentCapture } from './component-cli.mjs';

async function workspace(t) { const dir = await mkdtemp(path.join(os.tmpdir(), 'store-os-component-cli-test-')); t.after(() => trash(dir)); return dir; }
const validRecipient = `age1${'a'.repeat(58)}`;
const config = { projectId: DEV, bucket: `${DEV}.firebasestorage.app`, recipient: validRecipient };
const localDate = '2026-12-18';

test('component CLI parses its fixed actions and rejects unknown or misplaced flags', () => {
  assert.deepEqual(parseComponentArgs(['capture', '--component', 'auth', '--config', '/tmp/c.json']), { action: 'capture', component: 'auth', config: path.resolve('/tmp/c.json') });
  assert.deepEqual(parseComponentArgs(['verify', '--component', 'storage', '--archive', '/a.age', '--identity', '/i.txt', '--config', '/c']), { action: 'verify', component: 'storage', archive: path.resolve('/a.age'), identity: path.resolve('/i.txt'), config: path.resolve('/c') });
  assert.throws(() => parseComponentArgs(['capture']), /USAGE/); // missing --component
  assert.throws(() => parseComponentArgs(['capture', '--component', 'firestore', '--config', '/c']), /USAGE/);
  assert.throws(() => parseComponentArgs(['preflight', '--component', 'auth', '--identity', '/i']), /USAGE/);
  assert.throws(() => parseComponentArgs(['capture', '--component', 'auth', '--config', '/c', '--archive', '/a']), /USAGE/);
  assert.throws(() => parseComponentArgs(['verify', '--component', 'auth', '--config', '/c']), /USAGE/); // archive+identity required
  assert.throws(() => parseComponentArgs(['status', '--config', '/c']), /USAGE/); // component required
  assert.throws(() => parseComponentArgs(['pause', '--config', '/c']), /USAGE/);
  assert.throws(() => parseComponentArgs(['capture', '--component', 'auth', '--config', '/c', '--component', 'storage']), /USAGE/);
  assert.deepEqual(parseComponentArgs(['daily-status', '--config', '/c']), { action: 'daily-status', config: path.resolve('/c') });
  assert.throws(() => parseComponentArgs(['daily-status', '--config', '/c', '--component', 'auth']), /USAGE/);
  assert.deepEqual(parseComponentArgs(['record-firestore', '--report', '/r.json', '--config', '/c']), { action: 'record-firestore', report: path.resolve('/r.json'), config: path.resolve('/c') });
  assert.throws(() => parseComponentArgs(['record-firestore', '--config', '/c']), /USAGE/); // report required
});

test('capture requires a reviewed preflight whose fingerprint matches the live configuration', () => {
  const report = { component: 'auth', projectId: DEV, fingerprint: componentFingerprint(config, 'auth'), users: 2 };
  captureGate({ ...config, maxUsers: 2 }, 'auth', report, 'approved-sha', 'approved-sha');
  assert.throws(() => captureGate(config, 'auth', report, 'approved-sha', 'other-sha'), /PREFLIGHT_REVIEW_REQUIRED/);
  assert.throws(() => captureGate(config, 'auth', { ...report, component: 'storage' }, 'a', 'a'), /PREFLIGHT_REVIEW_REQUIRED/);
  assert.throws(() => captureGate(config, 'auth', { ...report, fingerprint: 'stale' }, 'a', 'a'), /PREFLIGHT_REVIEW_REQUIRED/);
  assert.throws(() => captureGate(config, 'auth', { ...report, projectId: 'store-os-f7cf8' }, 'a', 'a'), /PREFLIGHT_REVIEW_REQUIRED/);
  assert.throws(() => captureGate(config, 'auth', { ...report, users: 5 }, 'a', 'a'), /LIMITS_REQUIRED/);
  assert.throws(() => captureGate(config, 'auth', report, 'a', 'a'), /LIMITS_REQUIRED/); // maxUsers unset
  captureGate({ ...config, maxUsers: 2 }, 'auth', report, 'a', 'a');
  const storage = { component: 'storage', projectId: DEV, fingerprint: componentFingerprint(config, 'storage'), objects: 3, storageBytes: 90 };
  assert.throws(() => captureGate({ ...config, maxStorageBytes: 10 }, 'storage', storage, 'a', 'a'), /LIMITS_REQUIRED/);
  captureGate({ ...config, maxStorageBytes: 90 }, 'storage', storage, 'a', 'a');
});

test('component preflight reports counts and volume estimates without reading document data', async t => {
  const dir = await workspace(t); const home = path.join(dir, 'home'); await mkdir(home);
  const local = { ...config, home };
  const users = [{ uid: 'u1', email: 'u1@example.test' }];
  const auth = await preflightComponent(local, 'auth', { authConfig: async () => ({ hashConfig: { algorithm: 'SCRYPT' } }), users: async () => users });
  assert.equal(auth.users, 1); assert.equal(auth.passwordConfigurationAvailable, true);
  assert.equal(auth.fingerprint, componentFingerprint(local, 'auth'));
  const stored = await readJson(componentPreflightFile(local, 'auth'));
  assert.equal(stored.users, 1); assert(stored.estimates.note.includes('No confirma saldo gratuito'));
  const files = [{ name: 'a', size: '40' }, { name: 'b', size: '50' }];
  const storage = await preflightComponent(local, 'storage', { files: async () => files });
  assert.equal(storage.objects, 2); assert.equal(storage.storageBytes, 90);
  await assert.rejects(preflightComponent(local, 'firestore', {}), /INVALID_COMPONENT/);
});

test('component status reports last-good, integrity and monthly staleness from local state only', async t => {
  const dir = await workspace(t); const home = path.join(dir, 'home'); const destination = path.join(dir, 'cloud');
  await mkdir(home); await mkdir(path.join(destination, 'auth'), { recursive: true });
  const local = { ...config, home, destination };
  const fresh = await componentStatus(local, 'auth', false);
  assert.equal(fresh.overdue, true); assert.equal(fresh.hasVerifiedCopy, false); assert.equal(fresh.lastSuccess, null);
  const archive = 'backup-auth-2026-12-17T03-00-00-000Z.tar.gz.age';
  await writeFile(path.join(destination, 'auth', archive), 'ciphertext');
  const state = { lastSuccess: '2026-12-17T03:00:00Z', lastArchive: archive, bytes: 10, sha256: await fileHash(path.join(destination, 'auth', archive)), ownedArchives: [archive], verification: { version: 1, restoreVerified: true, encryptedArchiveVerified: true, verifiedAt: '2026-12-17T03:00:00Z', recoveryRecipientVerified: true, sourceSnapshotVerified: true, archive, archiveSha256: await fileHash(path.join(destination, 'auth', archive)) } };
  await json(componentStateFile(local, 'auth'), state);
  const now = new Date('2026-12-18T04:00:00Z');
  const healthy = await componentStatus(local, 'auth', true, now);
  assert.equal(healthy.overdue, false); assert.equal(healthy.status, 'ok'); assert.equal(healthy.archiveIntegrityVerified, true);
  assert(healthy.ageHours !== null && healthy.ageHours <= 26);
  const stale = await componentStatus({ ...local, maxComponentAgeHours: 12 }, 'auth', true, now);
  assert.equal(stale.overdue, true); assert.equal(stale.status, 'overdue');
  await writeFile(path.join(destination, 'auth', archive), 'tampered');
  const altered = await componentStatus(local, 'auth', true, now);
  assert.equal(altered.overdue, true); assert.equal(altered.lastError, 'ARCHIVE_INTEGRITY_FAILED');
  const missing = await componentStatus(local, 'auth', true, new Date('2027-06-01T00:00:00Z'));
  assert.equal(missing.overdue, true);
  assert.equal(componentMaxAgeHours({}), 744);
  assert.equal(componentMaxAgeHours({ maxComponentAgeHours: 336 }), 336);
  assert.equal(componentDestination(local, 'storage'), path.join(destination, 'storage'));
});

test('a capture gate failure records a safe error and releases the home lock', async t => {
  const dir = await workspace(t); const home = path.join(dir, 'home'); await mkdir(home);
  const local = { ...config, home, destination: path.join(dir, 'cloud') };
  await json(path.join(home, 'recovery-key-proof.json'), { version: 1, projectId: DEV, recipient: validRecipient, verifiedAt: '2026-12-18T00:00:00Z' });
  await json(componentPreflightFile(local, 'auth'), { component: 'auth', projectId: DEV, fingerprint: componentFingerprint(local, 'auth'), users: 3 });
  // Limits below the observed volume fail closed before any cloud or age access.
  await assert.rejects(runComponentCapture({ ...local, maxUsers: 1, reviewedPreflightSha256: await fileHash(componentPreflightFile(local, 'auth')) }, 'auth', async () => { throw new Error('must not connect'); }), /LIMITS_REQUIRED/);
  const state = await readJson(componentStateFile(local, 'auth'));
  assert.equal(state.lastError, 'LIMITS_REQUIRED'); assert(state.lastFailure);
  assert(!await exists(path.join(home, 'run.lock')));
  assert(!(await readFile(path.join(home, 'auth-state.json'), 'utf8')).includes('must not connect'));
  // A stale review hash fails closed with the preflight code.
  await rm(componentStateFile(local, 'auth'));
  await assert.rejects(runComponentCapture({ ...local, maxUsers: 10, reviewedPreflightSha256: 'stale' }, 'auth', async () => { throw new Error('must not connect'); }), /PREFLIGHT_REVIEW_REQUIRED/);
});

test('component state defaults to an empty owned ledger', async t => {
  const dir = await workspace(t); const home = path.join(dir, 'home'); await mkdir(home);
  assert.deepEqual(await componentState({ ...config, home }, 'storage'), { ownedArchives: [] });
  await atomicJson(componentStateFile({ ...config, home }, 'storage'), { ownedArchives: ['backup-storage-x.tar.gz.age'] });
  assert.deepEqual(await componentState({ ...config, home }, 'storage').then(s => s.ownedArchives), ['backup-storage-x.tar.gz.age']);
});

async function supervisedHome(t) {
  const dir = await workspace(t); const home = path.join(dir, 'home'); const destination = path.join(dir, 'cloud');
  await mkdir(home, { recursive: true });
  const local = { ...config, home, destination };
  for (const component of ['auth', 'storage']) {
    await mkdir(path.join(destination, component), { recursive: true });
    const archive = `backup-${component}-2026-12-17T03-00-00-000Z.tar.gz.age`;
    const file = path.join(destination, component, archive);
    await writeFile(file, `ciphertext-${component}`);
    const digest = await fileHash(file);
    await json(componentStateFile(local, component), { lastSuccess: '2026-12-17T03:00:00Z', lastArchive: archive, bytes: 12, sha256: digest, ownedArchives: [archive], verification: { version: 1, restoreVerified: true, encryptedArchiveVerified: true, verifiedAt: '2026-12-17T03:00:00Z', recoveryRecipientVerified: true, sourceSnapshotVerified: true, archive, archiveSha256: digest } });
  }
  return { dir, local };
}
test('daily-status reports last-good per component from local state only', async t => {
  const { local } = await supervisedHome(t);
  const now = new Date('2026-12-18T04:00:00Z');
  const missing = await dailyStatus(local, now);
  assert.equal(missing.healthy, false);
  assert.equal(missing.firestore.status, 'unknown'); assert.equal(missing.firestore.detail, 'FIRESTORE_LEDGER_MISSING');
  assert.equal(missing.auth.status, 'ok'); assert.equal(missing.storage.status, 'ok');
  await json(firestoreLedgerFile(local), { version: 1, source: 'administrative-metadata-check', snapshotAt: '2026-12-18T03:00:00Z', expireAt: '2027-01-01T03:00:00Z', checkedAt: '2026-12-18T03:30:00Z', retentionDays: 14, readyCopies: 15 });
  const healthy = await dailyStatus(local, now);
  assert.equal(healthy.healthy, true);
  assert.equal(healthy.firestore.status, 'ok'); assert.equal(healthy.firestore.snapshotAgeHours, 1);
  assert.equal(healthy.auth.healthy, true); assert.equal(healthy.storage.healthy, true);
});
test('daily-status flags stale snapshots, low retention, expiry and component drift', async t => {
  const { local } = await supervisedHome(t);
  const ledger = { version: 1, source: 'administrative-metadata-check', snapshotAt: '2026-12-17T00:00:00Z', expireAt: '2027-01-01T00:00:00Z', checkedAt: '2026-12-18T03:30:00Z', retentionDays: 14 };
  const now = new Date('2026-12-18T04:00:00Z');
  await json(firestoreLedgerFile(local), ledger);
  assert.equal((await firestoreStatus(local, now)).detail, 'SNAPSHOT_STALE'); // 28 h old
  await json(firestoreLedgerFile(local), { ...ledger, snapshotAt: '2026-12-18T03:00:00Z', retentionDays: 7 });
  assert.equal((await firestoreStatus(local, now)).detail, 'RETENTION_BELOW_POLICY');
  await json(firestoreLedgerFile(local), { ...ledger, snapshotAt: '2026-12-18T03:00:00Z', expireAt: '2026-12-18T03:30:00Z' });
  assert.equal((await firestoreStatus(local, now)).detail, 'SNAPSHOT_EXPIRED');
  await json(firestoreLedgerFile(local), { version: 2, source: 'administrative-metadata-check', snapshotAt: '2026-12-18T03:00:00Z', expireAt: '2027-01-01T00:00:00Z', checkedAt: '2026-12-18T03:30:00Z', retentionDays: 14 });
  assert.equal((await firestoreStatus(local, now)).detail, 'FIRESTORE_LEDGER_INVALID');
  await json(firestoreLedgerFile(local), { version: 1, source: 'unauthorized-import', snapshotAt: '2026-12-18T03:00:00Z', expireAt: '2027-01-01T00:00:00Z', checkedAt: '2026-12-18T03:30:00Z', retentionDays: 14 });
  assert.equal((await firestoreStatus(local, now)).detail, 'FIRESTORE_LEDGER_INVALID');
  // A tampered component archive makes the whole summary unhealthy.
  await json(firestoreLedgerFile(local), { version: 1, source: 'administrative-metadata-check', snapshotAt: '2026-12-18T03:00:00Z', expireAt: '2027-01-01T00:00:00Z', checkedAt: '2026-12-18T03:30:00Z', retentionDays: 14 });
  const archive = path.join(local.destination, 'auth', 'backup-auth-2026-12-17T03-00-00-000Z.tar.gz.age');
  await writeFile(archive, 'tampered');
  const summary = await dailyStatus(local, now);
  assert.equal(summary.healthy, false); assert.equal(summary.auth.lastError, 'ARCHIVE_INTEGRITY_FAILED');
});
test('record-firestore stores an auditable local ledger or rejects incomplete reports', async t => {
  const { local } = await supervisedHome(t);
  const report = path.join(local.home, 'check-report.json');
  await json(report, { snapshotAt: '2026-12-18T03:00:00Z', expireAt: '2027-01-01T03:00:00Z', checkedAt: '2026-12-18T03:30:00Z', retentionDays: 14, readyCopies: 15, backupId: 'projects/store-os-f7cf8/locations/nam5/backups/600a92b1' });
  const recorded = await recordFirestoreCheck(local, report);
  assert.equal(recorded.recorded, true);
  const ledger = await readJson(firestoreLedgerFile(local));
  assert.equal(ledger.source, 'administrative-metadata-check'); assert.equal(ledger.retentionDays, 14);
  assert.equal(ledger.backupId, 'projects/store-os-f7cf8/locations/nam5/backups/600a92b1');
  assert(Number.isFinite(Date.parse(ledger.recordedAt)));
  await json(report, { snapshotAt: '2026-12-18T03:00:00Z', expireAt: '2026-12-18T02:00:00Z', retentionDays: 14 });
  await assert.rejects(recordFirestoreCheck(local, report), /INVALID_FIRESTORE_REPORT/); // expiry before snapshot
  await json(report, { snapshotAt: '2026-12-18T03:00:00Z', expireAt: '2027-01-01T00:00:00Z' });
  await assert.rejects(recordFirestoreCheck(local, report), /INVALID_FIRESTORE_REPORT/); // retention missing
});
