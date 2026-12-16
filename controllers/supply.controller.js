// Supply requests from processors (TT-15, cadrage « Approvisionnement des
// transformateurs », 13/12/2026). Flow:
//   processor submits → agent takes it → attaches lots (PROPOSED) →
//   farmer + stock confirmed, lot allocated (ALLOCATED, balance reserved) →
//   customer agrees → SUPPLY_CONFIRMED → agent creates the transport mission →
//   transporter accepts (DELIVERY_SCHEDULED), collects (COLLECTED, stock out) →
//   agent records the reception (DELIVERED).
const { BOOKABLE_TRANSPORTER } = require('../utils/profileCompletion');
const mongoose = require('mongoose');
const SupplyRequest = require('../models/SupplyRequest');
const SupplyAllocation = require('../models/SupplyAllocation');
const Reservation = require('../models/Reservation');
const Mission = require('../models/Mission');
const Storage = require('../models/Storage');
const User = require('../models/User');
const catchAsyncErrors = require('../middlewares/catchAsyncErrors');
const ErrorHandler = require('../utils/errorHandler');
const paginate = require('../utils/paginate');
const { statusCounts } = require('../utils/statusCounts');
const { nextReference } = require('../utils/reference');
const { toKg, quantityKgExpr, availableKgExpr } = require('../utils/units');
const missions = require('../utils/missions');
const supply = require('../utils/supply');

const { idOf } = missions;
const hasRole = (req, ...roles) => roles.some(r => req.user.roles.includes(r));
const isStaff = (req) => hasRole(req, 'AGENT', 'ADMIN');
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const notFound = () => new ErrorHandler('Demande introuvable', 404, 'NOT_FOUND');

// Lots that can be sold: confirmed/validated storage still running, in kg or tonnes.
const LOT_STATUSES = ['CONFIRMÉ', 'VALIDÉ'];

// Loads the request for staff actions. Agents act only on requests they
// handle; admins on any.
async function loadForHandler(req, next) {
  const request = await SupplyRequest.findById(req.params.id);
  if (!request) { next(notFound()); return null; }
  if (hasRole(req, 'ADMIN')) return request;
  if (idOf(request.assignedAgent) !== req.user.id) {
    next(new ErrorHandler('Prenez d\'abord en charge cette demande', 403, 'NOT_HANDLER'));
    return null;
  }
  return request;
}

const ensureOpen = (request) =>
  ['DELIVERED', 'CANCELLED'].includes(request.status)
    ? new ErrorHandler('Cette demande est clôturée', 400, 'REQUEST_CLOSED')
    : null;

// Full view for staff; trimmed view for the processor (no farmer identity or
// phone numbers — the agent coordinates).
async function buildView(request, forTransformer) {
  const [allocations, missionDocs] = await Promise.all([
    SupplyAllocation.find({ supplyRequest: request._id })
      .sort({ createdAt: 1 })
      .populate('farmer', 'name phone location')
      .populate({ path: 'storage', select: 'name address location storageType owner', populate: { path: 'owner', select: 'name phone' } })
      .populate('reservation', 'lotRef quantity quantityUnit allocatedQty withdrawnQty reservedTo'),
    Mission.find({ supplyRequest: request._id })
      .sort({ createdAt: 1 })
      .populate('transporter', 'name phone vehicleType vehiclePlate'),
  ]);

  const plain = request.toObject();
  const totals = supply.coverage(request, allocations);

  if (!forTransformer) {
    await request.populate([
      { path: 'assignedAgent', select: 'name phone' },
      { path: 'history.by', select: 'name' },
      { path: 'transformer', select: 'name phone companyName' },
    ]);
    return {
      ...request.toObject(),
      totals,
      allocations: allocations.map(a => a.toObject()),
      missions: missionDocs.map(m => m.toObject()),
    };
  }

  return {
    _id: plain._id,
    reference: plain.reference,
    status: plain.status,
    contact: plain.contact,
    product: plain.product,
    requestedQty: plain.requestedQty,
    requestedUnit: plain.requestedUnit,
    requestedQtyKg: plain.requestedQtyKg,
    revisedQtyKg: plain.revisedQtyKg,
    revisedAgreement: plain.revisedAgreement ? { note: plain.revisedAgreement.note, at: plain.revisedAgreement.at } : undefined,
    criteria: plain.criteria,
    desiredDate: plain.desiredDate,
    deliveryPlace: plain.deliveryPlace,
    confirmedAt: plain.confirmedAt,
    cancelledAt: plain.cancelledAt,
    cancelReason: plain.cancelReason,
    reception: plain.reception,
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
    hasAgent: !!plain.assignedAgent,
    totals,
    history: plain.history
      .filter(h => h.action === 'STATUS' || h.action === 'SUBMITTED')
      .map(h => ({ action: h.action, from: h.from, to: h.to, at: h.at })),
    allocations: allocations
      .filter(a => a.status !== 'RELEASED')
      .map(a => ({
        _id: a._id,
        lotRef: a.lotRef,
        product: a.product,
        quantityKg: a.quantityKg,
        agreedPricePerKg: a.agreedPricePerKg,
        criteriaChecked: a.criteriaChecked,
        status: a.status,
        city: a.storage?.address?.city || a.storage?.address?.region || '',
        collectedQtyKg: a.collectedQtyKg,
        deliveredQtyKg: a.deliveredQtyKg,
        acceptedQtyKg: a.acceptedQtyKg,
        rejectedQtyKg: a.rejectedQtyKg,
        rejectReason: a.rejectReason,
      })),
    missions: missionDocs
      .filter(m => !['DRAFT', 'CANCELLED'].includes(m.status))
      .map(m => ({
        _id: m._id,
        reference: m.reference,
        status: m.status,
        transporterName: m.transporter?.name,
        dropoffSlot: m.stops.find(s => s.kind === 'DROPOFF')?.slot,
        deliveredAt: m.deliveredAt,
      })),
  };
}

// ── Processor ────────────────────────────────────────────────────────────

// POST /api/v1/supply-requests
exports.createSupplyRequest = catchAsyncErrors(async (req, res, next) => {
  const b = req.body || {};
  const fields = {};
  const product = text(b.product);
  const quantity = Number(b.quantity);
  const unit = b.quantityUnit === 'TONNES' ? 'TONNES' : 'KG';
  const desiredDate = b.desiredDate ? new Date(b.desiredDate) : null;
  const lastName = text(b.lastName);
  const phone = text(b.phone);
  const deliveryPlace = text(b.deliveryPlace);

  if (!lastName) fields.lastName = 'Le nom est requis';
  if (!phone) fields.phone = 'Le téléphone est requis';
  if (!product) fields.product = 'Le produit est requis';
  if (!Number.isFinite(quantity) || quantity <= 0) fields.quantity = 'La quantité doit être positive';
  if (!desiredDate || Number.isNaN(desiredDate.getTime())) fields.desiredDate = 'La date souhaitée est requise';
  else if (desiredDate < new Date(new Date().toDateString())) fields.desiredDate = 'La date souhaitée est passée';
  if (!deliveryPlace) fields.deliveryPlace = 'Le lieu de livraison est requis';
  if (Object.keys(fields).length) {
    return next(new ErrorHandler('Vérifiez les champs du formulaire', 400, 'VALIDATION_ERROR', fields));
  }

  const request = await SupplyRequest.create({
    reference: await nextReference('APP'),
    transformer: req.user.id,
    contact: {
      firstName: text(b.firstName),
      lastName,
      phone,
      companyName: text(b.companyName) || req.user.companyName || '',
    },
    product,
    requestedQty: quantity,
    requestedUnit: unit,
    requestedQtyKg: toKg(quantity, unit),
    criteria: text(b.criteria),
    desiredDate,
    deliveryPlace,
    status: 'RECEIVED',
    history: [{ action: 'SUBMITTED', to: 'RECEIVED', by: req.user.id }],
  });

  await supply.notifyQueue(request);
  res.status(201).json({ success: true, data: await buildView(request, true) });
});

// GET /api/v1/supply-requests/mine
exports.getMySupplyRequests = catchAsyncErrors(async (req, res) => {
  const { status, page, limit } = req.query;
  const baseQuery = { transformer: req.user._id }; // ObjectId: statusCounts aggregates
  const query = status ? { ...baseQuery, status } : baseQuery;
  const [result, counts] = await Promise.all([
    paginate(SupplyRequest, query, page, limit, '', { createdAt: -1 }),
    statusCounts(SupplyRequest, baseQuery),
  ]);
  const data = await Promise.all(result.data.map(r => buildView(r, true)));
  res.status(200).json({ success: true, ...result, data, counts });
});

// ── Agent / admin queue ──────────────────────────────────────────────────

// GET /api/v1/supply-requests — ?status&assigned=me|none&product&q
exports.getSupplyQueue = catchAsyncErrors(async (req, res) => {
  const { status, assigned, product, q, page, limit } = req.query;
  const baseQuery = {};
  if (assigned === 'me') baseQuery.assignedAgent = req.user._id;
  else if (assigned === 'none') baseQuery.assignedAgent = null;
  if (product) baseQuery.product = { $regex: escapeRegex(product), $options: 'i' };
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: 'i' };
    baseQuery.$or = [{ reference: rx }, { 'contact.lastName': rx }, { 'contact.companyName': rx }];
  }
  const query = status ? { ...baseQuery, status } : baseQuery;

  const [result, counts] = await Promise.all([
    paginate(SupplyRequest, query, page, limit, [
      { path: 'assignedAgent', select: 'name' },
      { path: 'transformer', select: 'name companyName' },
    ], { createdAt: -1 }),
    statusCounts(SupplyRequest, baseQuery),
  ]);

  // Coverage per request for the list (one query for the page).
  const ids = result.data.map(r => r._id);
  const allocations = await SupplyAllocation.find({ supplyRequest: { $in: ids } }).select('supplyRequest status quantityKg collectedQtyKg');
  const byRequest = new Map();
  for (const a of allocations) {
    const key = a.supplyRequest.toString();
    if (!byRequest.has(key)) byRequest.set(key, []);
    byRequest.get(key).push(a);
  }
  const data = result.data.map(r => ({ ...r.toObject(), totals: supply.coverage(r, byRequest.get(r._id.toString()) || []) }));
  res.status(200).json({ success: true, ...result, data, counts });
});

// GET /api/v1/supply-requests/:id — processor (own only) or staff.
exports.getSupplyRequest = catchAsyncErrors(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) return next(notFound());
  const request = await SupplyRequest.findById(req.params.id);
  if (!request) return next(notFound());
  if (isStaff(req)) return res.status(200).json({ success: true, data: await buildView(request, false) });
  if (idOf(request.transformer) !== req.user.id) return next(notFound());
  res.status(200).json({ success: true, data: await buildView(request, true) });
});

// PUT /api/v1/supply-requests/:id/assign — an agent takes the request
// (only if nobody has it); an admin assigns or reassigns ({ agentId }).
exports.assignSupplyRequest = catchAsyncErrors(async (req, res, next) => {
  const request = await SupplyRequest.findById(req.params.id);
  if (!request) return next(notFound());
  const closed = ensureOpen(request);
  if (closed) return next(closed);

  let agentId = req.user._id;
  let filter = { _id: request._id, assignedAgent: null };
  if (hasRole(req, 'ADMIN') && req.body.agentId) {
    const agent = await User.findOne({ _id: req.body.agentId, roles: { $in: ['AGENT', 'ADMIN'] } }).select('_id name');
    if (!agent) return next(new ErrorHandler('Agent introuvable', 404, 'NOT_FOUND'));
    agentId = agent._id;
    filter = { _id: request._id };
  } else if (!hasRole(req, 'AGENT', 'ADMIN')) {
    return next(new ErrorHandler('Forbidden', 403));
  }

  const previous = request.assignedAgent;
  const update = {
    $set: { assignedAgent: agentId },
    $push: { history: { action: previous ? 'REASSIGNED' : 'ASSIGNED', by: req.user._id, note: previous ? `de ${previous} à ${agentId}` : undefined } },
  };
  // Taking a RECEIVED request starts the search.
  if (request.status === 'RECEIVED') {
    update.$set.status = 'SEARCHING';
    update.$push.history = {
      $each: [
        update.$push.history,
        { action: 'STATUS', from: 'RECEIVED', to: 'SEARCHING', by: req.user._id },
      ],
    };
  }

  // Atomic for "take": two agents clicking together, only one gets it.
  const updated = await SupplyRequest.findOneAndUpdate(filter, update, { new: true });
  if (!updated) return next(new ErrorHandler('Un autre agent a déjà pris cette demande', 409, 'ALREADY_ASSIGNED'));

  if (idOf(agentId) !== req.user.id) {
    await supply.notifyAgent(updated, 'SUPPLY_REQUEST_ASSIGNED', 'Demande d\'approvisionnement affectée',
      `La demande ${updated.reference} vous a été affectée.`);
  }
  if (request.status === 'RECEIVED') await supply.notifyTransformer(updated);
  res.status(200).json({ success: true, data: await buildView(updated, false) });
});

// GET /api/v1/supply-requests/lots?product&region&minKg — stored lots with
// their balance in kg (enregistré, affecté, sorti, mobilisable).
exports.searchLots = catchAsyncErrors(async (req, res) => {
  const { product, region, storageType } = req.query;
  const match = {
    status: { $in: LOT_STATUSES },
    reservedTo: { $gte: new Date() },
    quantityUnit: { $in: ['KG', 'TONNES'] },
  };
  if (product) match.product = { $regex: escapeRegex(product), $options: 'i' };

  const pipeline = [
    { $match: match },
    { $addFields: { quantityKg: quantityKgExpr, availableKg: availableKgExpr } },
    { $lookup: { from: Storage.collection.name, localField: 'storage', foreignField: '_id', as: 'storage' } },
    { $unwind: '$storage' },
  ];
  if (region) {
    const rx = { $regex: escapeRegex(region), $options: 'i' };
    pipeline.push({ $match: { $or: [{ 'storage.address.region': rx }, { 'storage.address.city': rx }, { 'storage.location': rx }] } });
  }
  if (storageType) pipeline.push({ $match: { 'storage.storageType': storageType } });
  pipeline.push(
    { $lookup: { from: User.collection.name, localField: 'user', foreignField: '_id', as: 'farmer' } },
    { $unwind: { path: '$farmer', preserveNullAndEmptyArrays: true } },
    { $lookup: { from: User.collection.name, localField: 'storage.owner', foreignField: '_id', as: 'owner' } },
    { $unwind: { path: '$owner', preserveNullAndEmptyArrays: true } },
    // Quantity attached to requests but not yet confirmed ("à confirmer").
    {
      $lookup: {
        from: SupplyAllocation.collection.name,
        let: { lot: '$_id' },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$reservation', '$$lot'] }, { $eq: ['$status', 'PROPOSED'] }] } } },
          { $group: { _id: null, kg: { $sum: '$quantityKg' } } },
        ],
        as: 'pending',
      },
    },
    { $sort: { availableKg: -1, reservedFrom: 1 } },
    { $limit: 100 },
    {
      $project: {
        lotRef: 1,
        product: 1,
        quantity: 1,
        quantityUnit: 1,
        quantityKg: 1,
        allocatedKg: { $ifNull: ['$allocatedQty', 0] },
        withdrawnKg: { $ifNull: ['$withdrawnQty', 0] },
        availableKg: 1,
        pendingKg: { $ifNull: [{ $first: '$pending.kg' }, 0] },
        reservedFrom: 1,
        reservedTo: 1,
        farmer: { _id: '$farmer._id', name: '$farmer.name', phone: '$farmer.phone' },
        storage: {
          _id: '$storage._id',
          name: '$storage.name',
          storageType: '$storage.storageType',
          address: '$storage.address',
          location: '$storage.location',
          ownerName: '$owner.name',
          ownerPhone: '$owner.phone',
        },
      },
    }
  );

  const lots = await Reservation.aggregate(pipeline);
  res.status(200).json({ success: true, count: lots.length, data: lots });
});

// GET /api/v1/supply-requests/producers?product — farmers who grow it, when
// stored lots are not enough.
exports.searchProducers = catchAsyncErrors(async (req, res) => {
  const query = { roles: 'AGRICULTEUR' };
  if (req.query.product) query.crops = { $regex: escapeRegex(req.query.product), $options: 'i' };
  if (req.query.region) query.location = { $regex: escapeRegex(req.query.region), $options: 'i' };
  const farmers = await User.find(query).select('name phone location crops exploitationTypes').limit(100);
  res.status(200).json({ success: true, count: farmers.length, data: farmers });
});

// ── Lots attached to a request ───────────────────────────────────────────

const DATE_LABELS = { availableFrom: 'Date de disponibilité invalide', pickupSlot: 'Créneau d\'enlèvement invalide', deliverySlot: 'Créneau de livraison invalide' };

// Field errors for date inputs that are present but do not parse.
const invalidDates = (b, keys) => {
  const fields = {};
  for (const k of keys) {
    if (b[k] === undefined || b[k] === null || b[k] === '') continue;
    if (Number.isNaN(new Date(b[k]).getTime())) fields[k] = DATE_LABELS[k] || 'Date invalide';
  }
  return Object.keys(fields).length ? fields : null;
};

const allocationFields = (b) => {
  const out = {};
  if (b.agreedPricePerKg !== undefined && b.agreedPricePerKg !== '') out.agreedPricePerKg = Math.round(Number(b.agreedPricePerKg));
  for (const k of ['criteriaChecked', 'conditions', 'pickupPlace']) if (b[k] !== undefined) out[k] = text(b[k]);
  for (const k of ['availableFrom', 'pickupSlot']) {
    if (b[k] === null || b[k] === '') out[k] = null;
    else if (b[k] !== undefined) out[k] = new Date(b[k]);
  }
  if (b.farmerConfirmed === true) out.farmerConfirmedAt = new Date();
  if (b.farmerConfirmed === false) out.farmerConfirmedAt = null;
  if (b.stockVerified === true) out.stockVerifiedAt = new Date();
  if (b.stockVerified === false) out.stockVerifiedAt = null;
  return out;
};

// POST /api/v1/supply-requests/:id/allocations — attach a lot (PROPOSED).
exports.addAllocation = catchAsyncErrors(async (req, res, next) => {
  const request = await loadForHandler(req, next);
  if (!request) return;
  if (request.status !== 'SEARCHING') {
    return next(new ErrorHandler('On rattache des lots pendant la recherche', 400, 'REQUEST_STATE'));
  }

  const badDates = invalidDates(req.body, ['availableFrom', 'pickupSlot']);
  if (badDates) return next(new ErrorHandler(Object.values(badDates)[0], 400, 'VALIDATION_ERROR', badDates));
  const quantityKg = Number(req.body.quantityKg);
  if (!Number.isFinite(quantityKg) || quantityKg <= 0) {
    return next(new ErrorHandler('La quantité doit être positive', 400, 'VALIDATION_ERROR', { quantityKg: 'La quantité doit être positive' }));
  }
  if (!mongoose.isValidObjectId(req.body.reservationId)) return next(new ErrorHandler('Lot introuvable', 404, 'NOT_FOUND'));

  const [lot] = await Reservation.aggregate([
    { $match: { _id: new mongoose.Types.ObjectId(req.body.reservationId), status: { $in: LOT_STATUSES } } },
    { $addFields: { availableKg: availableKgExpr } },
  ]);
  if (!lot) return next(new ErrorHandler('Lot introuvable', 404, 'NOT_FOUND'));
  if (quantityKg > lot.availableKg) {
    return res.status(409).json({
      success: false, code: 'LOT_BALANCE', message: `Solde du lot insuffisant : ${lot.availableKg} kg mobilisables`,
      data: { availableKg: lot.availableKg },
    });
  }
  const already = await SupplyAllocation.exists({ supplyRequest: request._id, reservation: lot._id, status: { $ne: 'RELEASED' } });
  if (already) return next(new ErrorHandler('Ce lot est déjà rattaché à la demande', 400, 'ALREADY_ATTACHED'));

  const allocation = await SupplyAllocation.create({
    supplyRequest: request._id,
    reservation: lot._id,
    lotRef: lot.lotRef,
    farmer: lot.user,
    storage: lot.storage,
    product: lot.product,
    quantityKg,
    ...allocationFields(req.body),
    createdBy: req.user._id,
  });
  supply.addHistory(request, 'ALLOCATION', req.user._id, `${lot.lotRef || 'Lot'} rattaché : ${quantityKg} kg`);
  await request.save();
  res.status(201).json({ success: true, data: await buildView(request, false), allocationId: allocation._id });
});

async function loadAllocation(req, next, request) {
  const allocation = await SupplyAllocation.findOne({ _id: req.params.allocationId, supplyRequest: request._id });
  if (!allocation) next(new ErrorHandler('Lot introuvable sur cette demande', 404, 'NOT_FOUND'));
  return allocation;
}

// PATCH /api/v1/supply-requests/:id/allocations/:allocationId — while PROPOSED:
// quantity, price, criteria, confirmations.
exports.updateAllocation = catchAsyncErrors(async (req, res, next) => {
  const request = await loadForHandler(req, next);
  if (!request) return;
  const allocation = await loadAllocation(req, next, request);
  if (!allocation) return;
  if (allocation.status !== 'PROPOSED') {
    return next(new ErrorHandler('Libérez le lot avant de le modifier', 400, 'ALLOCATION_STATE'));
  }
  const badDates = invalidDates(req.body, ['availableFrom', 'pickupSlot']);
  if (badDates) return next(new ErrorHandler(Object.values(badDates)[0], 400, 'VALIDATION_ERROR', badDates));
  if (req.body.quantityKg !== undefined) {
    const q = Number(req.body.quantityKg);
    if (!Number.isFinite(q) || q <= 0) return next(new ErrorHandler('La quantité doit être positive', 400, 'VALIDATION_ERROR'));
    allocation.quantityKg = q;
  }
  Object.assign(allocation, allocationFields(req.body));
  await allocation.save();
  res.status(200).json({ success: true, data: await buildView(request, false) });
});

// PUT /api/v1/supply-requests/:id/allocations/:allocationId/allocate —
// reserves the quantity on the lot. One conditional update: if two agents
// allocate the same kilos at the same time, only one succeeds.
exports.allocate = catchAsyncErrors(async (req, res, next) => {
  const request = await loadForHandler(req, next);
  if (!request) return;
  if (!['SEARCHING'].includes(request.status)) {
    return next(new ErrorHandler('On affecte des lots pendant la recherche', 400, 'REQUEST_STATE'));
  }
  const allocation = await loadAllocation(req, next, request);
  if (!allocation) return;
  if (allocation.status !== 'PROPOSED') return next(new ErrorHandler('Ce lot est déjà affecté', 400, 'ALLOCATION_STATE'));
  if (!allocation.farmerConfirmedAt || !allocation.stockVerifiedAt) {
    return next(new ErrorHandler('Confirmez d\'abord avec l\'agriculteur et vérifiez le stock', 400, 'NOT_CONFIRMED'));
  }

  const qty = allocation.quantityKg;
  const lot = await Reservation.findOneAndUpdate(
    {
      _id: allocation.reservation,
      status: { $in: LOT_STATUSES },
      $expr: { $gte: [availableKgExpr, qty] },
    },
    { $inc: { allocatedQty: qty } },
    { new: true }
  );
  if (!lot) {
    const [current] = await Reservation.aggregate([
      { $match: { _id: allocation.reservation } },
      { $project: { availableKg: availableKgExpr } },
    ]);
    return res.status(409).json({
      success: false,
      code: 'LOT_BALANCE',
      message: `Solde du lot insuffisant : ${Math.max(0, current?.availableKg ?? 0)} kg mobilisables`,
      data: { availableKg: Math.max(0, current?.availableKg ?? 0) },
    });
  }

  const marked = await SupplyAllocation.findOneAndUpdate(
    { _id: allocation._id, status: 'PROPOSED' },
    { $set: { status: 'ALLOCATED', allocatedAt: new Date(), allocatedBy: req.user._id } },
    { new: true }
  );
  if (!marked) {
    // Allocated concurrently on this same line: give the kilos back.
    await Reservation.updateOne({ _id: allocation.reservation }, { $inc: { allocatedQty: -qty } });
    return next(new ErrorHandler('Ce lot est déjà affecté', 400, 'ALLOCATION_STATE'));
  }

  supply.addHistory(request, 'ALLOCATION', req.user._id, `${allocation.lotRef || 'Lot'} affecté : ${qty} kg`);
  await request.save();
  res.status(200).json({ success: true, data: await buildView(request, false) });
});

// PUT /api/v1/supply-requests/:id/allocations/:allocationId/release — detach
// a lot (its allocated quantity goes back to the lot).
exports.releaseAllocation = catchAsyncErrors(async (req, res, next) => {
  const request = await loadForHandler(req, next);
  if (!request) return;
  if (!['SEARCHING', 'SUPPLY_CONFIRMED'].includes(request.status)) {
    return next(new ErrorHandler('Ce lot ne peut plus être libéré', 400, 'REQUEST_STATE'));
  }
  const allocation = await loadAllocation(req, next, request);
  if (!allocation) return;
  const reason = text(req.body.reason) || 'Lot retiré par l\'agent';
  const released = await supply.releaseAllocation(allocation, req.user._id, reason);
  if (!released) return next(new ErrorHandler('Ce lot ne peut plus être libéré', 400, 'ALLOCATION_STATE'));

  supply.addHistory(request, 'ALLOCATION', req.user._id, `${allocation.lotRef || 'Lot'} libéré : ${reason}`);
  // A confirmed request that loses a lot goes back to the search.
  if (request.status === 'SUPPLY_CONFIRMED') {
    request.history.push({ action: 'STATUS', from: 'SUPPLY_CONFIRMED', to: 'SEARCHING', by: req.user._id, note: reason });
    request.status = 'SEARCHING';
    request.confirmedAt = undefined;
  }
  await request.save();
  res.status(200).json({ success: true, data: await buildView(request, false) });
});

// PUT /api/v1/supply-requests/:id/confirm — the customer agreed on the
// allocated volume. Below the requested quantity, the agreement note is
// required and the revised quantity is recorded (the initial one stays).
exports.confirmSupply = catchAsyncErrors(async (req, res, next) => {
  const request = await loadForHandler(req, next);
  if (!request) return;
  if (request.status !== 'SEARCHING') return next(new ErrorHandler('La demande n\'est pas en recherche', 400, 'REQUEST_STATE'));

  const allocations = await SupplyAllocation.find({ supplyRequest: request._id, status: { $ne: 'RELEASED' } });
  if (!allocations.length) return next(new ErrorHandler('Rattachez au moins un lot', 400, 'NO_ALLOCATION'));
  if (allocations.some(a => a.status !== 'ALLOCATED')) {
    return next(new ErrorHandler('Affectez ou retirez les lots encore à confirmer', 400, 'ALLOCATIONS_PENDING'));
  }

  const coveredKg = allocations.reduce((t, a) => t + a.quantityKg, 0);
  const note = text(req.body.agreementNote);
  if (coveredKg !== request.requestedQtyKg) {
    if (!note) {
      return next(new ErrorHandler(
        `Le volume affecté (${coveredKg} kg) diffère de la demande (${request.requestedQtyKg} kg) : consignez l'accord du client`,
        400, 'AGREEMENT_REQUIRED', { agreementNote: 'Accord du client requis' }
      ));
    }
    request.revisedQtyKg = coveredKg;
    request.revisedAgreement = { note, at: new Date(), by: req.user._id };
  } else if (note) {
    request.revisedAgreement = { note, at: new Date(), by: req.user._id };
  }

  supply.setStatus(request, 'SUPPLY_CONFIRMED', req.user._id, note || undefined);
  request.confirmedAt = new Date();
  await request.save();
  await supply.notifyTransformer(request, `${coveredKg} kg de ${request.product} sont réservés pour votre demande ${request.reference}.`);
  res.status(200).json({ success: true, data: await buildView(request, false) });
});

// POST /api/v1/supply-requests/:id/missions — transport from the cold rooms
// to the processor: one PICKUP per allocated lot, then the DROPOFF.
exports.createSupplyMission = catchAsyncErrors(async (req, res, next) => {
  const request = await loadForHandler(req, next);
  if (!request) return;
  if (request.status !== 'SUPPLY_CONFIRMED') {
    return next(new ErrorHandler('Confirmez d\'abord l\'approvisionnement', 400, 'REQUEST_STATE'));
  }
  const active = await Mission.exists({ supplyRequest: request._id, status: { $in: missions.ACTIVE_STATUSES } });
  if (active) return next(new ErrorHandler('Une mission est déjà en cours pour cette demande', 400, 'MISSION_ALREADY_ACTIVE'));

  const { transporterId, deliverySlot, pickupSlots = {}, deliveryContactName, deliveryContactPhone } = req.body;
  const proposedFee = Math.round(Number(req.body.proposedFee));
  if (!transporterId) return next(new ErrorHandler('Choisissez un transporteur', 400, 'VALIDATION_ERROR'));
  const badDates = invalidDates({ deliverySlot, ...pickupSlots }, ['deliverySlot', ...Object.keys(pickupSlots)]);
  if (badDates) return next(new ErrorHandler('Créneau invalide', 400, 'VALIDATION_ERROR', badDates));
  if (!Number.isFinite(proposedFee) || proposedFee < 0) return next(new ErrorHandler('Prix de la mission invalide', 400, 'VALIDATION_ERROR'));

  const transporter = await User.findOne({ _id: transporterId, ...BOOKABLE_TRANSPORTER }).select('_id');
  if (!transporter) return next(new ErrorHandler('Transporteur non disponible', 404));

  const allocations = await SupplyAllocation.find({ supplyRequest: request._id, status: 'ALLOCATED' })
    .sort({ createdAt: 1 })
    .populate({ path: 'storage', select: 'name address location owner', populate: { path: 'owner', select: 'name phone' } });
  if (!allocations.length) return next(new ErrorHandler('Aucun lot affecté à collecter', 400, 'NO_ALLOCATION'));

  const stops = allocations.map(a => ({
    kind: 'PICKUP',
    label: a.storage?.name,
    address: a.pickupPlace || missions.formatAddress(a.storage),
    contactName: a.storage?.owner?.name,
    contactPhone: a.storage?.owner?.phone,
    slot: pickupSlots[a._id] ? new Date(pickupSlots[a._id]) : a.pickupSlot,
    storage: a.storage?._id,
    allocation: a._id,
    lotRef: a.lotRef,
    plannedQtyKg: a.quantityKg,
  }));
  stops.push({
    kind: 'DROPOFF',
    label: request.contact.companyName || [request.contact.firstName, request.contact.lastName].filter(Boolean).join(' '),
    address: request.deliveryPlace,
    contactName: text(deliveryContactName) || [request.contact.firstName, request.contact.lastName].filter(Boolean).join(' '),
    contactPhone: text(deliveryContactPhone) || request.contact.phone,
    slot: deliverySlot ? new Date(deliverySlot) : request.desiredDate,
    plannedQtyKg: allocations.reduce((t, a) => t + a.quantityKg, 0),
  });

  const mission = await missions.createMission({
    purpose: 'SUPPLY',
    supplyRequest: request._id,
    transporter: transporterId,
    status: 'DRAFT',
    proposedFee,
    stops,
  }, req.user._id);
  await missions.proposeMission(mission, { requesterName: 'ToleTech', by: req.user._id });

  supply.addHistory(request, 'MISSION', req.user._id, `Mission ${mission.reference} proposée`);
  await request.save();
  res.status(201).json({ success: true, data: await buildView(request, false), missionId: mission._id });
});

// PUT /api/v1/supply-requests/:id/reception — what the processor received,
// per lot: delivered = accepted + rejected; a rejection needs a reason and
// what was done with the goods. Returned goods go back into the lot.
exports.recordReception = catchAsyncErrors(async (req, res, next) => {
  const request = await loadForHandler(req, next);
  if (!request) return;
  if (request.status !== 'DELIVERY_SCHEDULED') {
    return next(new ErrorHandler('La livraison doit être planifiée', 400, 'REQUEST_STATE'));
  }

  const allocations = await SupplyAllocation.find({ supplyRequest: request._id, status: 'COLLECTED' });
  if (!allocations.length) return next(new ErrorHandler('Aucune collecte enregistrée', 400, 'NOTHING_COLLECTED'));
  const pendingPickup = await SupplyAllocation.exists({ supplyRequest: request._id, status: 'ALLOCATED' });
  if (pendingPickup) return next(new ErrorHandler('Des lots n\'ont pas encore été collectés', 400, 'PICKUPS_PENDING'));

  const lines = Array.isArray(req.body.lines) ? req.body.lines : [];
  const byId = new Map(lines.map(l => [String(l.allocationId), l]));
  const errors = {};
  const FOLLOW_UPS = ['RETURNED_TO_STORAGE', 'LEFT_WITH_PROCESSOR', 'DISCARDED'];

  for (const a of allocations) {
    const line = byId.get(a._id.toString());
    const key = a._id.toString();
    if (!line) { errors[key] = 'Quantités manquantes'; continue; }
    const delivered = Number(line.deliveredQtyKg);
    const accepted = Number(line.acceptedQtyKg);
    const rejected = Number(line.rejectedQtyKg || 0);
    if (![delivered, accepted, rejected].every(n => Number.isFinite(n) && n >= 0)) { errors[key] = 'Quantités invalides'; continue; }
    if (delivered > (a.collectedQtyKg ?? a.quantityKg)) { errors[key] = `Livré supérieur au collecté (${a.collectedQtyKg} kg)`; continue; }
    if (accepted + rejected !== delivered) { errors[key] = 'Accepté + refusé doit égaler le livré'; continue; }
    if (rejected > 0 && !text(line.rejectReason)) { errors[key] = 'Motif du refus requis'; continue; }
    if (rejected > 0 && !FOLLOW_UPS.includes(line.rejectFollowUp)) { errors[key] = 'Suite donnée au refus requise'; continue; }
  }
  if (Object.keys(errors).length) {
    return next(new ErrorHandler('Vérifiez les quantités reçues', 400, 'VALIDATION_ERROR', errors));
  }

  let deliveredTotal = 0, acceptedTotal = 0, rejectedTotal = 0;
  for (const a of allocations) {
    const line = byId.get(a._id.toString());
    const delivered = Number(line.deliveredQtyKg);
    const accepted = Number(line.acceptedQtyKg);
    const rejected = Number(line.rejectedQtyKg || 0);
    deliveredTotal += delivered; acceptedTotal += accepted; rejectedTotal += rejected;

    a.deliveredQtyKg = delivered;
    a.acceptedQtyKg = accepted;
    a.rejectedQtyKg = rejected;
    if (rejected > 0) {
      a.rejectReason = text(line.rejectReason);
      a.rejectFollowUp = line.rejectFollowUp;
      // Goods brought back to the cold room are in the lot again.
      if (line.rejectFollowUp === 'RETURNED_TO_STORAGE') {
        await Reservation.updateOne({ _id: a.reservation }, [
          { $set: { withdrawnQty: { $max: [0, { $subtract: [{ $ifNull: ['$withdrawnQty', 0] }, rejected] }] } } },
        ]);
      }
    }
    await a.save();
  }

  request.reception = {
    receivedAt: req.body.receivedAt ? new Date(req.body.receivedAt) : new Date(),
    deliveredQtyKg: deliveredTotal,
    acceptedQtyKg: acceptedTotal,
    rejectedQtyKg: rejectedTotal,
    note: text(req.body.note),
    recordedBy: req.user._id,
  };
  supply.setStatus(request, 'DELIVERED', req.user._id,
    `${acceptedTotal} kg acceptés${rejectedTotal ? `, ${rejectedTotal} kg refusés` : ''}`);
  await request.save();
  await supply.notifyTransformer(request, `Réception enregistrée pour ${request.reference} : ${acceptedTotal} kg acceptés.`);
  res.status(200).json({ success: true, data: await buildView(request, false) });
});

// PUT /api/v1/supply-requests/:id/cancel — with a reason, before any pickup.
// Allocated quantities go back to their lots. The processor can cancel their
// own request while it is still RECEIVED.
exports.cancelSupplyRequest = catchAsyncErrors(async (req, res, next) => {
  const reason = text(req.body.reason);
  if (!reason) return next(new ErrorHandler('Le motif est requis', 400, 'VALIDATION_ERROR', { reason: 'Le motif est requis' }));

  let request;
  if (isStaff(req)) {
    request = await loadForHandler(req, next);
    if (!request) return;
  } else {
    request = await SupplyRequest.findOne({ _id: req.params.id, transformer: req.user.id });
    if (!request) return next(notFound());
    if (request.status !== 'RECEIVED') {
      return next(new ErrorHandler('Contactez l\'agent pour annuler cette demande', 400, 'REQUEST_STATE'));
    }
  }
  const closed = ensureOpen(request);
  if (closed) return next(closed);

  const collected = await SupplyAllocation.exists({ supplyRequest: request._id, status: 'COLLECTED' });
  if (collected) return next(new ErrorHandler('Des lots ont déjà été collectés : enregistrez la réception', 400, 'ALREADY_COLLECTED'));

  const activeMissions = await Mission.find({ supplyRequest: request._id, status: { $in: missions.ACTIVE_STATUSES } });
  for (const m of activeMissions) {
    m.status = 'CANCELLED';
    m.cancelledAt = new Date();
    m.cancelReason = reason;
    m.expiresAt = undefined;
    missions.pushHistory(m, 'CANCELLED', req.user._id, reason);
    await m.save();
  }

  const open = await SupplyAllocation.find({ supplyRequest: request._id, status: { $in: ['PROPOSED', 'ALLOCATED'] } });
  for (const a of open) await supply.releaseAllocation(a, req.user._id, `Demande annulée : ${reason}`);

  request.history.push({ action: 'STATUS', from: request.status, to: 'CANCELLED', by: req.user._id, note: reason });
  request.status = 'CANCELLED';
  request.cancelledAt = new Date();
  request.cancelReason = reason;
  await request.save();

  if (isStaff(req)) await supply.notifyTransformer(request, `Votre demande ${request.reference} est annulée : ${reason}`);
  res.status(200).json({ success: true, data: await buildView(request, !isStaff(req)) });
});
