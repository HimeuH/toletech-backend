const mongoose = require('mongoose');

const { ObjectId } = mongoose.Schema.Types;

// A processor's supply request (cadrage « Approvisionnement des
// transformateurs », 13/12/2026).
//
// Status flow (labels are French on the front):
//   RECEIVED → SEARCHING → SUPPLY_CONFIRMED → DELIVERY_SCHEDULED → DELIVERED
//   any status before DELIVERED → CANCELLED (with a reason)
const SUPPLY_STATUSES = ['RECEIVED', 'SEARCHING', 'SUPPLY_CONFIRMED', 'DELIVERY_SCHEDULED', 'DELIVERED', 'CANCELLED'];

const supplyRequestSchema = new mongoose.Schema(
  {
    reference: { type: String, unique: true, required: true },
    transformer: { type: ObjectId, ref: 'User', required: true },

    // Snapshot of the contact at submission time.
    contact: {
      firstName: String,
      lastName: { type: String, required: true },
      phone: { type: String, required: true },
      companyName: String,
    },

    product: { type: String, required: true, trim: true },
    requestedQty: { type: Number, required: true, min: 0 },
    requestedUnit: { type: String, enum: ['KG', 'TONNES'], default: 'KG' },
    requestedQtyKg: { type: Number, required: true, min: 1 }, // never changes
    revisedQtyKg: { type: Number, min: 0 },                   // set with the customer's agreement
    revisedAgreement: {
      note: String,
      at: Date,
      by: { type: ObjectId, ref: 'User' },
    },
    criteria: { type: String, trim: true },
    desiredDate: { type: Date, required: true },
    deliveryPlace: { type: String, required: true, trim: true },

    assignedAgent: { type: ObjectId, ref: 'User' },
    status: { type: String, enum: SUPPLY_STATUSES, default: 'RECEIVED' },

    confirmedAt: Date,
    cancelledAt: Date,
    cancelReason: String,

    reception: {
      receivedAt: Date,
      deliveredQtyKg: Number,
      acceptedQtyKg: Number,
      rejectedQtyKg: Number,
      note: String,
      recordedBy: { type: ObjectId, ref: 'User' },
    },

    history: [
      {
        action: String, // SUBMITTED, ASSIGNED, STATUS, ALLOCATION, RECEPTION…
        from: String,
        to: String,
        by: { type: ObjectId, ref: 'User' },
        at: { type: Date, default: Date.now },
        note: String,
      },
    ],
  },
  { timestamps: true }
);

supplyRequestSchema.index({ transformer: 1, createdAt: -1 });
supplyRequestSchema.index({ status: 1, createdAt: -1 });
supplyRequestSchema.index({ assignedAgent: 1, status: 1 });

supplyRequestSchema.statics.STATUSES = SUPPLY_STATUSES;

module.exports = mongoose.model('SupplyRequest', supplyRequestSchema);
