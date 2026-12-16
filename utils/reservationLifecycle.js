// Reservation lifecycle side effects shared by the owner approval
// (respondToReservation), the admin status change (updateReservation) and
// the APPROUVÉ → CONFIRMÉ migration script.
//
// Flow: EN_ATTENTE → CONFIRMÉ on owner approval. APPROUVÉ is legacy — kept in
// the enum for old data only, nothing new is set to it.
const Billing = require('../models/Billing');
const User = require('../models/User');
const Mission = require('../models/Mission');
const { proposeMission } = require('./missions');
const { syncCapacity, capacityShortfall } = require('./capacity');

// Returns an error message when holding this reservation would exceed the
// storage's remaining capacity, null otherwise (also null when the units
// cannot be compared — see utils/capacity.js).
const checkCapacityForConfirm = async (reservation) => {
  const short = await capacityShortfall(reservation);
  return short
    ? `Capacité insuffisante. Disponible : ${short.available} ${short.unit}, demandé : ${short.needed} ${short.unit}`
    : null;
};

// Everything that happens once a reservation becomes CONFIRMÉ: lock capacity,
// generate the billing, and send the wizard's pre-selected transport request.
// Call after the status has been saved as CONFIRMÉ.
const applyConfirmationEffects = async (reservation) => {
  await syncCapacity(reservation);

  const existingBilling = await Billing.findOne({ reservation: reservation._id });
  if (!existingBilling) {
    const { generateBilling } = require('../controllers/billing.controller');
    await generateBilling(reservation._id);
  }

  // Mission prepared in the booking wizard (DRAFT): send it now. If the
  // transporter went unavailable it is cancelled and the farmer asks another
  // one from the reservation page.
  const draft = reservation.mission
    ? await Mission.findOne({ _id: reservation.mission, status: 'DRAFT' })
    : null;
  if (draft) {
    const transporterAvailable = await User.exists({
      _id: draft.transporter,
      roles: 'TRANSPORTEUR',
      isAvailableForTransport: true
    });
    if (transporterAvailable) {
      const farmer = await User.findById(reservation.user?._id ?? reservation.user).select('name');
      await proposeMission(draft, { requesterName: farmer?.name });
    } else {
      draft.status = 'CANCELLED';
      draft.cancelledAt = new Date();
      draft.cancelReason = 'Transporteur indisponible à la confirmation';
      draft.history.push({ status: 'CANCELLED', note: draft.cancelReason });
      await draft.save();
    }
  }
};

module.exports = { checkCapacityForConfirm, applyConfirmationEffects };
