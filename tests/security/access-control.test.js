require('../setup');

const request = require('supertest');
const app = require('../../app');
const Storage = require('../../models/Storage');
const Reservation = require('../../models/Reservation');
const Billing = require('../../models/Billing');
const Wallet = require('../../models/Wallet');
const Transaction = require('../../models/Transaction');
const Mission = require('../../models/Mission');
const User = require('../../models/User');
const { createUserWithAuth, nextTestIp } = require('../helpers/security.helpers');

describe('Security — Access Control (RBAC & BOLA/IDOR)', () => {
  let farmerA, farmerB;
  let ownerA, ownerB;
  let transporterA, transporterB;
  let agent, admin;
  let storageA, storageB;
  let reservationA, confirmedReservationA;
  let billingA;
  let missionA;

  beforeEach(async () => {
    farmerA = await createUserWithAuth({ roles: ['AGRICULTEUR'] });
    farmerB = await createUserWithAuth({ roles: ['AGRICULTEUR'] });
    ownerA = await createUserWithAuth({ roles: ['PROPRIETAIRE'] });
    ownerB = await createUserWithAuth({ roles: ['PROPRIETAIRE'] });
    transporterA = await createUserWithAuth({
      roles: ['TRANSPORTEUR'],
      vehicleType: 'Camion',
      vehicleCapacity: 10,
      vehiclePlate: 'DK-1234-AA',
    });
    transporterB = await createUserWithAuth({
      roles: ['TRANSPORTEUR'],
      vehicleType: 'Camionnette',
      vehicleCapacity: 5,
      vehiclePlate: 'DK-5678-BB',
    });
    agent = await createUserWithAuth({ roles: ['AGENT'], assignedRegion: 'Dakar' });
    admin = await createUserWithAuth({ roles: ['ADMIN'] });

    storageA = await Storage.create({
      name: 'Silo Owner A',
      storageType: 'SILO',
      capacity: 1000,
      capacityUnit: 'TONNES',
      costPerKgPerDay: 25,
      owner: ownerA.user._id,
      availableFrom: new Date('2026-01-01'),
      availableTo: new Date('2027-12-31'),
      photos: [{ public_id: 'storages/photo-a', url: 'https://example.com/a.jpg' }],
    });

    storageB = await Storage.create({
      name: 'Hangar Owner B',
      storageType: 'HANGAR',
      capacity: 1000,
      capacityUnit: 'TONNES',
      costPerKgPerDay: 20,
      owner: ownerB.user._id,
      availableFrom: new Date('2026-01-01'),
      availableTo: new Date('2027-12-31'),
    });

    reservationA = await Reservation.create({
      storage: storageA._id,
      user: farmerA.user._id,
      product: 'Mil',
      quantity: 100,
      quantityUnit: 'KG',
      reservedFrom: new Date('2026-07-01'),
      reservedTo: new Date('2026-07-10'),
      status: 'EN_ATTENTE',
    });

    confirmedReservationA = await Reservation.create({
      storage: storageA._id,
      user: farmerA.user._id,
      product: 'Arachide',
      quantity: 150,
      quantityUnit: 'KG',
      reservedFrom: new Date('2026-08-01'),
      reservedTo: new Date('2026-08-11'),
      status: 'CONFIRMÉ',
    });

    billingA = await Billing.create({
      reservation: confirmedReservationA._id,
      user: farmerA.user._id,
      storage: storageA._id,
      storageAmount: 37500,
      transportAmount: 0,
      totalAmount: 37500,
      days: 10,
      status: 'PENDING',
    });

    const walletA = await Wallet.create({
      user: ownerA.user._id,
      balance: 85000,
      totalEarned: 85000,
    });
    await Transaction.create({
      wallet: walletA._id,
      type: 'CREDIT',
      amount: 85000,
      description: 'Secret owner A credit',
      status: 'COMPLETED',
    });

    missionA = await Mission.create({
      reference: `MIS-TEST-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      purpose: 'RESERVATION',
      reservation: confirmedReservationA._id,
      transporter: transporterA.user._id,
      createdBy: farmerA.user._id,
      status: 'PROPOSED',
      proposedFee: 15000,
      stops: [
        { kind: 'PICKUP', label: 'Ferme A', plannedQtyKg: 150 },
        { kind: 'DROPOFF', label: 'Silo Owner A', storage: storageA._id, plannedQtyKg: 150 },
      ],
    });
  });

  // ── 1. RÉSERVATIONS ───────────────────────────────────────────────────────
  describe('Reservations — RBAC & BOLA/IDOR', () => {
    it('RBAC: rejects out-of-role access with 403', async () => {
      // PROPRIETAIRE cannot create a reservation
      const resOwnerCreate = await request(app)
        .post('/api/v1/reservations')
        .set('X-Forwarded-For', nextTestIp(80))
        .set('Authorization', `Bearer ${ownerA.token}`)
        .send({
          storage: storageA._id,
          product: 'Mil',
          quantity: 10,
          reservedFrom: '2026-09-01',
          reservedTo: '2026-09-05',
        });
      expect(resOwnerCreate.statusCode).toBe(403);

      // AGRICULTEUR cannot list all reservations (ADMIN/AGENT only)
      const resFarmerListAll = await request(app)
        .get('/api/v1/reservations')
        .set('X-Forwarded-For', nextTestIp(80))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(resFarmerListAll.statusCode).toBe(403);

      // AGRICULTEUR cannot approve/respond to a reservation (PROPRIETAIRE/ADMIN only)
      const resFarmerRespond = await request(app)
        .put(`/api/v1/reservations/${reservationA._id}/respond`)
        .set('X-Forwarded-For', nextTestIp(80))
        .set('Authorization', `Bearer ${farmerA.token}`)
        .send({ action: 'approve' });
      expect(resFarmerRespond.statusCode).toBe(403);

      // AGRICULTEUR cannot delete a reservation (ADMIN only)
      const resFarmerDelete = await request(app)
        .delete(`/api/v1/reservations/${reservationA._id}`)
        .set('X-Forwarded-For', nextTestIp(80))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(resFarmerDelete.statusCode).toBe(403);
    });

    it('BOLA/IDOR: blocks cross-farmer read, update, and dispute on another farmer reservation (403)', async () => {
      const readRes = await request(app)
        .get(`/api/v1/reservations/${reservationA._id}`)
        .set('X-Forwarded-For', nextTestIp(80))
        .set('Authorization', `Bearer ${farmerB.token}`);
      expect(readRes.statusCode).toBe(403);

      const updateRes = await request(app)
        .put(`/api/v1/reservations/${reservationA._id}`)
        .set('X-Forwarded-For', nextTestIp(80))
        .set('Authorization', `Bearer ${farmerB.token}`)
        .send({ status: 'ANNULÉ' });
      expect(updateRes.statusCode).toBe(403);

      const disputeRes = await request(app)
        .put(`/api/v1/reservations/${confirmedReservationA._id}/dispute`)
        .set('X-Forwarded-For', nextTestIp(80))
        .set('Authorization', `Bearer ${farmerB.token}`)
        .send({ reason: 'Unauthorized dispute attempt' });
      expect(disputeRes.statusCode).toBe(403);
    });

    it('BOLA/IDOR: blocks cross-owner respond and storageId filter bypass on another owner storage (403)', async () => {
      const respondRes = await request(app)
        .put(`/api/v1/reservations/${reservationA._id}/respond`)
        .set('X-Forwarded-For', nextTestIp(80))
        .set('Authorization', `Bearer ${ownerB.token}`)
        .send({ action: 'approve' });
      expect(respondRes.statusCode).toBe(403);

      const ownerFilterBypass = await request(app)
        .get(`/api/v1/reservations/owner?storageId=${storageA._id}`)
        .set('X-Forwarded-For', nextTestIp(80))
        .set('Authorization', `Bearer ${ownerB.token}`);
      expect(ownerFilterBypass.statusCode).toBe(403);
    });
  });

  // ── 2. FACTURES (BILLINGS) ────────────────────────────────────────────────
  describe('Billings — RBAC & BOLA/IDOR', () => {
    it('RBAC: rejects non-admin access to admin billing endpoints with 403', async () => {
      const listAll = await request(app)
        .get('/api/v1/billings')
        .set('X-Forwarded-For', nextTestIp(81))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(listAll.statusCode).toBe(403);

      const updateStatus = await request(app)
        .put(`/api/v1/billings/${billingA._id}/status`)
        .set('X-Forwarded-For', nextTestIp(81))
        .set('Authorization', `Bearer ${ownerA.token}`)
        .send({ status: 'PAID' });
      expect(updateStatus.statusCode).toBe(403);

      const transporterMy = await request(app)
        .get('/api/v1/billings/my')
        .set('X-Forwarded-For', nextTestIp(81))
        .set('Authorization', `Bearer ${transporterA.token}`);
      expect(transporterMy.statusCode).toBe(403);
    });

    it('BOLA/IDOR: blocks cross-farmer and cross-owner access to another user billing (403)', async () => {
      const byId = await request(app)
        .get(`/api/v1/billings/${billingA._id}`)
        .set('X-Forwarded-For', nextTestIp(81))
        .set('Authorization', `Bearer ${farmerB.token}`);
      expect(byId.statusCode).toBe(403);

      const byReservation = await request(app)
        .get(`/api/v1/billings/by-reservation/${confirmedReservationA._id}`)
        .set('X-Forwarded-For', nextTestIp(81))
        .set('Authorization', `Bearer ${farmerB.token}`);
      expect(byReservation.statusCode).toBe(403);

      const byStorageOwnerB = await request(app)
        .get(`/api/v1/billings/storage/${storageA._id}`)
        .set('X-Forwarded-For', nextTestIp(81))
        .set('Authorization', `Bearer ${ownerB.token}`);
      expect(byStorageOwnerB.statusCode).toBe(403);
    });
  });

  // ── 3. PORTEFEUILLES (WALLETS) ────────────────────────────────────────────
  describe('Wallets — RBAC & BOLA/IDOR', () => {
    it('RBAC: rejects non-admin access to wallet admin endpoints and farmer payout-frequency with 403', async () => {
      const adminList = await request(app)
        .get('/api/v1/wallet/admin')
        .set('X-Forwarded-For', nextTestIp(82))
        .set('Authorization', `Bearer ${ownerA.token}`);
      expect(adminList.statusCode).toBe(403);

      const adminSummary = await request(app)
        .get('/api/v1/wallet/admin/summary')
        .set('X-Forwarded-For', nextTestIp(82))
        .set('Authorization', `Bearer ${ownerA.token}`);
      expect(adminSummary.statusCode).toBe(403);

      const adminPayout = await request(app)
        .post('/api/v1/wallet/admin/payout')
        .set('X-Forwarded-For', nextTestIp(82))
        .set('Authorization', `Bearer ${ownerB.token}`)
        .send({ userId: ownerA.user._id, amount: 10000 });
      expect(adminPayout.statusCode).toBe(403);

      const farmerFreq = await request(app)
        .put('/api/v1/wallet/payout-frequency')
        .set('X-Forwarded-For', nextTestIp(82))
        .set('Authorization', `Bearer ${farmerA.token}`)
        .send({ payoutFrequencyDays: 7 });
      expect(farmerFreq.statusCode).toBe(403);
    });

    it('BOLA/IDOR: strictly isolates wallet balance and transactions between two owners', async () => {
      const walletRes = await request(app)
        .get(`/api/v1/wallet/me?userId=${ownerA.user._id}`)
        .set('X-Forwarded-For', nextTestIp(82))
        .set('Authorization', `Bearer ${ownerB.token}`);
      expect(walletRes.statusCode).toBe(200);
      expect(walletRes.body.data.balance).toBe(0);
      expect(walletRes.body.data.user._id.toString()).toBe(ownerB.user._id.toString());

      const txRes = await request(app)
        .get(`/api/v1/wallet/transactions?userId=${ownerA.user._id}`)
        .set('X-Forwarded-For', nextTestIp(82))
        .set('Authorization', `Bearer ${ownerB.token}`);
      expect(txRes.statusCode).toBe(200);
      expect(txRes.body.data).toHaveLength(0);
    });
  });

  // ── 4. ESPACES (STORAGES) ─────────────────────────────────────────────────
  describe('Storages — RBAC & BOLA/IDOR', () => {
    it('RBAC: rejects out-of-role storage creation and capacity adjustment with 403', async () => {
      const farmerCreate = await request(app)
        .post('/api/v1/storages')
        .set('X-Forwarded-For', nextTestIp(83))
        .set('Authorization', `Bearer ${farmerA.token}`)
        .send({
          name: 'Unauthorized Hangar',
          storageType: 'HANGAR',
          capacity: 200,
          costPerKgPerDay: 10,
        });
      expect(farmerCreate.statusCode).toBe(403);

      const ownerAdjustCap = await request(app)
        .put(`/api/v1/storages/${storageA._id}/adjust-capacity`)
        .set('X-Forwarded-For', nextTestIp(83))
        .set('Authorization', `Bearer ${ownerA.token}`)
        .send({ reservedCapacity: 50 });
      expect(ownerAdjustCap.statusCode).toBe(403);
    });

    it('BOLA/IDOR: blocks Owner B from updating, deleting, or deleting photos of Owner A storage (403)', async () => {
      const updateRes = await request(app)
        .put(`/api/v1/storages/${storageA._id}`)
        .set('X-Forwarded-For', nextTestIp(83))
        .set('Authorization', `Bearer ${ownerB.token}`)
        .send({ name: 'Hijacked Silo' });
      expect(updateRes.statusCode).toBe(403);

      const deleteRes = await request(app)
        .delete(`/api/v1/storages/${storageA._id}`)
        .set('X-Forwarded-For', nextTestIp(83))
        .set('Authorization', `Bearer ${ownerB.token}`);
      expect(deleteRes.statusCode).toBe(403);

      const deletePhotoRes = await request(app)
        .delete(`/api/v1/storages/${storageA._id}/photos`)
        .set('X-Forwarded-For', nextTestIp(83))
        .set('Authorization', `Bearer ${ownerB.token}`)
        .send({ publicId: 'storages/photo-a' });
      expect(deletePhotoRes.statusCode).toBe(403);
    });
  });

  // ── 5. MISSIONS ───────────────────────────────────────────────────────────
  describe('Missions — RBAC & BOLA/IDOR', () => {
    it('RBAC: rejects out-of-role mission actions with 403', async () => {
      const farmerMine = await request(app)
        .get('/api/v1/missions/mine')
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(farmerMine.statusCode).toBe(403);

      const farmerAccept = await request(app)
        .put(`/api/v1/missions/${missionA._id}/accept`)
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(farmerAccept.statusCode).toBe(403);

      const transporterCancel = await request(app)
        .put(`/api/v1/missions/${missionA._id}/cancel`)
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${transporterA.token}`)
        .send({ reason: 'Not allowed' });
      expect(transporterCancel.statusCode).toBe(403);
    });

    it('BOLA/IDOR: blocks Transporter B from reading, accepting, rejecting, or delivering Transporter A mission (404)', async () => {
      const readRes = await request(app)
        .get(`/api/v1/missions/${missionA._id}`)
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${transporterB.token}`);
      expect([403, 404]).toContain(readRes.statusCode);

      const acceptRes = await request(app)
        .put(`/api/v1/missions/${missionA._id}/accept`)
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${transporterB.token}`);
      expect([403, 404]).toContain(acceptRes.statusCode);

      const rejectRes = await request(app)
        .put(`/api/v1/missions/${missionA._id}/reject`)
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${transporterB.token}`)
        .send({ note: 'Cross-transporter reject' });
      expect([403, 404]).toContain(rejectRes.statusCode);

      const deliverRes = await request(app)
        .put(`/api/v1/missions/${missionA._id}/deliver`)
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${transporterB.token}`);
      expect([403, 404]).toContain(deliverRes.statusCode);
    });

    it('BOLA/IDOR: blocks Farmer B from reading, creating, or cancelling a mission on Farmer A reservation (404)', async () => {
      const readRes = await request(app)
        .get(`/api/v1/missions/${missionA._id}`)
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${farmerB.token}`);
      expect([403, 404]).toContain(readRes.statusCode);

      const createRes = await request(app)
        .post(`/api/v1/missions/reservation/${confirmedReservationA._id}`)
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${farmerB.token}`)
        .send({ transporterId: transporterB.user._id, proposedFee: 12000 });
      expect([403, 404]).toContain(createRes.statusCode);

      const cancelRes = await request(app)
        .put(`/api/v1/missions/${missionA._id}/cancel`)
        .set('X-Forwarded-For', nextTestIp(84))
        .set('Authorization', `Bearer ${farmerB.token}`)
        .send({ reason: 'Cross-farmer cancel' });
      expect([403, 404]).toContain(cancelRes.statusCode);
    });
  });

  // ── 6. PROFILS (USERS & PROFILES) ─────────────────────────────────────────
  describe('Profiles & Users — RBAC, BOLA/IDOR & Privilege Escalation', () => {
    it('RBAC: blocks non-staff from /api/v1/users and non-admin (including AGENT) from /api/v1/auth/admin/*', async () => {
      const farmerListUsers = await request(app)
        .get('/api/v1/users')
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(farmerListUsers.statusCode).toBe(403);

      const agentAdminUsers = await request(app)
        .get('/api/v1/auth/admin/users')
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${agent.token}`);
      expect(agentAdminUsers.statusCode).toBe(403);

      const agentCreateAgent = await request(app)
        .post('/api/v1/auth/admin/agents')
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${agent.token}`)
        .send({
          name: 'Rogue Agent',
          email: 'rogue@agent.sn',
          phone: '+221779001122',
          assignedRegion: 'Thiès',
        });
      expect(agentCreateAgent.statusCode).toBe(403);
    });

    it('BOLA/IDOR: blocks Farmer A from reading, updating, or deleting Farmer B profile (403)', async () => {
      const readUserB = await request(app)
        .get(`/api/v1/users/${farmerB.user._id}`)
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(readUserB.statusCode).toBe(403);

      const updateUserB = await request(app)
        .put(`/api/v1/users/${farmerB.user._id}`)
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${farmerA.token}`)
        .send({ name: 'Hacked Name' });
      expect(updateUserB.statusCode).toBe(403);

      const deleteUserB = await request(app)
        .delete(`/api/v1/users/${farmerB.user._id}`)
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(deleteUserB.statusCode).toBe(403);

      const adminUserB = await request(app)
        .get(`/api/v1/auth/admin/user/${farmerB.user._id}`)
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(adminUserB.statusCode).toBe(403);
    });

    it('prevents self-elevation to ADMIN or AGENT via PUT /api/v1/auth/me/update', async () => {
      const res = await request(app)
        .put('/api/v1/auth/me/update')
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${farmerA.token}`)
        .send({ roles: ['AGRICULTEUR', 'ADMIN', 'AGENT'] });

      expect(res.statusCode).toBe(200);
      const refreshed = await User.findById(farmerA.user._id);
      expect(refreshed.roles).not.toContain('ADMIN');
      expect(refreshed.roles).not.toContain('AGENT');
      expect(refreshed.roles).toContain('AGRICULTEUR');
    });

    it('sanity check: allows legitimate owner/admin access on their own/permitted resources (200)', async () => {
      const ownerReadRes = await request(app)
        .get(`/api/v1/reservations/${reservationA._id}`)
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${farmerA.token}`);
      expect(ownerReadRes.statusCode).toBe(200);

      const adminAllUsers = await request(app)
        .get('/api/v1/auth/admin/users')
        .set('X-Forwarded-For', nextTestIp(85))
        .set('Authorization', `Bearer ${admin.token}`);
      expect(adminAllUsers.statusCode).toBe(200);
    });
  });
});
