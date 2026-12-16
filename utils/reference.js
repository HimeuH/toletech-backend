const Counter = require('../models/Counter');

// Returns the next reference for a prefix, e.g. nextReference('APP') →
// 'APP-2027-0001'. findOneAndUpdate + $inc is atomic, so two concurrent
// submissions can never receive the same number.
async function nextReference(prefix) {
  const key = `${prefix}-${new Date().getFullYear()}`;
  const counter = await Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { upsert: true, new: true }
  );
  return `${key}-${String(counter.seq).padStart(4, '0')}`;
}

module.exports = { nextReference };
