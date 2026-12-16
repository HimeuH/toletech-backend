// Constats photo de bout en bout (HTTP + MongoDB). Demande un MongoDB local, comme les autres
// tests d'intégration (tests/setup.js, TEST_MONGO_URI). Cloudinary est simulé.
jest.mock('../utils/imageUpload', () => {
  const real = jest.requireActual('../utils/imageUpload');
  let n = 0;
  return {
    ...real,
    uploadImage: jest.fn(async (_file, { folder }) => ({ public_id: `${folder}/p${++n}`, url: `https://img.test/${folder}/p${n}.jpg` })),
    destroyImage: jest.fn(async () => {}),
  };
});

require('./setup');

const request = require('supertest');
const app = require('../app');
const User = require('../models/User');
const Storage = require('../models/Storage');
const Reservation = require('../models/Reservation');

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
const people = {
  farmer: { name: 'Awa Diop', email: 'awa@test.com', phone: '+221770000001', roles: ['AGRICULTEUR'] },
  owner: { name: 'Moussa Fall', email: 'moussa@test.com', phone: '+221770000002', roles: ['PROPRIETAIRE'] },
  stranger: { name: 'Tiers', email: 'tiers@test.com', phone: '+221770000003', roles: ['AGRICULTEUR'] },
};
const tokens = {};
let storage;

async function login(key) {
  const p = people[key];
  const user = await User.create({ ...p, password: 'password123', isVerified: true });
  // Même jeton que celui que rend /auth/login (utils/jwtToken), sans passer par la route :
  // son limiteur (10 essais / 15 min) bloquerait la suite de tests.
  tokens[key] = user.getAccessToken();
}

const auth = (key) => ({ Authorization: `Bearer ${tokens[key]}` });

function checkpoint(id, key, fields, photos = 2) {
  let req = request(app).post(`/api/v1/reservations/${id}/checkpoints`).set(auth(key));
  for (const [k, v] of Object.entries(fields)) req = req.field(k, String(v));
  for (let i = 0; i < photos; i++) req = req.attach('photos', JPG, { filename: `p${i}.jpg`, contentType: 'image/jpeg' });
  return req;
}

beforeEach(async () => {
  for (const k of Object.keys(people)) await login(k);
  const owner = await User.findOne({ email: people.owner.email });
  storage = await Storage.create({
    owner: owner._id, name: 'Chambre froide A', storageType: 'CHAMBRE_FROIDE',
    capacity: 50, capacityUnit: 'TONNES', costPerKgPerDay: 10,
    availableFrom: '2026-01-01', availableTo: '2027-12-31',
    conditions: { temperatureC: 12, humidityPct: 90 },
  });
});

async function book() {
  const res = await request(app).post('/api/v1/reservations').set(auth('farmer')).send({
    storage: storage._id.toString(), reservedFrom: '2026-12-01', reservedTo: '2026-12-21',
    product: 'Mangue Kent', quantity: 4.8, quantityUnit: 'TONNES',
  });
  expect(res.statusCode).toBe(201);
  return res.body.data._id;
}

const confirm = (id) => request(app).put(`/api/v1/reservations/${id}/respond`).set(auth('owner')).send({ action: 'approve' });

describe('constats photo', () => {
  it('fige la consigne de la chambre sur la réservation', async () => {
    const id = await book();
    const r = await Reservation.findById(id);
    expect(r.agreedConditions).toMatchObject({ temperatureC: 12, humidityPct: 90, durationDays: 20 });
  });

  it("parcours sans transport : dépôt, entrée, sortie, puis l'agriculteur accepte", async () => {
    const id = await book();

    const depot = await checkpoint(id, 'farmer', { stage: 'DEPOT', quantity: 96, quantityUnit: 'SACS', bagKg: 50, observations: 'Mangues fermes' }, 3);
    expect(depot.statusCode).toBe(201);
    expect(depot.body.data.steps[0]).toMatchObject({ stage: 'DEPOT', state: 'FAIT' });
    expect(depot.body.data.steps[0].checkpoint.photos).toHaveLength(3);

    // Pas d'entrée avant confirmation
    expect((await checkpoint(id, 'owner', { stage: 'ENTREE' })).statusCode).toBe(409);
    expect((await confirm(id)).statusCode).toBe(200);

    expect((await checkpoint(id, 'owner', { stage: 'ENTREE', quantity: 4.8, quantityUnit: 'TONNES', temperatureC: 12 })).statusCode).toBe(201);
    const exit = await checkpoint(id, 'owner', { stage: 'SORTIE', quantity: 4.7, quantityUnit: 'TONNES', temperatureC: 12.5 });
    expect(exit.statusCode).toBe(201);
    expect(exit.body.data.entryVsExit.quantityKg).toMatchObject({ before: 4800, after: 4700, delta: -100 });

    const ok = await request(app).put(`/api/v1/reservations/${id}/checkpoints/SORTIE/review`).set(auth('farmer')).send({ decision: 'ACCEPTÉ' });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.data.steps.find((s) => s.stage === 'SORTIE').review.status).toBe('ACCEPTÉ');
    expect(ok.body.data.complete).toBe(true);
  });

  it('refuse un constat sans assez de photos, ou pris par la mauvaise partie', async () => {
    const id = await book();
    const few = await checkpoint(id, 'farmer', { stage: 'DEPOT' }, 1);
    expect(few.statusCode).toBe(400);
    expect(few.body.code).toBe('INVALID_CHECKPOINT');
    expect((await checkpoint(id, 'owner', { stage: 'DEPOT' })).statusCode).toBe(403);
    expect((await checkpoint(id, 'stranger', { stage: 'DEPOT' })).statusCode).toBe(403);
  });

  it('un même constat ne peut pas être pris deux fois', async () => {
    const id = await book();
    expect((await checkpoint(id, 'farmer', { stage: 'DEPOT' })).statusCode).toBe(201);
    const again = await checkpoint(id, 'farmer', { stage: 'DEPOT' });
    expect(again.statusCode).toBe(409);
    expect(again.body.code).toBe('ALREADY_RECORDED');
  });

  it('contester la sortie ouvre un litige avec le constat en cause', async () => {
    const id = await book();
    await checkpoint(id, 'farmer', { stage: 'DEPOT' });
    await confirm(id);
    await checkpoint(id, 'owner', { stage: 'ENTREE' });
    await checkpoint(id, 'owner', { stage: 'SORTIE' });

    const noNote = await request(app).put(`/api/v1/reservations/${id}/checkpoints/SORTIE/review`).set(auth('farmer')).send({ decision: 'CONTESTÉ' });
    expect(noNote.statusCode).toBe(400);

    const res = await request(app).put(`/api/v1/reservations/${id}/checkpoints/SORTIE/review`).set(auth('farmer')).send({ decision: 'CONTESTÉ', note: 'Taches noires sur un tiers des mangues' });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.contested).toBe(true);
    const r = await Reservation.findById(id);
    expect(r.dispute).toMatchObject({ status: 'OPEN', reason: 'ETAT_MARCHANDISE', checkpointStage: 'SORTIE' });

    // Le propriétaire ne peut pas valider son propre constat
    const self = await request(app).put(`/api/v1/reservations/${id}/checkpoints/ENTREE/review`).set(auth('owner')).send({ decision: 'ACCEPTÉ' });
    expect(self.statusCode).toBe(403);
  });

  it('deux réponses simultanées au même constat : une seule passe', async () => {
    const id = await book();
    await checkpoint(id, 'farmer', { stage: 'DEPOT' });
    await confirm(id);
    await checkpoint(id, 'owner', { stage: 'ENTREE' });

    const send = (decision, note) => request(app).put(`/api/v1/reservations/${id}/checkpoints/ENTREE/review`)
      .set(auth('farmer')).send({ decision, note });
    const codes = (await Promise.all([send('CONTESTÉ', 'Cagettes écrasées'), send('ACCEPTÉ')])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409]);

    const r = await Reservation.findById(id);
    expect(r.checkpoints.find((c) => c.stage === 'ENTREE').review.status).toMatch(/^(ACCEPTÉ|CONTESTÉ)$/);
  });

  it('le suivi est réservé aux parties', async () => {
    const id = await book();
    expect((await request(app).get(`/api/v1/reservations/${id}/condition`).set(auth('owner'))).statusCode).toBe(200);
    expect((await request(app).get(`/api/v1/reservations/${id}/condition`).set(auth('stranger'))).statusCode).toBe(403);
  });
});
