// Règles des constats photo (utils/condition.js) — sans base de données.
const C = require('../utils/condition');

const FARMER = 'f'.repeat(24);
const OWNER = 'a'.repeat(24);
const DRIVER = 'b'.repeat(24);
const STRANGER = 'c'.repeat(24);
const T0 = new Date('2026-12-01T08:00:00Z');
const hours = (h) => new Date(T0.getTime() + h * 3600000);

const cp = (stage, extra = {}) => ({ stage, at: T0, photos: [{}, {}], ...extra });

function resa(extra = {}) {
  return {
    user: FARMER,
    storage: { owner: OWNER, name: 'Chambre A' },
    status: 'CONFIRMÉ',
    needsTransport: false,
    transportStatus: 'NONE',
    checkpoints: [],
    agreedConditions: { temperatureC: 12, durationDays: 20 },
    ...extra,
  };
}
const withTransport = (extra = {}) => resa({ needsTransport: true, transporter: DRIVER, transportStatus: 'ACCEPTÉ', ...extra });

describe('étapes attendues', () => {
  it('sans transport : dépôt, entrée, sortie', () => {
    expect(C.requiredStages(resa())).toEqual(['DEPOT', 'ENTREE', 'SORTIE']);
  });
  it('avec transport engagé : les 5 étapes', () => {
    expect(C.requiredStages(withTransport())).toEqual(['DEPOT', 'ENLEVEMENT', 'LIVRAISON', 'ENTREE', 'SORTIE']);
  });
  it('transport seulement demandé : pas encore dans le parcours', () => {
    expect(C.requiredStages(withTransport({ transportStatus: 'DEMANDÉ' }))).toEqual(['DEPOT', 'ENTREE', 'SORTIE']);
  });
});

describe('qui peut prendre quel constat', () => {
  it("le dépôt est pris par l'agriculteur, même avant confirmation", () => {
    expect(C.canRecord(resa({ status: 'EN_ATTENTE' }), 'DEPOT', FARMER)).toBeNull();
    expect(C.canRecord(resa({ status: 'APPROUVÉ' }), 'DEPOT', FARMER)).toBeNull();
    expect(C.canRecord(resa({ status: 'ANNULÉ' }), 'DEPOT', FARMER)).toMatchObject({ code: 'BAD_STATUS' });
  });
  it('un tiers ne peut rien constater', () => {
    expect(C.canRecord(resa(), 'DEPOT', STRANGER)).toMatchObject({ status: 403, code: 'NOT_YOUR_STAGE' });
  });
  it("le propriétaire ne peut pas prendre les photos de l'agriculteur", () => {
    expect(C.canRecord(resa(), 'DEPOT', OWNER)).toMatchObject({ status: 403 });
  });
  it("l'entrée exige les photos de dépôt", () => {
    expect(C.canRecord(resa(), 'ENTREE', OWNER)).toMatchObject({ status: 409, code: 'PREVIOUS_MISSING' });
    expect(C.canRecord(resa({ checkpoints: [cp('DEPOT')] }), 'ENTREE', OWNER)).toBeNull();
  });
  it("l'entrée attend une réservation confirmée", () => {
    expect(C.canRecord(resa({ status: 'EN_ATTENTE', checkpoints: [cp('DEPOT')] }), 'ENTREE', OWNER)).toMatchObject({ code: 'BAD_STATUS' });
    expect(C.canRecord(resa({ status: 'APPROUVÉ', checkpoints: [cp('DEPOT')] }), 'ENTREE', OWNER)).toMatchObject({ code: 'BAD_STATUS' });
  });
  it("un litige en cours n'empêche pas la sortie de la marchandise", () => {
    expect(C.canRecord(resa({ status: 'LITIGE', checkpoints: [cp('DEPOT'), cp('ENTREE')] }), 'SORTIE', OWNER)).toBeNull();
  });
  it("la sortie exige l'entrée", () => {
    expect(C.canRecord(resa({ checkpoints: [cp('DEPOT')] }), 'SORTIE', OWNER)).toMatchObject({ code: 'PREVIOUS_MISSING' });
    expect(C.canRecord(resa({ checkpoints: [cp('DEPOT'), cp('ENTREE')] }), 'SORTIE', OWNER)).toBeNull();
  });
  it('un constat ne se prend qu’une fois', () => {
    expect(C.canRecord(resa({ checkpoints: [cp('DEPOT')] }), 'DEPOT', FARMER)).toMatchObject({ status: 409, code: 'ALREADY_RECORDED' });
  });
  it("transport : enlèvement après le dépôt, livraison après l'enlèvement", () => {
    expect(C.canRecord(withTransport(), 'ENLEVEMENT', DRIVER)).toMatchObject({ code: 'PREVIOUS_MISSING' });
    expect(C.canRecord(withTransport({ checkpoints: [cp('DEPOT')] }), 'ENLEVEMENT', DRIVER)).toBeNull();
    expect(C.canRecord(withTransport({ checkpoints: [cp('DEPOT')] }), 'LIVRAISON', DRIVER)).toMatchObject({ code: 'PREVIOUS_MISSING' });
    expect(C.canRecord(withTransport({ checkpoints: [cp('DEPOT'), cp('ENLEVEMENT')] }), 'LIVRAISON', DRIVER)).toBeNull();
  });
  it("transport : pas d'entrée tant que la marchandise n'est pas livrée", () => {
    const r = withTransport({ checkpoints: [cp('DEPOT'), cp('ENLEVEMENT')] });
    expect(C.canRecord(r, 'ENTREE', OWNER)).toMatchObject({ code: 'PREVIOUS_MISSING' });
    expect(C.canRecord({ ...r, transportStatus: 'LIVRÉ' }, 'ENTREE', OWNER)).toBeNull();
  });
  it("pas de constat de transport sans transport engagé", () => {
    expect(C.canRecord(resa({ transporter: DRIVER, checkpoints: [cp('DEPOT')] }), 'ENLEVEMENT', DRIVER)).toMatchObject({ code: 'NO_TRANSPORT' });
  });
  it('étape inconnue', () => {
    expect(C.canRecord(resa(), 'AUTRE', FARMER)).toMatchObject({ status: 400 });
  });
  it('fonctionne avec des documents peuplés ({ _id })', () => {
    const r = resa({ user: { _id: FARMER }, storage: { owner: { _id: OWNER } } });
    expect(C.partiesOf(r, FARMER)).toEqual(['farmer']);
    expect(C.partiesOf(r, OWNER)).toEqual(['owner']);
  });
});

describe('champs du constat', () => {
  it('2 photos au minimum, 8 au maximum', () => {
    expect(C.parseCheckpointInput({}, 1).error).toMatch(/au moins 2/);
    expect(C.parseCheckpointInput({}, 9).error).toMatch(/8 photos/);
    expect(C.parseCheckpointInput({}, 2).value).toBeDefined();
  });
  it('convertit les champs multipart (chaînes) et vérifie les bornes', () => {
    const { value } = C.parseCheckpointInput({ quantity: '96', quantityUnit: 'SACS', bagKg: '50', temperatureC: '-1.5', humidityPct: '88' }, 3);
    expect(value).toMatchObject({ quantity: 96, quantityUnit: 'SACS', bagKg: 50, temperatureC: -1.5, humidityPct: 88 });
    expect(C.parseCheckpointInput({ temperatureC: '90' }, 2).error).toMatch(/Température/);
    expect(C.parseCheckpointInput({ humidityPct: '120' }, 2).error).toMatch(/Humidité/);
    expect(C.parseCheckpointInput({ quantity: '-3', quantityUnit: 'KG' }, 2).error).toMatch(/Quantité/);
    expect(C.parseCheckpointInput({ quantity: '3' }, 2).error).toMatch(/unité/);
    expect(C.parseCheckpointInput({ takenAt: 'pas une date' }, 2).error).toMatch(/Date/);
  });
  it('coupe les observations trop longues', () => {
    expect(C.parseCheckpointInput({ observations: 'x'.repeat(5000) }, 2).value.observations).toHaveLength(1000);
  });
});

describe('comparaisons', () => {
  it('quantités ramenées en kg, sacs compris', () => {
    expect(C.toKg(4.8, 'TONNES')).toBe(4800);
    expect(C.toKg(96, 'SACS', 50)).toBe(4800);
    expect(C.toKg(96, 'SACS')).toBeNull();
    expect(C.toKg(200, 'LITRES')).toBeNull();
  });
  it("écart de quantité et durée entre l'entrée et la sortie", () => {
    const entry = cp('ENTREE', { quantity: 4.8, quantityUnit: 'TONNES', at: T0 });
    const exit = cp('SORTIE', { quantity: 92, quantityUnit: 'SACS', bagKg: 50, at: hours(24 * 20) });
    expect(C.compare(entry, exit)).toEqual({
      from: 'ENTREE', to: 'SORTIE', elapsedDays: 20,
      quantityKg: { before: 4800, after: 4600, delta: -200, deltaPct: -4.2 },
    });
  });
  it('pas de quantité comparable : seulement la durée', () => {
    expect(C.compare(cp('ENTREE'), cp('SORTIE', { at: hours(48) }))).toEqual({ from: 'ENTREE', to: 'SORTIE', elapsedDays: 2 });
  });
  it('relevé de température face à la consigne convenue (±2 °C)', () => {
    expect(C.temperatureCheck({ temperatureC: 13.5 }, { temperatureC: 12 })).toEqual({ reading: 13.5, agreed: 12, deviation: 1.5, withinTolerance: true });
    expect(C.temperatureCheck({ temperatureC: 15 }, { temperatureC: 12 })).toMatchObject({ deviation: 3, withinTolerance: false });
    expect(C.temperatureCheck({ temperatureC: 8 }, {})).toEqual({ reading: 8 });
    expect(C.temperatureCheck({}, { temperatureC: 12 })).toBeNull();
  });
  it('conditions convenues figées depuis la consigne de l’espace', () => {
    const a = C.agreedConditionsFrom({ storageType: 'CHAMBRE_FROIDE', conditions: { temperatureC: -5, humidityPct: 90 } }, '2026-12-01', '2026-12-21');
    expect(a).toMatchObject({ temperatureC: -5, humidityPct: 90, durationDays: 20, storageType: 'CHAMBRE_FROIDE' });
  });
});

describe('validation des constats', () => {
  const r = () => resa({ checkpoints: [cp('DEPOT'), cp('ENTREE')] });
  it("l'entrée est validée par l'agriculteur, pas par le propriétaire", () => {
    expect(C.canReview(r(), 'ENTREE', FARMER, hours(1))).toBeNull();
    expect(C.canReview(r(), 'ENTREE', OWNER, hours(1))).toMatchObject({ status: 403 });
  });
  it('le dépôt n’a rien à valider', () => {
    expect(C.canReview(r(), 'DEPOT', FARMER, hours(1))).toMatchObject({ code: 'NOTHING_TO_REVIEW' });
    expect(C.reviewState('DEPOT', cp('DEPOT'))).toEqual({ status: 'SANS_OBJET' });
  });
  it('48 h sans réponse : accepté tacitement, plus de contestation possible', () => {
    expect(C.reviewState('ENTREE', cp('ENTREE'), hours(47)).status).toBe('EN_ATTENTE');
    expect(C.reviewState('ENTREE', cp('ENTREE'), hours(48)).status).toBe('ACCEPTÉ_TACITE');
    expect(C.canReview(r(), 'ENTREE', FARMER, hours(49))).toMatchObject({ code: 'REVIEW_CLOSED' });
  });
  it('une réponse donnée est définitive', () => {
    const done = resa({ checkpoints: [cp('DEPOT'), cp('ENTREE', { review: { status: 'CONTESTÉ', note: 'sacs mouillés' } })] });
    expect(C.reviewState('ENTREE', C.checkpointOf(done, 'ENTREE'), hours(1))).toMatchObject({ status: 'CONTESTÉ', note: 'sacs mouillés' });
    expect(C.canReview(done, 'ENTREE', FARMER, hours(1))).toMatchObject({ code: 'REVIEW_CLOSED' });
  });
  it("la livraison est validée par le propriétaire, l'enlèvement par l'agriculteur", () => {
    const t = withTransport({ checkpoints: [cp('DEPOT'), cp('ENLEVEMENT'), cp('LIVRAISON')] });
    expect(C.canReview(t, 'ENLEVEMENT', FARMER, hours(1))).toBeNull();
    expect(C.canReview(t, 'LIVRAISON', OWNER, hours(1))).toBeNull();
    expect(C.canReview(t, 'LIVRAISON', FARMER, hours(1))).toMatchObject({ status: 403 });
  });
});

describe('suivi complet', () => {
  it('au départ : le dépôt est à faire, le reste à venir', () => {
    const t = C.buildTimeline(resa({ status: 'EN_ATTENTE' }), FARMER, hours(1));
    expect(t.steps.map((s) => [s.stage, s.state])).toEqual([['DEPOT', 'À_FAIRE'], ['ENTREE', 'À_VENIR'], ['SORTIE', 'À_VENIR']]);
    expect(t.steps[0].canRecord).toBe(true);
    expect(t.you).toEqual(['farmer']);
    expect(t.complete).toBe(false);
  });
  it("vu du propriétaire après le dépôt : l'entrée est à faire et c'est à lui", () => {
    const t = C.buildTimeline(resa({ checkpoints: [cp('DEPOT')] }), OWNER, hours(1));
    expect(t.steps[1]).toMatchObject({ stage: 'ENTREE', state: 'À_FAIRE', canRecord: true });
  });
  it('parcours complet : entrée face à sortie, avec le relevé de température', () => {
    const r = resa({
      checkpoints: [
        cp('DEPOT', { quantity: 100, quantityUnit: 'SACS', bagKg: 50 }),
        cp('ENTREE', { quantity: 5, quantityUnit: 'TONNES', at: hours(24) }),
        cp('SORTIE', { quantity: 4.9, quantityUnit: 'TONNES', temperatureC: 12.5, at: hours(24 * 21) }),
      ],
    });
    const t = C.buildTimeline(r, FARMER, hours(24 * 21 + 1));
    expect(t.complete).toBe(true);
    expect(t.entryVsExit).toMatchObject({ elapsedDays: 20, quantityKg: { delta: -100, deltaPct: -2 }, temperature: { deviation: 0.5, withinTolerance: true } });
    expect(t.steps[2]).toMatchObject({ canReview: true, review: { status: 'EN_ATTENTE' } });
  });
  it('livraison confirmée par l’ancien flux : non documentée, le parcours continue', () => {
    const r = withTransport({ transportStatus: 'LIVRÉ', checkpoints: [cp('DEPOT'), cp('ENLEVEMENT')] });
    const t = C.buildTimeline(r, OWNER, hours(1));
    expect(t.steps.map((s) => s.state)).toEqual(['FAIT', 'FAIT', 'NON_DOCUMENTÉ', 'À_FAIRE', 'À_VENIR']);
  });
  it('signale une contestation', () => {
    const r = resa({ checkpoints: [cp('DEPOT'), cp('ENTREE', { review: { status: 'CONTESTÉ', note: 'x' } })] });
    expect(C.buildTimeline(r, FARMER, hours(1)).contested).toBe(true);
  });
});
