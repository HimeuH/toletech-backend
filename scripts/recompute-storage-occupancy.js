/**
 * Rebuilds Storage.reservedCapacity and each reservation's capacityHeld from
 * the reservations themselves (see utils/capacity.js). Run once after
 * deploying the capacity fix: older confirmations counted kg as m³ in rooms
 * measured in m³, and ended stays were never released.
 *
 * Dry run by default (shows the changes). Pass --apply to write.
 *   MONGO_URI="mongodb+srv://.../toletech?..." node scripts/recompute-storage-occupancy.js
 *   MONGO_URI="mongodb+srv://.../toletech?..." node scripts/recompute-storage-occupancy.js --apply
 */
const mongoose = require('mongoose');
const { recomputeOccupancy } = require('../utils/capacity');
const { connectAndConfirm } = require('./_prodDb');

const apply = process.argv.includes('--apply');

const main = async () => {
  try {
    await connectAndConfirm(apply ? 'recompute storage occupancy (--apply)' : 'dry run (no writes)');

    const { changes, holdsUpdated } = await recomputeOccupancy({ apply });
    if (!changes.length) console.log('All storage totals are already correct.');
    for (const c of changes) {
      console.log(`  ${c.name.padEnd(40)} ${String(c.before).padStart(8)} → ${String(c.after).padEnd(8)} ${c.unit} (capacité ${c.capacity})`);
    }
    console.log(`\nReservations whose hold ${apply ? 'was' : 'would be'} updated: ${holdsUpdated}`);
    console.log(apply ? '\n✅  Occupancy recomputed' : '\nDry run only — rerun with --apply to write');
  } catch (error) {
    console.error('\n❌ ', error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
};

main();
