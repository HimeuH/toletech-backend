require('dotenv').config({ path: './config/config.env' });

// Initialize Cloudinary
require('./config/cloudinary');

const express = require('express');
const cookieParser = require('cookie-parser');
const bodyParser = require('body-parser');
const fileUpload = require('express-fileupload');
const path = require('path');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const compression = require('compression');

const errorMiddleware = require('./middlewares/errors');
const { noStore } = require('./middlewares/cacheControl');
const rejectOperatorKeys = require('./middlewares/rejectOperatorKeys');

const app = express();

// Prod runs behind one Caddy reverse proxy: trust its X-Forwarded-For so
// req.ip (and every rate limiter below) sees the real client IP instead of
// counting all users as the proxy's single address.
app.set('trust proxy', 1);


app.get('/', function(req, res) {
    res.set('Content-Type', 'text/html; charset=UTF-8')
    res.send('Hello World!')
});

/* ======================
   Rate Limiters
====================== */
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX) || 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.' }
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many login attempts, please try again in 15 minutes.' }
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many registration attempts, please try again in an hour.' }
});

const forgotPasswordLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many password reset attempts, please try again in an hour.' }
});

// OTP checks: the per-code attempt cap (5, see auth.controller) is the main
// guard; this caps how many codes one IP can try across numbers.
const otpVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'TOO_MANY_REQUESTS', message: "Trop de tentatives. Réessayez dans 15 minutes." }
});

const otpResendLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'TOO_MANY_REQUESTS', message: "Trop de demandes de code. Réessayez dans une heure." }
});

/* ======================
   Middlewares
====================== */
app.use(helmet());
app.use(cors({
  origin: ['http://localhost:4200', 'https://mvp.toletech.sn'],
  credentials: true
}));
// B3: gzip/brotli-negotiated compression for every JSON response — cuts
// payload size on 3G before any front-end caching strategy even applies.
app.use(compression());
app.use(generalLimiter);

// Payment webhooks need raw body for HMAC signature verification.
// Must be registered BEFORE express.json() so the buffer is preserved.
app.use('/api/v1/payments/webhook', express.raw({ type: '*/*' }));
// Alias: Wave dashboard may be configured with the old path
app.use('/api/v1/wave/webhook', express.raw({ type: '*/*' }));

app.use(express.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(fileUpload({ useTempFiles: true, tempFileDir: '/tmp/' }));
app.use(rejectOperatorKeys);

// B3: default every API response to `no-store` (most endpoints return
// per-user data — reservations, wallet, notifications…). Routes serving
// stable reference data override this with cacheControl.publicLongCache
// (see routes/productType.routes.js), registered further down the stack
// so their res.set() runs after this default and wins.
app.use('/api/v1', noStore);

/* ======================
   Routes
====================== */
const userRoutes = require('./routes/user.routes');
const reservationRoutes = require('./routes/reservation.routes');
const storageRoutes = require('./routes/storage.routes');
const billingRoutes = require('./routes/billing.routes');
const authRoutes = require('./routes/auth.routes');
const notificationRoutes = require('./routes/notification.routes');
const agentRoutes = require('./routes/agent.routes');
const dashboardRoutes = require('./routes/dashboard.routes');
const transporterRoutes = require('./routes/transporter.routes');
const reviewRoutes = require('./routes/review.routes');
const walletRoutes = require('./routes/wallet.routes');
const paymentRoutes = require('./routes/payment.routes');
const settingsRoutes = require('./routes/settings.routes');
const productTypeRoutes = require('./routes/productType.routes');
const pushRoutes = require('./routes/push.routes');
const meRoutes = require('./routes/me.routes');
const cityRoutes = require('./routes/city.routes');
const missionRoutes = require('./routes/mission.routes');
const supplyRoutes = require('./routes/supply.routes');

app.use('/api/v1/auth/login', loginLimiter);
app.use('/api/v1/auth/register', registerLimiter);
app.use('/api/v1/auth/password/forgot', forgotPasswordLimiter);
for (const p of ['verify-otp', 'password/verify-reset-otp', 'verify-phone-change', 'verify-identity', 'verify-new-phone']) {
  app.use(`/api/v1/auth/${p}`, otpVerifyLimiter);
}
app.use('/api/v1/auth/resend-otp', otpResendLimiter);

app.use('/api/v1/users', userRoutes);
app.use('/api/v1/reservations', reservationRoutes);
app.use('/api/v1/storages', storageRoutes);
app.use('/api/v1/billings', billingRoutes);
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/agent', agentRoutes);
app.use('/api/v1/dashboard', dashboardRoutes);
app.use('/api/v1/transporters', transporterRoutes);
app.use('/api/v1/missions', missionRoutes);
app.use('/api/v1/supply-requests', supplyRoutes);
app.use('/api/v1/reviews', reviewRoutes);
app.use('/api/v1/wallet', walletRoutes);
app.use('/api/v1/payments', paymentRoutes);
app.use('/api/v1/settings', settingsRoutes);
app.use('/api/v1/product-types', productTypeRoutes);
app.use('/api/v1/push', pushRoutes);
app.use('/api/v1/me', meRoutes);
app.use('/api/v1/cities', cityRoutes);

// Alias for Wave dashboard webhook URL (legacy path)
const { handleWebhook } = require('./controllers/payment.controller');
app.post('/api/v1/wave/webhook', (req, res, next) => {
  req.params.provider = 'WAVE';
  handleWebhook(req, res, next);
});

/* ======================
   Frontend (PROD)
====================== */
if (process.env.NODE_ENV === 'PRODUCTION') {
  app.use(express.static(path.join(__dirname, '../frontend/build')));

  app.get('*', (req, res) => {
    res.sendFile(
      path.resolve(__dirname, '../frontend/build/index.html')
    );
  });
}

/* ======================
   Error handler
====================== */
app.use(errorMiddleware);


module.exports = app;
