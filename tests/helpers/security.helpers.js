const crypto = require('crypto');
const request = require('supertest');
const app = require('../../app');
const User = require('../../models/User');

let ipCounter = 1;
let userCounter = 1;

/**
 * Returns a fresh synthetic client IP for X-Forwarded-For so rate-limiter
 * counters never bleed between unrelated test cases.
 */
function nextTestIp(subnet = 10) {
  const n = ipCounter++;
  const third = Math.floor(n / 250) % 250;
  const fourth = (n % 250) + 1;
  return `10.${subnet}.${third}.${fourth}`;
}

/**
 * Extracts "cookieName=cookieValue" from a Supertest response's Set-Cookie header.
 */
function extractCookie(res, name) {
  const cookies = res.headers['set-cookie'] || [];
  const prefix = `${name}=`;
  const match = cookies.find((c) => c.startsWith(prefix));
  if (!match) return null;
  return match.split(';')[0];
}

/**
 * Creates a verified user in MongoDB directly and returns the doc plus a valid
 * access JWT (and optional login response with refresh cookie when requested).
 */
async function createUserWithAuth(overrides = {}) {
  const seq = userCounter++;
  const phoneSuffix = String(1000000 + seq).slice(-7);
  const defaults = {
    name: `User ${seq}`,
    email: `user${seq}@test.toletech.sn`,
    phone: `+22177${phoneSuffix}`,
    password: 'Password123!',
    roles: ['AGRICULTEUR'],
    isVerified: true,
    isActive: true,
  };
  const payload = { ...defaults, ...overrides };
  const user = await User.create(payload);
  const token = user.getAccessToken();
  return { user, token, plainPassword: payload.password };
}

/**
 * Logs in via HTTP (with a fresh IP) to obtain both the access JWT and the
 * rotating refreshToken httpOnly cookie.
 */
async function loginViaHttp({ email, phone, password }, ip = nextTestIp(20)) {
  const body = email ? { email, password } : { phone, password };
  const res = await request(app)
    .post('/api/v1/auth/login')
    .set('X-Forwarded-For', ip)
    .send(body);
  return {
    res,
    token: res.body?.token,
    refreshCookie: extractCookie(res, 'refreshToken'),
    tokenCookie: extractCookie(res, 'token'),
  };
}

/**
 * Generates a valid Wave webhook signature header: t=<unix_sec>,v1=<hmac_hex>
 */
function signWaveWebhook(rawBody, secret = process.env.WAVE_WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000)) {
  const payloadStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const hmac = crypto.createHmac('sha256', secret).update(`${timestamp}${payloadStr}`).digest('hex');
  return `t=${timestamp},v1=${hmac}`;
}

module.exports = {
  nextTestIp,
  extractCookie,
  createUserWithAuth,
  loginViaHttp,
  signWaveWebhook,
};
