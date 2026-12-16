const express = require('express');
const router = express.Router();
const reservationController = require('../controllers/reservation.controller');
const { isAuthenticatedUser, authorizeRoles } = require('../middlewares/auth');
const validate = require('../middlewares/validate');
const idempotency = require('../middlewares/idempotency');
const { createReservationRules } = require('../validators/reservation.validators');

// B12 — safe retries for the offline write queue (Phase 3 §6.3) and
// double-tap protection: opt-in via the Idempotency-Key header, a no-op for
// any client that doesn't send it.
router.post(
  '/',
  isAuthenticatedUser,
  authorizeRoles('AGRICULTEUR', 'AGENT', 'ADMIN'),
  createReservationRules,
  validate,
  idempotency,
  reservationController.createReservation
);

// B11: price quote before submit — must come before /:id
router.post('/quote', isAuthenticatedUser, reservationController.getQuote);

// BE-015: owner dashboard — must come before /:id
router.get('/owner', isAuthenticatedUser, authorizeRoles('PROPRIETAIRE', 'TRANSFORMATEUR', 'ADMIN'), reservationController.getOwnerReservations);
router.get('/my', isAuthenticatedUser, authorizeRoles('AGRICULTEUR'), reservationController.getMyReservations);
router.get('/', isAuthenticatedUser, authorizeRoles('ADMIN', 'AGENT'), reservationController.getAllReservations);
router.get('/search', isAuthenticatedUser, reservationController.searchReservations);
router.get('/:id', isAuthenticatedUser, reservationController.getReservationById);
router.put('/:id', isAuthenticatedUser, reservationController.updateReservation);
// BE-014: owner approve/reject
router.put('/:id/respond', isAuthenticatedUser, authorizeRoles('PROPRIETAIRE', 'TRANSFORMATEUR', 'ADMIN'), idempotency, reservationController.respondToReservation);
// Transport: see routes/mission.routes.js (/api/v1/missions).
// S8: admin adjust + dispute management
router.put('/:id/adjust', isAuthenticatedUser, authorizeRoles('ADMIN'), reservationController.adjustReservation);
router.put('/:id/dispute', isAuthenticatedUser, reservationController.openDispute);
router.put('/:id/resolve', isAuthenticatedUser, authorizeRoles('ADMIN'), reservationController.resolveDispute);
router.delete('/:id', isAuthenticatedUser, authorizeRoles('ADMIN'), reservationController.deleteReservation);

module.exports = router;
