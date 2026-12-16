/**
 * What a user's profile is still missing, per role — one source for the
 * profile gauge (GET /auth/me → completion), the "Complétez votre profil"
 * item of the home to-do list and the transporter mission gate.
 *
 * Only the transporter's vehicle (type + plate) is required: without it the
 * transporter is not offered to farmers and gets no mission. Everything
 * else is optional and only lowers the percentage.
 */
const has = (v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && String(v).trim() !== '');

const hasVehicle = (user) => has(user?.vehicleType) && has(user?.vehiclePlate);

// Transporters that can be shown to farmers and sent missions.
const BOOKABLE_TRANSPORTER = Object.freeze({
  roles: 'TRANSPORTEUR',
  isAvailableForTransport: true,
  vehicleType: { $nin: [null, ''] },
  vehiclePlate: { $nin: [null, ''] },
});

const COMMON = [
  { field: 'location', label: 'Localisation' },
];

const BY_ROLE = {
  AGRICULTEUR: [
    { field: 'exploitationTypes', label: "Type d'exploitation" },
    { field: 'crops', label: 'Cultures' },
  ],
  PROPRIETAIRE: [
    { field: 'companyName', label: "Nom de l'entreprise" },
    { field: 'contactPerson', label: 'Personne de contact' },
  ],
  TRANSFORMATEUR: [
    { field: 'companyName', label: "Nom de l'entreprise" },
    { field: 'contactPerson', label: 'Personne de contact' },
  ],
  TRANSPORTEUR: [
    { field: 'vehicleType', label: 'Type de véhicule', required: true },
    { field: 'vehiclePlate', label: "Plaque d'immatriculation", required: true },
    { field: 'vehicleCapacity', label: 'Capacité du véhicule' },
    { field: 'serviceZones', label: 'Zones desservies' },
  ],
};

/** → { percent, missing: [{ field, label, role?, required? }] } */
function profileCompletion(user) {
  const checks = [...COMMON];
  const seen = new Set(checks.map((c) => c.field));
  for (const role of user?.roles || []) {
    for (const c of BY_ROLE[role] || []) {
      if (seen.has(c.field)) continue;
      seen.add(c.field);
      checks.push({ ...c, role });
    }
  }
  const missing = checks.filter((c) => !has(user?.[c.field]));
  const percent = checks.length ? Math.round(((checks.length - missing.length) / checks.length) * 100) : 100;
  return { percent, missing };
}

/** "Complétez votre profil" to-do items: the vehicle first (blocking), then the rest. */
function profileTodo(user) {
  const items = [];
  const roles = user?.roles || [];
  if (roles.includes('TRANSPORTEUR') && !hasVehicle(user)) {
    items.push({
      id: 'profile-vehicle',
      type: 'PROFILE_VEHICLE',
      title: 'Ajoutez votre véhicule pour recevoir des missions',
      subtitle: 'Type de véhicule et plaque',
      link: '/profile#activite',
      priority: 'high',
      role: 'TRANSPORTEUR',
    });
  }
  const { missing } = profileCompletion(user);
  const optional = missing.filter((m) => !m.required);
  if (optional.length) {
    items.push({
      id: 'profile-complete',
      type: 'PROFILE_INCOMPLETE',
      title: 'Complétez votre profil',
      subtitle: optional.slice(0, 3).map((m) => m.label).join(', '),
      link: '/profile',
      priority: 'normal',
    });
  }
  return items;
}

module.exports = { hasVehicle, BOOKABLE_TRANSPORTER, profileCompletion, profileTodo };
