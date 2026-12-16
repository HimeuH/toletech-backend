const express = require('express');
const router = express.Router();
const supplyController = require('../controllers/supply.controller');
const { isAuthenticatedUser, authorizeRoles } = require('../middlewares/auth');
const idempotency = require('../middlewares/idempotency');

const staff = authorizeRoles('AGENT', 'ADMIN');

// Processor
router.post('/', isAuthenticatedUser, authorizeRoles('TRANSFORMATEUR'), idempotency, supplyController.createSupplyRequest);
router.get('/mine', isAuthenticatedUser, authorizeRoles('TRANSFORMATEUR'), supplyController.getMySupplyRequests);

// Agent / admin — fixed paths before /:id
router.get('/', isAuthenticatedUser, staff, supplyController.getSupplyQueue);
router.get('/lots', isAuthenticatedUser, staff, supplyController.searchLots);
router.get('/producers', isAuthenticatedUser, staff, supplyController.searchProducers);

router.get('/:id', isAuthenticatedUser, supplyController.getSupplyRequest);
router.put('/:id/assign', isAuthenticatedUser, staff, supplyController.assignSupplyRequest);
router.post('/:id/allocations', isAuthenticatedUser, staff, idempotency, supplyController.addAllocation);
router.patch('/:id/allocations/:allocationId', isAuthenticatedUser, staff, supplyController.updateAllocation);
router.put('/:id/allocations/:allocationId/allocate', isAuthenticatedUser, staff, idempotency, supplyController.allocate);
router.put('/:id/allocations/:allocationId/release', isAuthenticatedUser, staff, idempotency, supplyController.releaseAllocation);
router.put('/:id/confirm', isAuthenticatedUser, staff, idempotency, supplyController.confirmSupply);
router.post('/:id/missions', isAuthenticatedUser, staff, idempotency, supplyController.createSupplyMission);
router.put('/:id/reception', isAuthenticatedUser, staff, idempotency, supplyController.recordReception);
router.put('/:id/cancel', isAuthenticatedUser, authorizeRoles('TRANSFORMATEUR', 'AGENT', 'ADMIN'), idempotency, supplyController.cancelSupplyRequest);

module.exports = router;
