/**
 * capacityReleaseJob.js — frees the capacity held by stays that have ended.
 *
 * A confirmed reservation holds its quantity on the storage until its
 * reservedTo date; past that date the space is free again. syncCapacity is
 * idempotent, so a run that overlaps a manual change is harmless.
 *
 * Runs every hour. Registered in server.js.
 */
const cron = require('node-cron');
const Reservation = require('../models/Reservation');
const { OCCUPYING_STATUSES, syncCapacity } = require('./capacity');

async function runCapacityReleaseJob(now = new Date()) {
  const ended = await Reservation.find({
    status: { $in: OCCUPYING_STATUSES },
    capacityHeld: { $gt: 0 },
    reservedTo: { $lt: now },
  }).select('storage status quantity quantityUnit reservedTo capacityHeld');
  if (!ended.length) return 0;

  console.log(`[capacityReleaseJob] Releasing capacity for ${ended.length} ended stay(s)`);
  for (const r of ended) {
    await syncCapacity(r).catch(err => console.error('[capacityReleaseJob]', r._id, err.message));
  }
  return ended.length;
}

cron.schedule('15 * * * *', () => {
  runCapacityReleaseJob().catch(err => console.error('[capacityReleaseJob] Error:', err.message));
});

module.exports = { runCapacityReleaseJob };
