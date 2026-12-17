require('../setup');

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const request = require('supertest');
const app = require('../../app');
const User = require('../../models/User');
const Otp = require('../../models/Otp');
const {
  createUserWithAuth,
  loginViaHttp,
  extractCookie,
  nextTestIp,
} = require('../helpers/security.helpers');

describe('Security — Authentication (anti-enumeration & reset token)', () => {
  it('returns identical generic error on login for unknown email vs wrong password', async () => {
    const { user } = await createUserWithAuth({
      email: 'realuser@test.toletech.sn',
      password: 'Password123!',
    });

    const unknownRes = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ email: 'doesnotexist@test.toletech.sn', password: 'WrongPassword!' });

    const wrongPwdRes = await request(app)
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ email: user.email, password: 'WrongPassword!' });

    expect(unknownRes.statusCode).toBe(401);
    expect(wrongPwdRes.statusCode).toBe(401);
    expect(unknownRes.body.code).toBe(wrongPwdRes.body.code);
    expect(unknownRes.body.message).toBe(wrongPwdRes.body.message);
  });

  it('returns identical generic response on password/forgot for existing vs unknown phone', async () => {
    const { user } = await createUserWithAuth({ phone: '+221771230001' });

    const existingRes = await request(app)
      .post('/api/v1/auth/password/forgot')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ phone: user.phone });

    const unknownRes = await request(app)
      .post('/api/v1/auth/password/forgot')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ phone: '+221779999999' });

    expect(existingRes.statusCode).toBe(200);
    expect(unknownRes.statusCode).toBe(200);
    expect(existingRes.body.message).toBe(unknownRes.body.message);
  });

  it('returns identical generic response on resend-otp for existing vs unknown phone', async () => {
    const { user } = await createUserWithAuth({ phone: '+221771230002', isVerified: false });

    const existingRes = await request(app)
      .post('/api/v1/auth/resend-otp')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ phone: user.phone });

    const unknownRes = await request(app)
      .post('/api/v1/auth/resend-otp')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ phone: '+221779999998' });

    expect(existingRes.statusCode).toBe(200);
    expect(unknownRes.statusCode).toBe(200);
    expect(existingRes.body.message).toBe(unknownRes.body.message);
  });

  it('enforces single-use password reset token', async () => {
    const { user } = await createUserWithAuth({ phone: '+221771230003' });
    await Otp.create({
      phone: user.phone,
      code: '654321',
      type: 'RESET',
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });

    const verifyRes = await request(app)
      .post('/api/v1/auth/password/verify-reset-otp')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ phone: user.phone, code: '654321' });
    expect(verifyRes.statusCode).toBe(200);
    const { resetToken } = verifyRes.body;
    expect(resetToken).toBeDefined();

    // First use succeeds
    const firstReset = await request(app)
      .put('/api/v1/auth/password/reset')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ resetToken, password: 'NewPassword123!', confirmPassword: 'NewPassword123!' });
    expect(firstReset.statusCode).toBe(200);

    // Reusing the same resetToken fails
    const secondReset = await request(app)
      .put('/api/v1/auth/password/reset')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ resetToken, password: 'AnotherPassword123!', confirmPassword: 'AnotherPassword123!' });
    expect(secondReset.statusCode).toBe(400);
    expect(secondReset.body.code).toBe('RESET_TOKEN_INVALID');
  });

  it('rejects expired password reset token', async () => {
    const { user } = await createUserWithAuth({ phone: '+221771230004' });
    const rawResetToken = crypto.randomBytes(20).toString('hex');
    const hashed = crypto.createHash('sha256').update(rawResetToken).digest('hex');

    await User.updateOne(
      { _id: user._id },
      {
        resetPasswordToken: hashed,
        resetPasswordExpire: new Date(Date.now() - 60 * 1000), // expired 1 min ago
      }
    );

    const res = await request(app)
      .put('/api/v1/auth/password/reset')
      .set('X-Forwarded-For', nextTestIp(50))
      .send({ resetToken: rawResetToken, password: 'NewPassword123!', confirmPassword: 'NewPassword123!' });

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('RESET_TOKEN_INVALID');
  });
});

describe('Security — JWT verification hardening', () => {
  const b64url = (obj) =>
    Buffer.from(JSON.stringify(obj))
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

  it('rejects requests without a JWT (401)', async () => {
    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('X-Forwarded-For', nextTestIp(51));
    expect(res.statusCode).toBe(401);
  });

  it('rejects unsigned JWT (empty signature)', async () => {
    const { user } = await createUserWithAuth();
    const unsigned = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ id: user._id, roles: user.roles })}.`;

    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('X-Forwarded-For', nextTestIp(51))
      .set('Authorization', `Bearer ${unsigned}`);

    expect(res.statusCode).toBe(401);
  });

  it('rejects JWT signed with wrong secret or tampered payload', async () => {
    const { user, token } = await createUserWithAuth();
    const wrongSecretToken = jwt.sign({ id: user._id, roles: ['ADMIN'] }, 'totally_wrong_secret', {
      expiresIn: '15m',
    });

    const resWrongSecret = await request(app)
      .get('/api/v1/auth/me')
      .set('X-Forwarded-For', nextTestIp(51))
      .set('Authorization', `Bearer ${wrongSecretToken}`);
    expect(resWrongSecret.statusCode).toBe(401);

    // Tamper middle payload segment while keeping original header & signature
    const [header, , signature] = token.split('.');
    const tamperedPayload = b64url({ id: user._id, roles: ['ADMIN'] });
    const tamperedToken = `${header}.${tamperedPayload}.${signature}`;

    const resTampered = await request(app)
      .get('/api/v1/auth/me')
      .set('X-Forwarded-For', nextTestIp(51))
      .set('Authorization', `Bearer ${tamperedToken}`);
    expect(resTampered.statusCode).toBe(401);
  });

  it('rejects expired JWT with 401 AUTH_EXPIRED', async () => {
    const { user } = await createUserWithAuth();
    const expiredToken = jwt.sign(
      { id: user._id, roles: user.roles },
      process.env.JWT_SECRET,
      { expiresIn: -10 }
    );

    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('X-Forwarded-For', nextTestIp(51))
      .set('Authorization', `Bearer ${expiredToken}`);

    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('AUTH_EXPIRED');
  });

  it('rejects JWT using alg: none', async () => {
    const { user } = await createUserWithAuth({ roles: ['ADMIN'] });
    const algNoneEmptySig = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({
      id: user._id,
      roles: ['ADMIN'],
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.`;
    const algNoneWithFakeSig = `${algNoneEmptySig}fakesignature`;

    for (const badToken of [algNoneEmptySig, algNoneWithFakeSig]) {
      const res = await request(app)
        .get('/api/v1/auth/me')
        .set('X-Forwarded-For', nextTestIp(51))
        .set('Authorization', `Bearer ${badToken}`);
      expect(res.statusCode).toBe(401);
    }
  });

  it('rejects valid JWT whose user was deleted', async () => {
    const { user, token } = await createUserWithAuth();
    await User.findByIdAndDelete(user._id);

    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('X-Forwarded-For', nextTestIp(51))
      .set('Authorization', `Bearer ${token}`);

    expect(res.statusCode).toBe(401);
  });

  it('rejects valid JWT whose user was deactivated (isActive: false)', async () => {
    const { user, token } = await createUserWithAuth();
    await User.findByIdAndUpdate(user._id, { isActive: false });

    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('X-Forwarded-For', nextTestIp(51))
      .set('Authorization', `Bearer ${token}`);

    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('ACCOUNT_DEACTIVATED');
  });
});

describe('Security — Refresh token rotation, reuse rejection, and logout revocation', () => {
  it('rotates refresh token on every use and rejects reuse of the previous token', async () => {
    const { user, plainPassword } = await createUserWithAuth();
    const { res: loginRes, refreshCookie: cookie1 } = await loginViaHttp({
      email: user.email,
      password: plainPassword,
    });
    expect(loginRes.statusCode).toBe(200);
    expect(cookie1).toBeTruthy();

    // First refresh rotates cookie1 -> cookie2
    const refresh1 = await request(app)
      .post('/api/v1/auth/refresh')
      .set('X-Forwarded-For', nextTestIp(52))
      .set('Cookie', [cookie1]);

    expect(refresh1.statusCode).toBe(200);
    expect(refresh1.body.token).toBeDefined();
    const cookie2 = extractCookie(refresh1, 'refreshToken');
    expect(cookie2).toBeTruthy();
    expect(cookie2).not.toBe(cookie1);

    // New access token works on protected endpoint
    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('X-Forwarded-For', nextTestIp(52))
      .set('Authorization', `Bearer ${refresh1.body.token}`);
    expect(meRes.statusCode).toBe(200);

    // Reusing old rotated refresh token cookie1 is rejected
    const replayRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('X-Forwarded-For', nextTestIp(52))
      .set('Cookie', [cookie1]);
    expect(replayRes.statusCode).toBe(401);
  });

  it('revokes refresh token on logout so it can no longer be used', async () => {
    const { user, plainPassword } = await createUserWithAuth();
    const { refreshCookie } = await loginViaHttp({
      email: user.email,
      password: plainPassword,
    });
    expect(refreshCookie).toBeTruthy();

    const logoutRes = await request(app)
      .get('/api/v1/auth/logout')
      .set('X-Forwarded-For', nextTestIp(52))
      .set('Cookie', [refreshCookie]);
    expect(logoutRes.statusCode).toBe(200);

    const afterLogoutRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('X-Forwarded-For', nextTestIp(52))
      .set('Cookie', [refreshCookie]);
    expect(afterLogoutRefresh.statusCode).toBe(401);
  });

  it('rejects refresh token when account is deactivated', async () => {
    const { user, plainPassword } = await createUserWithAuth();
    const { refreshCookie } = await loginViaHttp({
      email: user.email,
      password: plainPassword,
    });

    await User.findByIdAndUpdate(user._id, { isActive: false });

    const res = await request(app)
      .post('/api/v1/auth/refresh')
      .set('X-Forwarded-For', nextTestIp(52))
      .set('Cookie', [refreshCookie]);
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('ACCOUNT_DEACTIVATED');
  });
});
