const express = require('express');
const router = express.Router();
const missionController = require('../controllers/mission.controller');
const { isAuthenticatedUser, authorizeRoles } = require('../middlewares/auth');
const idempotency = require('../middlewares/idempotency');

// Transport missions (farm → storage and cold rooms → processor).
router.get('/mine', isAuthenticatedUser, authorizeRoles('TRANSPORTEUR'), missionController.getMyMissions);
router.post('/reservation/:reservationId', isAuthenticatedUser, authorizeRoles('AGRICULTEUR', 'ADMIN'), idempotency, missionController.createReservationMission);
router.get('/:id', isAuthenticatedUser, missionController.getMission);
router.put('/:id/accept', isAuthenticatedUser, authorizeRoles('TRANSPORTEUR'), idempotency, missionController.acceptMission);
router.put('/:id/reject', isAuthenticatedUser, authorizeRoles('TRANSPORTEUR'), idempotency, missionController.rejectMission);
router.put('/:id/cancel', isAuthenticatedUser, authorizeRoles('AGRICULTEUR', 'AGENT', 'ADMIN'), idempotency, missionController.cancelMission);
router.put('/:id/deliver', isAuthenticatedUser, authorizeRoles('TRANSPORTEUR'), idempotency, missionController.deliverMission);
router.put('/:id/stops/:stopId/complete', isAuthenticatedUser, authorizeRoles('TRANSPORTEUR'), idempotency, missionController.completeMissionStop);

module.exports = router;
