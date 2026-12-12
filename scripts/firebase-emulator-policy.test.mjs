import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEmulatorEnvironment } from './firebase-emulator-policy.mjs';

const valid = {
  STORE_OS_TEST_EMULATOR_GUARD: '1',
  GCLOUD_PROJECT: 'store-os-dev',
  STORE_OS_TEST_REQUIRED_EMULATORS: 'firestore',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
};

test('accepts an explicit store-os-dev Firestore emulator on loopback', () => {
  assert.equal(validateEmulatorEnvironment(valid), true);
});

test('fails closed when a required emulator host is missing', () => {
  assert.throws(() => validateEmulatorEnvironment({ ...valid, FIRESTORE_EMULATOR_HOST: '' }), /FIRESTORE_EMULATOR_HOST/);
});

test('fails closed when a required emulator points to a remote host', () => {
  assert.throws(() => validateEmulatorEnvironment({ ...valid, FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' }), /loopback/);
});

test('fails closed for real cloud credentials even with a local emulator host', () => {
  assert.throws(() => validateEmulatorEnvironment({ ...valid, GOOGLE_APPLICATION_CREDENTIALS: '/tmp/key.json' }), /credentials/);
});

test('requires an explicit project and required emulator list', () => {
  assert.throws(() => validateEmulatorEnvironment({ ...valid, GCLOUD_PROJECT: '' }), /project/);
  assert.throws(() => validateEmulatorEnvironment({ ...valid, STORE_OS_TEST_REQUIRED_EMULATORS: '' }), /STORE_OS_TEST_REQUIRED_EMULATORS/);
});

test('classifies only loopback browser requests as safe', async () => {
  const { isLoopbackUrl } = await import('./firebase-emulator-policy.mjs');
  assert.equal(isLoopbackUrl('http://127.0.0.1:8080/v1'), true);
  assert.equal(isLoopbackUrl('http://localhost:5174/'), true);
  assert.equal(isLoopbackUrl('https://firestore.googleapis.com/v1'), false);
  assert.equal(isLoopbackUrl('https://198.51.100.1/v1'), false);
});

test('aborts browser requests outside loopback', async () => {
  const { installLoopbackOnlyRoutes } = await import('./firebase-emulator-policy.mjs');
  let handler;
  const context = { route: async (_pattern, callback) => { handler = callback; } };
  const blocked = [];
  await installLoopbackOnlyRoutes(context, (url) => blocked.push(url));
  let outcome;
  await handler({
    request: () => ({ url: () => 'https://firestore.googleapis.com/v1/projects/store-os-dev' }),
    abort: async (reason) => { outcome = `abort:${reason}`; },
    continue: async () => { outcome = 'continue'; },
  });
  assert.equal(outcome, 'abort:blockedbyclient');
  assert.deepEqual(blocked, ['https://firestore.googleapis.com/v1/projects/store-os-dev']);
  outcome = undefined;
  await handler({
    request: () => ({ url: () => 'http://127.0.0.1:8080/emulator' }),
    abort: async (reason) => { outcome = `abort:${reason}`; },
    continue: async () => { outcome = 'continue'; },
  });
  assert.equal(outcome, 'continue');
});

test('rejects cloud credentials embedded in FIREBASE_CONFIG', () => {
  assert.throws(() => validateEmulatorEnvironment({ ...valid, FIREBASE_CONFIG: JSON.stringify({ projectId: 'store-os-dev', serviceAccountId: 'service@example.test' }) }), /cloud credentials/);
});

test('rejects the incident configuration with Auth emulator connected but Firestore missing', () => {
  assert.throws(() => validateEmulatorEnvironment({
    ...valid,
    STORE_OS_TEST_REQUIRED_EMULATORS: 'auth,firestore',
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    FIRESTORE_EMULATOR_HOST: '',
  }), /FIRESTORE_EMULATOR_HOST/);
});
