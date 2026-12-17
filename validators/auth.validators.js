const { body } = require("express-validator");
const { EXPLOITATION_TYPES, MAX_CROPS, MAX_CROP_LENGTH } = require("../utils/exploitationTypes");

const MARKETPLACE_ROLES = ["AGRICULTEUR", "PROPRIETAIRE", "TRANSFORMATEUR", "TRANSPORTEUR"];

// Optional and clearable: "" or null pass (the profile sends "" to empty a field).
const opt = (field) => body(field).optional({ values: "null" });

const stringList = (field, max, label) =>
  opt(field)
    .isArray({ max })
    .withMessage(`${label} : ${max} au maximum`)
    .custom((list) => {
      if (!list.every((v) => typeof v === "string" && v.trim() && v.trim().length <= MAX_CROP_LENGTH)) {
        throw new Error(`${label} : valeur invalide`);
      }
      return true;
    })
    .customSanitizer((list) => list.map((v) => v.trim()));

// Profile fields shared by sign-up, profile update and admin user creation.
// All optional: the transporter's vehicle is only required to receive
// missions (see utils/profileCompletion.js), not to save a profile.
const profileFieldRules = [
  opt("location").trim().isLength({ max: 120 }).withMessage("Localisation trop longue"),
  opt("exploitationTypes")
    .isArray({ max: EXPLOITATION_TYPES.length })
    .withMessage("Type d'exploitation invalide")
    .custom((list) => {
      if (!list.every((v) => EXPLOITATION_TYPES.includes(v))) throw new Error("Type d'exploitation invalide");
      return true;
    }),
  body("exploitationType").optional().trim(), // legacy single value, converted server-side
  stringList("crops", MAX_CROPS, "Cultures"),
  opt("companyName").trim().isLength({ max: 120 }).withMessage("Nom de l'entreprise trop long"),
  opt("contactPerson").trim().isLength({ max: 120 }).withMessage("Nom du contact trop long"),
  opt("companyRegistration")
    .trim()
    .toUpperCase()
    .matches(/^$|^[0-9A-Z][0-9A-Z .\/-]{3,39}$/)
    .withMessage("Numéro RCCM invalide"),
  opt("ninea")
    .trim()
    .toUpperCase()
    .matches(/^$|^[0-9A-Z][0-9A-Z .\/-]{4,24}$/)
    .withMessage("Numéro NINEA invalide"),
  opt("vehicleType").trim().isLength({ max: 60 }).withMessage("Type de véhicule trop long"),
  opt("vehiclePlate")
    .trim()
    .toUpperCase()
    .matches(/^$|^[0-9A-Z][0-9A-Z -]{2,19}$/)
    .withMessage("Plaque d'immatriculation invalide"),
  opt("vehicleCapacity")
    .custom((v) => v === "" || (Number(v) > 0 && Number(v) <= 100))
    .withMessage("La capacité doit être comprise entre 0 et 100 tonnes"),
  stringList("serviceZones", 30, "Zones desservies"),
];
exports.profileFieldRules = profileFieldRules;

exports.updateProfileRules = [
  body("name").optional().trim().notEmpty().withMessage("Le nom est requis"),
  body("email").optional().isEmail().withMessage("Adresse email invalide").normalizeEmail(),
  body("roles")
    .optional()
    .isArray({ min: 1 })
    .withMessage("Gardez au moins un rôle")
    .custom((roles) => {
      // ADMIN/AGENT are stripped by the controller (kept if already held).
      if (!roles.every((r) => [...MARKETPLACE_ROLES, "ADMIN", "AGENT"].includes(r))) throw new Error("Rôle invalide");
      return true;
    }),
  body("onboarded").optional().isBoolean().withMessage("Valeur invalide"),
  ...profileFieldRules,
];

exports.registerRules = [
  body("name").notEmpty().withMessage("Le nom est requis").trim(),
  body("email")
    .isEmail()
    .withMessage("Adresse email invalide")
    .normalizeEmail(),
  body("password")
    .isLength({ min: 6 })
    .withMessage("Le mot de passe doit contenir au moins 6 caractères"),
  body("phone")
    .notEmpty()
    .customSanitizer((value) =>
      typeof value === "string" ? value.replace(/[\s-]/g, "") : value,
    )
    // Allowed countries (E.164): SN(+221, 9 digits), CI(+225, 10 digits), ML(+223, 8 digits), GN(+224, 9 digits)
    .matches(/^(?:\+|00)?(?:221\d{9}|225\d{10}|223\d{8}|224\d{9})$/)
    .withMessage("Numéro de téléphone invalide"),
  // One role at sign-up; more can be added from the profile.
  body("roles")
    .isArray({ min: 1, max: 1 })
    .withMessage("Choisissez votre activité")
    .custom((roles) => {
      if (!roles.every((r) => MARKETPLACE_ROLES.includes(r))) throw new Error("Rôle invalide");
      return true;
    }),
  ...profileFieldRules,
];

exports.createAgentRules = [
  body('name').notEmpty().withMessage('Le nom est requis').trim(),
  body('email').isEmail().withMessage('Adresse email invalide').normalizeEmail(),
  body('phone')
    .notEmpty()
    .customSanitizer((value) =>
      typeof value === 'string' ? value.replace(/[\s-]/g, '') : value
    )
    .matches(/^(?:\+|00)?(?:221\d{9}|225\d{10}|223\d{8}|224\d{9})$/)
    .withMessage('Numéro de téléphone invalide'),
  body('assignedRegion').notEmpty().withMessage('La région assignée est requise').trim(),
  body('identificationNumber').optional().trim(),
];

// password is auto-generated — not accepted from client
exports.createUserRules = [
  body('name').notEmpty().withMessage('Le nom est requis').trim(),
  body('email').isEmail().withMessage('Adresse email invalide').normalizeEmail(),
  body('phone')
    .notEmpty()
    .customSanitizer((value) =>
      typeof value === 'string' ? value.replace(/[\s-]/g, '') : value
    )
    .matches(/^(?:\+|00)?(?:221\d{9}|225\d{10}|223\d{8}|224\d{9})$/)
    .withMessage('Numéro de téléphone invalide'),
  body('roles')
    .isArray({ min: 1 })
    .withMessage('Veuillez sélectionner au moins un rôle')
    .custom((roles) => {
      const valid = ['AGRICULTEUR', 'PROPRIETAIRE', 'TRANSFORMATEUR', 'AGENT', 'ADMIN'];
      if (!roles.every((r) => valid.includes(r))) throw new Error('Rôle invalide');
      return true;
    }),
  ...profileFieldRules,
  // AGENT
  body('assignedRegion').optional().trim(),
  body('identificationNumber').optional().trim(),
];

exports.loginRules = [
  body("password").isString().withMessage("Le mot de passe est invalide").notEmpty().withMessage("Le mot de passe est requis"),
  body().custom((value, { req }) => {
    if (!req.body.email && !req.body.phone) {
      throw new Error("L'email ou le téléphone est requis");
    }
    return true;
  }),
  body("email").optional().isString().withMessage("Adresse email invalide").isEmail().withMessage("Adresse email invalide"),
  body("phone")
    .optional()
    .isString()
    .withMessage("Numéro de téléphone invalide")
    .customSanitizer((value) =>
      typeof value === "string" ? value.replace(/[\s-]/g, "") : value,
    )
    // Allowed countries (E.164): SN(+221, 9 digits), CI(+225, 10 digits), ML(+223, 8 digits), GN(+224, 9 digits)
    .matches(/^(?:\+|00)?(?:221\d{9}|225\d{10}|223\d{8}|224\d{9})$/)
    .withMessage("Numéro de téléphone invalide"),
];
