const mongoose = require('mongoose');

const { ObjectId } = mongoose.Schema.Types;

// A transport mission. Every transport goes through this model:
//  - purpose RESERVATION: farm → storage, created from a reservation
//    (booking wizard or reservation page);
//  - purpose SUPPLY: cold rooms → processor, created by the agent from a
//    supply request, one PICKUP stop per allocated lot.
//
// Status flow:
//   DRAFT → PROPOSED → ACCEPTED → IN_PROGRESS → DELIVERED
//   PROPOSED → REJECTED | EXPIRED (48h without answer)
//   DRAFT | PROPOSED | ACCEPTED → CANCELLED (before any stop is done)
// DRAFT is a reservation mission waiting for the reservation to be confirmed;
// the transporter never sees it.
const MISSION_STATUSES = ['DRAFT', 'PROPOSED', 'ACCEPTED', 'IN_PROGRESS', 'DELIVERED', 'REJECTED', 'CANCELLED', 'EXPIRED'];

const stopSchema = new mongoose.Schema({
  kind: { type: String, enum: ['PICKUP', 'DROPOFF'], required: true },
  label: String,                          // farmer name, storage name or processor
  address: String,
  contactName: String,
  contactPhone: String,
  slot: Date,                             // agreed time window start
  storage: { type: ObjectId, ref: 'Storage' },
  allocation: { type: ObjectId, ref: 'SupplyAllocation' }, // SUPPLY pickups
  lotRef: String,
  plannedQtyKg: { type: Number, min: 0 },
  actualQtyKg: { type: Number, min: 0 },  // quantity actually handed over
  photo: { public_id: String, url: String },
  note: String,
  doneAt: Date,
  doneBy: { type: ObjectId, ref: 'User' },
});

const missionSchema = new mongoose.Schema(
  {
    reference: { type: String, unique: true, required: true },
    purpose: { type: String, enum: ['RESERVATION', 'SUPPLY'], required: true },
    reservation: { type: ObjectId, ref: 'Reservation' },
    supplyRequest: { type: ObjectId, ref: 'SupplyRequest' },
    transporter: { type: ObjectId, ref: 'User', required: true },
    createdBy: { type: ObjectId, ref: 'User' },
    status: { type: String, enum: MISSION_STATUSES, default: 'DRAFT' },

    proposedFee: { type: Number, default: 0, min: 0 }, // XOF, integer
    fee: { type: Number, default: 0, min: 0 },         // locked when accepted

    stops: [stopSchema],

    requestedAt: Date,
    expiresAt: Date,
    acceptedAt: Date,
    rejectedAt: Date,
    rejectionNote: String,
    rejectionReasonCode: String,
    startedAt: Date,
    deliveredAt: Date,
    cancelledAt: Date,
    cancelReason: String,

    history: [
      {
        status: String,
        by: { type: ObjectId, ref: 'User' },
        at: { type: Date, default: Date.now },
        note: String,
      },
    ],
  },
  { timestamps: true }
);

missionSchema.index({ transporter: 1, status: 1 });
missionSchema.index({ reservation: 1 });
missionSchema.index({ supplyRequest: 1 });
missionSchema.index({ status: 1, expiresAt: 1 });

missionSchema.statics.STATUSES = MISSION_STATUSES;

module.exports = mongoose.model('Mission', missionSchema);
