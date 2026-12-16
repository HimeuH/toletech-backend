/**
 * transportExpiryJob.js — Auto-expire transport missions left unanswered.
 *
 * A PROPOSED mission whose 48h window is over becomes EXPIRED; the farmer
 * (reservation) or the agent (supply request) is told and can ask another
 * transporter.
 *
 * Runs every hour. Registered in server.js.
 */
const cron = require('node-cron');
const Mission = require('../models/Mission');
const { afterExpired } = require('./missions');

async function runTransportExpiryJob() {
  const now = new Date();
  const due = await Mission.find({ status: 'PROPOSED', expiresAt: { $lte: now } }).select('_id');
  if (!due.length) return;

  console.log(`[transportExpiryJob] Expiring ${due.length} mission(s)`);

  for (const { _id } of due) {
    // Conditional on the status: a transporter accepting at the same moment wins.
    const expired = await Mission.findOneAndUpdate(
      { _id, status: 'PROPOSED' },
      {
        $set: { status: 'EXPIRED', rejectedAt: now, rejectionNote: 'Aucune réponse du transporteur dans les 48h' },
        $unset: { expiresAt: 1 },
        $push: { history: { status: 'EXPIRED', at: now, note: 'Aucune réponse dans les 48h' } },
      },
      { new: true }
    );
    if (expired) {
      await afterExpired(expired).catch(err => console.error('[transportExpiryJob] notify error:', err.message));
    }
  }
}

// Run every hour
cron.schedule('0 * * * *', () => {
  runTransportExpiryJob().catch(err =>
    console.error('[transportExpiryJob]', err.message)
  );
});

module.exports = { runTransportExpiryJob };
