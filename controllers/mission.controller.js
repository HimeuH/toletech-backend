// Transport missions (all transports: farm → storage and cold rooms →
// processor). Model and status flow: models/Mission.js.
const { BOOKABLE_TRANSPORTER } = require('../utils/profileCompletion');
const Mission = require('../models/Mission');
const Reservation = require('../models/Reservation');
const SupplyRequest = require('../models/SupplyRequest');
const User = require('../models/User');
const catchAsyncErrors = require('../middlewares/catchAsyncErrors');
const ErrorHandler = require('../utils/errorHandler');
const paginate = require('../utils/paginate');
const { statusCounts } = require('../utils/statusCounts');
const missions = require('../utils/missions');
const supply = require('../utils/supply');

const { idOf, pushHistory } = missions;

const hasRole = (req, ...roles) => roles.some(r => req.user.roles.includes(r));

const POPULATE = [
  { path: 'transporter', select: 'name phone vehicleType vehiclePlate' },
  {
    path: 'reservation',
    select: 'product quantity quantityUnit reservedFrom reservedTo status user storage lotRef',
    populate: [
      { path: 'user', select: 'name phone' },
      { path: 'storage', select: 'name address location' },
    ],
  },
  { path: 'supplyRequest', select: 'reference product requestedQtyKg revisedQtyKg desiredDate deliveryPlace status assignedAgent transformer' },
];

// Who may read a mission: its transporter, staff, the farmer of the reservation.
async function canRead(req, mission) {
  if (hasRole(req, 'ADMIN', 'AGENT')) return true;
  if (idOf(mission.transporter) === req.user.id) return true;
  if (mission.purpose === 'RESERVATION') {
    const reservation = mission.reservation?.user
      ? mission.reservation
      : await Reservation.findById(idOf(mission.reservation)).select('user');
    return idOf(reservation?.user) === req.user.id;
  }
  return false;
}

// Who may cancel: the farmer (or an admin) for a reservation mission; the
// agent handling the request (or an admin) for a supply mission.
async function canManage(req, mission) {
  if (hasRole(req, 'ADMIN')) return true;
  if (mission.purpose === 'RESERVATION') {
    const reservation = await Reservation.findById(idOf(mission.reservation)).select('user');
    return idOf(reservation?.user) === req.user.id;
  }
  const request = await SupplyRequest.findById(idOf(mission.supplyRequest)).select('assignedAgent');
  return hasRole(req, 'AGENT') && idOf(request?.assignedAgent) === req.user.id;
}

// GET /api/v1/missions/mine — the transporter's missions (DRAFT never shown).
exports.getMyMissions = catchAsyncErrors(async (req, res) => {
  const { status, page, limit } = req.query;
  // ObjectId, not the string id: statusCounts runs an aggregate (no casting).
  const baseQuery = { transporter: req.user._id, status: { $ne: 'DRAFT' } };
  // ?status=ACCEPTED,IN_PROGRESS for the « À effectuer » tab.
  const wanted = String(status || '').split(',').filter(x => x && x !== 'DRAFT');
  const query = wanted.length ? { transporter: req.user._id, status: { $in: wanted } } : baseQuery;

  const [result, counts] = await Promise.all([
    paginate(Mission, query, page, limit, POPULATE, { requestedAt: -1, createdAt: -1 }),
    statusCounts(Mission, baseQuery),
  ]);
  const data = await Promise.all(result.data.map(missions.withTransportCommission));
  res.status(200).json({ success: true, ...result, data, counts });
});

// GET /api/v1/missions/:id
exports.getMission = catchAsyncErrors(async (req, res, next) => {
  const mission = await Mission.findById(req.params.id).populate(POPULATE);
  if (!mission || !(await canRead(req, mission))) {
    return next(new ErrorHandler('Mission introuvable', 404, 'NOT_FOUND'));
  }
  if (mission.status === 'DRAFT' && idOf(mission.transporter) === req.user.id && !hasRole(req, 'ADMIN', 'AGENT')) {
    return next(new ErrorHandler('Mission introuvable', 404, 'NOT_FOUND'));
  }
  const isTransporter = idOf(mission.transporter) === req.user.id;
  const data = isTransporter ? await missions.withTransportCommission(mission) : mission;
  res.status(200).json({ success: true, data });
});

// POST /api/v1/missions/reservation/:reservationId — the farmer (or an
// admin) asks a transporter for a confirmed reservation.
exports.createReservationMission = catchAsyncErrors(async (req, res, next) => {
  const { transporterId, pickupLocation } = req.body;
  const proposedFee = Math.round(Number(req.body.proposedFee ?? req.body.proposedTransportFee));

  if (!transporterId) return next(new ErrorHandler('Choisissez un transporteur', 400, 'VALIDATION_ERROR'));
  if (!proposedFee || proposedFee <= 0) {
    return next(new ErrorHandler('Le prix proposé (FCFA) est requis', 400, 'VALIDATION_ERROR'));
  }

  const reservation = await Reservation.findById(req.params.reservationId);
  if (!reservation) return next(new ErrorHandler('Réservation introuvable', 404, 'NOT_FOUND'));
  if (!hasRole(req, 'ADMIN') && idOf(reservation.user) !== req.user.id) {
    return next(new ErrorHandler('Réservation introuvable', 404, 'NOT_FOUND'));
  }
  if (reservation.status !== 'CONFIRMÉ') {
    return next(new ErrorHandler('Le transport se demande sur une réservation confirmée', 400));
  }

  const current = await missions.missionOfReservation(reservation);
  if (current && missions.ACTIVE_STATUSES.includes(current.status)) {
    return next(new ErrorHandler(
      current.status === 'PROPOSED' || current.status === 'DRAFT'
        ? 'Une demande de transport est déjà en cours'
        : 'Un transporteur a déjà accepté cette mission',
      400, 'MISSION_ALREADY_ACTIVE'
    ));
  }

  const transporter = await User.findOne({ _id: transporterId, ...BOOKABLE_TRANSPORTER }).select('_id');
  if (!transporter) return next(new ErrorHandler('Transporteur non disponible', 404));

  const mission = await missions.createReservationMission(
    reservation, { transporterId, proposedFee, pickupLocation }, req.user.id
  );
  await missions.proposeMission(mission, { requesterName: req.user.name, by: req.user.id });

  res.status(201).json({ success: true, data: mission });
});

// PUT /api/v1/missions/:id/accept — the transporter accepts and locks the fee.
exports.acceptMission = catchAsyncErrors(async (req, res, next) => {
  const mission = await Mission.findOne({ _id: req.params.id, transporter: req.user.id });
  if (!mission) return next(new ErrorHandler('Mission introuvable', 404, 'NOT_FOUND'));
  if (mission.status !== 'PROPOSED') {
    return next(new ErrorHandler('Cette mission n\'attend plus de réponse', 400, 'MISSION_STATE'));
  }

  // Atomic on the status: a double tap or a parallel expiry cannot win twice.
  const now = new Date();
  const accepted = await Mission.findOneAndUpdate(
    { _id: mission._id, status: 'PROPOSED' },
    {
      $set: { status: 'ACCEPTED', fee: mission.proposedFee, acceptedAt: now },
      $unset: { expiresAt: 1 },
      $push: { history: { status: 'ACCEPTED', by: req.user.id, at: now } },
    },
    { new: true }
  );
  if (!accepted) return next(new ErrorHandler('Cette mission n\'attend plus de réponse', 400, 'MISSION_STATE'));

  await missions.afterAccepted(accepted, req.user.name || 'Le transporteur');
  res.status(200).json({ success: true, data: accepted });
});

// PUT /api/v1/missions/:id/reject
exports.rejectMission = catchAsyncErrors(async (req, res, next) => {
  const mission = await Mission.findOne({ _id: req.params.id, transporter: req.user.id });
  if (!mission) return next(new ErrorHandler('Mission introuvable', 404, 'NOT_FOUND'));
  if (mission.status !== 'PROPOSED') {
    return next(new ErrorHandler('Cette mission n\'attend plus de réponse', 400, 'MISSION_STATE'));
  }

  const { note, reasonCode } = req.body;
  const now = new Date();
  const rejected = await Mission.findOneAndUpdate(
    { _id: mission._id, transporter: req.user.id, status: 'PROPOSED' },
    {
      $set: {
        status: 'REJECTED',
        rejectedAt: now,
        rejectionNote: note || '',
        rejectionReasonCode: reasonCode || null,
      },
      $unset: { expiresAt: 1 },
      $push: { history: { status: 'REJECTED', by: req.user.id, at: now, note } },
    },
    { new: true }
  );
  if (!rejected) return next(new ErrorHandler('Cette mission n\'attend plus de réponse', 400, 'MISSION_STATE'));

  await missions.afterRejected(rejected, req.user.name || 'Le transporteur');
  res.status(200).json({ success: true, message: 'Mission refusée', data: rejected });
});

// PUT /api/v1/missions/:id/cancel — before any stop is done.
exports.cancelMission = catchAsyncErrors(async (req, res, next) => {
  const mission = await Mission.findById(req.params.id);
  if (!mission || !(await canManage(req, mission))) {
    return next(new ErrorHandler('Mission introuvable', 404, 'NOT_FOUND'));
  }
  const cancellable = mission.purpose === 'RESERVATION' ? ['DRAFT', 'PROPOSED'] : ['DRAFT', 'PROPOSED', 'ACCEPTED'];
  if (!cancellable.includes(mission.status) || mission.stops.some(s => s.doneAt)) {
    return next(new ErrorHandler('Cette mission ne peut plus être annulée', 400, 'MISSION_STATE'));
  }

  const reason = (req.body.reason || '').trim() || 'Annulée';
  const wasAccepted = mission.status === 'ACCEPTED';
  mission.status = 'CANCELLED';
  mission.cancelledAt = new Date();
  mission.cancelReason = reason;
  mission.expiresAt = undefined;
  pushHistory(mission, 'CANCELLED', req.user.id, reason);
  await mission.save();

  if (mission.purpose === 'SUPPLY' && wasAccepted) {
    await supply.onMissionDropped(mission, req.user.id, `Mission ${mission.reference} annulée : ${reason}`);
  }
  res.status(200).json({ success: true, message: 'Mission annulée', data: mission });
});

// Marks one stop done; returns the updated mission or an ErrorHandler.
async function completeStop(req, mission, stop, { actualQtyKg, note, photo }) {
  if (!['ACCEPTED', 'IN_PROGRESS'].includes(mission.status)) {
    return new ErrorHandler('La mission doit être acceptée', 400, 'MISSION_STATE');
  }
  if (stop.doneAt) return new ErrorHandler('Cet arrêt est déjà validé', 400, 'STOP_DONE');
  if (stop.kind === 'DROPOFF' && mission.stops.some(s => s.kind === 'PICKUP' && !s.doneAt)) {
    return new ErrorHandler('Validez d\'abord toutes les collectes', 400, 'PICKUPS_PENDING');
  }

  let qty = actualQtyKg === undefined || actualQtyKg === '' || actualQtyKg === null
    ? stop.plannedQtyKg
    : Number(actualQtyKg);
  if (stop.allocation) {
    if (!Number.isFinite(qty) || qty < 0 || (stop.plannedQtyKg != null && qty > stop.plannedQtyKg)) {
      return new ErrorHandler(
        `Quantité remise invalide (entre 0 et ${stop.plannedQtyKg} kg)`, 400, 'VALIDATION_ERROR'
      );
    }
  }
  if (qty != null && !Number.isFinite(qty)) qty = undefined;

  const now = new Date();
  const set = {
    'stops.$.doneAt': now,
    'stops.$.doneBy': req.user.id,
  };
  if (qty != null) set['stops.$.actualQtyKg'] = qty;
  if (note) set['stops.$.note'] = note;
  if (photo) set['stops.$.photo'] = photo;
  if (mission.status === 'ACCEPTED') {
    set.status = 'IN_PROGRESS';
    set.startedAt = now;
  }

  // Atomic on the stop: a retried request cannot validate it twice.
  const updated = await Mission.findOneAndUpdate(
    {
      _id: mission._id,
      status: { $in: ['ACCEPTED', 'IN_PROGRESS'] },
      stops: { $elemMatch: { _id: stop._id, doneAt: null } },
    },
    { $set: set },
    { new: true }
  );
  if (!updated) return new ErrorHandler('Cet arrêt est déjà validé', 400, 'STOP_DONE');

  if (stop.kind === 'PICKUP') await supply.onPickupDone(stop, qty ?? 0, req.user.id);

  if (updated.stops.every(s => s.doneAt)) {
    const delivered = await Mission.findOneAndUpdate(
      { _id: updated._id, status: 'IN_PROGRESS' },
      { $set: { status: 'DELIVERED', deliveredAt: now }, $push: { history: { status: 'DELIVERED', by: req.user.id, at: now } } },
      { new: true }
    );
    if (delivered) {
      await missions.afterDelivered(delivered);
      return delivered;
    }
  } else if (mission.status === 'ACCEPTED') {
    await Mission.updateOne({ _id: updated._id }, { $push: { history: { status: 'IN_PROGRESS', by: req.user.id, at: now } } });
  }
  return updated;
}

async function uploadPhoto(req) {
  const file = req.files?.photo || req.files?.deliveryPhoto;
  if (!file) return { photo: undefined };
  const { validateImages, uploadImage } = require('../utils/imageUpload');
  const invalid = validateImages([file]);
  if (invalid) return { error: invalid };
  return { photo: await uploadImage(file, { folder: 'delivery-proofs' }) };
}

// PUT /api/v1/missions/:id/stops/:stopId/complete — multipart: actualQtyKg, note, photo
exports.completeMissionStop = catchAsyncErrors(async (req, res, next) => {
  const mission = await Mission.findOne({ _id: req.params.id, transporter: req.user.id });
  if (!mission) return next(new ErrorHandler('Mission introuvable', 404, 'NOT_FOUND'));
  const stop = mission.stops.id(req.params.stopId);
  if (!stop) return next(new ErrorHandler('Arrêt introuvable', 404, 'NOT_FOUND'));

  const { photo, error } = await uploadPhoto(req);
  if (error) return next(error);

  const result = await completeStop(req, mission, stop, { actualQtyKg: req.body.actualQtyKg, note: req.body.note, photo });
  if (result instanceof ErrorHandler) return next(result);
  res.status(200).json({ success: true, data: result });
});

// PUT /api/v1/missions/:id/deliver — farm → storage missions only: validates
// the pickup and the drop-off in one step (the former "confirm delivery").
exports.deliverMission = catchAsyncErrors(async (req, res, next) => {
  let mission = await Mission.findOne({ _id: req.params.id, transporter: req.user.id });
  if (!mission) return next(new ErrorHandler('Mission introuvable', 404, 'NOT_FOUND'));
  if (mission.purpose !== 'RESERVATION') {
    return next(new ErrorHandler('Validez chaque arrêt de cette mission', 400, 'MISSION_STATE'));
  }

  const { photo, error } = await uploadPhoto(req);
  if (error) return next(error);

  for (const stop of mission.stops.filter(s => !s.doneAt)) {
    const result = await completeStop(req, mission, stop, {
      photo: stop.kind === 'DROPOFF' ? photo : undefined,
    });
    if (result instanceof ErrorHandler) return next(result);
    mission = result;
  }
  res.status(200).json({ success: true, data: mission });
});
