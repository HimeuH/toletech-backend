const mongoose = require('mongoose');

const otpSchema = new mongoose.Schema({
  phone: { type: String, required: true },
  code: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  verified: { type: Boolean, default: false },
  attempts: { type: Number, default: 0 },  // wrong codes tried; deleted at OTP_MAX_ATTEMPTS
  email: { type: String },                // set when OTP is sent via email
  type: { type: String, enum: ['REGISTER', 'RESET', 'PHONE_CHANGE', 'PHONE_NEW'], default: 'REGISTER' }
});

// TTL index — MongoDB auto-deletes expired OTP docs
otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('Otp', otpSchema);
