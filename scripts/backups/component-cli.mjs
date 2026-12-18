#!/usr/bin/env node
// Component-scoped CLI for the monthly encrypted Auth and Storage copies (refs #647).
// PO approval 2026-12-14: reuses only the necessary archived-runtime components; the
// nightly integrated runtime stays retired. Capture targets the local emulators of
// project store-os-dev on 127.0.0.1; a production capture additionally requires the
// dedicated read-only identity and approvals enforced by validateTarget and stays
// plan-only until the PO authorizes it.
import { trash } from './trash.mjs';
import { mkdtemp, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { COMPONENT_ARCHIVE_NAME, acquireLock, atomicJson, command, decryptArchive, encryptDirectory, exists, fileHash, json, manifest, privateDirectory, publish, readJson, sha256 } from './core.mjs';
import { loadConfig, safeCode } from './cli.mjs';
import { connect } from './cloud.mjs';
import { COMPONENTS, captureComponent, componentArchiveName, hasVerifiedComponentBackup, pruneComponentsTolerant, restoreComponent, verifyComponentCandidate } from './components.mjs';
import { cleanupStaleWorkspaces, startSupervisor, stopSupervisor, supervisedCommand } from './supervisor.mjs';
import { checkRecoveryIdentity, checkVerificationRuntime, recoveryKeyProof, temporaryIdentity } from './verification.mjs';

export function parseComponentArgs(args) {
  const [action, ...rest] = args;
  if (!['preflight', 'capture', 'verify', 'restore', 'status', 'check-key', 'daily-status', 'record-firestore'].includes(action)) throw new Error('USAGE');
  const flags = {};
  for (let i = 0; i < rest.length;) {
    if (!['--component', '--config', '--archive', '--identity', '--report'].includes(rest[i]) || !rest[i + 1] || rest[i + 1].startsWith('--') || flags[rest[i].slice(2)]) throw new Error('USAGE');
    flags[rest[i].slice(2)] = rest[i] === '--component' ? rest[i + 1] : path.resolve(rest[i + 1]);
    i += 2;
  }
  if (['verify', 'restore'].includes(action) && (!flags.archive || !flags.identity)) throw new Error('USAGE');
  if (action === 'check-key' && (!flags.identity || flags.archive || flags.component || flags.report)) throw new Error('USAGE');
  if (['preflight', 'capture', 'status'].includes(action) && (!COMPONENTS.includes(flags.component) || flags.archive || flags.identity || flags.report)) throw new Error('USAGE');
  if (action === 'daily-status' && (flags.component || flags.archive || flags.identity || flags.report)) throw new Error('USAGE');
  if (action === 'record-firestore' && (!flags.report || flags.archive || flags.identity || flags.component)) throw new Error('USAGE');
  return { action, ...flags };
}
export function componentStateFile(config, component) { return path.join(config.home, `${component}-state.json`); }
export function componentPreflightFile(config, component) { return path.join(config.home, `${component}-preflight.json`); }
export function componentDestination(config, component) { return path.join(config.destination, component); }
export function componentFingerprint(config, component) { return sha256(JSON.stringify({ projectId: config.projectId, bucket: config.bucket, destination: config.destination, recipient: config.recipient, component, verificationPolicy: 1 })); }
export async function componentState(config, component) {
  const file = componentStateFile(config, component);
  return await exists(file) ? readJson(file) : { ownedArchives: [] };
}
export function componentMaxAgeHours(config) { return Number.isFinite(config.maxComponentAgeHours) && config.maxComponentAgeHours > 0 ? config.maxComponentAgeHours : 744; }
// Explicit review gate shared by every capture: the preflight report must match the
// live configuration and the operator-approved limits must cover the observed volume.
export function captureGate(config, component, report, reviewedSha256, reportSha256) {
  if (report.component !== component || report.projectId !== config.projectId || report.fingerprint !== componentFingerprint(config, component) || reviewedSha256 !== reportSha256) throw new Error('PREFLIGHT_REVIEW_REQUIRED');
  if (component === 'auth') {
    if (!Number.isSafeInteger(config.maxUsers) || config.maxUsers < report.users) throw new Error('LIMITS_REQUIRED');
  } else if (!Number.isSafeInteger(config.maxStorageBytes) || config.maxStorageBytes < report.storageBytes) throw new Error('LIMITS_REQUIRED');
}
export async function preflightComponent(config, component, client) {
  if (!COMPONENTS.includes(component)) throw new Error('INVALID_COMPONENT');
  const report = { checkedAt: new Date().toISOString(), fingerprint: componentFingerprint(config, component), projectId: config.projectId, component };
  if (component === 'auth') {
    const hash = await client.authConfig();
    const users = await client.users();
    report.users = users.length;
    report.passwordConfigurationAvailable = Boolean(hash.hashConfig);
    report.estimates = { users: users.length, note: 'Estimación mínima: la captura mensual lee las cuentas una vez por ciclo; sumar reintentos y verificación en emuladores. No confirma saldo gratuito ni ausencia de cargos.' };
  } else {
    const files = await client.files();
    report.objects = files.length;
    report.storageBytes = files.reduce((sum, f) => sum + Number(f.size), 0);
    report.estimates = { objects: report.objects, storageBytes: report.storageBytes, monthlyDownloadsAtLeast: files.length, monthlyBytesAtLeast: report.storageBytes, note: 'Estimación mínima: una descarga por objeto por ciclo mensual; sumar reintentos y verificación. No confirma saldo gratuito ni ausencia de cargos.' };
  }
  await json(componentPreflightFile(config, component), report);
  return report;
}
export async function runComponentCapture(config, component, clientFactory = connect, now = new Date()) {
  await privateDirectory(config.home);
  const stateFile = componentStateFile(config, component);
  const release = await acquireLock(config.home);
  let dir; let client; let verificationRoot; let workspace; let supervision;
  try {
    await cleanupStaleWorkspaces(config.home);
    const state = await componentState(config, component);
    const recoveryProof = await recoveryKeyProof(config);
    const preflightFile = componentPreflightFile(config, component);
    const report = await readJson(preflightFile);
    captureGate(config, component, report, config.reviewedPreflightSha256, await fileHash(preflightFile));
    await checkVerificationRuntime(config);
    await command(config.age, ['--version']);
    workspace = await mkdtemp(path.join(config.home, 'capture-'));
    supervision = await startSupervisor(workspace, 180000, componentDestination(config, component));
    dir = path.join(workspace, 'snapshot'); await privateDirectory(dir);
    client = await clientFactory(config);
    const captureStartedAt = new Date().toISOString();
    const details = await captureComponent(component, client, config, dir);
    await manifest(dir, { projectId: config.projectId, bucket: config.bucket, component, captureStartedAt, createdAt: now.toISOString(), ...details });
    const encrypted = `${dir}.age`;
    verificationRoot = path.join(workspace, 'verification');
    const key = await temporaryIdentity(config, path.join(verificationRoot, 'key'), supervision);
    try {
      await encryptDirectory(dir, encrypted, [config.recipient, key.recipient], config.age, (executable, args) => supervisedCommand(supervision, executable, args, { cwd: workspace, env: process.env }));
      const encryptedBytes = (await stat(encrypted)).size; const encryptedSha256 = await fileHash(encrypted);
      const name = componentArchiveName(component, now);
      const destination = componentDestination(config, component);
      const verification = await publish(encrypted, destination, name, async candidate => {
        await atomicJson(path.join(workspace, 'pending-publication.json'), { candidate });
        let receipt;
        try { receipt = await verifyComponentCandidate(config, component, candidate, key.identity, path.join(verificationRoot, 'emulators'), dir, supervision); }
        catch (error) { error.verificationFailure = true; throw error; }
        await stopSupervisor(supervision); supervision = undefined; verificationRoot = undefined; workspace = undefined;
        return receipt;
      }, COMPONENT_ARCHIVE_NAME);
      verification.archive = name; verification.recoveryRecipient = recoveryProof.recipient; verification.recoveryRecipientVerified = true;
      const next = { ...state, lastSuccess: new Date().toISOString(), lastArchive: name, bytes: encryptedBytes, sha256: encryptedSha256, verification, ownedArchives: [...new Set([...state.ownedArchives ?? [], name])], lastError: null };
      await atomicJson(stateFile, next); // Commit success before retention; failures cannot erase the previous copy.
      const retention = await pruneComponentsTolerant(destination, next.ownedArchives, safeCode, config.componentKeepCount ?? 12);
      next.ownedArchives = retention.ownedNames; next.lastRetentionError = retention.retentionError;
      await atomicJson(stateFile, next);
      return { completed: true, component, archive: name, bytes: next.bytes, verification, retentionError: retention.retentionError };
    } finally { await trash(encrypted); }
  } catch (error) {
    const state = await componentState(config, component);
    await atomicJson(stateFile, { ...state, lastFailure: new Date().toISOString(), lastError: safeCode(error), ...(error.verificationFailure ? { verificationFailure: safeCode(error) } : {}) });
    throw error;
  } finally {
    try { try { if (client) await client.close(); } finally { try { if (supervision) await stopSupervisor(supervision); } finally { if (workspace) await trash(workspace); } } } finally { await release(); }
  }
}
export async function componentStatus(config, component, checkIntegrity = true, now = new Date()) {
  const state = await componentState(config, component);
  const functional = hasVerifiedComponentBackup(state);
  const lastFile = state.lastArchive ? path.join(componentDestination(config, component), state.lastArchive) : null;
  const locallyAvailable = Boolean(lastFile && await exists(lastFile));
  let archiveIntegrityVerified = null;
  if (checkIntegrity && functional && locallyAvailable) {
    try { archiveIntegrityVerified = await fileHash(lastFile) === state.sha256; } catch { archiveIntegrityVerified = false; }
  }
  const maxAgeHours = componentMaxAgeHours(config);
  const ageHours = functional ? (now.getTime() - new Date(state.lastSuccess).getTime()) / 3600000 : null;
  const overdue = archiveIntegrityVerified === false || ageHours === null || ageHours > maxAgeHours || !locallyAvailable;
  return { component, mechanism: 'monthly-archive', status: overdue ? 'overdue' : 'ok', healthy: !overdue, lastSuccess: functional ? state.lastSuccess : null, hasVerifiedCopy: functional && locallyAvailable && archiveIntegrityVerified !== false, archiveIntegrityVerified, ageHours, maxAgeHours, overdue, locallyAvailable, bytes: state.bytes ?? null, lastError: archiveIntegrityVerified === false ? 'ARCHIVE_INTEGRITY_FAILED' : state.lastError ?? null, retentionError: state.lastRetentionError ?? null, verificationFailure: state.verificationFailure ?? null, locked: await exists(path.join(config.home, 'run.lock')) };
}

// Supervision reads ONLY local runtime state: the Firestore ledger is written by an
// operator session after an authorized administrative metadata check of the native
// managed backups; this command never calls any cloud API (refs #647 P4, PO 13-dic).
export const FIRESTORE_LEDGER_SOURCE = 'administrative-metadata-check';
export function firestoreLedgerFile(config) { return path.join(config.home, 'firestore-native.json'); }
export async function firestoreStatus(config, now = new Date()) {
  let ledger;
  try { ledger = await readJson(firestoreLedgerFile(config)); }
  catch (error) {
    if (error.code === 'ENOENT') return { component: 'firestore', mechanism: 'native-managed', status: 'unknown', healthy: false, detail: 'FIRESTORE_LEDGER_MISSING' };
    throw error;
  }
  if (ledger.version !== 1 || ledger.source !== FIRESTORE_LEDGER_SOURCE || !Number.isFinite(Date.parse(ledger.snapshotAt)) || !Number.isFinite(Date.parse(ledger.expireAt)) || !Number.isFinite(Date.parse(ledger.checkedAt)) || !Number.isSafeInteger(Number(ledger.retentionDays))) {
    return { component: 'firestore', mechanism: 'native-managed', status: 'invalid', healthy: false, detail: 'FIRESTORE_LEDGER_INVALID' };
  }
  const maxAgeHours = Number.isFinite(config.maxFirestoreAgeHours) && config.maxFirestoreAgeHours > 0 ? config.maxFirestoreAgeHours : 26;
  const minRetentionDays = Number.isSafeInteger(config.minFirestoreRetentionDays) && config.minFirestoreRetentionDays > 0 ? config.minFirestoreRetentionDays : 14;
  const snapshotAgeHours = (now.getTime() - Date.parse(ledger.snapshotAt)) / 3600000;
  const fresh = snapshotAgeHours <= maxAgeHours;
  const retentionOk = Number(ledger.retentionDays) >= minRetentionDays;
  const unexpired = Date.parse(ledger.expireAt) > now.getTime();
  const healthy = fresh && retentionOk && unexpired;
  return {
    component: 'firestore', mechanism: 'native-managed', status: healthy ? 'ok' : 'overdue', healthy,
    snapshotAt: ledger.snapshotAt, expireAt: ledger.expireAt, checkedAt: ledger.checkedAt,
    retentionDays: Number(ledger.retentionDays), snapshotAgeHours,
    ...(Number.isSafeInteger(ledger.readyCopies) ? { readyCopies: ledger.readyCopies } : {}),
    ...(typeof ledger.backupId === 'string' && ledger.backupId ? { backupId: ledger.backupId } : {}),
    detail: !fresh ? 'SNAPSHOT_STALE' : !retentionOk ? 'RETENTION_BELOW_POLICY' : !unexpired ? 'SNAPSHOT_EXPIRED' : null,
  };
}
// Records the evidence of one authorized administrative check; it fabricates nothing.
export async function recordFirestoreCheck(config, reportFile) {
  const raw = await readJson(reportFile);
  const ledger = {
    version: 1, source: FIRESTORE_LEDGER_SOURCE,
    snapshotAt: raw.snapshotAt, expireAt: raw.expireAt, checkedAt: raw.checkedAt ?? new Date().toISOString(),
    retentionDays: raw.retentionDays,
    ...(Number.isSafeInteger(raw.readyCopies) ? { readyCopies: raw.readyCopies } : {}),
    ...(typeof raw.backupId === 'string' && raw.backupId ? { backupId: raw.backupId } : {}),
    recordedAt: new Date().toISOString(),
  };
  if (!Number.isFinite(Date.parse(ledger.snapshotAt)) || !Number.isFinite(Date.parse(ledger.expireAt)) || !Number.isFinite(Date.parse(ledger.checkedAt)) || !Number.isSafeInteger(Number(ledger.retentionDays)) || Date.parse(ledger.expireAt) <= Date.parse(ledger.snapshotAt)) throw new Error('INVALID_FIRESTORE_REPORT');
  await privateDirectory(config.home);
  await atomicJson(firestoreLedgerFile(config), ledger);
  return { recorded: true, ledgerPath: firestoreLedgerFile(config) };
}
export async function dailyStatus(config, now = new Date()) {
  const firestore = await firestoreStatus(config, now);
  const auth = await componentStatus(config, 'auth', true, now);
  const storage = await componentStatus(config, 'storage', true, now);
  const components = [firestore, auth, storage];
  return { generatedAt: now.toISOString(), healthy: components.every(entry => entry.healthy !== false), firestore, auth, storage };
}
export async function main(args = process.argv.slice(2)) {
  process.umask(0o077);
  const options = parseComponentArgs(args);
  // An explicit config is mandatory: this flow never silently adopts the retired
  // integrated runtime's home or credentials.
  if (!options.config) throw new Error('USAGE');
  const config = await loadConfig(options.config);
  if (options.action === 'daily-status') return dailyStatus(config);
  if (options.action === 'record-firestore') return recordFirestoreCheck(config, options.report);
  if (options.action === 'status') return componentStatus(config, options.component);
  if (options.action === 'check-key') {
    await privateDirectory(config.home);
    return checkRecoveryIdentity(config, options.identity);
  }
  if (options.action === 'preflight') {
    await privateDirectory(config.home); const release = await acquireLock(config.home); let client;
    try { client = await connect(config); const report = await preflightComponent(config, options.component, client); return { ...report, approvalSha256: await fileHash(componentPreflightFile(config, options.component)) }; }
    finally { try { if (client) await client.close(); } finally { await release(); } }
  }
  if (options.action === 'capture') return runComponentCapture(config, options.component, connect, new Date());
  await command(config.age, ['--version']);
  await privateDirectory(config.home); const release = await acquireLock(config.home); let dir; let client; let supervision;
  try {
    dir = await mkdtemp(path.join(config.home, 'capture-'));
    supervision = await startSupervisor(dir);
    if (options.action === 'verify') {
      await checkVerificationRuntime(config);
      const verification = await verifyComponentCandidate(config, options.component, options.archive, options.identity, path.join(dir, 'emulators'), undefined, supervision);
      return { verified: true, component: options.component, counts: verification.counts, projectId: verification.sourceProjectId };
    }
    // Neither verify nor restore opens any production connection.
    const info = await decryptArchive(options.archive, path.join(dir, 'payload'), options.identity, config.age);
    client = await connect(config, true);
    return await restoreComponent(options.component, client, config, path.join(dir, 'payload'), info);
  } finally {
    try {
      try { if (client) await client.close(); } finally {
        try { if (supervision) await stopSupervisor(supervision); else if (dir) await trash(dir); }
        catch (error) { if (safeCode(error) !== 'TRASH_FAILED') throw error; }
      }
    } finally { await release(); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(result => { console.log(JSON.stringify(result, null, 2)); process.exitCode = result?.healthy === false ? 1 : 0; }).catch(error => { console.error(`Respaldos de componentes: ${safeCode(error)}. Consulta docs/BACKUPS.md.`); process.exitCode = 1; });
}
