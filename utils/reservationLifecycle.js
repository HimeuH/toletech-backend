// Reservation lifecycle side effects shared by the owner approval
// (respondToReservation), the admin status change (updateReservation) and
// the APPROUVÉ → CONFIRMÉ migration script.
//
// Flow: EN_ATTENTE → CONFIRMÉ on owner approval. APPROUVÉ is legacy — kept in
// the enum for old data only, nothing new is set to it.
const Storage = require('../models/Storage');
const Billing = require('../models/Billing');
const User = require('../models/User');
const Mission = require('../models/Mission');
const { toStorageUnit } = require('./units');
const { proposeMission } = require('./missions');

// reservation.storage may be populated (respondToReservation) or a raw id.
const storageIdOf = (reservation) => reservation.storage?._id ?? reservation.storage;

const quantityInStorageUnit = async (reservation) => {
  const storage = await Storage.findById(storageIdOf(reservation)).select('capacity reservedCapacity capacityUnit');
  if (!storage) return { storage: null, converted: reservation.quantity };
  const converted = toStorageUnit(reservation.quantity, reservation.quantityUnit, storage.capacityUnit) ?? reservation.quantity;
  return { storage, converted };
};

// Returns an error message when confirming would exceed the storage's
// remaining capacity, null otherwise.
const checkCapacityForConfirm = async (reservation) => {
  if (!reservation.quantity) return null;
  const { storage, converted } = await quantityInStorageUnit(reservation);
  if (!storage) return null;
  const available = Math.max(0, (storage.capacity || 0) - (storage.reservedCapacity || 0));
  if (converted > available) {
    return `Capacité insuffisante. Disponible : ${available} ${storage.capacityUnit}, demandé : ${converted} ${storage.capacityUnit}`;
  }
  return null;
};

// Everything that happens once a reservation becomes CONFIRMÉ: lock capacity,
// generate the billing, and send the wizard's pre-selected transport request.
// Call after the status has been saved as CONFIRMÉ.
const applyConfirmationEffects = async (reservation) => {
  if (reservation.quantity) {
    const { converted } = await quantityInStorageUnit(reservation);
    await Storage.findByIdAndUpdate(storageIdOf(reservation), { $inc: { reservedCapacity: converted } });
  }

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
