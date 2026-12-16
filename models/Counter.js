const mongoose = require('mongoose');

// Atomic sequences for human-readable references (APP-2027-0001, M-2027-0001,
// LOT-2027-0001). One document per prefix and year; see utils/reference.js.
const counterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, default: 0 },
  },
  { versionKey: false }
);

module.exports = mongoose.model('Counter', counterSchema);
