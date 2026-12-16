/**
 * Storage occupancy (Storage.reservedCapacity), kept exact.
 *
 * Two questions, two answers:
 *
 * - What is in the storage today? Storage.reservedCapacity. Each reservation
 *   records what it holds (`capacityHeld`, in the storage's unit);
 *   syncCapacity() moves that hold to what it should be now and applies only
 *   the difference, so every path — confirm, cancel, delete, adjustment, start
 *   and end of stay (utils/capacitySyncJob.js) — goes through one idempotent
 *   function and the total cannot drift. A stay holds space from its first to
 *   its last day, not from its confirmation.
 *
 * - Does a stay fit? availableBetween() looks at the period itself: the peak
 *   of the other booked stays over those dates. Stays that follow each other
 *   (1→10 then 11→20) both fit a storage they each fill; a stay that would
 *   overlap a full period does not.
 *
 * Booked = CONFIRMÉ or VALIDÉ and not ended. A quantity that cannot be
 * expressed in the storage's unit (kg in a room measured in m³) holds nothing
 * and is not checked, rather than counted as if kg were m³.
 */
const Reservation = require('../models/Reservation');
const Storage = require('../models/Storage');
const { toStorageUnit } = require('./units');

const OCCUPYING_STATUSES = ['CONFIRMÉ', 'VALIDÉ'];

const idOf = (v) => v?._id ?? v;

/** Quantity in the storage's unit, or null when the units cannot be compared. */
const inStorageUnit = (reservation, storage) =>
  storage && reservation.quantity
    ? toStorageUnit(reservation.quantity, reservation.quantityUnit, storage.capacityUnit)
    : null;

/** Booked and not ended: must fit the storage over its dates. */
const isBooked = (reservation, now = new Date()) =>
  OCCUPYING_STATUSES.includes(reservation.status) &&
  !!reservation.quantity &&
  (!reservation.reservedTo || new Date(reservation.reservedTo) >= now);

/** Booked and under way today: holds space in Storage.reservedCapacity. */
const isOccupying = (reservation, now = new Date()) =>
  isBooked(reservation, now) && (!reservation.reservedFrom || new Date(reservation.reservedFrom) <= now);

/** What the reservation should hold right now, in the storage's unit. */
const expectedHold = (reservation, storage, now = new Date()) =>
  isOccupying(reservation, now) ? (inStorageUnit(reservation, storage) ?? 0) : 0;

const applyDelta = (storageId, delta) =>
  delta === 0
    ? null
    : Storage.updateOne({ _id: storageId }, [
        { $set: { reservedCapacity: { $max: [0, { $add: [{ $ifNull: ['$reservedCapacity', 0] }, delta] }] } } },
      ]);

/**
 * Brings the reservation's hold in line with its current state and moves the
 * storage total by the difference. Call after the reservation is saved.
 * `release: true` frees everything (before a delete).
 */
async function syncCapacity(reservation, { release = false, now = new Date() } = {}) {
  const storageId = idOf(reservation.storage);
  const storage = storageId ? await Storage.findById(storageId).select('capacityUnit') : null;
  const target = release || !storage ? 0 : expectedHold(reservation, storage, now);

  // Atomic swap: the returned document carries the hold we replace, so two
  // concurrent syncs each apply their own difference.
  const before = await Reservation.findOneAndUpdate(
    { _id: reservation._id },
    { $set: { capacityHeld: target } },
    { new: false, projection: { capacityHeld: 1 } }
  );
  if (!before) return 0;
  reservation.capacityHeld = target;
  const delta = target - (before.capacityHeld || 0);
  if (storage) await applyDelta(storage._id, delta);
  return delta;
}

const FAR_FUTURE = new Date('9999-12-31T00:00:00Z');
const BOOKED_FIELDS = 'storage status quantity quantityUnit reservedFrom reservedTo';

/** Period [from, to) of a stay; missing bounds mean "from now" / "open-ended". */
const periodOf = (r, now = new Date()) => ({
  from: r.reservedFrom ? new Date(r.reservedFrom) : now,
  to: r.reservedTo ? new Date(r.reservedTo) : FAR_FUTURE,
});

/** Booked stays on these storages that overlap [from, to) and have not ended. */
const bookedOverlapping = (storageIds, from, to, excludeId, now = new Date()) =>
  Reservation.find({
    storage: { $in: storageIds },
    status: { $in: OCCUPYING_STATUSES },
    quantity: { $gt: 0 },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    $and: [
      { $or: [{ reservedFrom: { $lt: to } }, { reservedFrom: null }] },
      { $or: [{ reservedTo: { $gt: from } }, { reservedTo: null }] },
      { $or: [{ reservedTo: { $gte: now } }, { reservedTo: null }] },
    ],
  }).select(BOOKED_FIELDS).lean();

/**
 * Highest total of these stays at any moment of [from, to): a sweep over
 * their start / end dates, ends before starts at the same instant (a stay
 * ending on the 10th and one starting on the 10th do not overlap).
 */
function peakOver(stays, storage, from, to) {
  const events = [];
  for (const r of stays) {
    const q = inStorageUnit(r, storage);
    if (!q) continue;
    const p = periodOf(r);
    events.push([Math.max(p.from, from), q], [Math.min(p.to, to), -q]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let current = 0;
  let peak = 0;
  for (const [, q] of events) {
    current += q;
    if (current > peak) peak = current;
  }
  return peak;
}

/**
 * Room left in a storage over [from, to), given the other booked stays.
 * `storage` needs capacity and capacityUnit.
 */
async function availableBetween(storage, from, to, { excludeId } = {}) {
  const stays = await bookedOverlapping([storage._id], from, to, excludeId);
  const peak = peakOver(stays, storage, from, to);
  return { available: Math.max(0, (storage.capacity || 0) - peak), peak };
}

/**
 * Same, for many storages in one query (search results).
 * Returns Map(storageId → available).
 */
async function availableBetweenMany(storages, from, to) {
  const stays = await bookedOverlapping(storages.map(s => s._id), from, to);
  const byStorage = new Map();
  for (const r of stays) {
    const key = String(r.storage);
    if (!byStorage.has(key)) byStorage.set(key, []);
    byStorage.get(key).push(r);
  }
  return new Map(storages.map(s => [
    String(s._id),
    Math.max(0, (s.capacity || 0) - peakOver(byStorage.get(String(s._id)) || [], s, from, to)),
  ]));
}

/**
 * Whether the reservation fits its storage over its own dates, counting the
 * other booked stays. Null when it fits, or when its quantity cannot be
 * compared with the storage's unit (no check possible).
 */
async function capacityShortfall(reservation) {
  const storage = await Storage.findById(idOf(reservation.storage)).select('capacity capacityUnit');
  if (!storage) return null;
  const needed = inStorageUnit(reservation, storage);
  if (needed === null) return null;
  const { from, to } = periodOf(reservation);
  const { available } = await availableBetween(storage, from, to, { excludeId: reservation._id });
  return needed > available ? { needed, available, unit: storage.capacityUnit, from, to } : null;
}

const frDate = (d) =>
  d && d < FAR_FUTURE ? new Date(d).toLocaleDateString('fr-FR', { timeZone: 'Africa/Dakar' }) : null;

/** French message for a capacityShortfall() result. */
function shortfallMessage({ needed, available, unit, from, to }) {
  const period = frDate(from) && frDate(to) ? ` du ${frDate(from)} au ${frDate(to)}` : '';
  return `Capacité insuffisante${period}. Disponible : ${available} ${unit}, demandé : ${needed} ${unit}`;
}

/**
 * Rebuilds every hold and every storage total from the reservations.
 * Used by the seeder and by scripts/recompute-storage-occupancy.js.
 * Returns one line per storage whose total changes.
 */
async function recomputeOccupancy({ apply = true } = {}) {
  const now = new Date();
  const storages = await Storage.find({}).select('name capacity capacityUnit reservedCapacity');
  const byId = new Map(storages.map(s => [String(s._id), s]));
  const totals = new Map(storages.map(s => [String(s._id), 0]));
  const holds = [];

  // lean: read the stored value, so a missing capacityHeld (legacy data) is written too.
  const cursor = Reservation.find({}).select('storage status quantity quantityUnit reservedFrom reservedTo capacityHeld').lean().cursor();
  for await (const r of cursor) {
    const storage = byId.get(String(r.storage));
    const hold = storage ? expectedHold(r, storage, now) : 0;
    if (storage) totals.set(String(storage._id), totals.get(String(storage._id)) + hold);
    if ((r.capacityHeld ?? null) !== hold) holds.push({ updateOne: { filter: { _id: r._id }, update: { $set: { capacityHeld: hold } } } });
  }

  const changes = storages
    .map(s => ({ id: s._id, name: s.name, unit: s.capacityUnit, capacity: s.capacity, before: s.reservedCapacity || 0, after: totals.get(String(s._id)) }))
    .filter(c => Math.abs(c.before - c.after) > 1e-9);

  if (apply) {
    if (holds.length) await Reservation.bulkWrite(holds);
    for (const c of changes) await Storage.updateOne({ _id: c.id }, { $set: { reservedCapacity: c.after } });
  }
  return { changes, holdsUpdated: holds.length };
}

module.exports = {
  OCCUPYING_STATUSES,
  isBooked,
  isOccupying,
  inStorageUnit,
  syncCapacity,
  availableBetween,
  availableBetweenMany,
  capacityShortfall,
  shortfallMessage,
  recomputeOccupancy,
};
