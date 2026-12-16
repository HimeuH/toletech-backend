// Transport missions — shared by mission.controller.js, the reservation flow
// (utils/reservationLifecycle.js), the supply flow (supply.controller.js) and
// the expiry job. See models/Mission.js for the status flow.
const Mission = require('../models/Mission');
const Storage = require('../models/Storage');
const User = require('../models/User');
const Billing = require('../models/Billing');
const notify = require('./notify');
const templates = require('./notificationTemplates');
const { nextReference } = require('./reference');
const { toKg } = require('./units');
const { computeCommission } = require('./payment');

const PROPOSAL_WINDOW_MS = 48 * 60 * 60 * 1000;
const ACTIVE_STATUSES = ['DRAFT', 'PROPOSED', 'ACCEPTED', 'IN_PROGRESS'];
// Statuses where the transport fee is owed (billing, earnings).
const PAYABLE_STATUSES = ['ACCEPTED', 'IN_PROGRESS', 'DELIVERED'];

const idOf = (v) => (v?._id ?? v)?.toString();

const formatAddress = (storage) => {
  const a = storage?.address || {};
  return [a.street, a.city, a.region].filter(Boolean).join(', ') || storage?.location || '';
};

const pushHistory = (mission, status, by, note) => {
  mission.history.push({ status, by, note });
};

const logNotifyError = (err) => console.error('[missions] notify:', err.message);

async function createMission(fields, by) {
  return Mission.create({
    ...fields,
    reference: await nextReference('M'),
    createdBy: by,
    history: [{ status: fields.status || 'DRAFT', by }],
  });
}

// Farm → storage mission for a reservation: one PICKUP (farm) and one
// DROPOFF (storage). Created as DRAFT; proposeMission sends it.
async function createReservationMission(reservation, { transporterId, proposedFee, pickupLocation }, by) {
  const [storage, farmer] = await Promise.all([
    Storage.findById(idOf(reservation.storage)).select('name address location owner'),
    User.findById(idOf(reservation.user)).select('name phone location'),
  ]);
  const owner = storage?.owner ? await User.findById(storage.owner).select('name phone') : null;
  const qtyKg = toKg(reservation.quantity, reservation.quantityUnit) ?? undefined;

  const mission = await createMission({
    purpose: 'RESERVATION',
    reservation: reservation._id,
    transporter: transporterId,
    status: 'DRAFT',
    proposedFee: Math.round(Number(proposedFee) || 0),
    stops: [
      {
        kind: 'PICKUP',
        label: farmer?.name,
        address: pickupLocation || farmer?.location || '',
        contactName: farmer?.name,
        contactPhone: farmer?.phone,
        plannedQtyKg: qtyKg,
      },
      {
        kind: 'DROPOFF',
        label: storage?.name,
        address: formatAddress(storage),
        storage: storage?._id,
        contactName: owner?.name,
        contactPhone: owner?.phone,
        plannedQtyKg: qtyKg,
      },
    ],
  }, by);

  reservation.mission = mission._id;
  await reservation.save();
  return mission;
}

// DRAFT → PROPOSED: start the 48h answer window and notify the transporter.
async function proposeMission(mission, { requesterName, by } = {}) {
  mission.status = 'PROPOSED';
  mission.requestedAt = new Date();
  mission.expiresAt = new Date(Date.now() + PROPOSAL_WINDOW_MS);
  pushHistory(mission, 'PROPOSED', by);
  await mission.save();

  const firstPickup = mission.stops.find(s => s.kind === 'PICKUP');
  const dropoff = mission.stops.find(s => s.kind === 'DROPOFF');
  const tpl = templates.TRANSPORT_ASSIGNED({
    farmerName: requesterName || 'ToleTech',
    storageName: mission.purpose === 'SUPPLY'
      ? `${firstPickup?.label || 'chambre froide'} → ${dropoff?.label || 'transformateur'}`
      : (dropoff?.label || 'entrepôt'),
    proposedFee: mission.proposedFee,
  });
  await notify(
    mission.transporter,
    'TRANSPORT_ASSIGNED',
    tpl.title,
    tpl.inApp,
    { missionId: mission._id },
    { sms: true, smsText: tpl.sms, waText: tpl.whatsapp }
  ).catch(logNotifyError);
  return mission;
}

// The latest mission of a reservation, if any.
async function missionOfReservation(reservation) {
  if (reservation.mission) {
    const m = await Mission.findById(idOf(reservation.mission));
    if (m) return m;
  }
  return Mission.findOne({ reservation: reservation._id }).sort({ createdAt: -1 });
}

// Transport amount owed for a reservation (0 until a transporter accepts).
async function reservationTransportAmount(reservation) {
  const mission = await missionOfReservation(reservation);
  return mission && PAYABLE_STATUSES.includes(mission.status) ? (mission.fee || 0) : 0;
}

// Reservation rejected/cancelled: a mission not yet accepted is cancelled too.
async function cancelPendingReservationMission(reservation, by, reason) {
  const mission = await missionOfReservation(reservation);
  if (!mission || !['DRAFT', 'PROPOSED'].includes(mission.status)) return;
  mission.status = 'CANCELLED';
  mission.cancelledAt = new Date();
  mission.cancelReason = reason;
  mission.expiresAt = undefined;
  pushHistory(mission, 'CANCELLED', by, reason);
  await mission.save();
}

// Net earnings preview for the transporter (same commission as the payout).
async function withTransportCommission(mission) {
  const plain = mission.toObject ? mission.toObject() : mission;
  const fee = plain.status === 'PROPOSED' || plain.status === 'DRAFT' ? plain.proposedFee : plain.fee;
  if (!fee) return plain;
  const { commissionAmount } = await computeCommission(fee, 'TRANSPORT', { partnerId: idOf(plain.transporter) });
  return { ...plain, transportCommission: commissionAmount, transportNet: fee - commissionAmount };
}

// ── Side effects of transporter actions, per purpose ─────────────────────

async function afterAccepted(mission, transporterName) {
  if (mission.purpose === 'RESERVATION') {
    const billing = await Billing.findOne({ reservation: mission.reservation });
    if (billing && mission.fee > 0) {
      billing.transportAmount = mission.fee;
      billing.totalAmount = billing.storageAmount + mission.fee;
      await billing.save();
    }
    const Reservation = require('../models/Reservation');
    const reservation = await Reservation.findById(mission.reservation).select('user');
    const tpl = templates.TRANSPORT_ACCEPTED({ transporterName, agreedFee: mission.fee });
    if (reservation) {
      await notify(reservation.user, 'TRANSPORT_ACCEPTED', tpl.title, tpl.inApp,
        { reservationId: mission.reservation, missionId: mission._id },
        { sms: true, smsText: tpl.sms, waText: tpl.whatsapp }).catch(logNotifyError);
    }
    return;
  }
  const supply = require('./supply');
  await supply.onMissionAccepted(mission, transporterName);
}

async function afterRejected(mission, transporterName) {
  const tpl = templates.TRANSPORT_REJECTED({ transporterName, note: mission.rejectionNote || '' });
  if (mission.purpose === 'RESERVATION') {
    const Reservation = require('../models/Reservation');
    const reservation = await Reservation.findById(mission.reservation).select('user');
    if (reservation) {
      await notify(reservation.user, 'TRANSPORT_REJECTED', tpl.title, tpl.inApp,
        { reservationId: mission.reservation, missionId: mission._id },
        { sms: true, smsText: tpl.sms, waText: tpl.whatsapp }).catch(logNotifyError);
    }
    return;
  }
  const supply = require('./supply');
  await supply.notifyAgent(mission.supplyRequest, 'TRANSPORT_REJECTED', tpl.title, tpl.inApp);
}

async function afterDelivered(mission) {
  if (mission.purpose === 'RESERVATION') {
    const Reservation = require('../models/Reservation');
    const reservation = await Reservation.findById(mission.reservation).select('user');
    if (reservation) {
      await notify(reservation.user, 'TRANSPORT_DELIVERED', 'Livraison confirmée',
        'Votre marchandise a été livrée', { reservationId: mission.reservation, missionId: mission._id },
        { sms: true }).catch(logNotifyError);
    }
    // Pay the transporter now if the invoice is already paid.
    try {
      const { creditTransporterWallet } = require('../controllers/billing.controller');
      const billing = await Billing.findOne({ reservation: mission.reservation, status: 'PAID' });
      if (billing && billing.transportAmount > 0 && !billing.transporterPaidAt) {
        await creditTransporterWallet(billing, mission.transporter);
      }
    } catch (err) {
      console.error('[missions] transport payment:', err.message);
    }
    return;
  }
  const supply = require('./supply');
  await supply.notifyAgent(mission.supplyRequest, 'TRANSPORT_DELIVERED', 'Livraison effectuée',
    `La mission ${mission.reference} est livrée. Enregistrez la réception avec le transformateur.`);
}

async function afterExpired(mission) {
  const tpl = templates.TRANSPORT_REJECTED({
    transporterName: 'Le transporteur',
    note: 'Aucune réponse dans les délais impartis (48h)',
  });
  if (mission.purpose === 'RESERVATION') {
    const Reservation = require('../models/Reservation');
    const reservation = await Reservation.findById(mission.reservation).select('user');
    if (reservation) {
      await notify(reservation.user, 'TRANSPORT_REJECTED', tpl.title, tpl.inApp,
        { reservationId: mission.reservation, missionId: mission._id },
        { sms: true, smsText: tpl.sms }).catch(logNotifyError);
    }
    return;
  }
  const supply = require('./supply');
  await supply.notifyAgent(mission.supplyRequest, 'TRANSPORT_REJECTED', tpl.title, tpl.inApp);
}

module.exports = {
  ACTIVE_STATUSES,
  PAYABLE_STATUSES,
  idOf,
  formatAddress,
  pushHistory,
  createMission,
  createReservationMission,
  proposeMission,
  missionOfReservation,
  reservationTransportAmount,
  cancelPendingReservationMission,
  withTransportCommission,
  afterAccepted,
  afterRejected,
  afterDelivered,
  afterExpired,
};
