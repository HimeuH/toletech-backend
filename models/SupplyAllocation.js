const mongoose = require('mongoose');

const { ObjectId } = mongoose.Schema.Types;

// One stored lot (a Reservation) attached to a supply request.
//
// Status flow:
//   PROPOSED  — attached, counted in the coverage, lot balance untouched;
//   ALLOCATED — farmer confirmed + stock verified + customer agreed: the
//               quantity is reserved on the lot (Reservation.allocatedQty);
//   COLLECTED — picked up: allocatedQty → withdrawnQty on the lot;
//   RELEASED  — detached or request cancelled before pickup.
const ALLOCATION_STATUSES = ['PROPOSED', 'ALLOCATED', 'COLLECTED', 'RELEASED'];

const supplyAllocationSchema = new mongoose.Schema(
  {
    supplyRequest: { type: ObjectId, ref: 'SupplyRequest', required: true },
    reservation: { type: ObjectId, ref: 'Reservation', required: true }, // the lot
    lotRef: String,
    farmer: { type: ObjectId, ref: 'User' },
    storage: { type: ObjectId, ref: 'Storage' },
    product: String,

    quantityKg: { type: Number, required: true, min: 1 },
    agreedPricePerKg: { type: Number, min: 0 }, // XOF, informative (no payment in the MVP)
    criteriaChecked: String,                    // maturity, size… as verified
    conditions: String,                         // anything the farmer reported
    availableFrom: Date,
    pickupPlace: String,
    pickupSlot: Date,
    farmerConfirmedAt: Date,
    stockVerifiedAt: Date,

    status: { type: String, enum: ALLOCATION_STATUSES, default: 'PROPOSED' },
    allocatedAt: Date,
    allocatedBy: { type: ObjectId, ref: 'User' },
    releasedAt: Date,
    releaseReason: String,
    releasedBy: { type: ObjectId, ref: 'User' },

    collectedQtyKg: Number,
    collectedAt: Date,

    deliveredQtyKg: Number,
    acceptedQtyKg: Number,
    rejectedQtyKg: Number,
    rejectReason: String,
    rejectFollowUp: { type: String, enum: ['RETURNED_TO_STORAGE', 'LEFT_WITH_PROCESSOR', 'DISCARDED'] },

    createdBy: { type: ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

supplyAllocationSchema.index({ supplyRequest: 1 });
supplyAllocationSchema.index({ reservation: 1, status: 1 });

supplyAllocationSchema.statics.STATUSES = ALLOCATION_STATUSES;

module.exports = mongoose.model('SupplyAllocation', supplyAllocationSchema);
