const express = require('express');
const router = express.Router();
const authController = require('../controllers/auth.controller');
const { isAuthenticatedUser, authorizeRoles } = require('../middlewares/auth');
const validate = require('../middlewares/validate');
const { registerRules, loginRules, createAgentRules, updateProfileRules } = require('../validators/auth.validators');

router.post('/register', registerRules, validate, authController.registerUser);
router.post('/login', loginRules, validate, authController.loginUser);
router.post('/verify-otp', authController.verifyOtp);
router.post('/resend-otp', authController.resendOtp);
router.post('/password/forgot', authController.forgotPassword);
router.post('/password/verify-reset-otp', authController.verifyResetOtp);
router.put('/password/reset', authController.resetPassword);

router.get('/me', isAuthenticatedUser, authController.getUserProfile);
router.put('/password/update', isAuthenticatedUser, authController.updatePassword);
router.put('/me/update', isAuthenticatedUser, updateProfileRules, validate, authController.updateProfile);
router.put('/me/notif-prefs', isAuthenticatedUser, authController.updateNotifPrefs);
router.put('/me/avatar', isAuthenticatedUser, authController.updateAvatar);
router.delete('/me/avatar', isAuthenticatedUser, authController.deleteAvatar);
router.post('/verify-phone-change', isAuthenticatedUser, authController.verifyPhoneChange);

// Sprint 5 — Secured phone change (3-step flow)
router.post('/request-phone-change', isAuthenticatedUser, authController.requestPhoneChange);
router.post('/verify-identity', isAuthenticatedUser, authController.verifyIdentity);
router.post('/submit-new-phone', isAuthenticatedUser, authController.submitNewPhone);
router.post('/verify-new-phone', isAuthenticatedUser, authController.verifyNewPhone);
router.get('/logout', authController.logout);
router.post('/refresh', authController.refreshToken); // B8

router.get('/admin/users', isAuthenticatedUser, authorizeRoles('ADMIN'), authController.allUsers);
router.get('/admin/user/:id', isAuthenticatedUser, authorizeRoles('ADMIN'), authController.getUserDetails);
router.put('/admin/user/:id', isAuthenticatedUser, authorizeRoles('ADMIN'), authController.updateUser);
router.delete('/admin/user/:id', isAuthenticatedUser, authorizeRoles('ADMIN'), authController.deleteUser);
router.post('/admin/agents', isAuthenticatedUser, authorizeRoles('ADMIN'), createAgentRules, validate, authController.createAgent);

module.exports = router;
