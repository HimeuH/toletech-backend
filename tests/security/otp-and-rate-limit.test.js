require('../setup');

const crypto = require('crypto');
const request = require('supertest');
const app = require('../../app');
const User = require('../../models/User');
const Otp = require('../../models/Otp');
const { createUserWithAuth, nextTestIp } = require('../helpers/security.helpers');

/**
 * Helper: sets up a valid OTP fixture for each of the 5 OTP verification routes
 * and returns a request builder `send(code)` so every route is tested uniformly.
 */
async function setupOtpRouteFixture(routeKey, { expired = false } = {}) {
  const validCode = '482913';
  const expiresAt = new Date(Date.now() + (expired ? -60_000 : 10 * 60_000));

  if (routeKey === 'verify-otp') {
    const { user } = await createUserWithAuth({ isVerified: false });
    await Otp.create({ phone: user.phone, code: validCode, type: 'REGISTER', verified: false, expiresAt });
    return {
      validCode,
      user,
      send: (code) =>
        request(app)
          .post('/api/v1/auth/verify-otp')
          .set('X-Forwarded-For', nextTestIp(60))
          .send({ phone: user.phone, code }),
    };
  }

  if (routeKey === 'verify-reset-otp') {
    const { user } = await createUserWithAuth();
    await Otp.create({ phone: user.phone, code: validCode, type: 'RESET', verified: false, expiresAt });
    return {
      validCode,
      user,
      send: (code) =>
        request(app)
          .post('/api/v1/auth/password/verify-reset-otp')
          .set('X-Forwarded-For', nextTestIp(60))
          .send({ phone: user.phone, code }),
    };
  }

  if (routeKey === 'verify-phone-change') {
    const pendingPhone = '+221778800001';
    const { user, token } = await createUserWithAuth({ pendingPhone });
    await Otp.create({ phone: pendingPhone, code: validCode, type: 'PHONE_CHANGE', verified: false, expiresAt });
    return {
      validCode,
      user,
      token,
      send: (code) =>
        request(app)
          .post('/api/v1/auth/verify-phone-change')
          .set('X-Forwarded-For', nextTestIp(60))
          .set('Authorization', `Bearer ${token}`)
          .send({ code }),
    };
  }

  if (routeKey === 'verify-identity') {
    const hashed = crypto.createHash('sha256').update(validCode).digest('hex');
    const { user, token } = await createUserWithAuth({
      phoneChangeEmailCode: hashed,
      phoneChangeEmailExpiry: expiresAt,
      phoneChangeEmailAttempts: 0,
    });
    return {
      validCode,
      user,
      token,
      send: (code) =>
        request(app)
          .post('/api/v1/auth/verify-identity')
          .set('X-Forwarded-For', nextTestIp(60))
          .set('Authorization', `Bearer ${token}`)
          .send({ code }),
    };
  }

  if (routeKey === 'verify-new-phone') {
    const pendingPhone = '+221778800002';
    const { user, token } = await createUserWithAuth({ pendingPhone });
    await Otp.create({ phone: pendingPhone, code: validCode, type: 'PHONE_NEW', verified: false, expiresAt });
    return {
      validCode,
      user,
      token,
      send: (code) =>
        request(app)
          .post('/api/v1/auth/verify-new-phone')
          .set('X-Forwarded-For', nextTestIp(60))
          .set('Authorization', `Bearer ${token}`)
          .send({ code }),
    };
  }

  throw new Error(`Unknown OTP routeKey: ${routeKey}`);
}

const ALL_FIVE_OTP_ROUTES = [
  'verify-otp',
  'verify-reset-otp',
  'verify-phone-change',
  'verify-identity',
  'verify-new-phone',
];

describe('Security — OTP Brute-Force, Single-Use, Expiration & Cross-Route Isolation', () => {
  describe.each(ALL_FIVE_OTP_ROUTES)('Route %s', (routeKey) => {
    it('locks out and invalidates OTP on the 5th failed attempt (429)', async () => {
      const { validCode, send } = await setupOtpRouteFixture(routeKey);

      for (let i = 1; i <= 4; i++) {
        const res = await send('000000');
        expect(res.statusCode).toBe(400);
      }

      // 5th wrong attempt triggers 429 lockout
      const fifthRes = await send('000000');
      expect(fifthRes.statusCode).toBe(429);
      expect(fifthRes.body.code).toBe('OTP_TOO_MANY_ATTEMPTS');

      // Even the real code no longer works after lockout
      const afterLockout = await send(validCode);
      expect(afterLockout.statusCode).toBe(400);
    });

    it('enforces single-use (second submission of valid code is rejected)', async () => {
      const { validCode, send } = await setupOtpRouteFixture(routeKey);

      const first = await send(validCode);
      expect(first.statusCode).toBe(200);

      const second = await send(validCode);
      expect(second.statusCode).toBe(400);
    });

    it('rejects expired OTP', async () => {
      const { validCode, send } = await setupOtpRouteFixture(routeKey, { expired: true });

      const res = await send(validCode);
      expect(res.statusCode).toBe(400);
    });
  });

  it('never accepts an OTP of one type on any of the other 4 verification routes', async () => {
    const sharedPhone = '+221778812345';
    const { token } = await createUserWithAuth({
      phone: sharedPhone,
      pendingPhone: sharedPhone,
      isVerified: false,
    });

    const future = new Date(Date.now() + 10 * 60_000);
    const code = '739104';

    // Helper to invoke any of the 5 routes with `code` for this user/phone
    const callRoute = (routeKey) => {
      const ip = nextTestIp(61);
      switch (routeKey) {
        case 'verify-otp':
          return request(app).post('/api/v1/auth/verify-otp').set('X-Forwarded-For', ip).send({ phone: sharedPhone, code });
        case 'verify-reset-otp':
          return request(app).post('/api/v1/auth/password/verify-reset-otp').set('X-Forwarded-For', ip).send({ phone: sharedPhone, code });
        case 'verify-phone-change':
          return request(app).post('/api/v1/auth/verify-phone-change').set('X-Forwarded-For', ip).set('Authorization', `Bearer ${token}`).send({ code });
        case 'verify-identity':
          return request(app).post('/api/v1/auth/verify-identity').set('X-Forwarded-For', ip).set('Authorization', `Bearer ${token}`).send({ code });
        case 'verify-new-phone':
          return request(app).post('/api/v1/auth/verify-new-phone').set('X-Forwarded-For', ip).set('Authorization', `Bearer ${token}`).send({ code });
      }
    };

    const typeToOwnerRoute = [
      { kind: 'REGISTER', owner: 'verify-otp' },
      { kind: 'RESET', owner: 'verify-reset-otp' },
      { kind: 'PHONE_CHANGE', owner: 'verify-phone-change' },
      { kind: 'IDENTITY', owner: 'verify-identity' },
      { kind: 'PHONE_NEW', owner: 'verify-new-phone' },
    ];

    for (const { kind, owner } of typeToOwnerRoute) {
      // Clean previous OTP state for this user/phone
      await Otp.deleteMany({ phone: sharedPhone });
      await User.updateOne(
        { phone: sharedPhone },
        { $unset: { phoneChangeEmailCode: 1, phoneChangeEmailExpiry: 1 }, phoneChangeEmailAttempts: 0 }
      );

      if (kind === 'IDENTITY') {
        const hashed = crypto.createHash('sha256').update(code).digest('hex');
        await User.updateOne(
          { phone: sharedPhone },
          { phoneChangeEmailCode: hashed, phoneChangeEmailExpiry: future, phoneChangeEmailAttempts: 0 }
        );
      } else {
        await Otp.create({ phone: sharedPhone, code, type: kind, verified: false, expiresAt: future });
      }

      // Every OTHER route must reject this OTP
      for (const otherRoute of ALL_FIVE_OTP_ROUTES) {
        if (otherRoute === owner) continue;
        const res = await callRoute(otherRoute);
        expect(res.statusCode).toBe(400);
      }
    }
  });
});

describe('Security — Rate Limiting on Auth & OTP endpoints (429)', () => {
  it('returns 429 after threshold (10) on POST /api/v1/auth/login', async () => {
    const ip = nextTestIp(70);
    for (let i = 0; i < 10; i++) {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', ip)
        .send({ email: 'ratelimit@test.sn', password: 'wrong' });
      expect(res.statusCode).not.toBe(429);
    }
    const blocked = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', ip)
      .send({ email: 'ratelimit@test.sn', password: 'wrong' });
    expect(blocked.statusCode).toBe(429);
  });

  it('returns 429 after threshold (5) on POST /api/v1/auth/register', async () => {
    const ip = nextTestIp(71);
    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', ip)
        .send({ email: 'invalid' });
      expect(res.statusCode).not.toBe(429);
    }
    const blocked = await request(app)
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', ip)
      .send({ email: 'invalid' });
    expect(blocked.statusCode).toBe(429);
  });

  it('returns 429 after threshold (3) on POST /api/v1/auth/password/forgot', async () => {
    const ip = nextTestIp(72);
    for (let i = 0; i < 3; i++) {
      const res = await request(app)
        .post('/api/v1/auth/password/forgot')
        .set('X-Forwarded-For', ip)
        .send({ phone: '+221770001122' });
      expect(res.statusCode).not.toBe(429);
    }
    const blocked = await request(app)
      .post('/api/v1/auth/password/forgot')
      .set('X-Forwarded-For', ip)
      .send({ phone: '+221770001122' });
    expect(blocked.statusCode).toBe(429);
  });

  it('returns 429 after threshold (20) on OTP verification routes', async () => {
    const ip = nextTestIp(73);
    for (let i = 0; i < 20; i++) {
      const res = await request(app)
        .post('/api/v1/auth/verify-otp')
        .set('X-Forwarded-For', ip)
        .send({ phone: '+221770009999', code: '123456' });
      expect(res.statusCode).not.toBe(429);
    }
    const blocked = await request(app)
      .post('/api/v1/auth/verify-otp')
      .set('X-Forwarded-For', ip)
      .send({ phone: '+221770009999', code: '123456' });
    expect(blocked.statusCode).toBe(429);
  });

  it('returns 429 after threshold (10) on POST /api/v1/auth/resend-otp', async () => {
    const ip = nextTestIp(74);
    for (let i = 0; i < 10; i++) {
      const res = await request(app)
        .post('/api/v1/auth/resend-otp')
        .set('X-Forwarded-For', ip)
        .send({ phone: '+221770008888' });
      expect(res.statusCode).not.toBe(429);
    }
    const blocked = await request(app)
      .post('/api/v1/auth/resend-otp')
      .set('X-Forwarded-For', ip)
      .send({ phone: '+221770008888' });
    expect(blocked.statusCode).toBe(429);
  });
});
