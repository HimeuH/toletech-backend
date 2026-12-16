/**
 * condition.js — suivi de l'état de la marchandise par constats photo.
 *
 * Chaque passage de main est documenté par un constat (photos + quantité + observations) pris
 * par la partie qui reçoit ou qui garde la marchandise :
 *
 *   DEPOT       l'agriculteur, à la réservation : l'état « avant »
 *   ENLEVEMENT  le transporteur, au chargement chez l'agriculteur      (si transport)
 *   LIVRAISON   le transporteur, à l'arrivée à l'entrepôt              (si transport)
 *   ENTREE      le propriétaire, à la réception : l'état de référence
 *   SORTIE      le propriétaire, à la remise
 *
 * Toletech ne juge pas si des conditions conviennent à un produit. Les conditions convenues
 * (température, humidité, durée) sont figées sur la réservation ; à la sortie on attend l'état
 * constaté à l'entrée, et ce sont les photos, mises côte à côte, qui tranchent.
 *
 * La partie qui a remis la marchandise valide ou conteste chaque constat. Sans réponse sous
 * 48 h, le constat est réputé accepté. Une contestation ouvre un litige.
 *
 * Module pur (aucun accès base ni réseau) : tout ce qui décide est ici et testé à part.
 */

const STAGES = ['DEPOT', 'ENLEVEMENT', 'LIVRAISON', 'ENTREE', 'SORTIE'];

// actor : qui prend le constat ; reviewer : qui le valide (null = constat de départ, rien à valider)
const STAGE_RULES = {
  DEPOT: { actor: 'farmer', reviewer: null, transportOnly: false },
  ENLEVEMENT: { actor: 'transporter', reviewer: 'farmer', transportOnly: true },
  LIVRAISON: { actor: 'transporter', reviewer: 'owner', transportOnly: true },
  ENTREE: { actor: 'owner', reviewer: 'farmer', transportOnly: false },
  SORTIE: { actor: 'owner', reviewer: 'farmer', transportOnly: false },
};

const MIN_PHOTOS = 2;
const MAX_PHOTOS = 8;
const REVIEW_WINDOW_MS = 48 * 60 * 60 * 1000;
// Écart de température relevée toléré par rapport à la consigne convenue
const TEMPERATURE_TOLERANCE_C = 2;
const MAX_OBSERVATIONS = 1000;

const idOf = (v) => (v && (v._id ?? v)).toString();
const same = (a, b) => !!a && !!b && idOf(a) === idOf(b);

/** Rôles de l'utilisateur vis-à-vis de cette réservation : farmer, transporter, owner. */
function partiesOf(reservation, userId) {
  const roles = [];
  if (same(reservation.user, userId)) roles.push('farmer');
  if (same(reservation.transporter, userId)) roles.push('transporter');
  if (same(reservation.storage?.owner, userId)) roles.push('owner');
  return roles;
}

/** Identifiant de la partie qui tient ce rôle sur la réservation (null si personne). */
function actorIdOf(reservation, role) {
  const v = { farmer: reservation.user, transporter: reservation.transporter, owner: reservation.storage?.owner }[role];
  return v ? idOf(v) : null;
}

/** Le transport fait partie du parcours une fois un transporteur engagé. */
function hasTransport(reservation) {
  return !!reservation.needsTransport && !!reservation.transporter
    && ['ACCEPTÉ', 'LIVRÉ'].includes(reservation.transportStatus);
}

/** Étapes attendues pour cette réservation, dans l'ordre. */
function requiredStages(reservation) {
  return STAGES.filter((s) => !STAGE_RULES[s].transportOnly || hasTransport(reservation));
}

const checkpointOf = (reservation, stage) => (reservation.checkpoints || []).find((c) => c.stage === stage) || null;

/**
 * Le constat de cette étape peut-il être pris maintenant par cet utilisateur ?
 * Retourne null si oui, sinon { code, message, status }.
 */
function canRecord(reservation, stage, userId) {
  const rule = STAGE_RULES[stage];
  if (!rule) return { status: 400, code: 'UNKNOWN_STAGE', message: 'Étape inconnue' };

  if (!partiesOf(reservation, userId).includes(rule.actor)) {
    const who = { farmer: "l'agriculteur", transporter: 'le transporteur', owner: "le propriétaire de l'espace" }[rule.actor];
    return { status: 403, code: 'NOT_YOUR_STAGE', message: `Ce constat est pris par ${who}` };
  }
  if (checkpointOf(reservation, stage)) {
    return { status: 409, code: 'ALREADY_RECORDED', message: 'Ce constat a déjà été enregistré' };
  }
  if (rule.transportOnly && !hasTransport(reservation)) {
    return { status: 409, code: 'NO_TRANSPORT', message: "Aucun transport n'est engagé sur cette réservation" };
  }

  // Dépôt : dès la demande, y compris approuvée mais pas encore payée. Ensuite : réservation payée ;
  // un litige en cours n'arrête pas le passage physique de la marchandise.
  const okStatus = stage === 'DEPOT' ? ['EN_ATTENTE', 'APPROUVÉ', 'CONFIRMÉ'] : ['CONFIRMÉ', 'LITIGE'];
  if (!okStatus.includes(reservation.status)) {
    return { status: 409, code: 'BAD_STATUS', message: "La réservation n'est pas à une étape qui permet ce constat" };
  }

  const need = (prev, message) => (checkpointOf(reservation, prev) ? null : { status: 409, code: 'PREVIOUS_MISSING', message });
  switch (stage) {
    case 'ENLEVEMENT':
      if (reservation.transportStatus !== 'ACCEPTÉ') return { status: 409, code: 'BAD_STATUS', message: "La mission de transport n'est pas en cours" };
      return need('DEPOT', "Les photos de l'agriculteur doivent être prises avant l'enlèvement");
    case 'LIVRAISON':
      if (reservation.transportStatus !== 'ACCEPTÉ') return { status: 409, code: 'BAD_STATUS', message: "La mission de transport n'est pas en cours" };
      return need('ENLEVEMENT', "Le constat d'enlèvement doit être pris avant la livraison");
    case 'ENTREE':
      // Livraison confirmée par l'ancien flux (sans constat) : l'entrée reste possible, la livraison est marquée non documentée
      if (hasTransport(reservation) && reservation.transportStatus !== 'LIVRÉ') {
        return { status: 409, code: 'PREVIOUS_MISSING', message: "La marchandise n'a pas encore été livrée" };
      }
      return need('DEPOT', "Les photos de l'agriculteur doivent être prises avant l'entrée");
    case 'SORTIE':
      return need('ENTREE', "Le constat d'entrée doit être pris avant la sortie");
    default:
      return null;
  }
}

const num = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));

/**
 * Valide et normalise les champs d'un constat (hors photos). Retourne { value } ou { error }.
 */
function parseCheckpointInput(body, photoCount) {
  if (photoCount < MIN_PHOTOS) return { error: `Ajoutez au moins ${MIN_PHOTOS} photos de la marchandise` };
  if (photoCount > MAX_PHOTOS) return { error: `${MAX_PHOTOS} photos au maximum par constat` };

  const quantity = num(body.quantity);
  if (quantity !== undefined && (!Number.isFinite(quantity) || quantity < 0)) return { error: 'Quantité invalide' };
  const quantityUnit = body.quantityUnit || undefined;
  if (quantityUnit && !['KG', 'TONNES', 'LITRES', 'SACS'].includes(quantityUnit)) return { error: 'Unité invalide' };
  if (quantity !== undefined && !quantityUnit) return { error: "Précisez l'unité de la quantité" };
  const bagKg = num(body.bagKg);
  if (bagKg !== undefined && (!Number.isFinite(bagKg) || bagKg <= 0 || bagKg > 200)) return { error: 'Poids par sac invalide' };

  const temperatureC = num(body.temperatureC);
  if (temperatureC !== undefined && (!Number.isFinite(temperatureC) || temperatureC < -40 || temperatureC > 60)) {
    return { error: 'Température invalide' };
  }
  const humidityPct = num(body.humidityPct);
  if (humidityPct !== undefined && (!Number.isFinite(humidityPct) || humidityPct < 0 || humidityPct > 100)) {
    return { error: 'Humidité invalide' };
  }

  const observations = typeof body.observations === 'string' ? body.observations.trim().slice(0, MAX_OBSERVATIONS) : '';

  let takenAt;
  if (body.takenAt) {
    const d = new Date(body.takenAt);
    if (Number.isNaN(d.getTime())) return { error: 'Date de prise de vue invalide' };
    takenAt = d;
  }

  return { value: { quantity, quantityUnit, bagKg, temperatureC, humidityPct, observations, takenAt } };
}

/** Quantité ramenée en kg pour comparer deux constats (null si impossible : litres, sacs sans poids). */
function toKg(quantity, unit, bagKg) {
  if (quantity === undefined || quantity === null) return null;
  if (unit === 'KG') return quantity;
  if (unit === 'TONNES') return quantity * 1000;
  if (unit === 'SACS' && bagKg) return quantity * bagKg;
  return null;
}

/** Conditions convenues, figées à la réservation à partir de la consigne déclarée de l'espace. */
function agreedConditionsFrom(storage, reservedFrom, reservedTo) {
  const from = new Date(reservedFrom);
  const to = new Date(reservedTo);
  const durationDays = Math.max(1, Math.round((to - from) / 86400000));
  return {
    temperatureC: storage?.conditions?.temperatureC ?? undefined,
    humidityPct: storage?.conditions?.humidityPct ?? undefined,
    durationDays,
    storageType: storage?.storageType,
    fixedAt: new Date(),
  };
}

/** Écart entre deux constats : quantité, durée écoulée. */
function compare(prev, next) {
  if (!prev || !next) return null;
  const a = toKg(prev.quantity, prev.quantityUnit, prev.bagKg);
  const b = toKg(next.quantity, next.quantityUnit, next.bagKg);
  const days = Math.max(0, (new Date(next.at) - new Date(prev.at)) / 86400000);
  const out = { from: prev.stage, to: next.stage, elapsedDays: Math.round(days * 10) / 10 };
  if (a !== null && b !== null && a > 0) {
    out.quantityKg = { before: a, after: b, delta: Math.round((b - a) * 100) / 100, deltaPct: Math.round(((b - a) / a) * 1000) / 10 };
  }
  return out;
}

/** Relevé de température d'un constat face à la consigne convenue. */
function temperatureCheck(checkpoint, agreed) {
  if (checkpoint?.temperatureC === undefined || checkpoint?.temperatureC === null) return null;
  if (agreed?.temperatureC === undefined || agreed?.temperatureC === null) return { reading: checkpoint.temperatureC };
  const deviation = Math.round((checkpoint.temperatureC - agreed.temperatureC) * 10) / 10;
  return { reading: checkpoint.temperatureC, agreed: agreed.temperatureC, deviation, withinTolerance: Math.abs(deviation) <= TEMPERATURE_TOLERANCE_C };
}

/** État de validation d'un constat à l'instant `now`. */
function reviewState(stage, checkpoint, now = new Date()) {
  if (!checkpoint) return null;
  if (!STAGE_RULES[stage].reviewer) return { status: 'SANS_OBJET' };
  const r = checkpoint.review || {};
  if (r.status === 'ACCEPTÉ' || r.status === 'CONTESTÉ') return { status: r.status, at: r.at, note: r.note, by: r.by };
  const deadline = new Date(new Date(checkpoint.at).getTime() + REVIEW_WINDOW_MS);
  if (now >= deadline) return { status: 'ACCEPTÉ_TACITE', at: deadline };
  return { status: 'EN_ATTENTE', deadline };
}

/** Le constat peut-il être validé ou contesté par cet utilisateur ? null si oui. */
function canReview(reservation, stage, userId, now = new Date()) {
  const rule = STAGE_RULES[stage];
  if (!rule) return { status: 400, code: 'UNKNOWN_STAGE', message: 'Étape inconnue' };
  const cp = checkpointOf(reservation, stage);
  if (!cp) return { status: 404, code: 'NOT_RECORDED', message: "Ce constat n'a pas encore été pris" };
  if (!rule.reviewer) return { status: 409, code: 'NOTHING_TO_REVIEW', message: "Ce constat n'a pas à être validé" };
  if (!partiesOf(reservation, userId).includes(rule.reviewer)) {
    return { status: 403, code: 'NOT_YOUR_REVIEW', message: "Ce constat est validé par la partie qui a remis la marchandise" };
  }
  const state = reviewState(stage, cp, now);
  if (state.status !== 'EN_ATTENTE') {
    return { status: 409, code: 'REVIEW_CLOSED', message: state.status === 'ACCEPTÉ_TACITE' ? 'Le délai de 48 h pour répondre est passé' : 'Ce constat a déjà reçu une réponse' };
  }
  return null;
}

/**
 * Le suivi complet : conditions convenues, chaque étape attendue avec son constat, la comparaison
 * avec le constat précédent, l'état de validation et ce que l'utilisateur peut faire.
 */
function buildTimeline(reservation, userId, now = new Date()) {
  const stages = requiredStages(reservation);
  const agreed = reservation.agreedConditions || null;
  const mine = userId ? partiesOf(reservation, userId) : [];
  let prev = null;
  let blocked = false;

  const steps = stages.map((stage) => {
    const rule = STAGE_RULES[stage];
    const cp = checkpointOf(reservation, stage);
    let state;
    if (cp) state = 'FAIT';
    else if (stage === 'LIVRAISON' && reservation.transportStatus === 'LIVRÉ') state = 'NON_DOCUMENTÉ';
    else if (blocked) state = 'À_VENIR';
    else {
      // À faire : la partie qui prend ce constat pourrait le faire dès maintenant
      const actorId = actorIdOf(reservation, rule.actor);
      state = actorId && !canRecord(reservation, stage, actorId) ? 'À_FAIRE' : 'À_VENIR';
    }
    if (!cp && state !== 'NON_DOCUMENTÉ') blocked = true;

    const step = {
      stage,
      actor: rule.actor,
      reviewer: rule.reviewer,
      state,
      checkpoint: cp || null,
      review: reviewState(stage, cp, now),
      comparison: cp ? compare(prev, cp) : null,
      temperature: cp ? temperatureCheck(cp, agreed) : null,
      canRecord: !!userId && !cp && !canRecord(reservation, stage, userId),
      canReview: !!userId && !!cp && !canReview(reservation, stage, userId, now),
    };
    if (cp) prev = cp;
    return step;
  });

  // L'entrée face à la sortie : la comparaison qui tranche
  const entry = checkpointOf(reservation, 'ENTREE');
  const exit = checkpointOf(reservation, 'SORTIE');

  return {
    agreedConditions: agreed,
    you: mine,
    steps,
    entryVsExit: entry && exit ? { ...compare(entry, exit), temperature: temperatureCheck(exit, agreed) } : null,
    contested: steps.some((s) => s.review?.status === 'CONTESTÉ'),
    complete: steps.every((s) => s.state === 'FAIT' || s.state === 'NON_DOCUMENTÉ'),
  };
}

module.exports = {
  STAGES, STAGE_RULES, MIN_PHOTOS, MAX_PHOTOS, REVIEW_WINDOW_MS, TEMPERATURE_TOLERANCE_C,
  partiesOf, hasTransport, requiredStages, checkpointOf, canRecord, canReview, parseCheckpointInput,
  toKg, agreedConditionsFrom, compare, temperatureCheck, reviewState, buildTimeline,
};
