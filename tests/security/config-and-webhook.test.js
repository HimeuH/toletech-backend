require('../setup');

const request = require('supertest');
const app = require('../../app');
const Billing = require('../../models/Billing');
const Reservation = require('../../models/Reservation');
const Storage = require('../../models/Storage');
const Wallet = require('../../models/Wallet');
const { createUserWithAuth, nextTestIp, signWaveWebhook } = require('../helpers/security.helpers');

describe('Security — Configuration (Helmet & CORS)', () => {
  it('sets Helmet security headers and hides X-Powered-By', async () => {
    const res = await request(app)
      .get('/api/v1/storages/search')
      .set('X-Forwarded-For', nextTestIp(40));

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['x-dns-prefetch-control']).toBe('off');
    expect(res.headers['referrer-policy']).toBeDefined();
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('allows CORS for whitelisted origins', async () => {
    for (const origin of ['http://localhost:4200', 'https://mvp.toletech.sn']) {
      const res = await request(app)
        .get('/api/v1/storages/search')
        .set('X-Forwarded-For', nextTestIp(40))
        .set('Origin', origin);

      expect(res.headers['access-control-allow-origin']).toBe(origin);
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    }
  });

  it('refuses CORS for unauthorized origins on GET and OPTIONS preflight', async () => {
    const evilOrigin = 'https://evil-attacker.example.com';

    const getRes = await request(app)
      .get('/api/v1/storages/search')
      .set('X-Forwarded-For', nextTestIp(40))
      .set('Origin', evilOrigin);

    expect(getRes.headers['access-control-allow-origin']).toBeUndefined();

    const preflightRes = await request(app)
      .options('/api/v1/auth/login')
      .set('X-Forwarded-For', nextTestIp(40))
      .set('Origin', evilOrigin)
      .set('Access-Control-Request-Method', 'POST');

    expect(preflightRes.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('Security — Wave Webhook HMAC verification', () => {
  let owner;
  let farmer;
  let billing;
  const sessionId = 'cos-wave-test-session-001';

  beforeEach(async () => {
    ({ user: owner } = await createUserWithAuth({ roles: ['PROPRIETAIRE'] }));
    ({ user: farmer } = await createUserWithAuth({ roles: ['AGRICULTEUR'] }));

    const storage = await Storage.create({
      name: 'Entrepôt Wave Test',
      storageType: 'HANGAR',
      capacity: 1000,
      capacityUnit: 'TONNES',
      costPerKgPerDay: 20,
      owner: owner._id,
      availableFrom: new Date('2026-01-01'),
      availableTo: new Date('2027-12-31'),
    });

    const reservation = await Reservation.create({
      storage: storage._id,
      user: farmer._id,
      product: 'Arachide',
      quantity: 100,
      quantityUnit: 'KG',
      reservedFrom: new Date('2026-06-01'),
      reservedTo: new Date('2026-06-11'),
      status: 'CONFIRMÉ',
    });

    billing = await Billing.create({
      reservation: reservation._id,
      user: farmer._id,
      storage: storage._id,
      storageAmount: 20000,
      transportAmount: 0,
      totalAmount: 20000,
      days: 10,
      status: 'PENDING',
      checkoutSessionId: sessionId,
    });
  });

  const makePayload = () =>
    JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        id: sessionId,
        payment_status: 'succeeded',
        transaction_id: 'wave_tx_12345',
        client_reference: billing._id.toString(),
      },
    });

  const assertUnchanged = async () => {
    const freshBilling = await Billing.findById(billing._id);
    expect(freshBilling.status).toBe('PENDING');
    expect(freshBilling.paidAt).toBeUndefined();
    const wallet = await Wallet.findOne({ user: owner._id });
    expect(wallet).toBeNull();
  };

  it('rejects Wave webhook without wave-signature header with no data side effects', async () => {
    for (const url of ['/api/v1/payments/webhook/wave', '/api/v1/wave/webhook']) {
      const res = await request(app)
        .post(url)
        .set('X-Forwarded-For', nextTestIp(41))
        .set('Content-Type', 'application/json')
        .send(makePayload());

      expect(res.statusCode).toBe(400);
      await assertUnchanged();
    }
  });

  it('rejects Wave webhook with invalid HMAC signature with no data side effects', async () => {
    const payload = makePayload();
    const badSig = signWaveWebhook(payload, 'wrong_secret_value');

    for (const url of ['/api/v1/payments/webhook/wave', '/api/v1/wave/webhook']) {
      const res = await request(app)
        .post(url)
        .set('X-Forwarded-For', nextTestIp(41))
        .set('Content-Type', 'application/json')
        .set('wave-signature', badSig)
        .send(payload);

      expect(res.statusCode).toBe(400);
      await assertUnchanged();
    }
  });

  it('rejects Wave webhook when body is tampered after signing', async () => {
    const originalPayload = makePayload();
    const sigForOriginal = signWaveWebhook(originalPayload);
    const tamperedPayload = originalPayload.replace('wave_tx_12345', 'wave_tx_evil');

    const res = await request(app)
      .post('/api/v1/payments/webhook/wave')
      .set('X-Forwarded-For', nextTestIp(41))
      .set('Content-Type', 'application/json')
      .set('wave-signature', sigForOriginal)
      .send(tamperedPayload);

    expect(res.statusCode).toBe(400);
    await assertUnchanged();
  });

  it('rejects Wave webhook with stale timestamp (> 5 minutes old)', async () => {
    const payload = makePayload();
    const staleTs = Math.floor(Date.now() / 1000) - 600;
    const staleSig = signWaveWebhook(payload, process.env.WAVE_WEBHOOK_SECRET, staleTs);

    const res = await request(app)
      .post('/api/v1/payments/webhook/wave')
      .set('X-Forwarded-For', nextTestIp(41))
      .set('Content-Type', 'application/json')
      .set('wave-signature', staleSig)
      .send(payload);

    expect(res.statusCode).toBe(400);
    await assertUnchanged();
  });

  it('accepts Wave webhook with valid HMAC signature and marks billing PAID', async () => {
    const payload = makePayload();
    const validSig = signWaveWebhook(payload);

    const res = await request(app)
      .post('/api/v1/payments/webhook/wave')
      .set('X-Forwarded-For', nextTestIp(41))
      .set('Content-Type', 'application/json')
      .set('wave-signature', validSig)
      .send(payload);

    expect(res.statusCode).toBe(200);
    const freshBilling = await Billing.findById(billing._id);
    expect(freshBilling.status).toBe('PAID');
    const wallet = await Wallet.findOne({ user: owner._id });
    expect(wallet).not.toBeNull();
    expect(wallet.balance).toBeGreaterThan(0);
  });
});
