/**
 * TT-15 — processors (TRANSFORMATEUR) only buy now: storage screens and
 * routes require PROPRIETAIRE. Any processor who already owns a storage gets
 * the PROPRIETAIRE role added, so they keep managing it (they switch space,
 * like any multi-role account). No role is removed.
 *
 * Dry run by default (lists only). Pass --apply to update.
 *   MONGO_URI="mongodb+srv://.../toletech?..." node scripts/processor-owners-to-proprietaire.js
 *   MONGO_URI="mongodb+srv://.../toletech?..." node scripts/processor-owners-to-proprietaire.js --apply
 */
const mongoose = require('mongoose');
const { User, Storage } = require('../models');
const { connectAndConfirm } = require('./_prodDb');

const apply = process.argv.includes('--apply');

const main = async () => {
  try {
    await connectAndConfirm(apply ? 'add PROPRIETAIRE to processors who own storages (--apply)' : 'dry run (no writes)');

    const processors = await User.find({ roles: { $eq: 'TRANSFORMATEUR', $ne: 'PROPRIETAIRE' } })
      .select('name phone roles');
    const owning = [];
    for (const u of processors) {
      const count = await Storage.countDocuments({ owner: u._id });
      if (count) owning.push({ user: u, count });
    }

    if (!owning.length) {
      console.log('No processor owns a storage — nothing to do.');
      return;
    }
    for (const { user, count } of owning) {
      console.log(`  ${user.name} (${user.phone}) — ${count} entrepôt(s) — rôles : ${user.roles.join(', ')}`);
    }

    if (apply) {
      const res = await User.updateMany(
        { _id: { $in: owning.map(o => o.user._id) } },
        { $addToSet: { roles: 'PROPRIETAIRE' } },
      );
      console.log(`\n✅  PROPRIETAIRE added to ${res.modifiedCount} account(s)`);
    } else {
      console.log(`\nDry run only — ${owning.length} account(s) would get PROPRIETAIRE. Rerun with --apply.`);
    }
  } catch (error) {
    console.error('\n❌ ', error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
};

main();
