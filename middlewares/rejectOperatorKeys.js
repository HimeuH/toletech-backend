// Rejects request data carrying MongoDB operator keys ($ne, $gt, $where…),
// object values in URL query/route params, or route segments carrying operators.
// Without this, a body like { "code": { "$ne": "" } } or query ?email[$ne]=x
// is passed straight into Mongoose filters (sanitizeFilter is off by default).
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

// Query parameters must never contain nested objects (extended parser) or
// bracketed object/operator keys (Express 5 simple parser: e.g. ?email[$ne]=x, ?location[city]=Dakar).
function hasSuspiciousQuery(query) {
  if (!query || typeof query !== 'object' || Buffer.isBuffer(query)) return false;
  for (const [key, val] of Object.entries(query)) {
    if (key.startsWith('$') || key.includes('[$') || /\[[^\]]*\]/.test(key)) return true;
    if (val === null) continue;
    if (typeof val === 'string' && val.startsWith('$')) return true;
    if (Array.isArray(val)) {
      if (val.some((item) => item !== null && (typeof item === 'object' || (typeof item === 'string' && item.startsWith('$'))))) {
        return true;
      }
    } else if (typeof val === 'object') {
      return true;
    }
  }
  return false;
}

// Route segments must not carry Mongo operators ($ne, $where…) or JSON object payloads ({…}).
function hasSuspiciousRouteSegment(rawPath) {
  if (typeof rawPath !== 'string') return false;
  for (const segment of rawPath.split('/')) {
    if (!segment) continue;
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (decoded.startsWith('$') || decoded.includes('{') || decoded.includes('}')) {
      return true;
    }
  }
  return false;
}

module.exports = (req, res, next) => {
  if (
    hasOperatorKey(req.body) ||
    hasOperatorKey(req.query) ||
    hasOperatorKey(req.params) ||
    hasSuspiciousQuery(req.query) ||
    hasSuspiciousQuery(req.params) ||
    hasSuspiciousRouteSegment(req.path)
  ) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_ERROR',
      message: 'Requête invalide.',
    });
  }
  next();
};
