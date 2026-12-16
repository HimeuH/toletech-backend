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

    // Transport (farm → storage) lives in a Mission (models/Mission.js);
    // this points to the latest one. Older missions: Mission.find({ reservation }).
    mission: { type: mongoose.Schema.Types.ObjectId, ref: 'Mission' },

    // TT-15 — a stored reservation is a lot that can be sold to a processor.
    // Balance in kg = quantity (kg) − allocatedQty − withdrawnQty.
    lotRef: { type: String, unique: true, sparse: true },
    allocatedQty: { type: Number, default: 0, min: 0 }, // kg promised to supply requests
    withdrawnQty: { type: Number, default: 0, min: 0 }, // kg physically taken out
    // What this reservation holds on Storage.reservedCapacity, in the storage's
    // unit. Maintained only by utils/capacity.js (syncCapacity).
    capacityHeld: { type: Number, default: 0, min: 0 },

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
      resolution: String
    }
  },
  { timestamps: true }
);

// Every new reservation gets a readable lot reference (LOT-2027-0001).
reservationSchema.pre('save', async function assignLotRef() {
  if (this.lotRef) return;
  const { nextReference } = require('../utils/reference');
  this.lotRef = await nextReference('LOT');
});

module.exports = mongoose.model('Reservation', reservationSchema);
