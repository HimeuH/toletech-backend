/**
 * Storage occupancy (Storage.reservedCapacity), kept exact.
 *
 * Each reservation records what it holds on its storage (`capacityHeld`, in
 * the storage's unit). syncCapacity() moves that hold to what it should be now
 * and applies only the difference to the storage, so every path — confirm,
 * cancel, delete, quantity / date adjustment, end of stay — goes through one
 * idempotent function and the total cannot drift.
 *
 * A reservation occupies space while CONFIRMÉ or VALIDÉ and its stay has not
 * ended. A quantity that cannot be expressed in the storage's unit (kg in a
 * room measured in m³) holds nothing: it is neither checked nor counted,
 * rather than counted as if kg were m³.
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

const isOccupying = (reservation, now = new Date()) =>
  OCCUPYING_STATUSES.includes(reservation.status) &&
  !!reservation.quantity &&
  (!reservation.reservedTo || new Date(reservation.reservedTo) >= now);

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
async function syncCapacity(reservation, { release = false } = {}) {
  const storageId = idOf(reservation.storage);
  const storage = storageId ? await Storage.findById(storageId).select('capacityUnit') : null;
  const target = release || !storage ? 0 : expectedHold(reservation, storage);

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

/**
 * Remaining room for a new hold, or null when the reservation's quantity
 * cannot be compared with the storage's unit (no check possible).
 */
async function capacityShortfall(reservation) {
  const storage = await Storage.findById(idOf(reservation.storage)).select('capacity reservedCapacity capacityUnit');
  if (!storage) return null;
  const needed = inStorageUnit(reservation, storage);
  if (needed === null) return null;
  const available = Math.max(0, (storage.capacity || 0) - (storage.reservedCapacity || 0) + (reservation.capacityHeld || 0));
  return needed > available ? { needed, available, unit: storage.capacityUnit } : null;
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
  const cursor = Reservation.find({}).select('storage status quantity quantityUnit reservedTo capacityHeld').lean().cursor();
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

module.exports = { OCCUPYING_STATUSES, isOccupying, inStorageUnit, syncCapacity, capacityShortfall, recomputeOccupancy };
