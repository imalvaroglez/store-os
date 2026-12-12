import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

assert.equal(process.env.STORE_OS_TEST_EMULATOR_GUARD, '1');
assert.equal(process.env.GCLOUD_PROJECT, 'store-os-dev');
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^(localhost|127\.0\.0\.1|\[::1\]|::1):\d+$/);
assert.match(process.env.NODE_OPTIONS ?? '', /firebase-emulator-guard\.mjs/);

const app = initializeApp({ projectId: 'store-os-dev' }, `emulator-guard-${randomUUID()}`);
const db = getFirestore(app);
const ref = db.collection('emulatorGuardProbe').doc(randomUUID());
try {
  await ref.set({ probe: 'local-emulator-only' });
  const snapshot = await ref.get();
  assert.equal(snapshot.get('probe'), 'local-emulator-only');
  await ref.delete();
} finally {
  await deleteApp(app);
}
console.log('Firebase Admin SDK read/write/delete stayed behind the Firestore Emulator guard.');
