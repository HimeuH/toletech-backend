/**
 * capacitySyncJob.js — keeps Storage.reservedCapacity on "what is in the
 * storage now" as stays start and end.
 *
 * A booked stay holds its quantity from its reservedFrom to its reservedTo
 * date (utils/capacity.js). Confirming a stay that starts later holds nothing
 * yet; this job takes the hold when the stay starts and gives it back when it
 * ends. syncCapacity is idempotent, so a run that overlaps a manual change is
 * harmless.
 *
 * Runs every 15 minutes. Registered in server.js.
 */
const cron = require('node-cron');
const Reservation = require('../models/Reservation');
const { OCCUPYING_STATUSES, syncCapacity } = require('./capacity');

async function runCapacitySyncJob(now = new Date()) {
  const due = await Reservation.find({
    status: { $in: OCCUPYING_STATUSES },
    $or: [
      // Holding, but the stay has ended or has not started.
      { capacityHeld: { $gt: 0 }, $or: [{ reservedTo: { $lt: now } }, { reservedFrom: { $gt: now } }] },
      // Not holding, but the stay is under way.
      {
        $and: [
          { capacityHeld: { $in: [0, null] } },
          { quantity: { $gt: 0 } },
          { $or: [{ reservedFrom: { $lte: now } }, { reservedFrom: null }] },
          { $or: [{ reservedTo: { $gte: now } }, { reservedTo: null }] },
        ],
      },
    ],
  }).select('storage status quantity quantityUnit reservedFrom reservedTo capacityHeld');

  let changed = 0;
  for (const r of due) {
    // A quantity the storage cannot measure (kg in a m³ room) stays at 0:
    // matched again next run, but moves nothing.
    const delta = await syncCapacity(r, { now }).catch(err => {
      console.error('[capacitySyncJob]', r._id, err.message);
      return 0;
    });
    if (delta !== 0) changed++;
  }
  if (changed) console.log(`[capacitySyncJob] ${changed} stay(s) started or ended — storage occupancy updated`);
  return changed;
}

cron.schedule('*/15 * * * *', () => {
  runCapacitySyncJob().catch(err => console.error('[capacitySyncJob] Error:', err.message));
});

module.exports = { runCapacitySyncJob };
