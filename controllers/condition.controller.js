// Constats photo de l'état de la marchandise — règles dans utils/condition.js.
//
//   GET  /reservations/:id/condition                  suivi complet (parties + admin/agent)
//   POST /reservations/:id/checkpoints                prendre le constat d'une étape (multipart, champ `photos`)
//   PUT  /reservations/:id/checkpoints/:stage/review  valider ou contester ({ decision, note })
const Reservation = require('../models/Reservation');
const User = require('../models/User');
const catchAsyncErrors = require('../middlewares/catchAsyncErrors');
const ErrorHandler = require('../utils/errorHandler');
const notify = require('../utils/notify');
const { validateImages, uploadImage, destroyImage } = require('../utils/imageUpload');
const C = require('../utils/condition');

const STAGE_LABEL = {
  DEPOT: 'les photos de dépôt',
  ENLEVEMENT: "le constat d'enlèvement",
  LIVRAISON: 'le constat de livraison',
  ENTREE: "le constat d'entrée",
  SORTIE: 'le constat de sortie',
};

const load = (id) =>
  Reservation.findById(id).populate('storage', 'owner name storageType conditions');

const isPrivileged = (user) => user.roles.includes('ADMIN') || user.roles.includes('AGENT');

const fail = (next, err) => next(new ErrorHandler(err.message, err.status, err.code));

// Identifiants des parties à prévenir pour un rôle donné
const partyId = (reservation, role) =>
  ({ farmer: reservation.user, transporter: reservation.transporter, owner: reservation.storage?.owner }[role]);

exports.getCondition = catchAsyncErrors(async (req, res, next) => {
  const reservation = await load(req.params.id);
  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));
  if (!isPrivileged(req.user) && C.partiesOf(reservation, req.user.id).length === 0) {
    return next(new ErrorHandler('Forbidden', 403));
  }
  res.status(200).json({ success: true, data: C.buildTimeline(reservation, req.user.id) });
});

exports.recordCheckpoint = catchAsyncErrors(async (req, res, next) => {
  const body = req.body || {};
  const stage = String(body.stage || '').toUpperCase();
  const reservation = await load(req.params.id);
  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));

  const refused = C.canRecord(reservation, stage, req.user.id);
  if (refused) return fail(next, refused);

  // express-fileupload : un objet pour un seul fichier, un tableau pour plusieurs
  const raw = req.files?.photos;
  const files = raw ? (Array.isArray(raw) ? raw : [raw]) : [];
  const parsed = C.parseCheckpointInput(body, files.length);
  if (parsed.error) return next(new ErrorHandler(parsed.error, 400, 'INVALID_CHECKPOINT'));
  const invalid = validateImages(files);
  if (invalid) return next(invalid);

  // Toutes les photos ou aucune : un constat incomplet ne prouve rien
  const photos = [];
  try {
    for (const file of files) {
      photos.push(await uploadImage(file, { folder: `checkpoints/${reservation._id}/${stage.toLowerCase()}` }));
    }
  } catch (err) {
    await Promise.all(photos.map((p) => destroyImage(p.public_id)));
    return next(new ErrorHandler("Les photos n'ont pas pu être envoyées. Réessayez.", 502, 'UPLOAD_FAILED'));
  }

  const rule = C.STAGE_RULES[stage];
  const checkpoint = { stage, actor: req.user.id, actorRole: rule.actor, at: new Date(), photos, ...parsed.value };

  // Écriture conditionnelle : si deux appareils envoient le même constat en même temps, un seul passe
  const updated = await Reservation.findOneAndUpdate(
    { _id: reservation._id, 'checkpoints.stage': { $ne: stage } },
    {
      $push: {
        checkpoints: checkpoint,
        statusHistory: { status: reservation.status, changedBy: req.user.id, message: `Constat ${stage.toLowerCase()} : ${photos.length} photos` },
      },
    },
    { new: true }
  ).populate('storage', 'owner name storageType conditions');

  if (!updated) {
    await Promise.all(photos.map((p) => destroyImage(p.public_id)));
    return next(new ErrorHandler('Ce constat a déjà été enregistré', 409, 'ALREADY_RECORDED'));
  }

  // Le constat de livraison vaut confirmation de livraison (même effet que PUT /confirm-delivery)
  if (stage === 'LIVRAISON') {
    const { markDelivered } = require('./reservation.controller');
    await markDelivered(updated);
  }

  // Prévenir la partie qui valide, et l'agriculteur dans tous les cas
  const actor = await User.findById(req.user.id).select('name');
  const targets = new Set();
  if (rule.reviewer) targets.add(String(partyId(updated, rule.reviewer)));
  if (rule.actor !== 'farmer') targets.add(String(updated.user));
  targets.delete(String(req.user.id));
  targets.delete('undefined');
  const toReview = rule.reviewer ? ' Vous avez 48 h pour le valider ou le contester.' : '';
  for (const id of targets) {
    await notify(
      id,
      'CONDITION_RECORDED',
      'Nouveau constat photo',
      `${actor?.name || 'Une partie'} a pris ${STAGE_LABEL[stage]} (${updated.product}, ${updated.storage?.name || 'entrepôt'}).${String(partyId(updated, rule.reviewer)) === id ? toReview : ''}`,
      { reservationId: updated._id, stage },
      { sms: String(partyId(updated, rule.reviewer)) === id }
    ).catch((err) => console.error('Notification error:', err.message));
  }

  res.status(201).json({ success: true, data: C.buildTimeline(updated, req.user.id) });
});

exports.reviewCheckpoint = catchAsyncErrors(async (req, res, next) => {
  const stage = String(req.params.stage || '').toUpperCase();
  const { decision } = req.body || {};
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 1000) : '';
  if (!['ACCEPTÉ', 'CONTESTÉ'].includes(decision)) {
    return next(new ErrorHandler('decision doit valoir ACCEPTÉ ou CONTESTÉ', 400, 'INVALID_DECISION'));
  }
  if (decision === 'CONTESTÉ' && !note) {
    return next(new ErrorHandler('Expliquez ce qui ne correspond pas', 400, 'NOTE_REQUIRED'));
  }

  const reservation = await load(req.params.id);
  if (!reservation) return next(new ErrorHandler('Reservation not found', 404));
  const refused = C.canReview(reservation, stage, req.user.id);
  if (refused) return fail(next, refused);

  // Réponse atomique : deux réponses simultanées (deux appareils, double appui) n'en font qu'une
  const review = { status: decision, by: req.user.id, at: new Date(), note };
  const claim = await Reservation.updateOne(
    { _id: reservation._id, checkpoints: { $elemMatch: { stage, 'review.status': { $exists: false } } } },
    { $set: { 'checkpoints.$.review': review } }
  );
  if (!claim.modifiedCount) {
    return next(new ErrorHandler('Ce constat a déjà reçu une réponse', 409, 'REVIEW_CLOSED'));
  }
  C.checkpointOf(reservation, stage).review = review;
  reservation.statusHistory.push({
    status: reservation.status,
    changedBy: req.user.id,
    message: decision === 'ACCEPTÉ' ? `Constat ${stage.toLowerCase()} accepté` : `Constat ${stage.toLowerCase()} contesté : ${note}`,
  });

  // Contestation : litige ouvert sur la réservation, avec le constat en cause
  let disputeOpened = false;
  if (decision === 'CONTESTÉ' && reservation.dispute?.status !== 'OPEN') {
    reservation.dispute = {
      status: 'OPEN',
      reason: 'ETAT_MARCHANDISE',
      description: note,
      openedBy: req.user.id,
      openedAt: new Date(),
      checkpointStage: stage,
    };
    disputeOpened = true;
  }
  await reservation.save();

  const rule = C.STAGE_RULES[stage];
  const reviewer = await User.findById(req.user.id).select('name');
  const actorId = String(partyId(reservation, rule.actor));
  if (decision === 'ACCEPTÉ') {
    await notify(actorId, 'CONDITION_RECORDED', 'Constat accepté',
      `${reviewer?.name || 'La partie concernée'} a accepté ${STAGE_LABEL[stage]}.`,
      { reservationId: reservation._id, stage }).catch((err) => console.error('Notification error:', err.message));
  } else {
    const admins = await User.find({ roles: 'ADMIN' }).select('_id');
    const targets = new Set([actorId, ...admins.map((a) => String(a._id))]);
    targets.delete(String(req.user.id));
    for (const id of targets) {
      await notify(id, 'CONDITION_CONTESTED', 'Constat contesté',
        `${reviewer?.name || 'La partie concernée'} conteste ${STAGE_LABEL[stage]} : ${note}`,
        { reservationId: reservation._id, stage, disputeOpened },
        { sms: true }).catch((err) => console.error('Notification error:', err.message));
    }
  }

  res.status(200).json({ success: true, data: C.buildTimeline(reservation, req.user.id) });
});
