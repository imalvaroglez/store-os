import { trash } from './trash.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sha256, fileHash, json, manifest, verifyDirectory } from './core.mjs';
import { DEV, PROD } from './core.mjs';
import { captureComponent, componentArchiveName, componentReceiptFailure, componentRetention, hasVerifiedComponentBackup, pruneComponents, restoreComponent, validateComponentPayload, COMPONENT_VERIFICATION_VERSION } from './components.mjs';
import { captureStorageObjects, uploadStorageObjects, verifyRestoredObjects, verifyRestoredUsers, EMULATORS } from './cloud.mjs';

async function workspace(t) { const dir = await mkdtemp(path.join(os.tmpdir(), 'store-os-components-test-')); t.after(() => trash(dir)); return dir; }
const componentName = (component, date) => `backup-${component}-${date.toISOString().replace(/[:.]/g, '-')}.tar.gz.age`;

test('component archive names embed the component and a parseable UTC time', () => {
  const now = new Date('2026-12-18T21:30:45.123Z');
  assert.equal(componentArchiveName('auth', now), 'backup-auth-2026-12-18T21-30-45-123Z.tar.gz.age');
  assert.equal(componentArchiveName('storage', now), 'backup-storage-2026-12-18T21-30-45-123Z.tar.gz.age');
  assert.throws(() => componentArchiveName('firestore', now), /INVALID_COMPONENT/);
});

test('component retention keeps the newest twelve owned archives and never names unowned files', () => {
  const names = Array.from({ length: 14 }, (_, i) => componentName('auth', new Date(Date.UTC(2026, 0, 14 - i, 4))));
  const { keep, remove } = componentRetention([...names, 'notes.txt', 'backup-storage-broken.tar.gz.age']);
  assert.equal(keep.length, 12); assert.equal(remove.length, 2);
  assert.deepEqual(remove, [names[12], names[13]]);
  assert(!keep.includes('notes.txt')); assert(!remove.includes('notes.txt'));
  assert.throws(() => componentRetention(names, 0), /INVALID_RETENTION/);
});

function fakeAuthSource(users) {
  return { authConfig: async () => ({ hashConfig: { algorithm: 'SCRYPT', signerKey: '', saltSeparator: '', rounds: 8, memoryCost: 14 }, emulator: true }), users: async () => users };
}
test('auth capture writes accounts and hash configuration with counts', async t => {
  const dir = await workspace(t); const snapshot = path.join(dir, 'snapshot'); await mkdir(snapshot);
  const users = [{ uid: 'u1', email: 'u1@example.test' }];
  const details = await captureComponent('auth', fakeAuthSource(users), { projectId: DEV }, snapshot);
  assert.equal(details.counts.users, 1);
  assert.deepEqual(JSON.parse(await readFile(path.join(snapshot, 'auth.json'), 'utf8')), users);
  assert.equal(JSON.parse(await readFile(path.join(snapshot, 'auth-config.json'), 'utf8')).hashConfig.algorithm, 'SCRYPT');
  await assert.rejects(captureComponent('firestore', fakeAuthSource([]), { projectId: DEV }, snapshot), /INVALID_COMPONENT/);
});
test('password accounts without hashes reject capture', async t => {
  const dir = await workspace(t); const snapshot = path.join(dir, 'snapshot'); await mkdir(snapshot);
  await assert.rejects(captureComponent('auth', fakeAuthSource([{ uid: 'u1', providerData: [{ providerId: 'password' }] }]), { projectId: PROD }, snapshot), /AUTH_PASSWORD_HASH_REQUIRED/);
});

function fakeStorageSource(files, contents) {
  return {
    files: async () => files,
    bucket: { file: name => ({ download: async ({ destination }) => writeFile(destination, contents[name]) }) },
  };
}
test('storage capture inventories objects with hashes and rejects size drift', async t => {
  const dir = await workspace(t); const snapshot = path.join(dir, 'snapshot'); await mkdir(snapshot);
  const contents = { 'photos/a.txt': Buffer.from('alpha'), 'photos/b.txt.gz': Buffer.from('compressed-data') };
  const files = Object.keys(contents).map((name, i) => ({ name, size: String(contents[name].length), generation: String(1000 + i) }));
  const details = await captureComponent('storage', fakeStorageSource(files, contents), { projectId: DEV }, snapshot);
  assert.equal(details.counts.objects, 2); assert.equal(details.counts.storageBytes, contents['photos/a.txt'].length + contents['photos/b.txt.gz'].length);
  const entries = JSON.parse(await readFile(path.join(snapshot, 'storage.json'), 'utf8'));
  assert.deepEqual(entries.map(e => e.object), Object.keys(contents).map(sha256));
  assert((await readdir(path.join(snapshot, 'objects'))).includes(sha256('photos/a.txt')));
  const drifted = fakeStorageSource([{ name: 'photos/a.txt', size: '999', generation: '1' }], contents);
  await assert.rejects(captureStorageObjects(drifted, path.join(dir, 'snapshot2')), /STORAGE_SIZE_MISMATCH/);
});

async function authFixture(t) {
  const dir = await workspace(t); const snapshot = path.join(dir, 'snapshot'); await mkdir(snapshot);
  const users = [{ uid: 'u1', email: 'u1@example.test', emailVerified: true, disabled: false, customClaims: { role: 'owner' }, providerData: [], metadata: { creationTime: '2026-12-01T00:00:00Z' } }];
  await json(path.join(snapshot, 'auth.json'), users);
  await json(path.join(snapshot, 'auth-config.json'), { hashConfig: { algorithm: 'SCRYPT', signerKey: '', saltSeparator: '', rounds: 8, memoryCost: 14 }, emulator: true });
  const info = await manifest(snapshot, { projectId: DEV, component: 'auth', counts: { users: 1 } });
  await verifyDirectory(snapshot);
  return { dir, snapshot, users, info };
}
const authEmulatorClient = ({ existing = [], importFailure = false } = {}) => {
  const stored = existing.map(user => ({ ...user }));
  return {
    users: async () => stored.map(user => ({ ...user })),
    auth: {
      importUsers: async batch => {
        if (importFailure) return { failureCount: batch.length };
        stored.push(...batch.map(user => ({ ...user, passwordHash: user.passwordHash ? Buffer.from(user.passwordHash).toString('base64') : undefined })));
        return { failureCount: 0 };
      },
      updateUser: async (uid, fields) => { Object.assign(stored.find(u => u.uid === uid), fields); },
    },
  };
};
const config = { projectId: DEV, bucket: `${DEV}.firebasestorage.app` };

test('component payload validation rejects wrong component, foreign files and count drift', async t => {
  const { snapshot, info } = await authFixture(t);
  await validateComponentPayload('auth', snapshot, info);
  await assert.rejects(validateComponentPayload('storage', snapshot, info), /COMPONENT_MISMATCH/);
  await assert.rejects(validateComponentPayload('auth', snapshot, { ...info, files: { ...info.files, 'firestore.json': info.files['auth.json'] } }), /INVALID_COMPONENT_PAYLOAD/);
  await assert.rejects(validateComponentPayload('auth', snapshot, { ...info, counts: { users: 2 } }), /COUNT_MISMATCH/);
  await assert.rejects(validateComponentPayload('auth', snapshot, { ...info, files: { 'auth.json': info.files['auth.json'] } }), /INVALID_COMPONENT_PAYLOAD/);
});

test('auth component restore imports into an empty emulator and verifies profiles and claims', async t => {
  const { snapshot, users, info } = await authFixture(t);
  const original = Object.fromEntries(Object.keys(EMULATORS).map(k => [k, process.env[k]])); Object.assign(process.env, EMULATORS);
  try {
    await assert.rejects(restoreComponent('auth', authEmulatorClient({ existing: [{ uid: 'occupied' }] }), config, snapshot, info), /EMULATORS_NOT_EMPTY/);
    await assert.rejects(restoreComponent('auth', authEmulatorClient({ importFailure: true }), config, snapshot, info), /AUTH_IMPORT_FAILED/);
    const result = await restoreComponent('auth', authEmulatorClient(), config, snapshot, info);
    assert.equal(result.verified, true); assert.equal(result.component, 'auth');
    assert.equal(result.authPasswordHashesVerified, false);
    assert.deepEqual(result.counts, { users: 1 });
    assert.deepEqual(users, JSON.parse(await readFile(path.join(snapshot, 'auth.json'), 'utf8')));
  } finally { for (const [k, v] of Object.entries(original)) v === undefined ? delete process.env[k] : process.env[k] = v; }
});
test('auth component restore rejects lost MFA enrollments and changed claims', async t => {
  const { users } = await authFixture(t);
  const enrolled = { ...users[0], multiFactor: { enrolledFactors: [{ uid: 'mfa1', factorId: 'phone' }] } };
  assert.throws(() => verifyRestoredUsers([enrolled], users), /AUTH_MFA_VERIFY_FAILED/);
  const claimed = { ...users[0], customClaims: { role: 'member' } };
  assert.throws(() => verifyRestoredUsers(users, [claimed]), /AUTH_VERIFY_FAILED/);
});

async function storageFixture(t) {
  const dir = await workspace(t); const snapshot = path.join(dir, 'snapshot'); await mkdir(snapshot);
  const contents = { 'photos/a.txt': Buffer.from('alpha') };
  const files = [{ name: 'photos/a.txt', size: String(contents['photos/a.txt'].length), generation: '7' }];
  const { objects } = await captureStorageObjects(fakeStorageSource(files, contents), snapshot);
  const info = await manifest(snapshot, { projectId: DEV, bucket: `${DEV}.firebasestorage.app`, component: 'storage', counts: { objects: 1, storageBytes: 5 } });
  await verifyDirectory(snapshot);
  return { dir, snapshot, entries: objects, contents, info };
}
function storageEmulatorClient({ existing = [] } = {}) {
  const stored = new Map(existing.map(object => [object.name, object]));
  return {
    files: async () => [...stored.values()].map(({ name, contents, ...metadata }) => ({ name, ...metadata })),
    bucket: {
      upload: async (localPath, { destination, metadata }) => { stored.set(destination, { name: destination, contents: await readFile(localPath), ...metadata }); },
      file: name => ({ download: async () => [stored.get(name).contents] }),
    },
  };
}
test('storage component restore uploads to an empty emulator and verifies bytes and metadata', async t => {
  const { snapshot, info } = await storageFixture(t);
  const original = Object.fromEntries(Object.keys(EMULATORS).map(k => [k, process.env[k]])); Object.assign(process.env, EMULATORS);
  try {
    await assert.rejects(restoreComponent('storage', storageEmulatorClient({ existing: [{ name: 'occupied', contents: Buffer.from('x') }] }), config, snapshot, info), /EMULATORS_NOT_EMPTY/);
    const result = await restoreComponent('storage', storageEmulatorClient(), config, snapshot, info);
    assert.equal(result.verified, true); assert.equal(result.component, 'storage');
    assert.deepEqual(result.counts, { objects: 1, storageBytes: 5 });
  } finally { for (const [k, v] of Object.entries(original)) v === undefined ? delete process.env[k] : process.env[k] = v; }
});
test('storage component payload validation rejects tampered object hashes and byte drift', async t => {
  const { snapshot } = await storageFixture(t);
  const entries = JSON.parse(await readFile(path.join(snapshot, 'storage.json'), 'utf8'));
  // A valid manifest hiding a wrong object hash: re-sign the manifest after tampering.
  await json(path.join(snapshot, 'storage.json'), entries.map(entry => ({ ...entry, sha256: sha256('other') })));
  await unlink(path.join(snapshot, 'manifest.json'));
  const reSigned = await manifest(snapshot, { projectId: DEV, bucket: `${DEV}.firebasestorage.app`, component: 'storage', counts: { objects: 1, storageBytes: 5 } });
  await assert.rejects(validateComponentPayload('storage', snapshot, reSigned), /INVALID_OBJECT/);
  // Count drift with structurally valid entries still fails closed.
  const pristine = await storageFixture(t);
  const original = Object.fromEntries(Object.keys(EMULATORS).map(k => [k, process.env[k]])); Object.assign(process.env, EMULATORS);
  try { await assert.rejects(restoreComponent('storage', storageEmulatorClient(), config, pristine.snapshot, { ...pristine.info, counts: { objects: 1, storageBytes: 999 } }), /COUNT_MISMATCH/); }
  finally { for (const [k, v] of Object.entries(original)) v === undefined ? delete process.env[k] : process.env[k] = v; }
});
test('storage component restore detects silently altered object bytes after upload', async t => {
  const { snapshot, contents, info } = await storageFixture(t);
  const lying = storageEmulatorClient();
  const originalUpload = lying.bucket.upload.bind(lying.bucket);
  lying.bucket.upload = async (localPath, options) => {
    await originalUpload(localPath, options);
    lying.bucket.file = name => ({ download: async () => [Buffer.concat([contents[name] ?? Buffer.alloc(0), Buffer.from('!')])] });
  };
  const original = Object.fromEntries(Object.keys(EMULATORS).map(k => [k, process.env[k]])); Object.assign(process.env, EMULATORS);
  try { await assert.rejects(restoreComponent('storage', lying, config, snapshot, info), /STORAGE_VERIFY_FAILED/); }
  finally { for (const [k, v] of Object.entries(original)) v === undefined ? delete process.env[k] : process.env[k] = v; }
});

// The Storage emulator silently drops customTime on every write path (upload and metadata
// PATCH), so the emulator cannot prove customTime restore end to end. These unit tests pin
// the restore payload and its verification contract without depending on emulator behavior.
test('storage restore payload forwards every captured mutable metadata field, including customTime', async t => {
  const dir = await workspace(t); const objects = path.join(dir, 'objects'); await mkdir(objects);
  const object = sha256('photos/a.txt');
  await writeFile(path.join(objects, object), 'alpha');
  const metadata = { name: 'photos/a.txt', size: '5', generation: '7', contentType: 'text/plain', cacheControl: 'private, max-age=60', contentDisposition: 'attachment', contentEncoding: 'identity', contentLanguage: 'en', customTime: '2026-12-18T12:00:00Z', metadata: { storeId: 'fixture' } };
  const uploads = [];
  await uploadStorageObjects({ upload: async (localPath, { destination, metadata }) => uploads.push({ destination, metadata }) }, dir, [{ metadata, object, sha256: sha256('alpha') }]);
  assert.equal(uploads.length, 1); assert.equal(uploads[0].destination, 'photos/a.txt');
  assert.deepEqual(uploads[0].metadata, { contentType: 'text/plain', cacheControl: 'private, max-age=60', contentDisposition: 'attachment', contentEncoding: 'identity', contentLanguage: 'en', metadata: { storeId: 'fixture' }, customTime: '2026-12-18T12:00:00Z' });
  // Google-managed fields (name, size, generation) and absent optional fields are never sent.
  const sparseObject = sha256('photos/b.txt');
  await writeFile(path.join(objects, sparseObject), 'x');
  await uploadStorageObjects({ upload: async (localPath, { destination, metadata }) => uploads.push({ destination, metadata }) }, dir, [{ metadata: { name: 'photos/b.txt', size: '1', generation: '8' }, object: sparseObject, sha256: sha256('x') }]);
  assert.deepEqual(uploads[1].metadata, {});
});
test('storage restore verification detects lost mutable metadata such as customTime', async t => {
  const contents = Buffer.from('alpha');
  const object = sha256('photos/a.txt');
  const metadata = { name: 'photos/a.txt', size: '5', generation: '7', contentType: 'text/plain', cacheControl: 'private, max-age=60', customTime: '2026-12-18T12:00:00Z', metadata: { storeId: 'fixture' } };
  const entry = { metadata, object, sha256: sha256(contents) };
  const bucket = { file: () => ({ download: async () => [contents] }) };
  const actual = [{ name: metadata.name, ...metadata }];
  await verifyRestoredObjects(bucket, [entry], actual);
  const lostCustomTime = actual.map(({ customTime, ...rest }) => rest);
  await assert.rejects(verifyRestoredObjects(bucket, [entry], lostCustomTime), /STORAGE_METADATA_VERIFY_FAILED/);
});

test('component receipts are bound to archive hash, manifest, counts and component', () => {
  const result = {
    version: COMPONENT_VERIFICATION_VERSION, component: 'auth', archiveSha256: 'archive', restoreVerified: true,
    encryptedArchiveVerified: true, sourceSnapshotVerified: true, verifiedAt: '2026-12-18T00:00:00Z',
    sourceManifestSha256: 'manifest', sourceProjectId: DEV, authPasswordHashesVerified: false, counts: { users: 2 },
  };
  const expected = { component: 'auth', archiveSha256: 'archive', sourceManifestSha256: 'manifest', sourceDirectory: true, sourceProjectId: DEV, sourceCounts: { users: 2 } };
  assert.equal(componentReceiptFailure(result, expected), null);
  assert.equal(componentReceiptFailure({ ...result, component: 'storage' }, expected), 'VERIFICATION_COMPONENT_MISMATCH');
  assert.equal(componentReceiptFailure({ ...result, restoreVerified: false }, expected), 'VERIFICATION_RESTORE_MISSING');
  assert.equal(componentReceiptFailure({ ...result, counts: { users: 3 } }, expected), 'VERIFICATION_COUNTS_MISMATCH');
  assert.equal(componentReceiptFailure({ ...result, sourceProjectId: PROD, authPasswordHashesVerified: false }, { ...expected, sourceProjectId: PROD }), 'VERIFICATION_AUTH_HASHES_MISSING');
  assert.equal(componentReceiptFailure({ ...result, version: 99 }, expected), 'VERIFICATION_VERSION_MISMATCH');
});

test('an old component success without a real restore proof is not a verified copy', () => {
  const base = { lastSuccess: '2026-12-18T00:00:00Z', lastArchive: 'backup-auth-2026-12-18T00-00-00-000Z.tar.gz.age', sha256: 'hash' };
  assert.equal(hasVerifiedComponentBackup(base), false);
  const receipt = { version: COMPONENT_VERIFICATION_VERSION, restoreVerified: true, encryptedArchiveVerified: true, verifiedAt: '2026-12-18T00:00:00Z', recoveryRecipientVerified: true, sourceSnapshotVerified: true, archive: base.lastArchive, archiveSha256: 'hash' };
  assert.equal(hasVerifiedComponentBackup({ ...base, verification: receipt }), true);
  assert.equal(hasVerifiedComponentBackup({ ...base, verification: { ...receipt, archiveSha256: 'other' } }), false);
  assert.equal(hasVerifiedComponentBackup({ ...base, verification: { ...receipt, recoveryRecipientVerified: false } }), false);
});

test('component retention pruning removes only expired owned archives', async t => {
  const dir = await workspace(t); const destination = path.join(dir, 'cloud'); await mkdir(destination);
  const names = Array.from({ length: 13 }, (_, i) => componentName('auth', new Date(Date.UTC(2026, 0, 13 - i, 4))));
  for (const name of names) await writeFile(path.join(destination, name), 'cipher');
  const unowned = 'personal.txt'; await writeFile(path.join(destination, unowned), 'keep me');
  const ownedNames = await pruneComponents(destination, [...names, unowned]);
  const remaining = await readdir(destination);
  assert.equal(ownedNames.length, 13); assert(ownedNames.includes(unowned));
  assert(!ownedNames.includes(names[12]));
  assert.equal(remaining.filter(name => name.endsWith('.tar.gz.age')).length, 12);
  assert(remaining.includes(unowned));
  assert(!remaining.includes(names[12]));
});
