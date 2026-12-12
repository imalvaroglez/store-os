const SERVICE_HOSTS = Object.freeze({
  auth: 'FIREBASE_AUTH_EMULATOR_HOST',
  firestore: 'FIRESTORE_EMULATOR_HOST',
  functions: 'FIREBASE_FUNCTIONS_EMULATOR_HOST',
  storage: 'FIREBASE_STORAGE_EMULATOR_HOST',
});

const CREDENTIALS = [
  'FIREBASE_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_APPLICATION_CREDENTIALS_JSON',
  'GOOGLE_CLOUD_KEYFILE_JSON',
  'GCLOUD_KEYFILE_JSON',
];
const PROXIES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

export function isLoopbackHost(host) {
  const normalized = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function reject(message) {
  throw new Error(`[firebase-emulator-guard] ${message}`);
}

function parseHost(value, variable) {
  const match = /^(.+):(\d{1,5})$/.exec(String(value ?? ''));
  if (!match) reject(`${variable} must explicitly set a loopback host and port.`);
  const host = match[1].replace(/^\[|\]$/g, '');
  const port = Number(match[2]);
  if (!isLoopbackHost(host)) reject(`${variable} must use loopback; remote Firebase endpoints are forbidden.`);
  if (port < 1 || port > 65535) reject(`${variable} must use a valid local port.`);
}

export function validateEmulatorEnvironment(env = process.env) {
  if (env.STORE_OS_TEST_EMULATOR_GUARD !== '1') reject('STORE_OS_TEST_EMULATOR_GUARD=1 is required.');
  const projects = [env.GCLOUD_PROJECT, env.GOOGLE_CLOUD_PROJECT, env.VITE_FIREBASE_PROJECT_ID]
    .filter(Boolean).map(String);
  if (!projects.length || projects.some((project) => project !== 'store-os-dev')) {
    reject('tests must explicitly target store-os-dev; production and ambiguous project IDs are forbidden.');
  }
  if (new Set(projects).size !== 1) reject('Firebase project ID variables disagree.');
  if (env.FIREBASE_CONFIG) {
    let config;
    try { config = JSON.parse(env.FIREBASE_CONFIG); } catch { reject('FIREBASE_CONFIG must be valid JSON.'); }
    if (config.projectId && config.projectId !== 'store-os-dev') reject('FIREBASE_CONFIG targets a non-test project.');
    if (['credential', 'serviceAccountId', 'privateKey', 'clientEmail'].some((key) => config[key])) {
      reject('FIREBASE_CONFIG must not contain cloud credentials.');
    }
  }

  const required = String(env.STORE_OS_TEST_REQUIRED_EMULATORS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!required.length || required.some((service) => !Object.hasOwn(SERVICE_HOSTS, service))) {
    reject('STORE_OS_TEST_REQUIRED_EMULATORS must list each Firebase emulator used by the test.');
  }
  if (new Set(required).size !== required.length) reject('required emulator list contains duplicates.');
  for (const service of required) parseHost(env[SERVICE_HOSTS[service]], SERVICE_HOSTS[service]);

  const credentials = CREDENTIALS.filter((name) => env[name]);
  if (credentials.length) reject(`cloud credentials are forbidden in test processes (${credentials.join(', ')}).`);
  const proxies = PROXIES.filter((name) => env[name]);
  if (proxies.length) reject(`proxies prevent proving local-only traffic (${proxies.join(', ')}).`);
  return true;
}

export function isLoopbackUrl(value) {
  try {
    const url = new URL(value);
    if (['data:', 'blob:', 'about:'].includes(url.protocol)) return true;
    return ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

export async function installLoopbackOnlyRoutes(context, onBlocked = () => {}) {
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    if (isLoopbackUrl(url)) {
      await route.continue();
      return;
    }
    onBlocked(url);
    await route.abort('blockedbyclient');
  });
  if (typeof context.routeWebSocket === 'function') {
    await context.routeWebSocket('**/*', (route) => {
      const url = route.url();
      if (isLoopbackUrl(url)) {
        route.connectToServer();
        return;
      }
      onBlocked(url);
      route.close({ code: 1008, reason: 'Non-loopback traffic is blocked in emulator tests.' });
    });
  }
}

export const LOOPBACK_CHROMIUM_ARGS = Object.freeze([
  '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE localhost,EXCLUDE 127.0.0.1,EXCLUDE ::1',
  '--disable-quic',
]);
