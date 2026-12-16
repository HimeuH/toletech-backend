const Reservation = require('../models/Reservation');
const Storage = require('../models/Storage');
const Billing = require('../models/Billing');
const User = require('../models/User');
const catchAsyncErrors = require('../middlewares/catchAsyncErrors');
const ErrorHandler = require('../utils/errorHandler');
const paginate = require('../utils/paginate');
const notify = require('../utils/notify');
const { toStorageUnit, toKg } = require('../utils/units');

// TT-15 — a lot already allocated to or taken by a processor cannot shrink
// below what is used. Returns an error message or null.
const lotQuantityError = (reservation, quantity, quantityUnit) => {
  if (quantity === undefined && quantityUnit === undefined) return null;
  const used = (reservation.allocatedQty || 0) + (reservation.withdrawnQty || 0);
  if (!used) return null;
  const kg = toKg(quantity ?? reservation.quantity, quantityUnit ?? reservation.quantityUnit);
  return kg === null || kg < used ? `Ce lot a déjà ${used} kg affectés ou sortis pour un transformateur` : null;
};
const { computeStorageAmount } = require('../utils/pricing');
const { computeCommission } = require('../utils/payment');
const { computeEstimate } = require('../utils/senegalCities');
const { statusCounts } = require('../utils/statusCounts');
const { checkCapacityForConfirm, applyConfirmationEffects } = require('../utils/reservationLifecycle');
const missions = require('../utils/missions');

// Latest transport mission of a reservation, for lists and detail pages.
const MISSION_POPULATE = {
  path: 'mission',
  select: 'reference status proposedFee fee transporter expiresAt requestedAt acceptedAt deliveredAt rejectionNote stops',
  populate: { path: 'transporter', select: 'name phone' },
};

// Helper: attach billing totalAmount to a list of reservation documents
const attachBillings = async (reservations) => {
  const ids = reservations.map(r => r._id);
  const billings = await Billing.find({ reservation: { $in: ids } }).select('reservation totalAmount storageAmount transportAmount status');
  const map = new Map(billings.map(b => [b.reservation.toString(), b]));
  return reservations.map(r => {
    const b = map.get(r._id.toString());
    const plain = r.toObject ? r.toObject() : r;
    return b ? { ...plain, billing: { totalAmount: b.totalAmount, storageAmount: b.storageAmount, transportAmount: b.transportAmount, status: b.status } } : plain;
  });
};

exports.createReservation = catchAsyncErrors(async (req, res, next) => {
  // BE-024: agent proxy — reserve on behalf of a farmer
  let userId = req.user.id;
  if (req.user.roles.includes('AGENT') && req.body.onBehalfOf) {
    const farmer = await User.findById(req.body.onBehalfOf);
    if (!farmer || !farmer.roles.includes('AGRICULTEUR')) {
      return next(new ErrorHandler('Invalid farmer specified for onBehalfOf', 400));
    }
    userId = req.body.onBehalfOf;
  }

  if (!req.body.product?.trim()) {
    return next(new ErrorHandler('Le produit à stocker est requis', 400));
  }

  if (!req.body.quantity || req.body.quantity <= 0) {
    return next(new ErrorHandler('La quantité à stocker est requise', 400));
  }

  // S2-BE-03: validate available capacity before creating
  if (req.body.quantity && req.body.storage) {
    const storage = await Storage.findById(req.body.storage).select('capacity reservedCapacity capacityUnit');
    if (storage) {
      const available = Math.max(0, (storage.capacity || 0) - (storage.reservedCapacity || 0));
      const converted = toStorageUnit(req.body.quantity, req.body.quantityUnit, storage.capacityUnit);
      if (converted !== null && converted > available) {
        return next(new ErrorHandler(
          `Capacité insuffisante. Disponible : ${available} ${storage.capacityUnit}, demandé : ${converted} ${storage.capacityUnit}`,
          400
        ));
      }
    }
  }

  // Whitelist client fields — status, mission, lot balances etc. are
  // server-managed and must never be set from the request body.
  const { storage: storageId, reservedFrom, reservedTo, product, notes, quantity, quantityUnit } = req.body;
  const data = { storage: storageId, reservedFrom, reservedTo, product, notes, quantity, quantityUnit };

  // Transporter picked in the booking wizard: a DRAFT mission is created
  // with the reservation and sent to the transporter once the reservation is
  // CONFIRMÉ (applyConfirmationEffects in utils/reservationLifecycle.js),
  // with the wizard's estimate as the proposed fee.
  let wizardTransport = null;
  if (req.body.needsTransport && req.body.transporter) {
    const transporter = await User.exists({ _id: req.body.transporter, roles: 'TRANSPORTEUR' });
    if (!transporter) return next(new ErrorHandler('Transporteur introuvable', 400));
    const fee = Math.round(Number(req.body.transportFee));
    if (fee > 0) {
      wizardTransport = {
        transporterId: req.body.transporter,
        proposedFee: fee,
        pickupLocation: req.body.pickupLocation,
      };
    }
  }

  const reservation = await Reservation.create({
    ...data,
    user: userId,
    createdBy: req.user.id,
    statusHistory: [{ status: 'EN_ATTENTE', changedBy: req.user.id }]
  });

  if (wizardTransport) {
    await missions.createReservationMission(reservation, wizardTransport, req.user.id);
  }

  // BE-020: notify storage owner of new request
  const storage = await Storage.findById(reservation.storage).select('owner name');
  if (storage && storage.owner) {
    await notify(
      storage.owner,
      'RESERVATION_REQUESTED',
      'Nouvelle demande de réservation',
      `${req.user.name} a demandé une réservation pour ${storage.name || 'votre entrepôt'}`,
      { reservationId: reservation._id, storageId: storage._id }
    ).catch(err => console.error('Notification error:', err.message));
  }

  res.status(201).json({ success: true, data: reservation });
});

// POST /api/v1/reservations/quote — B11 (redesign plan §7/§5.1 step 6):
// price breakdown before submit, using the exact same computeStorageAmount
// formula createReservation → generateBilling ends up charging, so the
// number shown before "Envoyer la demande" always matches the eventual
// invoice. Farmers never see a fee line (commission comes out of the
// owner/transporter payout, not the farmer's total) — `provider` is included
// for the front to show on the owner/agent side, not on the farmer wizard.
exports.getQuote = catchAsyncErrors(async (req, res, next) => {
  const { storageId, quantity, quantityUnit, from, to, transporterId, fromCity, toCity } = req.body;

  if (!storageId || !quantity || !from || !to) {
    return next(new ErrorHandler('storageId, quantity, from et to sont requis', 400, 'VALIDATION_ERROR'));
  }

  const storage = await Storage.findById(storageId).select(
    'name owner capacity reservedCapacity capacityUnit costPerKgPerDay'
  );
  if (!storage) return next(new ErrorHandler('Entrepôt introuvable', 404, 'NOT_FOUND'));

  const days = Math.max(1, Math.ceil((new Date(to) - new Date(from)) / (1000 * 60 * 60 * 24)));
  const storageAmount = computeStorageAmount({
    quantity,
    quantityUnit,
    capacityUnit: storage.capacityUnit,
    costPerKgPerDay: storage.costPerKgPerDay,
    days,
  });

  const available = Math.max(0, (storage.capacity || 0) - (storage.reservedCapacity || 0));
  const convertedQty = toStorageUnit(quantity, quantityUnit, storage.capacityUnit);
  const fits = convertedQty !== null ? convertedQty <= available : null;
  const reservedAfter = (storage.reservedCapacity || 0) + (convertedQty || 0);
  const capacityAfter = {
    reservedCapacity: reservedAfter,
    availableCapacity: Math.max(0, (storage.capacity || 0) - reservedAfter),
    percent: storage.capacity ? Math.round((reservedAfter / storage.capacity) * 100) : null,
  };

  let transport = null;
  if (transporterId) {
    const transporter = await User.findOne({ _id: transporterId, roles: 'TRANSPORTEUR' }).select(
      'name transportPricing'
    );
    if (transporter) {
      const estimate = computeEstimate(transporter.transportPricing, fromCity, toCity);
      transport = {
        transporterId,
        transporterName: transporter.name,
        estimatedFee: estimate.price,
        estimateType: estimate.type,
      };
    }
  }

  const total = storageAmount + (transport?.estimatedFee || 0);

  const { commissionAmount } = await computeCommission(storageAmount, 'STORAGE', {
    partnerId: storage.owner,
    storageId: storage._id,
  });

  res.status(200).json({
    success: true,
    data: {
      storage: { id: storage._id, name: storage.name, costPerKgPerDay: storage.costPerKgPerDay, days },
      transport,
      total,
      fits,
      capacityAfter,
      // Provider-side preview only — never render this total/fee split for the farmer.
      provider: { gross: storageAmount, commission: commissionAmount, net: storageAmount - commissionAmount },
    },
  });
});

// Get all reservations (admin) — S8-BE-03: filtres avancés
exports.getAllReservations = catchAsyncErrors(async (req, res, next) => {
  const { page, limit, status, userId, storageId, disputeStatus, dateFrom, dateTo } = req.query;
  const query = {};

  if (status) query.status = status;
  if (userId) query.user = userId;
  if (storageId) query.storage = storageId;
  if (disputeStatus) query['dispute.status'] = disputeStatus;
  if (dateFrom || dateTo) {
    query.reservedFrom = {};
    if (dateFrom) query.reservedFrom.$gte = new Date(dateFrom);
    if (dateTo) query.reservedFrom.$lte = new Date(dateTo);
  }

  const result = await paginate(
    Reservation, query, page, limit,
    [{ path: 'user', select: 'name email phone' }, { path: 'storage', select: 'name location costPerKgPerDay' }, MISSION_POPULATE]
  );
  result.data = await attachBillings(result.data);
  res.status(200).json({ success: true, ...result });
});

// Get reservations for current user
exports.getMyReservations = catchAsyncErrors(async (req, res, next) => {
  const { page, limit, status } = req.query;
  const baseQuery = { user: req.user.id };
  const query = status ? { ...baseQuery, status } : baseQuery;

  const [result, counts] = await Promise.all([
    paginate(
      Reservation, query, page, limit,
      [
        { path: 'user', select: 'name email phone' },
        { path: 'storage', select: 'name location address costPerKgPerDay' },
        MISSION_POPULATE
      ]
    ),
    statusCounts(Reservation, baseQuery),
  ]);
  result.data = await attachBillings(result.data);
  res.status(200).json({ success: true, ...result, counts });
});

// BE-015: Owner reservation dashboard
exports.getOwnerReservations = catchAsyncErrors(async (req, res, next) => {
  const storageIds = await Storage.find({ owner: req.user.id }).select('_id');
  const baseQuery = { storage: { $in: storageIds.map(s => s._id) } };
  if (req.query.storageId) baseQuery.storage = req.query.storageId;

  const query = req.query.status ? { ...baseQuery, status: req.query.status } : baseQuery;

  const { page, limit } = req.query;
  const [result, counts] = await Promise.all([
    paginate(
      Reservation, query, page, limit,
      [{ path: 'user', select: 'name email phone' }, { path: 'storage', select: 'name location address costPerKgPerDay' }, MISSION_POPULATE]
    ),
    statusCounts(Reservation, baseQuery),
  ]);
  result.data = await attachBillings(result.data);
  res.status(200).json({ success: true, ...result, counts });
});

exports.updateReservation = catchAsyncErrors(async (req, res, next) => {
  const { id } = req.params;
  const updates = req.body;

  const reservation = await Reservation.findById(id);
  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));

  if (!req.user.roles.includes('ADMIN') && reservation.user?.toString() !== req.user.id) {
    return next(new ErrorHandler('Forbidden', 403));
  }

  // Status transition rules (BE-013)
  if (updates.status && updates.status !== reservation.status) {
    if (!req.user.roles.includes('ADMIN')) {
      // Non-admin users (farmers) can only cancel pending reservations
      if (updates.status !== 'ANNULÉ') {
        return next(new ErrorHandler('Only admin can change to this status', 403));
      }
      if (reservation.status !== 'EN_ATTENTE') {
        return next(new ErrorHandler('Cannot cancel a reservation in this state', 400));
      }
    } else {
      // Admin: enforce valid transitions (CONFIRMÉ → ANNULÉ allowed to free capacity)
      const validTransitions = {
        EN_ATTENTE: ['CONFIRMÉ', 'REJETÉ', 'ANNULÉ'],
        APPROUVÉ: ['CONFIRMÉ', 'ANNULÉ'], // legacy status — see utils/reservationLifecycle.js
        CONFIRMÉ: ['ANNULÉ'],
        REJETÉ: [],
        ANNULÉ: []
      };
      if (!validTransitions[reservation.status]?.includes(updates.status)) {
        return next(new ErrorHandler(`Cannot transition from ${reservation.status} to ${updates.status}`, 400));
      }
    }
  }

  if (updates.reservedFrom && updates.reservedTo) {
    const from = new Date(updates.reservedFrom);
    const to = new Date(updates.reservedTo);

    if (from >= to) return next(new ErrorHandler('reservedFrom must be before reservedTo', 400));
    if (from < new Date()) return next(new ErrorHandler('Reservation cannot start in the past', 400));
  }

  if (updates.reservedFrom || updates.reservedTo) {
    const newFrom = new Date(updates.reservedFrom || reservation.reservedFrom);
    const newTo = new Date(updates.reservedTo || reservation.reservedTo);

    const overlapping = await Reservation.findOne({
      _id: { $ne: reservation._id },
      storage: reservation.storage,
      status: { $in: ['CONFIRMÉ', 'APPROUVÉ'] },
      reservedFrom: { $lt: newTo },
      reservedTo: { $gt: newFrom }
    });

    if (overlapping) return next(new ErrorHandler('Storage already reserved in this period', 400));
  }

  if (updates.status === 'CONFIRMÉ' && reservation.status !== 'CONFIRMÉ') {
    const capacityError = await checkCapacityForConfirm(reservation);
    if (capacityError) return next(new ErrorHandler(capacityError, 400));
  }

  const lotError = lotQuantityError(reservation, updates.quantity, updates.quantityUnit);
  if (lotError) return next(new ErrorHandler(lotError, 400, 'LOT_IN_USE'));

  // Apply editable fields
  const editableFields = ['reservedFrom', 'reservedTo', 'notes', 'quantity', 'quantityUnit', 'product'];
  editableFields.forEach(field => {
    if (updates[field] !== undefined) reservation[field] = updates[field];
  });

  // Capture previous status before overwriting (needed for capacity logic below)
  const previousStatus = reservation.status;

  // Status change + statusHistory (BE-016)
  if (updates.status && updates.status !== reservation.status) {
    reservation.status = updates.status;
    if (updates.ownerMessage !== undefined) reservation.ownerMessage = updates.ownerMessage;
    reservation.statusHistory.push({
      status: updates.status,
      changedBy: req.user.id,
      message: updates.message || ''
    });
  }

  await reservation.save();

  // S2-BE-02: atomic capacity updates on status transition
  if (updates.status && updates.status !== previousStatus && reservation.quantity) {
    const storage = await Storage.findById(reservation.storage).select('capacityUnit');
    const converted = storage
      ? (toStorageUnit(reservation.quantity, reservation.quantityUnit, storage.capacityUnit) ?? reservation.quantity)
      : reservation.quantity;

    // Capacity lock on CONFIRMÉ is done by applyConfirmationEffects below.
    if (updates.status === 'ANNULÉ' && previousStatus === 'CONFIRMÉ') {
      // Free capacity when a confirmed reservation is cancelled (admin only path)
      await Storage.findByIdAndUpdate(reservation.storage, [
        { $set: { reservedCapacity: { $max: [0, { $subtract: ['$reservedCapacity', converted] }] } } }
      ]);
    }
  }

  if (['ANNULÉ', 'REJETÉ'].includes(updates.status) && updates.status !== previousStatus) {
    await missions.cancelPendingReservationMission(reservation, req.user.id, `Réservation ${updates.status === 'ANNULÉ' ? 'annulée' : 'refusée'}`);
  }

  // BE-020: notify owner when farmer cancels
  if (updates.status === 'ANNULÉ') {
    const storage = await Storage.findById(reservation.storage).select('owner name');
    if (storage && storage.owner) {
      await notify(
        storage.owner,
        'RESERVATION_CANCELLED',
        'Réservation annulée',
        `Une réservation pour ${storage.name || 'votre entrepôt'} a été annulée`,
        { reservationId: reservation._id, storageId: storage._id }
      ).catch(err => console.error('Notification error:', err.message));
    }
  }

  // BE-017: capacity lock + auto-billing + pre-selected transport request
  if (updates.status === 'CONFIRMÉ' && previousStatus !== 'CONFIRMÉ') {
    await applyConfirmationEffects(reservation);
  }

  res.status(200).json({ success: true, message: 'Reservation updated successfully', data: reservation });
});

// BE-014: Owner approve/reject endpoint
exports.respondToReservation = catchAsyncErrors(async (req, res, next) => {
  const { action, message, reasonCode } = req.body;

  if (!['approve', 'reject'].includes(action)) {
    return next(new ErrorHandler('Action must be "approve" or "reject"', 400));
  }

  const reservation = await Reservation.findById(req.params.id).populate('storage');
  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));

  if (reservation.status !== 'EN_ATTENTE') {
    return next(new ErrorHandler('Only pending reservations can be responded to', 400));
  }

  // Verify caller owns the storage (or is ADMIN)
  if (!req.user.roles.includes('ADMIN') && reservation.storage?.owner?.toString() !== req.user.id) {
    return next(new ErrorHandler('Forbidden', 403));
  }

  // Owner approval confirms directly (no separate admin confirmation step).
  if (action === 'approve') {
    const capacityError = await checkCapacityForConfirm(reservation);
    if (capacityError) return next(new ErrorHandler(capacityError, 400));
  }

  reservation.status = action === 'approve' ? 'CONFIRMÉ' : 'REJETÉ';
  reservation.ownerMessage = message || '';
  if (action === 'reject') reservation.rejectionReasonCode = reasonCode || null;
  reservation.statusHistory.push({
    status: reservation.status,
    changedBy: req.user.id,
    message: message || ''
  });

  await reservation.save();

  if (reservation.status === 'CONFIRMÉ') await applyConfirmationEffects(reservation);
  else await missions.cancelPendingReservationMission(reservation, req.user.id, 'Réservation refusée');

  // BE-020: notify farmer of confirmation/rejection (with SMS for critical events — BE-021)
  const confirmed = reservation.status === 'CONFIRMÉ';
  const notifType = confirmed ? 'RESERVATION_CONFIRMED' : 'RESERVATION_REJECTED';
  const notifTitle = confirmed ? 'Réservation confirmée' : 'Réservation rejetée';
  const notifMessage = message || (confirmed
    ? `Votre réservation pour ${reservation.storage?.name || 'l\'entrepôt'} est confirmée`
    : 'Votre réservation a été rejetée');
  await notify(
    reservation.user,
    notifType,
    notifTitle,
    notifMessage,
    { reservationId: reservation._id },
    { sms: true }
  ).catch(err => console.error('Notification error:', err.message));

  res.status(200).json({ success: true, message: `Reservation ${reservation.status}`, data: reservation });
});

// Get reservation by ID
exports.getReservationById = catchAsyncErrors(async (req, res, next) => {
  const reservation = await Reservation.findById(req.params.id)
    .populate('user', 'name email phone')
    .populate({ path: 'storage', populate: { path: 'owner', select: 'name email' } })
    .populate(MISSION_POPULATE);

  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));

  const isOwner = reservation.user?._id?.toString() === req.user.id;
  const isStorageOwner = reservation.storage?.owner?._id?.toString() === req.user.id;
  // The transporter of the current mission may read the reservation.
  const isTransporter = reservation.mission?.transporter?._id?.toString() === req.user.id;

  const isPrivileged = req.user.roles.includes('ADMIN') || req.user.roles.includes('AGENT');
  if (!isPrivileged && !isOwner && !isStorageOwner && !isTransporter) {
    return next(new ErrorHandler('Forbidden', 403));
  }

  res.status(200).json({ success: true, data: reservation });
});

// Delete reservation
exports.deleteReservation = catchAsyncErrors(async (req, res, next) => {
  const reservation = await Reservation.findById(req.params.id);
  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));

  if (!req.user.roles.includes('ADMIN') && reservation.user?.toString() !== req.user.id) {
    return next(new ErrorHandler('Forbidden', 403));
  }

  // S2: free capacity if a confirmed reservation is deleted
  if (reservation.status === 'CONFIRMÉ' && reservation.quantity) {
    const storage = await Storage.findById(reservation.storage).select('capacityUnit');
    const converted = storage
      ? (toStorageUnit(reservation.quantity, reservation.quantityUnit, storage.capacityUnit) ?? reservation.quantity)
      : reservation.quantity;
    await Storage.findByIdAndUpdate(reservation.storage, [
      { $set: { reservedCapacity: { $max: [0, { $subtract: ['$reservedCapacity', converted] }] } } }
    ]);
  }

  await Reservation.findByIdAndDelete(req.params.id);
  res.status(200).json({ success: true, message: 'Deleted successfully' });
});

// Transport actions moved to /api/v1/missions (controllers/mission.controller.js).

// S8-BE-02: Admin adjust reservation (dates, quantity, notes)
exports.adjustReservation = catchAsyncErrors(async (req, res, next) => {
  const reservation = await Reservation.findById(req.params.id);
  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));

  const { reservedFrom, reservedTo, quantity, quantityUnit, notes, message } = req.body;

  if (reservedFrom) reservation.reservedFrom = new Date(reservedFrom);
  if (reservedTo) reservation.reservedTo = new Date(reservedTo);
  const lotError = lotQuantityError(reservation, quantity, quantityUnit);
  if (lotError) return next(new ErrorHandler(lotError, 400, 'LOT_IN_USE'));
  if (quantity !== undefined) reservation.quantity = quantity;
  if (quantityUnit !== undefined) reservation.quantityUnit = quantityUnit;
  if (notes !== undefined) reservation.notes = notes;

  reservation.statusHistory.push({
    status: reservation.status,
    changedBy: req.user.id,
    message: message || 'Ajustement administrateur'
  });

  await reservation.save();

  // Notify the farmer of the adjustment
  await notify(
    reservation.user,
    'GENERAL',
    'Réservation ajustée',
    message || 'Votre réservation a été ajustée par un administrateur.',
    { reservationId: reservation._id }
  ).catch(err => console.error('Notification error:', err.message));

  res.status(200).json({ success: true, message: 'Reservation adjusted', data: reservation });
});

// S8-BE-02: Open a dispute on a reservation
exports.openDispute = catchAsyncErrors(async (req, res, next) => {
  const { reason, description } = req.body;
  if (!reason) return next(new ErrorHandler('reason is required', 400));

  const reservation = await Reservation.findById(req.params.id)
    .populate('storage', 'owner name');
  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));

  // Only the farmer (reservation owner) or storage owner can open a dispute
  const isReservationOwner = reservation.user?.toString() === req.user.id;
  const isStorageOwner = reservation.storage?.owner?.toString() === req.user.id;
  if (!req.user.roles.includes('ADMIN') && !isReservationOwner && !isStorageOwner) {
    return next(new ErrorHandler('Forbidden', 403));
  }

  if (reservation.dispute?.status === 'OPEN') {
    return next(new ErrorHandler('Un litige est déjà ouvert sur cette réservation', 400));
  }

  if (!['CONFIRMÉ', 'ANNULÉ'].includes(reservation.status)) {
    return next(new ErrorHandler('Les litiges ne peuvent être ouverts que sur des réservations confirmées ou annulées', 400));
  }

  reservation.dispute = {
    status: 'OPEN',
    reason,
    description: description || '',
    openedBy: req.user.id,
    openedAt: new Date()
  };

  reservation.statusHistory.push({
    status: reservation.status,
    changedBy: req.user.id,
    message: `Litige ouvert : ${reason}`
  });

  await reservation.save();

  // Notify admins — we notify the storage owner if opened by farmer, and vice versa
  const admins = await User.find({ roles: 'ADMIN' }).select('_id');
  const storageData = await Storage.findById(reservation.storage?._id || reservation.storage).select('name owner');
  const notifTargets = admins.map(a => a._id);
  if (isReservationOwner && storageData?.owner && storageData.owner.toString() !== req.user.id) {
    notifTargets.push(storageData.owner);
  }
  if (isStorageOwner) {
    notifTargets.push(reservation.user);
  }

  const opener = await User.findById(req.user.id).select('name');
  for (const targetId of notifTargets) {
    await notify(
      targetId,
      'GENERAL',
      'Nouveau litige ouvert',
      `${opener?.name || 'Un utilisateur'} a ouvert un litige sur une réservation (${storageData?.name || ''}). Motif : ${reason}`,
      { reservationId: reservation._id },
      { sms: false }
    ).catch(err => console.error('Notification error:', err.message));
  }

  res.status(200).json({ success: true, message: 'Dispute opened', data: reservation });
});

// S8-BE-02: Admin resolve a dispute
exports.resolveDispute = catchAsyncErrors(async (req, res, next) => {
  const { resolution } = req.body;
  if (!resolution) return next(new ErrorHandler('resolution is required', 400));

  const reservation = await Reservation.findById(req.params.id);
  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));

  if (reservation.dispute?.status !== 'OPEN') {
    return next(new ErrorHandler('No open dispute on this reservation', 400));
  }

  reservation.dispute.status = 'RESOLVED';
  reservation.dispute.resolvedBy = req.user.id;
  reservation.dispute.resolvedAt = new Date();
  reservation.dispute.resolution = resolution;

  reservation.statusHistory.push({
    status: reservation.status,
    changedBy: req.user.id,
    message: `Litige résolu : ${resolution}`
  });

  await reservation.save();

  const storageData = await Storage.findById(reservation.storage).select('name owner');

  // Notify farmer
  await notify(
    reservation.user,
    'GENERAL',
    'Litige résolu',
    `Votre litige sur "${storageData?.name || 'votre réservation'}" a été résolu. ${resolution}`,
    { reservationId: reservation._id },
    { sms: true }
  ).catch(err => console.error('Notification error:', err.message));

  // Notify storage owner
  if (storageData?.owner) {
    await notify(
      storageData.owner,
      'GENERAL',
      'Litige résolu',
      `Le litige sur "${storageData?.name || 'votre entrepôt'}" a été résolu par l'administration.`,
      { reservationId: reservation._id }
    ).catch(err => console.error('Notification error:', err.message));
  }

  res.status(200).json({ success: true, message: 'Dispute resolved', data: reservation });
});

// Search reservations by user, storage or status
exports.searchReservations = catchAsyncErrors(async (req, res, next) => {
  const { user, storage, status, page, limit } = req.query;
  const query = {};

  if (status) query.status = status;

  const userRoles = req.user.roles || [];
  if (userRoles.includes('AGRICULTEUR') && !userRoles.includes('ADMIN') && !userRoles.includes('AGENT')) {
    query.user = req.user.id;
    if (storage) query.storage = storage;
  } else if (userRoles.some(r => ['PROPRIETAIRE', 'TRANSFORMATEUR'].includes(r)) && !userRoles.includes('ADMIN')) {
    const ownedStorages = await Storage.find({ owner: req.user.id }).select('_id');
    query.storage = { $in: ownedStorages.map((s) => s._id) };
  } else if (userRoles.includes('AGENT') || userRoles.includes('ADMIN')) {
    if (user) query.user = user;
    if (storage) query.storage = storage;
  } else {
    return next(new ErrorHandler('Forbidden', 403));
  }

  const result = await paginate(
    Reservation, query, page, limit,
    [{ path: 'user', select: 'name email phone' }, { path: 'storage', select: 'name location address' }]
  );
  res.status(200).json({ success: true, ...result });
});
