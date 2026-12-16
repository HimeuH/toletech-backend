// Supply requests (TT-15) — helpers shared by supply.controller.js and the
// mission flow (utils/missions.js). Statuses: models/SupplyRequest.js.
const SupplyRequest = require('../models/SupplyRequest');
const SupplyAllocation = require('../models/SupplyAllocation');
const Reservation = require('../models/Reservation');
const User = require('../models/User');
const notify = require('./notify');

// Allowed status changes. CANCELLED is handled separately (any status
// before DELIVERED, and only before the first pickup).
const TRANSITIONS = {
  RECEIVED: ['SEARCHING'],
  SEARCHING: ['SUPPLY_CONFIRMED'],
  SUPPLY_CONFIRMED: ['DELIVERY_SCHEDULED'],
  DELIVERY_SCHEDULED: ['DELIVERED', 'SUPPLY_CONFIRMED'], // back when the mission is rejected/cancelled
  DELIVERED: [],
  CANCELLED: [],
};

const STATUS_LABELS = {
  RECEIVED: 'Reçue',
  SEARCHING: 'En recherche',
  SUPPLY_CONFIRMED: 'Approvisionnement confirmé',
  DELIVERY_SCHEDULED: 'Livraison planifiée',
  DELIVERED: 'Livrée',
  CANCELLED: 'Annulée',
};

const logNotifyError = (err) => console.error('[supply] notify:', err.message);

function canTransition(from, to) {
  return (TRANSITIONS[from] || []).includes(to);
}

// Changes the status in memory and records it; the caller saves.
function setStatus(request, to, by, note) {
  const from = request.status;
  request.status = to;
  request.history.push({ action: 'STATUS', from, to, by, note });
}

function addHistory(request, action, by, note) {
  request.history.push({ action, by, note });
}

// Quantities in kg for a request, from its allocations.
function coverage(request, allocations) {
  const active = allocations.filter(a => a.status !== 'RELEASED');
  const sum = (list, field) => list.reduce((t, a) => t + (a[field] || 0), 0);
  const target = request.revisedQtyKg ?? request.requestedQtyKg;
  const coveredKg = sum(active, 'quantityKg');
  return {
    requestedKg: request.requestedQtyKg,
    targetKg: target,
    coveredKg,
    remainingKg: Math.max(0, target - coveredKg),
    allocatedKg: sum(active.filter(a => a.status === 'ALLOCATED' || a.status === 'COLLECTED'), 'quantityKg'),
    collectedKg: sum(active.filter(a => a.status === 'COLLECTED'), 'collectedQtyKg'),
    acceptedKg: request.reception?.acceptedQtyKg ?? null,
    rejectedKg: request.reception?.rejectedQtyKg ?? null,
  };
}

// Tell the processor their request moved on.
async function notifyTransformer(request, message) {
  await notify(
    request.transformer,
    'SUPPLY_REQUEST_UPDATED',
    `Demande ${request.reference} : ${STATUS_LABELS[request.status] || request.status}`,
    message || `Votre demande d'approvisionnement est maintenant « ${STATUS_LABELS[request.status]} ».`,
    { supplyRequestId: request._id },
    { sms: true }
  ).catch(logNotifyError);
}

// Tell the agent handling the request (or every admin when nobody has taken it).
async function notifyAgent(requestOrId, type, title, message) {
  const request = requestOrId?.assignedAgent !== undefined
    ? requestOrId
    : await SupplyRequest.findById(requestOrId).select('assignedAgent reference');
  if (!request) return;
  const recipients = request.assignedAgent
    ? [request.assignedAgent]
    : (await User.find({ roles: 'ADMIN' }).select('_id')).map(u => u._id);
  await Promise.all(recipients.map(id =>
    notify(id, type, title, message, { supplyRequestId: request._id }).catch(logNotifyError)
  ));
}

// New request: every agent and admin sees it in the queue (in-app + push only).
async function notifyQueue(request) {
  const staff = await User.find({ roles: { $in: ['AGENT', 'ADMIN'] } }).select('_id');
  await Promise.all(staff.map(u =>
    notify(u._id, 'SUPPLY_REQUEST_SUBMITTED', 'Nouvelle demande d\'approvisionnement',
      `${request.reference} — ${request.requestedQtyKg} kg de ${request.product}`,
      { supplyRequestId: request._id }).catch(logNotifyError)
  ));
}

// Mission accepted by the transporter → delivery is scheduled.
async function onMissionAccepted(mission, transporterName) {
  const request = await SupplyRequest.findById(mission.supplyRequest);
  if (!request) return;
  if (canTransition(request.status, 'DELIVERY_SCHEDULED')) {
    setStatus(request, 'DELIVERY_SCHEDULED', mission.transporter, `Mission ${mission.reference} acceptée par ${transporterName}`);
    await request.save();
    await notifyTransformer(request, `La livraison de votre demande ${request.reference} est planifiée.`);
  }
  await notifyAgent(request, 'TRANSPORT_ACCEPTED', 'Transport accepté',
    `${transporterName} a accepté la mission ${mission.reference}.`);
}

// Mission ended without delivery (rejected, expired, cancelled) → the agent
// can plan another one.
async function onMissionDropped(mission, by, note) {
  const request = await SupplyRequest.findById(mission.supplyRequest);
  if (!request || request.status !== 'DELIVERY_SCHEDULED') return;
  setStatus(request, 'SUPPLY_CONFIRMED', by, note);
  await request.save();
}

// PICKUP stop done: the allocated quantity leaves the lot. allocatedQty and
// withdrawnQty move in one update, so the quantity is never counted twice.
// The allocation status guard makes a retried call a no-op.
async function onPickupDone(stop, actualQtyKg, by) {
  if (!stop.allocation) return;
  const allocation = await SupplyAllocation.findOneAndUpdate(
    { _id: stop.allocation, status: 'ALLOCATED' },
    { $set: { status: 'COLLECTED', collectedQtyKg: actualQtyKg, collectedAt: new Date() } }
  );
  if (!allocation) return;
  await Reservation.updateOne({ _id: allocation.reservation }, [
    {
      $set: {
        allocatedQty: { $max: [0, { $subtract: [{ $ifNull: ['$allocatedQty', 0] }, allocation.quantityKg] }] },
        withdrawnQty: { $add: [{ $ifNull: ['$withdrawnQty', 0] }, actualQtyKg] },
      },
    },
  ]);
  await SupplyRequest.updateOne(
    { _id: allocation.supplyRequest },
    { $push: { history: { action: 'PICKUP', by, note: `${allocation.lotRef || 'Lot'} : ${actualQtyKg} kg collectés (prévu ${allocation.quantityKg} kg)` } } }
  );
}

// Give an allocated quantity back to its lot (request cancelled or lot detached).
async function releaseAllocation(allocation, by, reason) {
  // The document as it was before the update tells whether stock was held.
  const before = await SupplyAllocation.findOneAndUpdate(
    { _id: allocation._id, status: { $in: ['PROPOSED', 'ALLOCATED'] } },
    { $set: { status: 'RELEASED', releasedAt: new Date(), releaseReason: reason, releasedBy: by } }
  );
  if (!before) return null;
  if (before.status === 'ALLOCATED') {
    await Reservation.updateOne({ _id: allocation.reservation }, [
      { $set: { allocatedQty: { $max: [0, { $subtract: [{ $ifNull: ['$allocatedQty', 0] }, allocation.quantityKg] }] } } },
    ]);
  }
  return before;
}

module.exports = {
  STATUS_LABELS,
  canTransition,
  setStatus,
  addHistory,
  coverage,
  notifyTransformer,
  notifyAgent,
  notifyQueue,
  onMissionAccepted,
  onMissionDropped,
  onPickupDone,
  releaseAllocation,
};
