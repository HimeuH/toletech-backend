const mongoose = require('mongoose');

const reservationSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    storage: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Storage'
    },
    reservedFrom: {
      type: Date,
      required: true
    },
    reservedTo: {
      type: Date,
      required: true
    },
    status: {
      type: String,
      enum: ['EN_ATTENTE', 'APPROUVÉ', 'REJETÉ', 'CONFIRMÉ', 'ANNULÉ', 'VALIDÉ', 'LITIGE'],
      default: 'EN_ATTENTE'
    },
    // BE-013: owner response
    ownerMessage: String,
    // B14 — reason chips instead of free text on the owner's reject sheet
    // (redesign plan §5.3); front-defined codes, not enum-enforced here so
    // the chip set can evolve without a migration.
    rejectionReasonCode: String,
    // BE-012: cargo details
    product: { type: String, required: true },
    notes: String,
    quantity: Number,
    quantityUnit: {
      type: String,
      enum: ['KG', 'TONNES', 'LITRES']
    },
    // BE-024: audit trail — who actually created the record (agent proxy)
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    // BE-016: status change audit trail
    statusHistory: [
      {
        status: String,
        changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        changedAt: { type: Date, default: Date.now },
        message: String
      }
    ],

    // S3-BE-01: transport integration
    needsTransport: { type: Boolean, default: false },
    pickupLocation: String,                       // where transporter picks up goods
    proposedTransportFee: { type: Number, default: 0 }, // fee proposed by farmer after phone negotiation
    transportFee: { type: Number, default: 0 },   // locked fee once transporter accepts
    transporter: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    transportStatus: {
      type: String,
      enum: ['NONE', 'DEMANDÉ', 'ACCEPTÉ', 'REJETÉ', 'LIVRÉ'],
      default: 'NONE'
    },
    transportRequestedAt: Date,
    transportAcceptedAt: Date,
    transportRejectedAt: Date,
    transportRejectionNote: String,               // optional note from transporter on rejection
    // B14 — reason chips on the transporter's refuse sheet, e.g. "Trop loin",
    // "Prix trop bas", "Pas disponible", "Autre" (redesign plan §5.2 step 3).
    transportRejectionReasonCode: String,
    transportExpiresAt: Date,                     // auto-reset if transporter doesn't respond (48h)
    deliveredAt: Date,
    // B17 — optional proof-of-delivery photo, uploaded by the transporter on confirm-delivery.
    deliveryPhoto: {
      public_id: String,
      url: String,
    },

    // Suivi de l'état par constats photo (utils/condition.js). Conditions convenues figées à la
    // réservation depuis la consigne de l'espace.
    agreedConditions: {
      temperatureC: Number,
      humidityPct: Number,
      durationDays: Number,
      storageType: String,
      fixedAt: Date
    },
    checkpoints: [
      {
        stage: { type: String, enum: ['DEPOT', 'ENLEVEMENT', 'LIVRAISON', 'ENTREE', 'SORTIE'], required: true },
        actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        actorRole: { type: String, enum: ['farmer', 'transporter', 'owner'], required: true },
        at: { type: Date, default: Date.now },     // enregistrement serveur
        takenAt: Date,                              // prise de vue déclarée par l'app
        photos: [{ public_id: String, url: String, _id: false }],
        quantity: Number,
        quantityUnit: { type: String, enum: ['KG', 'TONNES', 'LITRES', 'SACS'] },
        bagKg: Number,
        temperatureC: Number,                       // relevé au moment du constat (entrepôt)
        humidityPct: Number,
        observations: String,
        review: {
          status: { type: String, enum: ['ACCEPTÉ', 'CONTESTÉ'] },
          by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
          at: Date,
          note: String
        }
      }
    ],

    // S8-BE-01: litige
    dispute: {
      status: {
        type: String,
        enum: ['NONE', 'OPEN', 'RESOLVED'],
        default: 'NONE'
      },
      reason: String,
      description: String,
      openedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      openedAt: Date,
      resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      resolvedAt: Date,
      resolution: String,
      checkpointStage: String // constat contesté à l'origine du litige
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('Reservation', reservationSchema);
