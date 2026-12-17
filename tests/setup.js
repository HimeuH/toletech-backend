require('dotenv').config({ path: './config/config.env' });

// Override SMS_PROVIDER in test env so sendSms falls back to console.log
process.env.SMS_PROVIDER = '';
// Deterministic fallbacks so tests run cleanly even without a local config.env (e.g. CI)
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test_jwt_secret_key_for_local_jest_suite_only_0123456789abcdef';
}
if (!process.env.WAVE_WEBHOOK_SECRET) {
  process.env.WAVE_WEBHOOK_SECRET = 'test_wave_webhook_secret_local_only';
}

const mongoose = require('mongoose');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'mongo', 'host.docker.internal']);

function assertLocalTestDatabase(uri) {
  const match = String(uri || '').match(/^mongodb(\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/);
  const hosts = match ? match[2].split(',').map((h) => h.replace(/:\d+$/, '').toLowerCase()) : [];
  const isLocal = Boolean(match && !match[1] && hosts.length > 0 && hosts.every((h) => LOCAL_HOSTS.has(h)));
  if (!isLocal) {
    throw new Error(
      `Tests refusés : TEST_MONGO_URI doit pointer vers une base MongoDB locale (jamais Atlas/production). Reçu : "${uri}"`
    );
  }
}

const BASE_MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/toletech_test';
assertLocalTestDatabase(BASE_MONGO_URI);

// Isolate parallel Jest workers onto separate local DBs so afterEach/afterAll never collide.
function workerDatabaseUri(uri) {
  const workerId = process.env.JEST_WORKER_ID;
  if (!workerId || workerId === '1') return uri;
  const parsed = new URL(uri);
  const dbName = (parsed.pathname || '/toletech_test').replace(/^\//, '') || 'toletech_test';
  parsed.pathname = `/${dbName}_w${workerId}`;
  return parsed.toString();
}

const MONGO_URI = workerDatabaseUri(BASE_MONGO_URI);

beforeAll(async () => {
  await mongoose.connect(MONGO_URI);
});

afterEach(async () => {
  // Clear all collections between tests
  const collections = mongoose.connection.collections;
  for (const key in collections) {
    await collections[key].deleteMany({});
  }
});

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  }
});
