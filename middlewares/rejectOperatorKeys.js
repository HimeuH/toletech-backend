// Rejects request data carrying MongoDB operator keys ($ne, $gt, $where…).
// Without this, a body like { "code": { "$ne": "" } } is passed straight into
// Mongoose filters (sanitizeFilter is off by default) and matches any document.
const MAX_DEPTH = 10;

function hasOperatorKey(value, depth = 0) {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return false;
  if (Buffer.isBuffer(value)) return false; // raw webhook bodies
  for (const key of Object.keys(value)) {
    if (key.startsWith('$')) return true;
    if (hasOperatorKey(value[key], depth + 1)) return true;
  }
  return false;
}

module.exports = (req, res, next) => {
  if (hasOperatorKey(req.body) || hasOperatorKey(req.query) || hasOperatorKey(req.params)) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_ERROR',
      message: 'Requête invalide.',
    });
  }
  next();
};
