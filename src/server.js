// HTTP server for the superadmin web panel (Telegram Mini App).
// Runs in the same process as the bot and shares the SQLite connection.
const express = require('express');
const path = require('path');
const fs = require('fs');
const config = require('./config');
const queries = require('./queries');
const { validateInitData } = require('./webapp/auth');
const { getWebAppUrl } = require('./webapp/url');
const { dateStrInTz } = require('./utils');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function isoToday() {
  return dateStrInTz(new Date(), config.TIMEZONE);
}

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function parseMaxFlats(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1000) return null;
  return n;
}

function subscriptionView(sub) {
  if (!sub) return null;
  const free = queries.isFreePlan(sub);
  return {
    end_date: sub.end_date,
    max_flats: sub.max_flats,
    active: queries.isSubscriptionActive(sub),
    free_plan: free,
  };
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // ---- Security headers ----
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // Framing is controlled by CSP frame-ancestors below (Telegram Web opens Mini Apps in an iframe).
    res.removeHeader('X-Frame-Options');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; " +
      "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'self'"
    );
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(express.json({ limit: '100kb' }));

  // ---- Simple in-memory rate limit for API ----
  const hits = new Map();
  app.use('/api', (req, res, next) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    let bucket = hits.get(key);
    if (!bucket || now - bucket.start > 60000) {
      bucket = { start: now, count: 0 };
      hits.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > 300) {
      return res.status(429).json({ error: 'Слишком много запросов. Попробуйте позже.' });
    }
    if (hits.size > 5000) hits.clear();
    next();
  });

  // ---- Health check (public) ----
  app.get('/health', (req, res) => {
    res.json({ ok: true, webapp: config.WEBAPP_ENABLED, time: new Date().toISOString() });
  });

  // ---- API auth: Telegram initData + super_admin role ----
  const api = express.Router();
  api.use(async (req, res, next) => {
    const raw = req.get('x-telegram-init-data') || '';
    const parsed = validateInitData(raw, config.BOT_TOKEN);
    if (!parsed) {
      return res.status(401).json({ error: 'Требуется авторизация через Telegram.' });
    }
    try {
      const user = await queries.getUser(parsed.user.id);
      if (!user) return res.status(403).json({ error: 'Пользователь не найден.' });
      if (user.role !== 'super_admin') {
        return res.status(403).json({ error: 'Доступ только для суперадминистратора.' });
      }
      if (!user.is_active) {
        return res.status(403).json({ error: 'Учётная запись заблокирована.' });
      }
      req.dbUser = user;
      req.tgUser = parsed.user;
      return next();
    } catch (e) {
      return next(e);
    }
  });

  // ---- Me ----
  api.get('/me', (req, res) => {
    const tg = req.tgUser || {};
    res.json({
      user_id: req.dbUser.user_id,
      role: req.dbUser.role,
      first_name: tg.first_name || '',
      last_name: tg.last_name || '',
      username: tg.username || '',
      webapp_url: getWebAppUrl(),
    });
  });

  // ---- Overview ----
  api.get('/overview', async (req, res, next) => {
    try {
      const stats = await queries.getOverviewStats();
      res.json(stats);
    } catch (e) { next(e); }
  });

  // ---- Landlords ----
  api.get('/landlords', async (req, res, next) => {
    try {
      const list = await queries.listLandlordsWithStats();
      res.json({ items: list });
    } catch (e) { next(e); }
  });

  api.get('/landlords/:id', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const user = await queries.getUser(id);
      if (!user || user.role !== 'admin') {
        return res.status(404).json({ error: 'Арендодатель не найден.' });
      }
      const sub = await queries.getSubscription(id);
      const flats = await queries.listFlatsForAdmin(id);
      const tenants = await queries.listTenantsForAdmin(id);
      const transactions = await queries.listTransactionsForAdmin(id, 100);
      return res.json({
        landlord: {
          user_id: user.user_id,
          created_at: user.created_at,
          is_active: !!user.is_active,
        },
        subscription: subscriptionView(sub),
        flats,
        tenants,
        transactions,
      });
    } catch (e) { next(e); }
  });

  api.patch('/landlords/:id/subscription', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const user = await queries.getUser(id);
      if (!user || user.role !== 'admin') {
        return res.status(404).json({ error: 'Арендодатель не найден.' });
      }
      const maxFlats = parseMaxFlats(req.body.max_flats);
      if (maxFlats === null) {
        return res.status(400).json({ error: 'Лимит квартир должен быть целым числом от 1 до 1000.' });
      }

      let endDate;
      if (maxFlats <= queries.FREE_PLAN_MAX_FLATS) {
        // 1 flat = free plan, never expires.
        endDate = '9999-12-31';
      } else {
        const raw = String(req.body.end_date || '').trim();
        if (!isValidIsoDate(raw)) {
          return res.status(400).json({ error: 'Укажите дату окончания в формате ГГГГ-ММ-ДД.' });
        }
        if (raw < isoToday()) {
          return res.status(400).json({ error: 'Дата окончания не может быть в прошлом.' });
        }
        endDate = raw;
      }

      const existing = await queries.getSubscription(id);
      const saved = existing
        ? await queries.updateSubscription(id, endDate, maxFlats)
        : await queries.createSubscription(id, endDate, maxFlats);

      return res.json({ subscription: subscriptionView(saved) });
    } catch (e) { next(e); }
  });

  // ---- Tenants ----
  api.get('/tenants', async (req, res, next) => {
    try {
      const items = await queries.listTenantsDetailed();
      res.json({ items });
    } catch (e) { next(e); }
  });

  // ---- Users: block / unblock / delete ----
  api.patch('/users/:id/active', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const target = await queries.getUser(id);
      if (!target) return res.status(404).json({ error: 'Пользователь не найден.' });
      if (target.role === 'super_admin') {
        return res.status(403).json({ error: 'Суперадминистратора нельзя заблокировать.' });
      }
      if (typeof req.body.active !== 'boolean') {
        return res.status(400).json({ error: 'Поле active должно быть true/false.' });
      }
      const updated = await queries.setUserActive(id, req.body.active);
      return res.json({ user_id: updated.user_id, is_active: !!updated.is_active });
    } catch (e) { next(e); }
  });

  api.delete('/users/:id', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const target = await queries.getUser(id);
      if (!target) return res.status(404).json({ error: 'Пользователь не найден.' });
      if (target.role === 'super_admin') {
        return res.status(403).json({ error: 'Суперадминистратора нельзя удалить.' });
      }
      // Explicit confirmation: client must send back the same user id.
      if (String(req.body && req.body.confirm) !== String(id)) {
        return res.status(400).json({ error: 'Подтверждение не совпадает. Введите ID пользователя для удаления.' });
      }
      if (target.role === 'admin') {
        await queries.deleteUserAndData(id);
        return res.json({ deleted: id, role: 'admin' });
      }
      await queries.deleteUser(id);
      return res.json({ deleted: id, role: target.role });
    } catch (e) { next(e); }
  });

  // ---- Flats ----
  api.get('/flats', async (req, res, next) => {
    try {
      const items = await queries.listFlatsDetailed();
      res.json({ items });
    } catch (e) { next(e); }
  });

  api.get('/flats/:id', async (req, res, next) => {
    try {
      const detail = await queries.getFlatDetail(Number(req.params.id));
      if (!detail) return res.status(404).json({ error: 'Квартира не найдена.' });
      return res.json(detail);
    } catch (e) { next(e); }
  });

  // ---- History ----
  api.get('/history', async (req, res, next) => {
    try {
      const limit = Number(req.query.limit) || 100;
      const type = req.query.type ? String(req.query.type) : null;
      const flatId = req.query.flat_id ? Number(req.query.flat_id) : null;
      const allowedTypes = ['accrual', 'payment', 'initial'];
      if (type && !allowedTypes.includes(type)) {
        return res.status(400).json({ error: 'Неизвестный тип операции.' });
      }
      const items = await queries.listTransactionsDetailed(limit, type, flatId);
      return res.json({ items });
    } catch (e) { next(e); }
  });

  // ---- Admin invites ----
  api.get('/invites', async (req, res, next) => {
    try {
      const items = (await queries.listActiveAdminInvites()).map((t) => ({
        ...t,
        link: `https://t.me/${config.BOT_USERNAME}?start=${t.token}`,
      }));
      res.json({ items });
    } catch (e) { next(e); }
  });

  api.post('/invites', async (req, res, next) => {
    try {
      let endDate = null;
      let maxFlats = null;
      if (req.body && req.body.end_date) {
        if (!isValidIsoDate(String(req.body.end_date))) {
          return res.status(400).json({ error: 'Дата окончания должна быть в формате ГГГГ-ММ-ДД.' });
        }
        endDate = String(req.body.end_date);
      }
      if (req.body && req.body.max_flats !== undefined && req.body.max_flats !== null && req.body.max_flats !== '') {
        maxFlats = parseMaxFlats(req.body.max_flats);
        if (maxFlats === null) {
          return res.status(400).json({ error: 'Лимит квартир должен быть целым числом от 1 до 1000.' });
        }
      }
      if (maxFlats && maxFlats > 1 && !endDate) {
        return res.status(400).json({ error: 'Для платного тарифа укажите дату окончания.' });
      }
      // The free plan (1 flat) never expires and is ignored by the sign-up handler when no paid params exist.
      if (!maxFlats || maxFlats <= 1) endDate = null;

      const token = await queries.createInviteToken('admin', null, endDate, maxFlats);
      return res.status(201).json({
        invite: {
          ...token,
          link: `https://t.me/${config.BOT_USERNAME}?start=${token.token}`,
        },
      });
    } catch (e) { next(e); }
  });

  api.delete('/invites/:id', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({ error: 'Некорректный ID приглашения.' });
      }
      await queries.revokeInviteToken(id);
      return res.json({ revoked: id });
    } catch (e) { next(e); }
  });

  app.use('/api', api);

  // Unknown API route -> JSON 404 (never SPA HTML)
  app.use('/api', (req, res) => res.status(404).json({ error: 'Метод API не найден.' }));

  // ---- Static Mini App ----
  if (fs.existsSync(PUBLIC_DIR)) {
    app.use(express.static(PUBLIC_DIR, { index: false, maxAge: '1h' }));
    app.get('*', (req, res) => {
      res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
    });
  } else {
    app.get('*', (req, res) => {
      res.status(503).type('text/plain; charset=utf-8').send('Веб-панель ещё не собрана (нет папки public).');
    });
  }

  // ---- Error handler ----
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    console.error('[Web Error]', err && err.message ? err.message : err);
    if (res.headersSent) return;
    res.status(500).json({ error: 'Внутренняя ошибка сервера.' });
  });

  return app;
}

let httpServer = null;

function startWebServer() {
  if (!config.WEBAPP_ENABLED) {
    console.log('[Web] Disabled by WEBAPP_ENABLED');
    return null;
  }
  const app = createApp();
  httpServer = app.listen(config.PORT, '0.0.0.0', () => {
    console.log(`[Web] Listening on 0.0.0.0:${config.PORT}`);
    const url = getWebAppUrl();
    if (url) console.log(`[Web] Mini App URL: ${url}`);
    else console.log('[Web] DOMAIN is empty: enable "Использовать домен" on Bothost to open the panel in Telegram');
  });
  httpServer.on('error', (err) => {
    console.error('[Web] Server error:', err.message);
  });
  return httpServer;
}

function stopWebServer() {
  if (httpServer) {
    try { httpServer.close(); } catch (e) { /* ignore */ }
    httpServer = null;
  }
}

if (require.main === module) {
  const { initSchema } = require('./schema');
  initSchema().then(() => startWebServer()).catch((e) => {
    console.error('[Web] Failed to start:', e);
    process.exit(1);
  });
}

module.exports = { createApp, startWebServer, stopWebServer };
