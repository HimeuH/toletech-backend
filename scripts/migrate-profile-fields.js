/**
 * Profile fields for the new sign-up / onboarding (one role at sign-up,
 * "Votre activité" step, several farm types):
 *
 * 1. Farm type: the old single free-text `exploitationType` becomes the
 *    `exploitationTypes` list of codes (utils/exploitationTypes.js).
 *    "Arachide" / "Coton" become CASH_CROPS and are added to the crops,
 *    "Polyculture" is dropped, "Élevage" and unknown values become OTHER.
 *    The old field is then removed.
 * 2. Existing accounts get `onboardedAt` = their creation date, so they are
 *    not sent to the "Votre activité" step at their next login.
 * 3. Report only (no write): transporters without a vehicle (type + plate).
 *    They are no longer offered to farmers nor sent missions until they add
 *    one from their profile.
 *
 * Dry run by default (lists only). Pass --apply to update.
 *   docker compose exec backend node scripts/migrate-profile-fields.js
 *   docker compose exec backend node scripts/migrate-profile-fields.js --apply
 */
const mongoose = require('mongoose');
const { User } = require('../models');
const { connectAndConfirm } = require('./_prodDb');
const { fromLegacy, mergeCrops } = require('../utils/exploitationTypes');

const apply = process.argv.includes('--apply');

const main = async () => {
  try {
    await connectAndConfirm(apply ? 'convert profile fields (--apply)' : 'dry run (no writes)');

    // ── 1. Farm types ─────────────────────────────────────────────────────
    // Raw reads: the schema no longer knows how the old value was meant.
    const legacy = await User.collection
      .find({ exploitationType: { $exists: true } })
      .project({ name: 1, phone: 1, exploitationType: 1, exploitationTypes: 1, crops: 1 })
      .toArray();

    const byValue = new Map();
    const ops = [];
    for (const u of legacy) {
      const { types, crops } = fromLegacy(u.exploitationType);
      const nextTypes = [...new Set([...(u.exploitationTypes || []), ...types])];
      const nextCrops = mergeCrops(u.crops, crops);
      const key = `${JSON.stringify(u.exploitationType)} → [${types.join(', ')}]${crops.length ? ` + cultures ${crops.join(', ')}` : ''}`;
      byValue.set(key, (byValue.get(key) || 0) + 1);

      const set = {};
      if (nextTypes.length) set.exploitationTypes = nextTypes;
      if (nextCrops.length !== (u.crops || []).length) set.crops = nextCrops;
      ops.push({
        updateOne: {
          filter: { _id: u._id },
          update: { ...(Object.keys(set).length ? { $set: set } : {}), $unset: { exploitationType: '' } },
        },
      });
    }

    console.log(`\n1. Type d'exploitation — ${legacy.length} compte(s) à convertir`);
    for (const [key, count] of [...byValue].sort((a, b) => b[1] - a[1])) {
      console.log(`   ${String(count).padStart(4)} × ${key}`);
    }

    // ── 2. onboardedAt for existing accounts ──────────────────────────────
    const notOnboarded = await User.countDocuments({ onboardedAt: { $exists: false } });
    console.log(`\n2. Comptes existants marqués comme ayant passé l'étape « Votre activité » : ${notOnboarded}`);

    // ── 3. Transporters without a vehicle (report only) ───────────────────
    const noVehicle = await User.find({
      roles: 'TRANSPORTEUR',
      $or: [{ vehicleType: { $in: [null, ''] } }, { vehiclePlate: { $in: [null, ''] } }],
    }).select('name phone vehicleType vehiclePlate');
    console.log(`\n3. Transporteurs sans véhicule (ne recevront plus de missions tant qu'ils ne l'ont pas ajouté) : ${noVehicle.length}`);
    for (const t of noVehicle) {
      console.log(`   ${t.name} (${t.phone}) — type : ${t.vehicleType || '—'}, plaque : ${t.vehiclePlate || '—'}`);
    }

    if (!apply) {
      console.log('\nDry run only — nothing written. Rerun with --apply.');
      return;
    }

    if (ops.length) {
      const res = await User.collection.bulkWrite(ops);
      console.log(`\n✅  Type d'exploitation converti pour ${res.modifiedCount} compte(s)`);
    }
    // Pipeline update: copy each account's own createdAt (now as fallback).
    const res = await User.collection.updateMany(
      { onboardedAt: { $exists: false } },
      [{ $set: { onboardedAt: { $ifNull: ['$createdAt', '$$NOW'] } } }],
    );
    console.log(`✅  onboardedAt renseigné pour ${res.modifiedCount} compte(s)`);
  } catch (error) {
    console.error('\n❌ ', error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
};

main();
