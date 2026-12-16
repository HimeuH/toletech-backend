/**
 * units.js — shared quantity/capacity unit helpers, extracted from
 * reservation.controller.js so storage.controller.js (B10 search "fits" /
 * B11 quote) can reuse the exact same conversion the reservation flow
 * already relies on for its capacity check, instead of a second copy that
 * could silently drift.
 */

// Convert a quantity to a target capacityUnit for comparison (best-effort).
function toStorageUnit(quantity, quantityUnit, capacityUnit) {
  if (!quantity || !quantityUnit || !capacityUnit) return null;
  if (quantityUnit === capacityUnit) return quantity;
  // KG ↔ TONNES
  if (quantityUnit === 'KG' && capacityUnit === 'TONNES') return quantity / 1000;
  if (quantityUnit === 'TONNES' && capacityUnit === 'KG') return quantity * 1000;
  // LITRES ↔ M3
  if (quantityUnit === 'LITRES' && capacityUnit === 'M3') return quantity / 1000;
  if (quantityUnit === 'M3' && capacityUnit === 'LITRES') return quantity * 1000;
  // Cannot compare across incompatible units (e.g. TONNES vs M2) — skip check
  return null;
}

// Haversine distance in km between two [lng, lat] points.
function distanceKm([lng1, lat1], [lng2, lat2]) {
  const toRad = deg => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// TT-15 — supply works in kg. LITRES (and anything else) cannot be converted
// and returns null: such lots are left out of the stock search.
const KG_PER_UNIT = { KG: 1, TONNES: 1000 };

function toKg(quantity, unit) {
  const factor = KG_PER_UNIT[unit];
  if (!factor || !quantity) return null;
  return quantity * factor;
}

// Same conversion as toKg, as a MongoDB expression on a Reservation document.
const quantityKgExpr = {
  $switch: {
    branches: [
      { case: { $eq: ['$quantityUnit', 'KG'] }, then: { $ifNull: ['$quantity', 0] } },
      { case: { $eq: ['$quantityUnit', 'TONNES'] }, then: { $multiply: [{ $ifNull: ['$quantity', 0] }, 1000] } },
    ],
    default: 0,
  },
};

// Lot balance still available for new allocations, in kg.
const availableKgExpr = {
  $subtract: [
    quantityKgExpr,
    { $add: [{ $ifNull: ['$allocatedQty', 0] }, { $ifNull: ['$withdrawnQty', 0] }] },
  ],
};

module.exports = { toStorageUnit, distanceKm, toKg, quantityKgExpr, availableKgExpr };
