require('../setup');

const request = require('supertest');
const app = require('../../app');
const { createUserWithAuth, nextTestIp } = require('../helpers/security.helpers');

describe('Security — NoSQL Injection protection', () => {
  describe('Rejects MongoDB $ operator keys in request body (400)', () => {
    it('rejects $ne operator in login email and password', async () => {
      await createUserWithAuth({ email: 'victim@test.com', roles: ['ADMIN'] });

      const res = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', nextTestIp(30))
        .send({ email: { $ne: '' }, password: { $ne: '' } });

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('rejects $gt operator in OTP verification body', async () => {
      const res = await request(app)
        .post('/api/v1/auth/verify-otp')
        .set('X-Forwarded-For', nextTestIp(30))
        .send({ phone: '+221771111111', code: { $gt: '' } });

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('rejects deeply nested $where operator in JSON body', async () => {
      const { token } = await createUserWithAuth({ roles: ['PROPRIETAIRE'] });

      const res = await request(app)
        .post('/api/v1/storages')
        .set('X-Forwarded-For', nextTestIp(30))
        .set('Authorization', `Bearer ${token}`)
        .send({
          name: 'Hangar Test',
          storageType: 'HANGAR',
          capacity: 100,
          costPerKgPerDay: 50,
          address: { city: 'Dakar', nested: { $where: '1 == 1' } },
        });

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('rejects top-level $ key in request body', async () => {
      const res = await request(app)
        .post('/api/v1/auth/password/forgot')
        .set('X-Forwarded-For', nextTestIp(30))
        .send({ $or: [{ phone: '+221770000001' }] });

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });
  });

  describe('Rejects object values in scalar body fields (400)', () => {
    it('rejects plain object for email or password on login', async () => {
      const resEmailObj = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', nextTestIp(30))
        .send({ email: { foo: 'bar' }, password: 'Password123!' });
      expect(resEmailObj.statusCode).toBe(400);

      const resPwdObj = await request(app)
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', nextTestIp(30))
        .send({ email: 'user@test.com', password: { foo: 'bar' } });
      expect(resPwdObj.statusCode).toBe(400);
    });

    it('rejects plain object for phone on password/forgot and resend-otp', async () => {
      const resForgot = await request(app)
        .post('/api/v1/auth/password/forgot')
        .set('X-Forwarded-For', nextTestIp(30))
        .send({ phone: { nested: '+221770000001' } });
      expect(resForgot.statusCode).toBe(400);

      const resResend = await request(app)
        .post('/api/v1/auth/resend-otp')
        .set('X-Forwarded-For', nextTestIp(30))
        .send({ phone: { nested: '+221770000001' } });
      expect(resResend.statusCode).toBe(400);
    });

    it('rejects plain object for resetToken on password/reset', async () => {
      const res = await request(app)
        .put('/api/v1/auth/password/reset')
        .set('X-Forwarded-For', nextTestIp(30))
        .send({ resetToken: { any: 'object' }, password: 'NewPassword1!', confirmPassword: 'NewPassword1!' });

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('rejects plain object for code on verify-otp', async () => {
      const res = await request(app)
        .post('/api/v1/auth/verify-otp')
        .set('X-Forwarded-For', nextTestIp(30))
        .send({ phone: '+221770000001', code: { any: 'object' } });

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });
  });

  describe('Rejects $ keys and object values in URL query parameters (400)', () => {
    it('rejects $ne / $regex operator keys in storage search query', async () => {
      const res = await request(app)
        .get('/api/v1/storages/search?storageType[$ne]=SILO')
        .set('X-Forwarded-For', nextTestIp(30));

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('rejects plain object values in URL query parameters', async () => {
      const res = await request(app)
        .get('/api/v1/storages/search?location[city]=Dakar')
        .set('X-Forwarded-For', nextTestIp(30));

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('rejects $ operators and object values on authenticated search query', async () => {
      const { token } = await createUserWithAuth({ roles: ['ADMIN'] });

      const resOp = await request(app)
        .get('/api/v1/users/search?query[$regex]=.*')
        .set('X-Forwarded-For', nextTestIp(30))
        .set('Authorization', `Bearer ${token}`);
      expect(resOp.statusCode).toBe(400);

      const resObj = await request(app)
        .get('/api/v1/reservations?status[ne]=ANNULE')
        .set('X-Forwarded-For', nextTestIp(30))
        .set('Authorization', `Bearer ${token}`);
      expect(resObj.statusCode).toBe(400);
    });
  });

  describe('Rejects $ keys and object payloads in route parameters (400)', () => {
    it('rejects route parameter starting with $ on storage detail', async () => {
      const res = await request(app)
        .get('/api/v1/storages/$ne')
        .set('X-Forwarded-For', nextTestIp(30));

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('rejects JSON object payload encoded in route parameter', async () => {
      const { token } = await createUserWithAuth({ roles: ['AGRICULTEUR'] });

      const res = await request(app)
        .get('/api/v1/reservations/%7B%22$ne%22:%22%22%7D')
        .set('X-Forwarded-For', nextTestIp(30))
        .set('Authorization', `Bearer ${token}`);

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });

    it('rejects plain JSON object encoded in route parameter even without $', async () => {
      const res = await request(app)
        .get('/api/v1/storages/%7B%22id%22:%221%22%7D')
        .set('X-Forwarded-For', nextTestIp(30));

      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
    });
  });
});
