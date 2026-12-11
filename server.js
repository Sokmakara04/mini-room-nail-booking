require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const basicAuth = require('express-basic-auth');
const multer = require('multer');

// Models & Utilities
const Service = require('./models/Service');
const ServiceGroup = require('./models/ServiceGroup');
const SalonSetting = require('./models/SalonSetting');
const Booking = require('./models/Booking');
const User = require('./models/User');
const Notification = require('./models/Notification');
const { testConnection } = require('./config/supabase');
const {
  DEFAULT_TIMEZONE,
  calculateEndTime,
  getLocalToday,
  getLocalCurrentTime,
  getAvailableSlots,
  checkSlotAvailability,
  getPhnomPenhDateString,
  getPhnomPenhDateRangeForUTC
} = require('./utils/scheduler');
const { previewExpiredBookings, executeExpiredBookingsCleanup } = require('./utils/retention');
const { supabase } = require('./config/supabase');
const { messages } = require('./bot/messages');

const app = express();
const PORT = process.env.PORT || 3000;
const SALON_NAME = process.env.SALON_NAME || 'Mini Room Nail & Eyelash';
const SALON_PHONE = process.env.SALON_PHONE || '012345678';
const ASSET_VERSION = '20261211';

// Trust Vercel / cloud reverse proxy headers
app.set('trust proxy', 1);

// ==========================================
// MULTER — In-memory storage for Supabase uploads
// ==========================================
const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
const ALLOWED_EXTENSIONS = /\.(jpg|jpeg|png|webp)$/i;
// 4 MB keeps multipart payloads safely under Vercel's 4.5 MB serverless body limit
const MAX_FILE_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error('INVALID_MIME: Only JPG, JPEG, PNG, and WebP images are allowed.'));
    }
    if (!ALLOWED_EXTENSIONS.test(file.originalname)) {
      return cb(new Error('INVALID_EXT: File extension does not match allowed image types.'));
    }
    cb(null, true);
  }
});

// Express middleware & Vercel-safe path resolution
const viewsDir = fs.existsSync(path.join(__dirname, 'views'))
  ? path.join(__dirname, 'views')
  : path.join(process.cwd(), 'views');
const publicDir = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : path.join(process.cwd(), 'public');

app.set('view engine', 'ejs');
app.set('views', viewsDir);
app.locals.assetVersion = ASSET_VERSION;
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(publicDir, {
  maxAge: process.env.NODE_ENV === 'production' ? '1d' : 0,
  etag: true
}));

// Lightweight request performance monitoring (no PII or secrets logged)
app.use((req, res, next) => {
  const start = performance.now();
  const origWriteHead = res.writeHead;
  res.writeHead = function (...args) {
    const durationMs = Number((performance.now() - start).toFixed(1));
    if (!res.headersSent) {
      res.setHeader('X-Response-Time', `${durationMs}ms`);
      res.setHeader('Server-Timing', `app;dur=${durationMs}`);
    }
    return origWriteHead.apply(this, args);
  };
  res.on('finish', () => {
    const durationMs = Number((performance.now() - start).toFixed(1));
    if (process.env.PERF_LOG === 'true' || durationMs >= 800) {
      console.log(JSON.stringify({
        type: 'http_perf',
        method: req.method,
        route: req.path,
        status: res.statusCode,
        durationMs
      }));
    }
  });
  next();
});

// Cache-Control helpers
function setPublicCache(res, sMaxAge = 30, swr = 120) {
  res.setHeader('Cache-Control', `public, max-age=0, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`);
  res.setHeader('Vary', 'Accept-Language');
}

function setPrivateNoStore(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
}

// Language helper for web requests
function getLang(req) {
  if (req.query.lang === 'km' || req.query.lang === 'en') {
    return req.query.lang;
  }
  if (req.body && (req.body.lang === 'km' || req.body.lang === 'en')) {
    return req.body.lang;
  }
  const acceptLang = req.headers['accept-language'] || '';
  return acceptLang.toLowerCase().includes('km') ? 'km' : 'en';
}

// Basic Authentication for Admin Routes (dynamically validates against process.env)
const adminAuth = basicAuth({
  authorizer: (username, password) => {
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    const expectedUsername = (process.env.ADMIN_USERNAME || (isProd ? '' : 'admin')).trim();
    const rawPassword = (process.env.ADMIN_PASSWORD || '').trim();
    const isWeakDefault = !rawPassword || rawPassword === '123' || rawPassword === 'admin123' || (isProd && rawPassword.length < 8);

    if (isProd && (!expectedUsername || isWeakDefault)) {
      console.error('[Security Error] Explicit ADMIN_USERNAME and strong ADMIN_PASSWORD (>=8 chars) are required in production.');
      return false;
    }

    const expectedPassword = isWeakDefault ? 'Ramon11@' : rawPassword;
    const userMatches = basicAuth.safeCompare(username, expectedUsername);
    const passMatches = basicAuth.safeCompare(password, expectedPassword);
    return userMatches && passMatches;
  },
  challenge: true,
  unauthorizedResponse: (req) => 'Access denied: Admin credentials required.'
});

// ==========================================
// TELEGRAM NOTIFICATIONS (Direct Telegram HTTP API)
// The Website sends notifications without running a long-polling bot listener.
// Interactive bot interactions are handled independently by Cloudflare Workers.
// ==========================================

const TELEGRAM_FETCH_TIMEOUT_MS = 2500;
const NOTIFICATION_TASK_TIMEOUT_MS = 3500;
const NOTIFICATION_DEDUP_TTL_MS = 30 * 1000;
const recentNotificationKeys = new Map();

function isDuplicateNotification(dedupKey) {
  const now = Date.now();
  // Prune expired entries occasionally to keep memory bounded
  if (recentNotificationKeys.size > 200) {
    for (const [k, exp] of recentNotificationKeys.entries()) {
      if (now > exp) recentNotificationKeys.delete(k);
    }
  }
  const expiresAt = recentNotificationKeys.get(dedupKey);
  if (expiresAt && now < expiresAt) {
    return true;
  }
  recentNotificationKeys.set(dedupKey, now + NOTIFICATION_DEDUP_TTL_MS);
  return false;
}

async function fetchTelegramWithTimeout(url, payload, timeoutMs = TELEGRAM_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function sendTelegramMessage(chatId, text, options = {}) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token || !chatId) return null;

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const timeoutMs = options.timeoutMs || TELEGRAM_FETCH_TIMEOUT_MS;
  const payload = {
    chat_id: chatId,
    text: text,
    parse_mode: options.parse_mode || 'Markdown'
  };
  if (options.reply_markup) {
    payload.reply_markup = options.reply_markup;
  }

  try {
    const result = await fetchTelegramWithTimeout(url, payload, timeoutMs);
    if (!result.ok) {
      if (result.parameters?.migrate_to_chat_id) {
        payload.chat_id = result.parameters.migrate_to_chat_id;
        return await fetchTelegramWithTimeout(url, payload, timeoutMs);
      }
      if (payload.parse_mode && (result.description || '').toLowerCase().includes('parse')) {
        console.warn(`[Telegram Fallback] Retrying sendTelegramMessage as plain text due to parse error: ${result.description}`);
        delete payload.parse_mode;
        return await fetchTelegramWithTimeout(url, payload, timeoutMs);
      }
      console.warn('[Telegram Outgoing Notice]:', result.description || 'Unknown Telegram API error');
    }
    return result;
  } catch (err) {
    // Log error type/message safely without exposing bot token or URL
    const reason = err?.name === 'AbortError' ? `Timed out after ${timeoutMs}ms` : (err?.message || 'Network error');
    console.error('[Telegram Outgoing Network Error]:', reason);
    return { ok: false, description: reason };
  }
}

async function notifyAdminTelegram(booking) {
  const adminChatId = process.env.ADMIN_TELEGRAM_CHAT_ID ? process.env.ADMIN_TELEGRAM_CHAT_ID.trim() : '';
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token || !adminChatId) {
    if (!adminChatId) {
      console.log(`[Telegram Notice] Booking #${booking.bookingReference} received, but ADMIN_TELEGRAM_CHAT_ID is not configured.`);
    }
    return { ok: false, skipped: 'not_configured' };
  }

  const bookingId = String(booking._id || booking.id || booking.bookingReference || '');
  const dedupKey = `adminNew:${bookingId}`;
  if (bookingId && isDuplicateNotification(dedupKey)) {
    return { ok: true, skipped: 'duplicate' };
  }

  const lang = booking.language === 'km' ? 'km' : 'en';
  const t = messages[lang];
  const msgText = t.adminNew(booking);
  const inlineKeyboard = {
    inline_keyboard: [
      [
        { text: '✅ Confirm / បញ្ជាក់', callback_data: `admin:confirm:${booking._id || booking.id}` },
        { text: '❌ Reject / បដិសេធ', callback_data: `admin:reject:${booking._id || booking.id}` }
      ]
    ]
  };

  try {
    const result = await sendTelegramMessage(adminChatId, msgText, {
      parse_mode: 'Markdown',
      reply_markup: inlineKeyboard
    });
    const sentOk = Boolean(result && result.ok);
    try {
      await Notification.log({
        bookingId: booking._id || booking.id,
        recipient: adminChatId,
        channel: 'telegram',
        message: msgText,
        status: sentOk ? 'sent' : 'failed'
      });
    } catch (logErr) {
      console.warn('[Notification Log Warning]:', logErr?.message || 'Failed to log notification');
    }
    return { ok: sentOk, result };
  } catch (err) {
    console.error('Failed to send admin Telegram alert:', err?.message || 'Unknown error');
    return { ok: false, error: err?.message || 'Unknown error' };
  }
}

async function sendCustomerStatusTelegram(booking) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token || !booking.telegramId) {
    return { ok: false, skipped: 'not_configured' };
  }

  const lang = booking.language === 'km' ? 'km' : 'en';
  const t = messages[lang];

  let messageText = '';
  if (booking.status === 'confirmed') messageText = t.statusConfirmed(booking);
  else if (booking.status === 'rejected') messageText = t.statusRejected(booking);
  else if (booking.status === 'cancelled') messageText = t.statusCancelled(booking);
  else if (booking.status === 'completed') messageText = t.statusCompleted(booking);
  else return { ok: false, skipped: 'unsupported_status' };

  const bookingId = String(booking._id || booking.id || booking.bookingReference || '');
  const dedupKey = `customerStatus:${bookingId}:${booking.status}:${booking.date}:${booking.time}`;
  if (bookingId && isDuplicateNotification(dedupKey)) {
    return { ok: true, skipped: 'duplicate' };
  }

  try {
    const sendOptions = { parse_mode: 'Markdown' };
    if (booking.status === 'confirmed') {
      sendOptions.reply_markup = {
        inline_keyboard: [
          [{ text: '🗺️ Get Directions / មើលផ្លូវទៅហាង', url: 'https://maps.app.goo.gl/4qxBK6hFcZJoorRK7?g_st=it' }]
        ]
      };
    }
    const result = await sendTelegramMessage(booking.telegramId, messageText, sendOptions);
    const sentOk = Boolean(result && result.ok);
    try {
      await Notification.log({
        bookingId: booking._id || booking.id,
        recipient: booking.telegramId,
        channel: 'telegram',
        message: messageText,
        status: sentOk ? 'sent' : 'failed'
      });
    } catch (logErr) {
      console.warn('[Notification Log Warning]:', logErr?.message || 'Failed to log notification');
    }
    return { ok: sentOk, result };
  } catch (err) {
    console.error('Failed to notify customer on Telegram:', err?.message || 'Unknown error');
    return { ok: false, error: err?.message || 'Unknown error' };
  }
}

/**
 * Executes a Telegram notification task safely within the Vercel Serverless lifecycle
 * using a deterministic bounded-await before completing the HTTP response.
 */
async function runNotificationTask(taskFn, timeoutMs = NOTIFICATION_TASK_TIMEOUT_MS) {
  const safeTask = Promise.resolve()
    .then(() => taskFn())
    .catch(err => {
      console.error('[Telegram Lifecycle Error]:', err?.message || 'Unknown error');
      return { ok: false, error: err?.message || 'Unknown error' };
    });

  let timer;
  const timeoutPromise = new Promise(resolve => {
    timer = setTimeout(() => {
      console.warn(`[Telegram Lifecycle Notice] Notification exceeded ${timeoutMs}ms timeout; returning HTTP response.`);
      resolve({ ok: false, timedOut: true });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  const outcome = await Promise.race([safeTask, timeoutPromise]);
  clearTimeout(timer);
  return { mode: 'bounded_await', ...outcome };
}

// ==========================================
// PUBLIC WEBSITE ROUTES
// ==========================================

// Health Check Endpoint (Vercel / Cloud Health Probes)
app.get('/health', (req, res) => {
  setPrivateNoStore(res);
  res.status(200).json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

// Home Page
app.get('/', async (req, res) => {
  try {
    const lang = getLang(req);
    const [settings, services] = await Promise.all([
      SalonSetting.getSettings(),
      Service.find({ isActive: true, category: 'fingernail' }).sort({ price: 1 }).limit(3).lean()
    ]);
    setPublicCache(res, 30, 120);
    res.render('home', {
      salonName: settings.salonName || SALON_NAME,
      settings,
      services,
      lang
    });
  } catch (err) {
    console.error('Home page error:', err);
    res.status(500).send('Error loading page');
  }
});

// Fingernail Services Catalog (Server-side paginated & group-filterable)
app.get('/services', async (req, res) => {
  try {
    const lang = getLang(req);
    const groupFilter = (req.query.group || 'all').trim();
    const search = (req.query.q || '').trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(3, Math.min(parseInt(req.query.limit, 10) || 12, 50));

    const [settings, serviceGroups, allActiveServices] = await Promise.all([
      SalonSetting.getSettings(),
      ServiceGroup.find({ isActive: true }),
      Service.find({ isActive: true, category: 'fingernail' }).sort({ price: 1 }).lean()
    ]);

    const paginated = Service.paginateList(allActiveServices, {
      groupId: groupFilter,
      search,
      page,
      limit
    });

    const groupCounts = {};
    for (const s of allActiveServices) {
      const gid = String(s.groupId || '');
      groupCounts[gid] = (groupCounts[gid] || 0) + 1;
    }

    setPublicCache(res, 30, 120);
    res.render('services', {
      salonName: settings.salonName || SALON_NAME,
      settings,
      services: paginated.items,
      allServicesCount: allActiveServices.length,
      groupCounts,
      serviceGroups,
      pagination: {
        page: paginated.page,
        limit: paginated.limit,
        total: paginated.total,
        totalPages: paginated.totalPages,
        hasPrev: paginated.hasPrev,
        hasNext: paginated.hasNext
      },
      filters: { group: groupFilter, q: search },
      lang
    });
  } catch (err) {
    console.error('Services page error:', err);
    res.status(500).send('Error loading services');
  }
});

// Public API: Paginated Services Catalog (for AJAX filtering & pagination)
app.get('/api/services', async (req, res) => {
  try {
    const lang = getLang(req);
    const groupFilter = (req.query.group || 'all').trim();
    const search = (req.query.q || '').trim();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(3, Math.min(parseInt(req.query.limit, 10) || 12, 50));

    const [serviceGroups, paginated] = await Promise.all([
      ServiceGroup.find({ isActive: true }),
      Service.findPaginated({
        isActive: true,
        category: 'fingernail',
        groupId: groupFilter,
        search,
        page,
        limit
      })
    ]);

    setPublicCache(res, 30, 120);
    res.json({
      success: true,
      lang,
      filters: { group: groupFilter, q: search },
      pagination: {
        page: paginated.page,
        limit: paginated.limit,
        total: paginated.total,
        totalPages: paginated.totalPages,
        hasPrev: paginated.hasPrev,
        hasNext: paginated.hasNext
      },
      serviceGroups: serviceGroups.map(g => ({
        id: g.id,
        name: g.name,
        nameKm: g.nameKm,
        description: g.description,
        descriptionKm: g.descriptionKm
      })),
      services: paginated.items
    });
  } catch (err) {
    console.error('Services API error:', err);
    res.status(500).json({ success: false, message: 'Failed to load services.' });
  }
});

// Book an Appointment Page
app.get('/book', async (req, res) => {
  try {
    const lang = getLang(req);
    const [settings, serviceGroups, services] = await Promise.all([
      SalonSetting.getSettings(),
      ServiceGroup.find({ isActive: true }),
      Service.find({ isActive: true, category: 'fingernail' }).sort({ price: 1 }).lean()
    ]);
    const today = getLocalToday();

    setPublicCache(res, 15, 60);
    res.render('book', {
      salonName: settings.salonName || SALON_NAME,
      settings,
      services,
      serviceGroups,
      selectedServiceId: req.query.serviceId || '',
      today,
      lang
    });
  } catch (err) {
    console.error('Book page error:', err);
    res.status(500).send('Error loading booking page');
  }
});

// API: Available slots for date & fingernail service
app.get('/api/available-slots', async (req, res) => {
  try {
    setPrivateNoStore(res);
    const { serviceId, date } = req.query;
    if (!serviceId || !date) {
      return res.status(400).json({ success: false, message: 'serviceId and date are required.' });
    }

    const [service, settings] = await Promise.all([
      Service.findById(serviceId),
      SalonSetting.getSettings()
    ]);
    if (!service || !service.isActive || service.category !== 'fingernail') {
      return res.status(400).json({ success: false, message: 'Invalid or inactive fingernail service.' });
    }

    const slots = await getAvailableSlots(date, service.durationMinutes, settings);

    res.json({
      success: true,
      date,
      service: {
        id: service._id,
        name: service.name,
        nameKm: service.nameKm,
        durationMinutes: service.durationMinutes,
        price: service.price
      },
      slots
    });
  } catch (err) {
    console.error('Slots API error:', err);
    res.status(500).json({ success: false, message: 'Error calculating available slots.' });
  }
});

// POST: Book an Appointment (Website)
app.post('/book', async (req, res) => {
  setPrivateNoStore(res);
  const lang = getLang(req);

  try {
    const { serviceId, date, time, customerName, phone, notes } = req.body;
    const settings = await SalonSetting.getSettings();

    // 1. Basic validation
    if (!customerName?.trim() || !phone?.trim() || !serviceId || !date || !time) {
      return res.status(400).render('result', {
        salonName: settings.salonName || SALON_NAME,
        success: false,
        booking: null,
        lang,
        message: lang === 'km'
          ? 'សូមបំពេញព័ត៌មានចាំបាច់ទាំងអស់ (ឈ្មោះ លេខទូរស័ព្ទ សេវាកម្ម ថ្ងៃ និងម៉ោង)។'
          : 'Please complete all required fields.'
      });
    }

    // 2. Service validation (Must be active fingernail service)
    const service = await Service.findById(serviceId);
    if (!service || !service.isActive || service.category !== 'fingernail') {
      return res.status(400).render('result', {
        salonName: settings.salonName || SALON_NAME,
        success: false,
        booking: null,
        lang,
        message: lang === 'km'
          ? 'សេវាកម្មដែលបានជ្រើសមិនត្រឹមត្រូវ ឬត្រូវបានបិទដំណើរការ។'
          : 'Selected service is invalid or currently inactive.'
      });
    }

    // 3. Strict scheduling and slot availability validation
    const availability = await checkSlotAvailability(date, time, service.durationMinutes, settings);
    if (!availability.available) {
      let errMsg = lang === 'km'
        ? 'ម៉ោងដែលបានជ្រើសត្រូវបានកក់ពេញ ឬហាងបិទសម្រាក។ សូមជ្រើសរើសម៉ោងផ្សេង។'
        : 'The selected time slot is no longer available. Please choose another time.';
      if (availability.reason === 'past_time') {
        errMsg = lang === 'km' ? 'មិនអាចកក់ម៉ោងកន្លងផុតហើយបានទេ។' : 'Cannot book an appointment in the past.';
      } else if (availability.reason === 'day_off' || availability.reason === 'closed_day') {
        errMsg = lang === 'km' ? 'ហាងបិទសម្រាកនៅថ្ងៃនេះ។' : 'The salon is closed on this date.';
      }

      return res.status(409).render('result', {
        salonName: settings.salonName || SALON_NAME,
        success: false,
        booking: null,
        lang,
        message: errMsg
      });
    }

    // 4. Create Booking
    const booking = await Booking.create({
      customerName: customerName.trim(),
      phone: phone.trim(),
      serviceId: service._id,
      service: service.name,
      serviceKm: service.nameKm,
      price: service.price,
      durationMinutes: service.durationMinutes,
      date,
      time,
      endTime: availability.endTime,
      notes: notes?.trim() || '',
      source: 'website',
      language: lang,
      status: 'pending'
    });

    // 5. Alert Admin on Telegram within Vercel Serverless lifecycle (before response finishes)
    await runNotificationTask(() => notifyAdminTelegram(booking));

    // 6. Render Confirmation Result
    res.render('result', {
      salonName: settings.salonName || SALON_NAME,
      success: true,
      booking,
      lang,
      message: ''
    });
  } catch (err) {
    console.error('Booking submission error:', err);
    res.status(500).render('result', {
      salonName: settings.salonName || SALON_NAME,
      success: false,
      booking: null,
      lang,
      message: lang === 'km'
        ? 'មានបញ្ហាបច្ចេកទេសក្នុងការរក្សាទុកការកក់។ សូមព្យាយាមម្ដងទៀត។'
        : 'An error occurred while saving your booking. Please try again.'
    });
  }
});

// Customer Booking Status Lookup Page (Server-side paginated)
function buildStatusLookupFilter(query) {
  const cleanPhone = query.replace(/[^\d+]/g, '');
  const orConditions = [{ bookingReference: { $regex: new RegExp(`^${query}$`, 'i') } }];
  if (cleanPhone) {
    orConditions.push({ phone: { $regex: new RegExp(cleanPhone, 'i') } });
  }
  return { $or: orConditions };
}

app.get('/status', async (req, res) => {
  try {
    setPrivateNoStore(res);
    const lang = getLang(req);
    const query = req.query.query ? req.query.query.trim() : '';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(5, Math.min(parseInt(req.query.limit, 10) || 10, 30));

    let bookings = [];
    let pagination = { page: 1, limit, total: 0, totalPages: 1, hasPrev: false, hasNext: false };
    let searched = false;

    let settings;
    if (query) {
      searched = true;
      const [loadedSettings, paginated] = await Promise.all([
        SalonSetting.getSettings(),
        Booking.findPaginated({
          filter: buildStatusLookupFilter(query),
          sort: { date: -1, time: -1 },
          page,
          limit
        })
      ]);
      settings = loadedSettings;
      bookings = paginated.items;
      pagination = {
        page: paginated.page,
        limit: paginated.limit,
        total: paginated.total,
        totalPages: paginated.totalPages,
        hasPrev: paginated.hasPrev,
        hasNext: paginated.hasNext
      };
    } else {
      settings = await SalonSetting.getSettings();
    }

    res.render('status', {
      salonName: settings.salonName || SALON_NAME,
      settings,
      query,
      searched,
      bookings,
      pagination,
      lang
    });
  } catch (err) {
    console.error('Status lookup error:', err);
    res.status(500).send('Error looking up booking status');
  }
});

// Public API: Paginated Booking Status Lookup
app.get('/api/status', async (req, res) => {
  try {
    setPrivateNoStore(res);
    const lang = getLang(req);
    const query = req.query.query ? req.query.query.trim() : '';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(5, Math.min(parseInt(req.query.limit, 10) || 10, 30));

    if (!query) {
      return res.json({
        success: true,
        searched: false,
        query: '',
        bookings: [],
        pagination: { page: 1, limit, total: 0, totalPages: 1, hasPrev: false, hasNext: false },
        lang
      });
    }

    const paginated = await Booking.findPaginated({
      filter: buildStatusLookupFilter(query),
      sort: { date: -1, time: -1 },
      page,
      limit
    });

    res.json({
      success: true,
      searched: true,
      query,
      lang,
      bookings: paginated.items,
      pagination: {
        page: paginated.page,
        limit: paginated.limit,
        total: paginated.total,
        totalPages: paginated.totalPages,
        hasPrev: paginated.hasPrev,
        hasNext: paginated.hasNext
      }
    });
  } catch (err) {
    console.error('Status API lookup error:', err);
    res.status(500).json({ success: false, message: 'Failed to look up booking status.' });
  }
});

// ==========================================
// ADMIN DASHBOARD ROUTES (Protected)
// ==========================================

    function buildAdminBookingsQuery(reqQuery) {
      const filterDate = (reqQuery.filterDate || '').trim();
      const filterStatus = (reqQuery.filterStatus || '').trim();
      const search = reqQuery.search ? reqQuery.search.trim() : '';
      const viewMode = reqQuery.view || (filterDate || search ? 'custom' : '7days');
      const page = Math.max(1, parseInt(reqQuery.page, 10) || 1);
      const limit = Math.max(1, Math.min(parseInt(reqQuery.limit, 10) || 15, 50));

      const today = getLocalToday(DEFAULT_TIMEZONE);
      const [y, m, d] = today.split('-').map(Number);
      const dateObj = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
      dateObj.setUTCDate(dateObj.getUTCDate() + 7);
      const end7Days = dateObj.toISOString().slice(0, 10);

      const filter = {};
      let dateRangeLabel = '';

        if (search) {
          filter.$or = [
            { bookingReference: { $regex: new RegExp(search, 'i') } },
            { customerName: { $regex: new RegExp(search, 'i') } },
            { phone: { $regex: new RegExp(search, 'i') } }
          ];
          dateRangeLabel = `Search: "${search}" (All dates)`;
          if (filterStatus) filter.status = filterStatus;
        } else if (filterDate) {
          filter.date = filterDate;
          dateRangeLabel = `Specific Date: ${filterDate}`;
          if (filterStatus) filter.status = filterStatus;
        } else if (viewMode === 'today') {
          filter.date = today;
          dateRangeLabel = `Today: ${today}`;
          if (filterStatus) filter.status = filterStatus;
        } else if (viewMode === 'upcoming') {
          filter.date = { $gte: today };
          dateRangeLabel = `Upcoming Appointments (${today} onwards)`;
          if (filterStatus) filter.status = filterStatus;
        } else if (viewMode === 'all') {
          dateRangeLabel = 'All Booking History';
          if (filterStatus) filter.status = filterStatus;
        } else {
          // Default: Rolling 7-day window (today through today + 7 days), plus pending beyond 7 days
          dateRangeLabel = `Rolling 7-Day Window (${today} to ${end7Days})`;
          if (!filterStatus) {
            filter.$rawOr = `and(date.gte.${today},date.lte.${end7Days}),and(date.gt.${end7Days},status.eq.pending)`;
          } else if (filterStatus === 'pending') {
            filter.date = { $gte: today };
            filter.status = 'pending';
          } else {
            filter.date = { $gte: today, $lte: end7Days };
            filter.status = filterStatus;
          }
        }

        return {
          filter,
          filterDate,
          filterStatus,
          search,
          viewMode,
          page,
          limit,
          today,
          end7Days,
          dateRangeLabel
        };
      }

        app.get('/admin', adminAuth, async (req, res) => {
          try {
            setPrivateNoStore(res);
            const activeTab = req.query.tab || 'bookings';
            const alertMessage = req.query.msg || '';
            const alertType = req.query.type || 'info';

    const params = buildAdminBookingsQuery(req.query);

          const [paginatedBookings, services, serviceGroups, settings, stats] = await Promise.all([
            Booking.findPaginated({
              filter: params.filter,
              sort: { date: 1, time: 1, createdAt: -1 },
              page: params.page,
              limit: params.limit
            }),
            Service.find({ category: 'fingernail' }).sort({ price: 1 }).lean(),
            ServiceGroup.find(),
            SalonSetting.getSettings(),
            Booking.getDashboardStats(params.today)
          ]);

          serviceGroups.forEach(g => {
            g.servicesCount = services.filter(s => String(s.groupId) === String(g.id)).length;
          });

          res.render('admin', {
            salonName: settings.salonName || SALON_NAME,
            bookings: paginatedBookings.items,
            pagination: {
              page: paginatedBookings.page,
              limit: paginatedBookings.limit,
              total: paginatedBookings.total,
              totalPages: paginatedBookings.totalPages,
              hasPrev: paginatedBookings.hasPrev,
              hasNext: paginatedBookings.hasNext
            },
            services,
            serviceGroups,
            settings,
            today: params.today,
            end7Days: params.end7Days,
            activeTab,
            alertMessage,
            alertType,
            viewMode: params.viewMode,
            dateRangeLabel: params.dateRangeLabel,
            timeZone: DEFAULT_TIMEZONE,
      filters: {
              filterDate: params.filterDate,
              filterStatus: params.filterStatus,
              search: params.search,
              view: params.viewMode
            },
            stats
          });
        } catch (err) {
          console.error('Admin page load error:', err);
          res.status(500).send('Error loading admin dashboard');
        }
      });

// Admin API: Server-side Paginated Bookings (AJAX partial updates without full reload)
app.get('/admin/api/bookings', adminAuth, async (req, res) => {
  try {
    setPrivateNoStore(res);
    const params = buildAdminBookingsQuery(req.query);

    const [paginatedBookings, stats] = await Promise.all([
      Booking.findPaginated({
        filter: params.filter,
        sort: { date: 1, time: 1, createdAt: -1 },
        page: params.page,
        limit: params.limit
      }),
      Booking.getDashboardStats(params.today)
    ]);

    res.json({
      success: true,
      bookings: paginatedBookings.items,
      pagination: {
        page: paginatedBookings.page,
        limit: paginatedBookings.limit,
        total: paginatedBookings.total,
        totalPages: paginatedBookings.totalPages,
        hasPrev: paginatedBookings.hasPrev,
        hasNext: paginatedBookings.hasNext
      },
      viewMode: params.viewMode,
      dateRangeLabel: params.dateRangeLabel,
      timeZone: DEFAULT_TIMEZONE,
      filters: {
        filterDate: params.filterDate,
        filterStatus: params.filterStatus,
        search: params.search,
        view: params.viewMode
      },
      stats
    });
  } catch (err) {
    console.error('Admin bookings API error:', err);
    res.status(500).json({ success: false, message: 'Failed to load paginated bookings.' });
  }
});

// Update Booking Status
app.post('/admin/bookings/:id/status', adminAuth, async (req, res) => {
  try {
    const { status } = req.body;
    const allowed = ['pending', 'confirmed', 'rejected', 'cancelled', 'completed'];
    if (!allowed.includes(status)) {
      return res.redirect('/admin?tab=bookings&type=danger&msg=Invalid status selected.');
    }

    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.redirect('/admin?tab=bookings&type=danger&msg=Booking not found.');
    }

    // If confirming, check for slot conflicts
    if (status === 'confirmed') {
      const settings = await SalonSetting.getSettings();
      const availability = await checkSlotAvailability(
        booking.date,
        booking.time,
        booking.durationMinutes,
        settings,
        booking._id
      );

      if (!availability.available) {
        return res.redirect(
          '/admin?tab=bookings&type=danger&msg=' +
          encodeURIComponent(`Cannot confirm: Slot ${booking.date} ${booking.time} has reached maximum station capacity.`)
        );
      }
    }

    booking.status = status;
    await booking.save();

    // Notify Telegram customer safely within Serverless lifecycle
    await runNotificationTask(() => sendCustomerStatusTelegram(booking));

    res.redirect('/admin?tab=bookings&type=success&msg=' + encodeURIComponent(`Booking #${booking.bookingReference} updated to ${status.toUpperCase()}.`));
  } catch (err) {
    console.error('Update status error:', err);
    res.redirect('/admin?tab=bookings&type=danger&msg=' + encodeURIComponent('Error updating booking status.'));
  }
});

// Reschedule Booking
app.post('/admin/bookings/:id/reschedule', adminAuth, async (req, res) => {
  try {
    const { date, time, adminNotes } = req.body;
    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.redirect('/admin?tab=bookings&type=danger&msg=Booking not found.');
    }

    const settings = await SalonSetting.getSettings();
    const availability = await checkSlotAvailability(date, time, booking.durationMinutes, settings, booking._id);

    if (!availability.available) {
      return res.redirect(
        '/admin?tab=bookings&type=danger&msg=' +
        encodeURIComponent(`Reschedule failed: Time slot ${date} ${time} is unavailable (${availability.reason}).`)
      );
    }

    booking.date = date;
    booking.time = time;
    booking.endTime = availability.endTime;
    if (adminNotes) booking.adminNotes = adminNotes.trim();
    await booking.save();

    // Notify customer safely within Serverless lifecycle
    await runNotificationTask(() => sendCustomerStatusTelegram(booking));

    res.redirect('/admin?tab=bookings&type=success&msg=' + encodeURIComponent(`Booking #${booking.bookingReference} rescheduled to ${date} at ${time}.`));
  } catch (err) {
    console.error('Reschedule error:', err);
    res.redirect('/admin?tab=bookings&type=danger&msg=' + encodeURIComponent('Error rescheduling booking.'));
  }
});

// Delete Booking (Admin Only, Protected by adminAuth)
app.post('/admin/bookings/:id/delete', adminAuth, async (req, res) => {
  try {
    const bookingId = req.params.id;
    if (!bookingId) {
      return res.redirect('/admin?tab=bookings&type=danger&msg=' + encodeURIComponent('Missing booking ID.'));
    }

    const cleanId = String(bookingId).trim();
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(cleanId)) {
      return res.redirect('/admin?tab=bookings&type=danger&msg=' + encodeURIComponent('Invalid booking ID format.'));
    }

    const deleted = await Booking.findByIdAndDelete(cleanId);
    if (!deleted) {
      return res.redirect('/admin?tab=bookings&type=warning&msg=' + encodeURIComponent('Booking record not found or already deleted.'));
    }

    console.log(`[Admin Audit] Booking #${deleted.bookingReference} (ID: ${deleted.id}) deleted by administrator.`);

    res.redirect(
      '/admin?tab=bookings&type=success&msg=' +
      encodeURIComponent(`Booking #${deleted.bookingReference} for ${deleted.customerName} has been deleted successfully.`)
    );
  } catch (err) {
    console.error('Delete booking error:', err);
    res.redirect('/admin?tab=bookings&type=danger&msg=' + encodeURIComponent('Failed to delete booking. Please try again.'));
  }
});

// ==========================================
// ADMIN CALENDAR API ENDPOINTS (Protected)
// ==========================================

// GET /admin/api/calendar?year=YYYY&month=MM or ?month=YYYY-MM [&status=xxx][&dateType=appointment|created]
// Returns booking counts per day for the given month, respecting timezone Asia/Phnom_Penh
app.get('/admin/api/calendar', adminAuth, async (req, res) => {
  try {
    setPrivateNoStore(res);
    const todayPhnomPenh = getLocalToday(DEFAULT_TIMEZONE);
    let year = req.query.year ? parseInt(req.query.year, 10) : null;
    let month = req.query.month ? parseInt(req.query.month, 10) : null;

    if (req.query.month && typeof req.query.month === 'string') {
      const trimmedMonth = req.query.month.trim();
      if (/^\d{4}-\d{2}$/.test(trimmedMonth)) {
        const parts = trimmedMonth.split('-');
        year = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
      } else if (isNaN(month) || month < 1 || month > 12) {
        return res.status(400).json({ success: false, message: 'Invalid month format. Expected YYYY-MM or integer 1-12.' });
      }
    }

    if (year === null) year = parseInt(todayPhnomPenh.slice(0, 4), 10);
    if (month === null) month = parseInt(todayPhnomPenh.slice(5, 7), 10);

    if (isNaN(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ success: false, message: 'Invalid year parameter (expected 2000-2100).' });
    }
    if (isNaN(month) || month < 1 || month > 12) {
      return res.status(400).json({ success: false, message: 'Invalid month parameter (expected 1-12).' });
    }

    const monthStr = String(month).padStart(2, '0');
    const firstDay = `${year}-${monthStr}-01`;
    const lastDayDate = new Date(Date.UTC(year, month, 0)); // day 0 of next month = last day of this month
    const lastDay = `${year}-${monthStr}-${String(lastDayDate.getUTCDate()).padStart(2, '0')}`;

    const dateType = req.query.dateType === 'created' ? 'created' : 'appointment';
    const statusFilter = (req.query.status || '').trim();
    const ALLOWED_STATUSES = ['pending', 'confirmed', 'rejected', 'cancelled', 'completed'];

    if (statusFilter && !ALLOWED_STATUSES.includes(statusFilter)) {
      return res.status(400).json({ success: false, message: 'Invalid status filter parameter.' });
    }

    let query = supabase.from('bookings').select('date, status, created_at');

    if (dateType === 'created') {
      const { startUtc, endUtc } = getPhnomPenhDateRangeForUTC(firstDay, lastDay);
      query = query.gte('created_at', startUtc).lte('created_at', endUtc);
    } else {
      query = query.gte('date', firstDay).lte('date', lastDay);
    }

    if (statusFilter) {
      query = query.eq('status', statusFilter);
    }

    const { data, error } = await query;
    if (error) {
      console.error('[Calendar API] Supabase error:', error.message);
      return res.status(500).json({ success: false, message: 'Database error fetching calendar data.' });
    }

    // Build day map & status totals
    const dayMap = {};
    const statusCounts = { pending: 0, confirmed: 0, rejected: 0, cancelled: 0, completed: 0 };
    let totalCount = 0;

    for (const row of (data || [])) {
      const d = dateType === 'created'
        ? getPhnomPenhDateString(row.created_at)
        : row.date;

      if (!d) continue;

      if (!dayMap[d]) {
        dayMap[d] = { total: 0 };
        for (const s of ALLOWED_STATUSES) dayMap[d][s] = 0;
      }

      dayMap[d].total += 1;
      totalCount += 1;

      if (ALLOWED_STATUSES.includes(row.status)) {
        dayMap[d][row.status] += 1;
        statusCounts[row.status] += 1;
      }
    }

    res.json({
      success: true,
      year,
      month,
      firstDay,
      lastDay,
      dateType,
      statusFilter: statusFilter || 'all',
      timeZone: DEFAULT_TIMEZONE,
      totalBookings: totalCount,
      statusCounts,
      days: dayMap
    });
  } catch (err) {
    console.error('[Calendar API] Unexpected error:', err.message);
    res.status(500).json({ success: false, message: 'Internal server error.' });
  }
});

// GET /admin/api/calendar/bookings?date=YYYY-MM-DD[&dateEnd=YYYY-MM-DD][&status=xxx][&dateType=appointment|created]
// Returns full booking details for a selected date or date range
app.get('/admin/api/calendar/bookings', adminAuth, async (req, res) => {
  try {
    setPrivateNoStore(res);
    const dateStart = (req.query.date || '').trim();
    const dateEnd = (req.query.dateEnd || '').trim();
    const dateType = req.query.dateType === 'created' ? 'created' : 'appointment';
    const statusFilter = (req.query.status || '').trim();
    const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

    if (!dateStart || !ISO_DATE.test(dateStart)) {
      return res.status(400).json({ success: false, message: 'Missing or invalid date parameter (YYYY-MM-DD).' });
    }
    if (dateEnd && !ISO_DATE.test(dateEnd)) {
      return res.status(400).json({ success: false, message: 'Invalid dateEnd parameter (YYYY-MM-DD).' });
    }
    if (dateEnd && dateEnd < dateStart) {
      return res.status(400).json({ success: false, message: 'dateEnd must be >= date (start).' });
    }

    const ALLOWED_STATUSES = ['pending', 'confirmed', 'rejected', 'cancelled', 'completed'];
    if (statusFilter && !ALLOWED_STATUSES.includes(statusFilter)) {
      return res.status(400).json({ success: false, message: 'Invalid status filter.' });
    }

    const filter = {};
    if (statusFilter) filter.status = statusFilter;

    let sortObj = { date: 1, time: 1 };

    if (dateType === 'created') {
      const { startUtc, endUtc } = getPhnomPenhDateRangeForUTC(dateStart, dateEnd || dateStart);
      filter.createdAt = { $gte: startUtc, $lte: endUtc };
      sortObj = { createdAt: -1 };
    } else {
      if (dateEnd && dateEnd !== dateStart) {
        filter.date = { $gte: dateStart, $lte: dateEnd };
      } else {
        filter.date = dateStart;
      }
    }

    const bookings = await Booking.find(filter)
      .sort(sortObj)
      .lean();

    res.json({
      success: true,
      date: dateStart,
      dateEnd: dateEnd || dateStart,
      dateType,
      status: statusFilter || null,
      timeZone: DEFAULT_TIMEZONE,
      count: bookings.length,
      bookings: bookings.map(b => ({
        id: b.id,
        _id: b.id,
        bookingReference: b.bookingReference,
        customerName: b.customerName,
        phone: b.phone,
        service: b.service,
        serviceKm: b.serviceKm || '',
        price: Number(b.price || 0),
        date: b.date,
        time: b.time,
        endTime: b.endTime,
        durationMinutes: Number(b.durationMinutes || 45),
        status: b.status,
        notes: b.notes || '',
        adminNotes: b.adminNotes || '',
        source: b.source,
        language: b.language || 'en',
        telegramId: b.telegramId || '',
        createdAt: b.createdAt,
        createdDatePhnomPenh: getPhnomPenhDateString(b.createdAt)
      }))
    });
  } catch (err) {
    console.error('[Calendar Bookings API] Unexpected error:', err.message);
    res.status(500).json({ success: false, message: 'Internal server error.' });
  }
});

// Dry-run preview of 3-month retention cleanup (Admin Only)
app.get('/admin/retention/dry-run', adminAuth, async (req, res) => {
  try {
    setPrivateNoStore(res);
    const days = Number(req.query.days || 90);
    const preview = await previewExpiredBookings(supabase, { retentionDays: days, timeZone: DEFAULT_TIMEZONE });
    res.json(preview);
  } catch (err) {
    console.error('Retention dry-run preview error:', err);
    res.status(500).json({ error: 'Failed to run retention preview', message: err.message });
  }
});

// ==========================================
// ADMIN IMAGE UPLOAD ENDPOINT (Protected)
// POST /admin/services/upload-image
// Accepts a single image file, validates it, uploads to Supabase Storage,
// and returns the public URL — never stores binary data in PostgreSQL.
// ==========================================
app.post('/admin/services/upload-image', adminAuth, (req, res) => {
  setPrivateNoStore(res);
  upload.single('serviceImage')(req, res, async (multerErr) => {
    // Handle multer errors (file size, MIME type, etc.)
    if (multerErr) {
      if (multerErr.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ success: false, message: 'File too large. Maximum upload size is 4 MB.' });
      }
      const msg = multerErr.message || 'Invalid file.';
      return res.status(400).json({ success: false, message: msg.replace(/^(INVALID_MIME|INVALID_EXT): /, '') });
    }

    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No image file was received.' });
    }

    const file = req.file;

    // Secondary MIME validation against file buffer magic bytes
    const magicMap = {
      'ffd8ff': 'image/jpeg',
      '89504e47': 'image/png',
      '52494646': 'image/webp' // RIFF....WEBP
    };
    const hex4 = file.buffer.slice(0, 4).toString('hex');
    const hex3 = file.buffer.slice(0, 3).toString('hex');
    const detectedMime = magicMap[hex4] || magicMap[hex3] || null;

    // For WebP: bytes 8-11 must be 'WEBP'
    let isWebp = false;
    if (hex4 === '52494646' && file.buffer.length >= 12) {
      isWebp = file.buffer.slice(8, 12).toString('ascii') === 'WEBP';
    }

    const mimeOk = detectedMime === 'image/jpeg' || detectedMime === 'image/png' ||
      (detectedMime === 'image/webp' && isWebp);

    if (!mimeOk) {
      return res.status(400).json({ success: false, message: 'Uploaded file does not appear to be a valid JPG, PNG, or WebP image.' });
    }

    // Generate a safe, unique filename (no path traversal possible)
    const ext = file.originalname.split('.').pop().toLowerCase().replace(/[^a-z]/g, '') || 'jpg';
    const uniqueName = `services/${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext}`;

    try {
      const { data: uploadData, error: uploadError } = await supabase.storage
        .from('service-images')
        .upload(uniqueName, file.buffer, {
          contentType: file.mimetype,
          upsert: false
        });

      if (uploadError) {
        console.error('[Storage Upload Error]', uploadError.message);
        return res.status(500).json({ success: false, message: `Storage upload failed: ${uploadError.message}` });
      }

      // Retrieve the public URL for the uploaded image
      const { data: urlData } = supabase.storage
        .from('service-images')
        .getPublicUrl(uploadData.path);

      const publicUrl = urlData?.publicUrl;
      if (!publicUrl) {
        // Attempt cleanup of orphaned uploaded file
        await supabase.storage.from('service-images').remove([uploadData.path]).catch(() => { });
        return res.status(500).json({ success: false, message: 'Could not retrieve public URL for uploaded image.' });
      }

      console.log(`[Admin Audit] Service image uploaded: ${uploadData.path}`);
      return res.json({ success: true, imageUrl: publicUrl, storagePath: uploadData.path });
    } catch (err) {
      console.error('[Image Upload] Unexpected error:', err.message);
      return res.status(500).json({ success: false, message: 'An unexpected error occurred during upload.' });
    }
  });
});

// Add Fingernail Service
app.post('/admin/services', adminAuth, async (req, res) => {
  try {
    const { name, nameKm, price, durationMinutes, description, descriptionKm, imageUrl, uploadedImageUrl, groupId } = req.body;
    if (!name?.trim() || !nameKm?.trim() || isNaN(price) || isNaN(durationMinutes)) {
      return res.redirect('/admin?tab=services&type=danger&msg=Please fill in all service details.');
    }

    // Resolve final image URL: uploaded file takes priority over pasted URL
    const finalImageUrl = (uploadedImageUrl?.trim() || imageUrl?.trim() || '').trim();

    await Service.create({
      name: name.trim(),
      nameKm: nameKm.trim(),
      price: Number(price),
      durationMinutes: Number(durationMinutes),
      description: description?.trim() || '',
      descriptionKm: descriptionKm?.trim() || '',
      imageUrl: finalImageUrl,
      category: 'fingernail',
      groupId: groupId?.trim() || undefined,
      isActive: true
    });

    res.redirect('/admin?tab=services&type=success&msg=' + encodeURIComponent('New fingernail service added successfully.'));
  } catch (err) {
    console.error('Add service error:', err);
    res.redirect('/admin?tab=services&type=danger&msg=' + encodeURIComponent('Failed to add service.'));
  }
});

// Update Fingernail Service
app.post('/admin/services/:id/update', adminAuth, async (req, res) => {
  try {
    const { name, nameKm, price, durationMinutes, description, descriptionKm, imageUrl, uploadedImageUrl, groupId } = req.body;

    // Resolve final image URL: uploaded file takes priority over pasted URL
    const finalImageUrl = (uploadedImageUrl?.trim() || imageUrl?.trim() || '').trim();

    await Service.findByIdAndUpdate(req.params.id, {
      name: name.trim(),
      nameKm: nameKm.trim(),
      price: Number(price),
      durationMinutes: Number(durationMinutes),
      description: description?.trim() || '',
      descriptionKm: descriptionKm?.trim() || '',
      imageUrl: finalImageUrl,
      groupId: groupId?.trim() || undefined
    });

    res.redirect('/admin?tab=services&type=success&msg=' + encodeURIComponent('Service updated successfully.'));
  } catch (err) {
    console.error('Update service error:', err);
    res.redirect('/admin?tab=services&type=danger&msg=' + encodeURIComponent('Failed to update service.'));
  }
});

// Move Service to Another Group
app.post('/admin/services/:id/move-group', adminAuth, async (req, res) => {
  try {
    const { groupId } = req.body;
    if (!groupId) {
      return res.redirect('/admin?tab=services&type=danger&msg=' + encodeURIComponent('Destination group is required.'));
    }
    const targetGroup = await ServiceGroup.findById(groupId);
    if (!targetGroup) {
      return res.redirect('/admin?tab=services&type=danger&msg=' + encodeURIComponent('Selected service group does not exist.'));
    }
    await Service.moveToGroup(req.params.id, groupId);
    res.redirect('/admin?tab=services&type=success&msg=' + encodeURIComponent(`Service moved to "${targetGroup.name}" successfully.`));
  } catch (err) {
    console.error('Move service group error:', err);
    res.redirect('/admin?tab=services&type=danger&msg=' + encodeURIComponent('Failed to move service group.'));
  }
});

// Create Service Group
app.post('/admin/service-groups', adminAuth, async (req, res) => {
  try {
    const { name, nameKm, description, descriptionKm, displayOrder } = req.body;
    if (!name?.trim()) {
      return res.redirect('/admin?tab=groups&type=danger&msg=' + encodeURIComponent('Group English name is required.'));
    }
    await ServiceGroup.create({
      name: name.trim(),
      nameKm: nameKm?.trim() || name.trim(),
      description: description?.trim() || '',
      descriptionKm: descriptionKm?.trim() || '',
      displayOrder: Number(displayOrder || 99),
      isActive: true
    });
    res.redirect('/admin?tab=groups&type=success&msg=' + encodeURIComponent('New service group created successfully.'));
  } catch (err) {
    console.error('Create service group error:', err);
    res.redirect('/admin?tab=groups&type=danger&msg=' + encodeURIComponent('Failed to create service group.'));
  }
});

// Update Service Group
app.post('/admin/service-groups/:id/update', adminAuth, async (req, res) => {
  try {
    const { name, nameKm, description, descriptionKm, displayOrder } = req.body;
    if (!name?.trim()) {
      return res.redirect('/admin?tab=groups&type=danger&msg=' + encodeURIComponent('Group English name is required.'));
    }
    await ServiceGroup.findByIdAndUpdate(req.params.id, {
      name: name.trim(),
      nameKm: nameKm?.trim() || name.trim(),
      description: description?.trim() || '',
      descriptionKm: descriptionKm?.trim() || '',
      displayOrder: Number(displayOrder || 0)
    });
    res.redirect('/admin?tab=groups&type=success&msg=' + encodeURIComponent('Service group updated successfully.'));
  } catch (err) {
    console.error('Update service group error:', err);
    res.redirect('/admin?tab=groups&type=danger&msg=' + encodeURIComponent('Failed to update service group.'));
  }
});

// Toggle Service Group Active Status
app.post('/admin/service-groups/:id/toggle', adminAuth, async (req, res) => {
  try {
    const updated = await ServiceGroup.toggleActive(req.params.id);
    const statusText = updated?.isActive ? 'activated' : 'deactivated';
    res.redirect('/admin?tab=groups&type=success&msg=' + encodeURIComponent(`Service group ${statusText} successfully.`));
  } catch (err) {
    console.error('Toggle service group error:', err);
    res.redirect('/admin?tab=groups&type=danger&msg=' + encodeURIComponent('Failed to toggle group status.'));
  }
});

// Toggle Fingernail Service Active Status
app.post('/admin/services/:id/toggle', adminAuth, async (req, res) => {
  try {
    const service = await Service.findById(req.params.id);
    if (service) {
      service.isActive = !service.isActive;
      await service.save();
    }
    res.redirect('/admin?tab=services&type=success&msg=' + encodeURIComponent(`Service ${service.name} status updated.`));
  } catch (err) {
    console.error('Toggle service error:', err);
    res.redirect('/admin?tab=services&type=danger&msg=' + encodeURIComponent('Failed to toggle service status.'));
  }
});

// Delete Fingernail Service
app.post('/admin/services/:id/delete', adminAuth, async (req, res) => {
  try {
    await Service.findByIdAndDelete(req.params.id);
    res.redirect('/admin?tab=services&type=success&msg=' + encodeURIComponent('Fingernail service deleted.'));
  } catch (err) {
    console.error('Delete service error:', err);
    res.redirect('/admin?tab=services&type=danger&msg=' + encodeURIComponent('Failed to delete service.'));
  }
});

// Update Salon Settings & Hours
app.post('/admin/settings', adminAuth, async (req, res) => {
  try {
    const {
      salonName,
      salonPhone,
      salonPhone2,
      openingTime,
      closingTime,
      slotIntervalMinutes,
      breakStart,
      breakEnd,
      maxConcurrentStaff,
      workingDays
    } = req.body;

    const parsedDays = Array.isArray(workingDays)
      ? workingDays.map(Number)
      : workingDays !== undefined
        ? [Number(workingDays)]
        : [0, 1, 2, 3, 4, 5, 6];

    const settings = await SalonSetting.getSettings();
    settings.salonName = salonName?.trim() || settings.salonName;
    settings.salonPhone = salonPhone?.trim() || settings.salonPhone;
    if (salonPhone2 !== undefined) {
      settings.salonPhone2 = salonPhone2.trim();
    }
    settings.openingTime = openingTime || '09:00';
    settings.closingTime = closingTime || '19:00';
    settings.slotIntervalMinutes = Number(slotIntervalMinutes) || 30;
    settings.breakStart = breakStart || '';
    settings.breakEnd = breakEnd || '';
    settings.maxConcurrentStaff = Number(maxConcurrentStaff) || 2;
    settings.workingDays = parsedDays;

    await settings.save();
    res.redirect('/admin?tab=schedule&type=success&msg=' + encodeURIComponent('Salon schedule and settings saved successfully.'));
  } catch (err) {
    console.error('Save settings error:', err);
    res.redirect('/admin?tab=schedule&type=danger&msg=' + encodeURIComponent('Failed to save settings.'));
  }
});

// Add Day Off / Holiday
app.post('/admin/daysoff/add', adminAuth, async (req, res) => {
  try {
    const { dayOffDate } = req.body;
    if (dayOffDate && /^\d{4}-\d{2}-\d{2}$/.test(dayOffDate)) {
      const settings = await SalonSetting.getSettings();
      if (!settings.daysOff.includes(dayOffDate)) {
        settings.daysOff.push(dayOffDate);
        await settings.save();
      }
    }
    res.redirect('/admin?tab=schedule&type=success&msg=' + encodeURIComponent(`Day off added for ${dayOffDate}.`));
  } catch (err) {
    console.error('Add day off error:', err);
    res.redirect('/admin?tab=schedule&type=danger&msg=' + encodeURIComponent('Failed to add day off.'));
  }
});

// Remove Day Off / Holiday
app.post('/admin/daysoff/remove', adminAuth, async (req, res) => {
  try {
    const { dayOffDate } = req.body;
    const settings = await SalonSetting.getSettings();
    settings.daysOff = settings.daysOff.filter(d => d !== dayOffDate);
    await settings.save();
    res.redirect('/admin?tab=schedule&type=success&msg=' + encodeURIComponent(`Removed day off for ${dayOffDate}.`));
  } catch (err) {
    console.error('Remove day off error:', err);
    res.redirect('/admin?tab=schedule&type=danger&msg=' + encodeURIComponent('Failed to remove day off.'));
  }
});

// ==========================================
// TELEGRAM BOT NOTICE
// ==========================================
// The interactive Telegram Bot is hosted separately via Cloudflare Workers Webhook.
// See telegram-worker/ directory for worker source and scripts/setup-webhook.js.

// ==========================================
// ENVIRONMENT CONFIGURATION VALIDATION
// ==========================================

function validateEnvironment() {
  const isProd = process.env.NODE_ENV === 'production';
  const missing = [];

  if (!process.env.SUPABASE_URL || process.env.SUPABASE_URL.includes('your-project-ref') || process.env.SUPABASE_URL.includes('placeholder')) {
    missing.push('SUPABASE_URL');
  }
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY && !process.env.SUPABASE_KEY && !process.env.SUPABASE_SECRET_KEY) {
    missing.push('SUPABASE_SERVICE_ROLE_KEY');
  }

  if (missing.length > 0) {
    console.warn(`[Configuration Warning] Missing or placeholder database environment variable(s): ${missing.join(', ')}`);
    console.warn('-> Please ensure your Supabase credentials are configured in your environment or Vercel Project Settings.');
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || botToken.includes('your_') || botToken.includes('put_your_')) {
    console.log('[Configuration Notice] TELEGRAM_BOT_TOKEN is not configured. Telegram bot features will be disabled while the web application runs normally.');
  }

  if (isProd && (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD === 'admin123' || (process.env.ADMIN_PASSWORD || '').length < 8)) {
    console.warn('[Security Warning] ADMIN_PASSWORD is weak or using a default/short value in production! Please set a strong ADMIN_PASSWORD (at least 8 characters) in your Vercel environment variables.');
  }
}

// ==========================================
// SUPABASE DATABASE CONNECTION & SERVER START
// ==========================================

async function startServer() {
  try {
    validateEnvironment();

    console.log('[Database] Connecting to Supabase PostgreSQL...');
    const conn = await testConnection();
    if (!conn.ok) {
      console.warn(`[Supabase Status] ${conn.message}`);
      if (conn.code === 'TABLES_NOT_FOUND') {
        console.warn('-> Please execute supabase/schema.sql in your Supabase SQL Editor to create the required tables.');
      }
    } else {
      console.log('[Database] Supabase PostgreSQL connected successfully.');
      // Ensure default fingernail services and salon settings exist in Supabase
      try {
        await Service.seedDefaults();
        await SalonSetting.getSettings();
      } catch (seedErr) {
        console.warn('[Supabase Warning] Could not check or seed defaults:', seedErr.message);
      }

      // Ensure admin user exists in Supabase users table and is in sync with .env
      try {
        const adminUsername = (process.env.ADMIN_USERNAME || 'admin').trim();
        const adminEmail = `${adminUsername}@miniroonail.local`;
        let adminPassword = (process.env.ADMIN_PASSWORD || 'Ramon11@').trim();
        // Prevent obsolete legacy passwords from ever resetting or syncing to the database
        if (adminPassword === '123' || adminPassword === 'admin123') {
          adminPassword = 'Ramon11@';
        }
        const existingAdmin = await User.findByEmail(adminEmail);
        if (!existingAdmin) {
          await User.createUser({
            email: adminEmail,
            password: adminPassword,
            role: 'admin'
          });
          console.log(`[Supabase] Seeded admin user (${adminEmail}) in users table.`);
        } else if (!User.verifyPassword(adminPassword, existingAdmin.passwordHash)) {
          await User.updatePassword(adminEmail, adminPassword);
          console.log(`[Supabase] Synchronized admin password from .env for (${adminEmail}).`);
        }
      } catch (userErr) {
        // Non-blocking if table is not yet created
      }
    }

    // Express Web Server
    console.log('[Telegram Integration] Outgoing notifications enabled via direct Telegram Bot API.');
    console.log('[Telegram Integration] Interactive customer bot hosted separately on Cloudflare Workers.');

    // Start Express Web Server (local / standalone mode; Vercel imports app via api/index.js)
    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(`Nail Salon Web Application running on port ${PORT}`);
      console.log(`Admin Dashboard: http://localhost:${PORT}/admin`);
      if (process.env.NODE_ENV === 'production') {
        console.log('Running in production mode');
      }
    });

    // Unified graceful shutdown
    const shutdown = (signal) => {
      console.log(`[Server] ${signal} signal received. Shutting down gracefully...`);
      server.close(() => {
        console.log('[Server] HTTP server closed. Process exiting.');
        process.exit(0);
      });

      // Force process exit after 10s timeout
      setTimeout(() => {
        console.warn('[Server] Forcing shutdown after timeout.');
        process.exit(0);
      }, 10000).unref();
    };

    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  } catch (err) {
    console.error('Server startup error:', err.message);
    process.exit(1);
  }
}

if (require.main === module) {
  startServer();
}

app._telegram = {
  sendTelegramMessage,
  notifyAdminTelegram,
  sendCustomerStatusTelegram,
  runNotificationTask,
  clearDedupCache: () => recentNotificationKeys.clear()
};

module.exports = app;
