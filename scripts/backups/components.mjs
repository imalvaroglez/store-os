// Component-scoped protection for Firebase Authentication and Cloud Storage (refs #647).
// PO approval 2026-12-14: monthly encrypted copies reusing only the necessary components
// of the archived local runtime; production capture stays plan-only until the PO authorizes
// the dedicated read-only identity. Same archive/age/verification-receipt discipline as the
// integrated backup: manifest + SHA-256, age encryption, isolated emulator restore receipt,
// retention through a local owned ledger. Firestore native backups are a separate accredited
// component and are never captured here.
import { trash } from './trash.mjs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPONENT_ARCHIVE_NAME, DEV, PROD, fileHash, json, privateDirectory, readJson, verifyDirectory } from './core.mjs';
import { captureAuthData, captureStorageObjects, importUsersForRestore, uploadStorageObjects, validateStorageEntries, validateUsers, validateTarget, verifyRestoredObjects, verifyRestoredUsers } from './cloud.mjs';
import { supervisedCommand } from './supervisor.mjs';
import { verificationEnvironment, writeVerificationRuntime } from './verification.mjs';

export const COMPONENTS = ['auth', 'storage'];
export const COMPONENT_VERIFICATION_VERSION = 1;
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

export function componentArchiveName(component, now = new Date()) {
  if (!COMPONENTS.includes(component)) throw new Error('INVALID_COMPONENT');
  return `backup-${component}-${now.toISOString().replace(/[:.]/g, '-')}.tar.gz.age`;
}
// Monthly copies keep the most recent twelve archives; the ledger only ever names
// archives created by this installation, so unrelated destination files are untouched.
export function componentRetention(names, keepCount = 12) {
  if (!Number.isSafeInteger(keepCount) || keepCount < 1) throw new Error('INVALID_RETENTION');
  const ordered = names.filter(n => COMPONENT_ARCHIVE_NAME.test(n)).sort().reverse();
  return { keep: ordered.slice(0, keepCount), remove: ordered.slice(keepCount) };
}
export async function captureComponent(component, client, config, dir, now = () => new Date().toISOString()) {
  if (!COMPONENTS.includes(component)) throw new Error('INVALID_COMPONENT');
  const intervals = {}; const counts = {};
  if (component === 'auth') {
    intervals.auth = { startedAt: now() };
    const { hash, users } = await captureAuthData(client, config);
    await json(path.join(dir, 'auth.json'), users);
    await json(path.join(dir, 'auth-config.json'), hash);
    intervals.auth.finishedAt = now(); counts.users = users.length;
    return { intervals, counts };
  }
  intervals.storage = { startedAt: now() };
  const { objects, bytes } = await captureStorageObjects(client, dir);
  intervals.storage.finishedAt = now(); counts.objects = objects.length; counts.storageBytes = bytes;
  return { intervals, counts };
}

const AUTH_PAYLOAD_FILES = ['auth-config.json', 'auth.json'];
// Component archives only ever contain their own payload; a Firestore payload in a
// component archive means the wrong archive was handed to this flow.
export async function validateComponentPayload(component, dir, info) {
  if (!COMPONENTS.includes(component) || info.component !== component) throw new Error('COMPONENT_MISMATCH');
  const names = Object.keys(info.files ?? {});
  if (component === 'auth') {
    if (names.length !== AUTH_PAYLOAD_FILES.length || names.some(name => !AUTH_PAYLOAD_FILES.includes(name))) throw new Error('INVALID_COMPONENT_PAYLOAD');
    const users = await readJson(path.join(dir, 'auth.json'));
    const config = await readJson(path.join(dir, 'auth-config.json'));
    if (!config.hashConfig?.algorithm) throw new Error('INVALID_COMPONENT_PAYLOAD');
    if (users.length !== info.counts?.users) throw new Error('COUNT_MISMATCH');
    validateUsers(users, info.projectId === DEV);
    return { users };
  }
  if (!names.includes('storage.json') || names.some(name => name !== 'storage.json' && !/^objects\/[a-f0-9]{64}$/.test(name))) throw new Error('INVALID_COMPONENT_PAYLOAD');
  const entries = await readJson(path.join(dir, 'storage.json'));
  if (entries.length !== info.counts?.objects) throw new Error('COUNT_MISMATCH');
  await validateStorageEntries(entries, dir);
  if (entries.reduce((sum, entry) => sum + Number(entry.metadata.size), 0) !== info.counts.storageBytes) throw new Error('COUNT_MISMATCH');
  return { entries };
}
// Restores one component into empty local emulators; never touches the other components
// and never targets production (validateTarget rejects restore for PROD).
export async function restoreComponent(component, client, config, dir, info) {
  validateTarget(config, true);
  const payload = await validateComponentPayload(component, dir, info);
  if (component === 'auth') {
    if ((await client.users()).length) throw new Error('EMULATORS_NOT_EMPTY');
    const { hashConfig } = await readJson(path.join(dir, 'auth-config.json'));
    await importUsersForRestore(client, payload.users, hashConfig, info.projectId);
    const actualUsers = await client.users();
    if (actualUsers.length !== payload.users.length) throw new Error('RESTORE_COUNT_MISMATCH');
    verifyRestoredUsers(payload.users, actualUsers, info.projectId);
    return { verified: true, component, counts: info.counts, authPasswordHashesVerified: info.projectId === PROD, authPasswordLoginVerified: false };
  }
  if ((await client.files()).length) throw new Error('EMULATORS_NOT_EMPTY');
  await uploadStorageObjects(client.bucket, dir, payload.entries);
  const actualObjects = await client.files();
  if (actualObjects.length !== payload.entries.length) throw new Error('RESTORE_COUNT_MISMATCH');
  await verifyRestoredObjects(client.bucket, payload.entries, actualObjects);
  return { verified: true, component, counts: info.counts };
}

export function componentReceiptFailure(result, expected) {
  if (result.version !== COMPONENT_VERIFICATION_VERSION) return 'VERIFICATION_VERSION_MISMATCH';
  if (result.component !== expected.component) return 'VERIFICATION_COMPONENT_MISMATCH';
  if (result.archiveSha256 !== expected.archiveSha256) return 'VERIFICATION_ARCHIVE_HASH_MISMATCH';
  if (result.restoreVerified !== true) return 'VERIFICATION_RESTORE_MISSING';
  if (result.encryptedArchiveVerified !== true) return 'VERIFICATION_ENCRYPTED_ARCHIVE_MISSING';
  if (result.sourceSnapshotVerified !== Boolean(expected.sourceDirectory)) return 'VERIFICATION_SNAPSHOT_MISSING';
  if (!Number.isFinite(Date.parse(result.verifiedAt))) return 'VERIFICATION_TIME_INVALID';
  if (result.sourceManifestSha256 !== expected.sourceManifestSha256) return 'VERIFICATION_MANIFEST_MISMATCH';
  if (expected.sourceProjectId && result.sourceProjectId !== expected.sourceProjectId) return 'VERIFICATION_PROJECT_MISMATCH';
  if (expected.component === 'auth' && result.sourceProjectId === PROD && result.authPasswordHashesVerified !== true) return 'VERIFICATION_AUTH_HASHES_MISSING';
  if (expected.sourceCounts && JSON.stringify(result.counts) !== JSON.stringify(expected.sourceCounts)) return 'VERIFICATION_COUNTS_MISMATCH';
  return null;
}
// Mirrors verifyCandidate for component archives: decrypt and restore the single
// component in fresh, dedicated loopback emulators and require a bound receipt.
export async function verifyComponentCandidate(config, component, archive, identity, workspace, sourceDirectory, session) {
  await privateDirectory(workspace);
  // All emulator state, keys and logs remain outside iCloud and are removed by the caller.
  const temporary = path.join(workspace, 'tmp'); await privateDirectory(temporary);
  const localConfig = await writeVerificationRuntime(workspace);
  const source = sourceDirectory ? await verifyDirectory(sourceDirectory) : null;
  const archiveSha256 = await fileHash(archive);
  const sourceManifestSha256 = sourceDirectory ? await fileHash(path.join(sourceDirectory, 'manifest.json')) : null;
  const resultFile = path.join(workspace, 'result.json');
  const jobFile = path.join(workspace, 'job.json');
  await json(jobFile, { projectId: DEV, bucket: `${DEV}.firebasestorage.app`, localVerification: true, parentPid: process.pid, age: config.age, archive, identity, sourceManifestSha256, supervisorRoot: session.root, payload: path.join(workspace, 'payload'), resultFile, component });
  const worker = fileURLToPath(new URL('./component-verify-worker.mjs', import.meta.url));
  const script = [process.execPath, worker, jobFile].map(shellQuote).join(' ');
  try {
    await supervisedCommand(session, config.firebase, ['emulators:exec', '--project', DEV, '--config', localConfig, '--only', 'auth,firestore,storage', script], { cwd: workspace, env: { ...verificationEnvironment(), TMPDIR: temporary, TMP: temporary, TEMP: temporary } });
  } catch (error) {
    let failure;
    try { failure = await readJson(resultFile); } catch { /* Startup failures have no worker receipt. */ }
    if (/^[A-Z_]+$/.test(failure?.error ?? '')) throw new Error(failure.error);
    throw error;
  }
  let result;
  try { result = await readJson(resultFile); } catch { throw new Error('VERIFICATION_RECEIPT_REQUIRED'); }
  const failure = componentReceiptFailure(result, {
    component, archiveSha256, sourceManifestSha256, sourceDirectory: Boolean(sourceDirectory),
    sourceProjectId: source?.projectId, sourceCounts: source?.counts,
  });
  if (failure) throw new Error(failure);
  if (await fileHash(archive) !== archiveSha256) throw new Error('VERIFICATION_ARCHIVE_CHANGED');
  return result;
}

export function hasVerifiedComponentBackup(state) {
  return Boolean(state.lastSuccess && state.verification?.version === COMPONENT_VERIFICATION_VERSION && state.verification.restoreVerified === true && state.verification.encryptedArchiveVerified === true && Number.isFinite(Date.parse(state.verification.verifiedAt)) && state.verification.recoveryRecipientVerified === true && state.verification.sourceSnapshotVerified === true && state.verification.archive === state.lastArchive && state.verification.archiveSha256 === state.sha256);
}

export async function pruneComponents(destination, ownedNames, keepCount = 12) {
  // Local ledger of this installation prevents deletion of unrelated or unowned files.
  const available = [];
  for (const name of new Set(ownedNames)) {
    if (!COMPONENT_ARCHIVE_NAME.test(name)) continue;
    try {
      if (!(await lstat(path.join(destination, name))).isFile()) throw new Error('UNSAFE_RETENTION_ENTRY');
      available.push(name);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const { remove } = componentRetention(available, keepCount);
  for (const name of remove) {
    if (!(await lstat(path.join(destination, name))).isFile()) throw new Error('UNSAFE_RETENTION_ENTRY');
    await trash(path.join(destination, name));
  }
  return ownedNames.filter(name => !remove.includes(name));
}
// Local directories tolerate a denied trash; structural errors stay fatal (refs
// the integrated pruneTolerant decision of 2026-11-08). The caller supplies its
// own safeCode so this module stays independent of the CLI.
export async function pruneComponentsTolerant(destination, ownedNames, safeCode, keepCount = 12) {
  try { return { ownedNames: await pruneComponents(destination, ownedNames, keepCount), retentionError: null }; }
  catch (error) { if (safeCode(error) !== 'TRASH_FAILED') throw error; return { ownedNames, retentionError: 'TRASH_FAILED' }; }
}
