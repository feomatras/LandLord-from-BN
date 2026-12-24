// HTTP server for the LandLord Telegram Mini App.
// Runs in the same process as the bot and shares the SQLite connection.
// Roles: super_admin (service panel), admin (landlord), tenant.
const express = require('express');
const path = require('path');
const fs = require('fs');
const config = require('./config');
const queries = require('./queries');
const keyboards = require('./keyboards');
const readingsLib = require('./webapp/readings');
const { canManageFlat } = require('./auth');
const obs = require('./observability');
const { validateInitData } = require('./webapp/auth');
const { getWebAppUrl } = require('./webapp/url');
const {
  dateStrInTz,
  monthKey,
  parseDateInput,
  toFirstDayOfMonth,
  isCurrentOrFutureMonth,
  round2,
  parseNumber,
  formatMoney,
  formatDate,
  balanceStatus,
  parseDbDate,
} = require('./utils');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const ALLOWED_TX_TYPES = ['accrual', 'payment', 'initial'];
const TARIFF_FIELDS = [
  'water', 'gas', 'tko', 'uk', 'caprepair',
  'electricity_threshold1', 'electricity_tariff1',
  'electricity_threshold2', 'electricity_tariff2', 'electricity_tariff3',
];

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

// Non-negative number from JSON number or string ("12,5" is accepted).
function parseNonNegative(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : parseNumber(String(value));
  if (n === null || !Number.isFinite(n) || n < 0) return null;
  return n;
}

// Any finite number (used for balances, payments and readings).
function parseFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : parseNumber(String(value));
  if (n === null || !Number.isFinite(n)) return null;
  return n;
}

function clampLimit(value, fallback = 100, max = 500) {
  return Math.min(Math.max(Number(value) || fallback, 1), max);
}

function subscriptionView(sub) {
  if (!sub) return null;
  const extended = queries.isExtendedPlan(sub);
  const active = queries.isSubscriptionActive(sub);
  const extendedActive = queries.isExtendedActive(sub);
  return {
    end_date: sub.end_date,
    max_flats: sub.max_flats,
    active,
    // Base access is always active; `extended_active` tells whether paid extras are available.
    free_plan: !extended,
    plan: extended ? 'extended' : 'basic',
    extended,
    extended_active: extendedActive,
    effective_max_flats: queries.getEffectiveFlatLimit(sub),
  };
}

function inviteView(token) {
  if (!token) return null;
  return {
    ...token,
    link: `https://t.me/${config.BOT_USERNAME}?start=${token.token}`,
  };
}

async function notifyUser(bot, userId, text) {
  if (!bot || !userId) return;
  const url = getWebAppUrl();
  const extra = url ? keyboards.panelKeyboard(url, '📱 Открыть приложение') : undefined;
  try {
    await bot.telegram.sendMessage(userId, text, extra);
  } catch (e) { /* user may have blocked the bot */ }
}

async function notifyFlatTenants(bot, flatId, text) {
  if (!bot) return;
  try {
    const tenants = await queries.getTenantsForFlat(flatId);
    for (const tenant of tenants) {
      await notifyUser(bot, tenant.user_id, text);
    }
  } catch (e) { /* notifications must never break the API */ }
}

function requireRole(roles, message) {
  return (req, res, next) => {
    if (!req.dbUser) return res.status(401).json({ error: 'Требуется авторизация через Telegram.' });
    if (!roles.includes(req.dbUser.role)) return res.status(403).json({ error: message });
    if (!req.dbUser.is_active) return res.status(403).json({ error: 'Учётная запись заблокирована.' });
    return next();
  };
}

function buildReadingsContext(state, opts = {}) {
  return {
    month: state.month,
    flat: {
      id: state.flat.id,
      name: state.flat.name,
      rent_enabled: !!state.flat.rent_enabled,
      rent_amount: state.flat.rent_amount,
    },
    tariff: state.tariff,
    meters: state.required_meters.map((key) => ({
      ...readingsLib.METER_INFO[key],
      previous: Number(state.previous_readings[key]) || 0,
    })),
    previous_readings: state.previous_readings,
    previous_month: state.previous_month || null,
    gap: state.gap || null,
    is_interval_month: state.is_interval_month,
    existing_reading: state.existing_reading,
    month_readings_count: state.month_readings.length,
    can_submit: state.can_submit,
    block_reason: state.block_reason,
    can_correct_readings: !!opts.canCorrectReadings,
  };
}

function gapResponse(res, gap) {
  return res.status(409).json({
    error: `Показания за ${gap.month} охватывают несколько месяцев (${gap.months.join(', ')}) после показаний за ${gap.previous_month}. Выберите: начислить сразу за весь период или вводить показания по месяцам.`,
    code: 'readings_gap',
    gap,
  });
}

function readingsErrorResponse(res, err) {
  if (err instanceof readingsLib.GapError) return gapResponse(res, err.gap);
  if (err instanceof readingsLib.InputError) {
    return res.status(err.status || 400).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  }
  throw err;
}

// Merges tariff fields from the request body with the current tariff.
function buildTariffData(body, current) {
  const source = body && typeof body === 'object' ? body : {};
  const merged = {
    water: Number(current?.water) || 0,
    electricity_threshold1: Number(current?.electricity_threshold1) || 150,
    electricity_tariff1: Number(current?.electricity_tariff1) || 0,
    electricity_threshold2: Number(current?.electricity_threshold2) || 800,
    electricity_tariff2: Number(current?.electricity_tariff2) || 0,
    electricity_tariff3: Number(current?.electricity_tariff3) || 0,
    gas: Number(current?.gas) || 0,
    tko: Number(current?.tko) || 0,
    uk: Number(current?.uk) || 0,
    caprepair: Number(current?.caprepair) || 0,
  };

  const electricityInput = [
    'electricity_threshold1', 'electricity_tariff1',
    'electricity_threshold2', 'electricity_tariff2', 'electricity_tariff3',
  ].some((key) => source[key] !== undefined);

  for (const field of TARIFF_FIELDS) {
    if (source[field] !== undefined && source[field] !== null && source[field] !== '') {
      const n = parseNonNegative(source[field]);
      if (n === null) return { error: 'Тарифы должны быть неотрицательными числами.' };
      merged[field] = n;
    }
  }

  if (electricityInput) {
    if (source.electricity_single === true) {
      merged.electricity_threshold1 = 999999;
      merged.electricity_threshold2 = 999999;
      merged.electricity_tariff2 = 0;
      merged.electricity_tariff3 = 0;
    }
    const tiered = merged.electricity_tariff2 > 0 || merged.electricity_tariff3 > 0;
    if (tiered) {
      if (!(merged.electricity_threshold1 < merged.electricity_threshold2)) {
        return { error: 'Порог 1 должен быть меньше порога 2.' };
      }
    } else if (source.electricity_single === undefined
      && (source.electricity_threshold1 === undefined || source.electricity_threshold2 === undefined)) {
      // Single-rate tariff: thresholds are not used.
      merged.electricity_threshold1 = 999999;
      merged.electricity_threshold2 = 999999;
    }
  }

  return { data: merged };
}

function tariffChangeMessage(flat, tariffType, oldTariff, newTariff, effectiveDate) {
  const labels = {
    water: 'Вода',
    gas: 'Газ',
    tko: 'ТКО',
    uk: 'УК',
    caprepair: 'Капремонт',
    electricity: 'Электричество',
  };
  const label = labels[tariffType] || 'Тарифы';
  let oldVal;
  let newVal;
  if (tariffType === 'electricity') {
    oldVal = `тариф1=${oldTariff?.electricity_tariff1 || 0}, тариф2=${oldTariff?.electricity_tariff2 || 0}, тариф3=${oldTariff?.electricity_tariff3 || 0}`;
    newVal = `тариф1=${newTariff.electricity_tariff1}, тариф2=${newTariff.electricity_tariff2}, тариф3=${newTariff.electricity_tariff3}`;
  } else if (tariffType === 'all') {
    oldVal = 'изменены условия начисления';
    newVal = 'новые тарифы в приложении';
  } else {
    oldVal = `${oldTariff?.[tariffType] || 0} руб.`;
    newVal = `${newTariff[tariffType] || 0} руб.`;
  }

  let msg = `🔔 Изменение тарифа: ${label}\n`;
  msg += `Квартира: ${flat.name} (№${flat.id})\n`;
  msg += `Дата начала: ${formatDate(effectiveDate)}\n`;
  msg += `Старый тариф: ${oldVal}\n`;
  msg += `Новый тариф: ${newVal}\n`;

  const now = new Date();
  const effective = new Date(effectiveDate);
  const isCurrentMonth = effective.getFullYear() === now.getFullYear() && effective.getMonth() === now.getMonth();
  if (isCurrentMonth) {
    msg += '\n⚠️ Смена тарифа в текущем месяце. Показания до даты смены рассчитываются по старому тарифу.';
  }
  return msg;
}

function createApp(bot) {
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

  // ---- API: Telegram initData authentication for all roles ----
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
      if (!user.is_active) {
        return res.status(403).json({ error: 'Учётная запись заблокирована.' });
      }
      req.actorUser = user;
      req.dbUser = user;
      req.tgUser = parsed.user;
      req.impersonation = null;

      // Read-only impersonation ("Войти как арендодатель/арендатор") for super_admin support triage.
      // The header is ignored for every other role.
      const impersonateRaw = req.get('x-impersonate-user-id');
      if (impersonateRaw && user.role === 'super_admin') {
        const targetId = Number(impersonateRaw);
        const method = String(req.method || 'GET').toUpperCase();
        const fullPath = String(req.originalUrl || '').split('?')[0];
        const isStop = method === 'POST' && fullPath === '/api/impersonation/stop';

        if (!Number.isInteger(targetId) || targetId < 1 || targetId === user.user_id) {
          return res.status(400).json({
            error: 'Некорректный пользователь для просмотра.',
            code: 'impersonation_invalid',
          });
        }
        const target = await queries.getUser(targetId);
        if (!target || !target.is_active || !['admin', 'tenant'].includes(target.role)) {
          if (isStop) {
            // Target disappeared while impersonating: still let the superadmin exit cleanly.
            req.impersonation = {
              actor_user_id: user.user_id,
              target_user_id: targetId,
              target_role: null,
              target_flat_id: null,
              invalid_target: true,
            };
            return next();
          }
          return res.status(404).json({
            error: 'Пользователь для просмотра не найден или заблокирован.',
            code: 'impersonation_invalid',
          });
        }

        req.dbUser = target;
        req.impersonation = {
          actor_user_id: user.user_id,
          target_user_id: target.user_id,
          target_role: target.role,
          target_flat_id: target.flat_id || null,
          invalid_target: false,
        };

        // Impersonation is strictly read-only: only safe methods and the stop endpoint are allowed.
        if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !isStop) {
          return res.status(403).json({
            error: 'Режим просмотра: изменения недоступны.',
            code: 'impersonation_read_only',
          });
        }
      }
      return next();
    } catch (e) {
      return next(e);
    }
  });

  // ---- Me (any authenticated role) ----
  api.get('/me', (req, res) => {
    const tg = req.tgUser || {};
    const actor = req.actorUser || req.dbUser;
    const impersonating = !!req.impersonation;
    res.json({
      user_id: req.dbUser.user_id,
      role: req.dbUser.role,
      first_name: impersonating ? '' : (tg.first_name || ''),
      last_name: impersonating ? '' : (tg.last_name || ''),
      username: impersonating ? '' : (tg.username || ''),
      webapp_url: getWebAppUrl(),
      support_contact: config.SUPPORT_CONTACT,
      impersonation: impersonating
        ? {
            active: true,
            read_only: true,
            actor: {
              user_id: actor.user_id,
              role: actor.role,
              first_name: tg.first_name || '',
              last_name: tg.last_name || '',
              username: tg.username || '',
            },
            target: {
              user_id: req.dbUser.user_id,
              role: req.dbUser.role,
              flat_id: req.dbUser.flat_id || null,
            },
          }
        : { active: false },
    });
  });

  // ---- Read-only impersonation (super_admin only) ----
  api.post('/impersonation/start', async (req, res, next) => {
    try {
      const actor = req.actorUser;
      if (!actor || actor.role !== 'super_admin') {
        return res.status(403).json({ error: 'Доступ только для суперадминистратора.' });
      }
      if (req.impersonation) {
        return res.status(409).json({ error: 'Сначала завершите текущий просмотр.' });
      }
      const targetId = Number(req.body && req.body.user_id);
      if (!Number.isInteger(targetId) || targetId < 1) {
        return res.status(400).json({ error: 'Укажите пользователя для просмотра.' });
      }
      if (targetId === actor.user_id) {
        return res.status(400).json({ error: 'Нельзя открыть режим просмотра под собой.' });
      }
      const target = await queries.getUser(targetId);
      if (!target || !['admin', 'tenant'].includes(target.role)) {
        return res.status(404).json({ error: 'Пользователь не найден.' });
      }
      if (!target.is_active) {
        return res.status(400).json({ error: 'Пользователь заблокирован.' });
      }
      obs.logAudit({
        actorId: actor.user_id,
        actorRole: actor.role,
        onBehalfOf: target.user_id,
        action: 'impersonation.start',
        entityType: 'user',
        entityId: target.user_id,
        flatId: target.flat_id || null,
        summary: `Вход в режим просмотра: ${target.role === 'admin' ? 'арендодатель' : 'арендатор'} #${target.user_id}`,
        meta: { target_role: target.role, read_only: true },
        source: 'web',
      });
      return res.json({
        impersonation: {
          active: true,
          read_only: true,
          target: {
            user_id: target.user_id,
            role: target.role,
            flat_id: target.flat_id || null,
          },
        },
      });
    } catch (e) { next(e); }
  });

  api.post('/impersonation/stop', async (req, res, next) => {
    try {
      if (req.impersonation) {
        obs.logAudit({
          actorId: req.actorUser.user_id,
          actorRole: req.actorUser.role,
          onBehalfOf: req.impersonation.target_user_id,
          action: 'impersonation.stop',
          entityType: 'user',
          entityId: req.impersonation.target_user_id,
          flatId: req.impersonation.target_flat_id || null,
          summary: `Выход из режима просмотра (${req.impersonation.target_role || 'пользователь'} #${req.impersonation.target_user_id})`,
          meta: { invalid_target: !!req.impersonation.invalid_target },
          source: 'web',
        });
      }
      return res.json({ ok: true });
    } catch (e) { next(e); }
  });

  // ---- Client-side error reporter (any authenticated role) ----
  api.post('/errors/client', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, 1000) : '';
    if (!message) return res.status(400).json({ error: 'Сообщение об ошибке обязательно.' });
    const stack = typeof body.stack === 'string' ? body.stack.slice(0, 4000) : '';
    const route = typeof body.route === 'string' ? body.route.slice(0, 300) : '';
    let context = body.context && typeof body.context === 'object' ? body.context : null;
    try {
      const serialized = JSON.stringify(context || null);
      if (serialized && serialized.length > 3000) context = { truncated: serialized.slice(0, 3000) };
    } catch (e) { context = null; }
    obs.captureError({ message, stack }, {
      source: 'client',
      route,
      method: 'CLIENT',
      userId: req.dbUser.user_id,
      role: req.dbUser.role,
      context: {
        ...(context || {}),
        url: typeof body.url === 'string' ? body.url.slice(0, 300) : undefined,
        user_agent: (req.get('user-agent') || '').slice(0, 300),
      },
    });
    return res.json({ ok: true });
  });

  // ============================================================
  // Superadmin API (super_admin only) — keeps existing paths
  // ============================================================
  const superApi = express.Router();
  superApi.use(requireRole(['super_admin'], 'Доступ только для суперадминистратора.'));

  superApi.get('/overview', async (req, res, next) => {
    try {
      const stats = await queries.getOverviewStats();
      res.json(stats);
    } catch (e) { next(e); }
  });

  // ---- Landlords ----
  superApi.get('/landlords', async (req, res, next) => {
    try {
      const list = await queries.listLandlordsWithStats();
      res.json({ items: list });
    } catch (e) { next(e); }
  });

  superApi.get('/landlords/:id', async (req, res, next) => {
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

  superApi.patch('/landlords/:id/subscription', async (req, res, next) => {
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

      obs.auditFromReq(req, {
        action: 'subscription.update',
        entityType: 'user',
        entityId: id,
        summary: `Тариф арендодателя #${id}: до ${maxFlats} кв., ${endDate === '9999-12-31' ? 'бессрочно' : `до ${endDate}`}`,
        meta: {
          max_flats: maxFlats,
          end_date: endDate,
          previous: existing ? { max_flats: existing.max_flats, end_date: existing.end_date } : null,
        },
      });

      return res.json({ subscription: subscriptionView(saved) });
    } catch (e) { next(e); }
  });

  // ---- Tenants ----
  superApi.get('/tenants', async (req, res, next) => {
    try {
      const items = await queries.listTenantsDetailed();
      res.json({ items });
    } catch (e) { next(e); }
  });

  // ---- Users: block / unblock / delete ----
  superApi.patch('/users/:id/active', async (req, res, next) => {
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
      obs.auditFromReq(req, {
        action: req.body.active ? 'user.unblock' : 'user.block',
        entityType: 'user',
        entityId: id,
        flatId: target.flat_id || null,
        summary: `${req.body.active ? 'Разблокирован' : 'Заблокирован'} пользователь #${id} (${target.role})`,
        meta: { role: target.role, active: req.body.active },
      });
      return res.json({ user_id: updated.user_id, is_active: !!updated.is_active });
    } catch (e) { next(e); }
  });

  superApi.delete('/users/:id', async (req, res, next) => {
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
        obs.auditFromReq(req, {
          action: 'user.delete',
          entityType: 'user',
          entityId: id,
          summary: `Удалён арендодатель #${id} вместе с квартирами`,
          meta: { role: target.role },
        });
        return res.json({ deleted: id, role: 'admin' });
      }
      await queries.deleteUser(id);
      obs.auditFromReq(req, {
        action: 'user.delete',
        entityType: 'user',
        entityId: id,
        flatId: target.flat_id || null,
        summary: `Удалён пользователь #${id} (${target.role})`,
        meta: { role: target.role },
      });
      return res.json({ deleted: id, role: target.role });
    } catch (e) { next(e); }
  });

  // ---- Flats ----
  superApi.get('/flats', async (req, res, next) => {
    try {
      const items = await queries.listFlatsDetailed();
      res.json({ items });
    } catch (e) { next(e); }
  });

  superApi.get('/flats/:id', async (req, res, next) => {
    try {
      const detail = await queries.getFlatDetail(Number(req.params.id));
      if (!detail) return res.status(404).json({ error: 'Квартира не найдена.' });
      return res.json(detail);
    } catch (e) { next(e); }
  });

  // ---- History ----
  superApi.get('/history', async (req, res, next) => {
    try {
      const limit = Number(req.query.limit) || 100;
      const type = req.query.type ? String(req.query.type) : null;
      const flatId = req.query.flat_id ? Number(req.query.flat_id) : null;
      if (type && !ALLOWED_TX_TYPES.includes(type)) {
        return res.status(400).json({ error: 'Неизвестный тип операции.' });
      }
      const items = await queries.listTransactionsDetailed(limit, type, flatId);
      return res.json({ items });
    } catch (e) { next(e); }
  });

  // ---- Observability: audit journal / analytics / error monitoring ----
  superApi.get('/audit', async (req, res, next) => {
    try {
      const result = await queries.listAuditLog({
        limit: req.query.limit,
        offset: req.query.offset,
        action: req.query.action ? String(req.query.action) : undefined,
        actorId: req.query.actor_id ? Number(req.query.actor_id) : undefined,
        source: req.query.source ? String(req.query.source) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
        flatId: req.query.flat_id ? Number(req.query.flat_id) : undefined,
        from: req.query.from ? String(req.query.from) : undefined,
        to: req.query.to ? String(req.query.to) : undefined,
      });
      const facets = await queries.getAuditFacets();
      return res.json({ ...result, facets });
    } catch (e) { next(e); }
  });

  superApi.get('/analytics', async (req, res, next) => {
    try {
      const data = await queries.getAnalytics(req.query.days);
      return res.json(data);
    } catch (e) { next(e); }
  });

  superApi.get('/errors', async (req, res, next) => {
    try {
      const result = await queries.listAppErrors({
        limit: req.query.limit,
        offset: req.query.offset,
        status: req.query.status ? String(req.query.status) : 'all',
        source: req.query.source ? String(req.query.source) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
      });
      const counts = await queries.getAppErrorCounts();
      return res.json({ ...result, counts });
    } catch (e) { next(e); }
  });

  superApi.patch('/errors/:id/resolved', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({ error: 'Некорректный ID ошибки.' });
      }
      const existing = await queries.getAppErrorById(id);
      if (!existing) return res.status(404).json({ error: 'Ошибка не найдена.' });
      if (typeof (req.body && req.body.resolved) !== 'boolean') {
        return res.status(400).json({ error: 'Поле resolved должно быть true/false.' });
      }
      const updated = await queries.setAppErrorResolved(id, req.body.resolved, req.actorUser.user_id);
      obs.auditFromReq(req, {
        action: req.body.resolved ? 'error.resolve' : 'error.reopen',
        entityType: 'error',
        entityId: id,
        summary: `${req.body.resolved ? 'Ошибка отмечена решённой' : 'Ошибка возвращена в работу'}: ${existing.message}`,
        meta: { fingerprint: existing.fingerprint, source: existing.source, occurrences: existing.occurrences },
      });
      const counts = await queries.getAppErrorCounts();
      return res.json({ item: updated, counts });
    } catch (e) { next(e); }
  });

  // Manual retention cleanup (no automatic deletion of domain data; only observability tables).
  superApi.post('/maintenance/cleanup', async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const hasAuditDays = body.audit_days !== undefined && body.audit_days !== null && body.audit_days !== '';
      const hasErrorDays = body.resolved_errors_days !== undefined && body.resolved_errors_days !== null && body.resolved_errors_days !== '';
      const auditDays = hasAuditDays ? Number(body.audit_days) : null;
      const resolvedErrorsDays = hasErrorDays ? Number(body.resolved_errors_days) : null;
      if (auditDays !== null && (!Number.isFinite(auditDays) || auditDays < 7)) {
        return res.status(400).json({ error: 'Срок хранения журнала — не менее 7 дней.' });
      }
      if (resolvedErrorsDays !== null && (!Number.isFinite(resolvedErrorsDays) || resolvedErrorsDays < 1)) {
        return res.status(400).json({ error: 'Срок хранения решённых ошибок — не менее 1 дня.' });
      }
      if (auditDays === null && resolvedErrorsDays === null) {
        return res.status(400).json({ error: 'Укажите, что очистить: audit_days и/или resolved_errors_days.' });
      }
      const removedAudit = auditDays !== null ? obs.cleanupAudit(auditDays) : 0;
      const removedErrors = resolvedErrorsDays !== null
        ? obs.cleanupAppErrors({ resolvedOnly: true, olderThanDays: resolvedErrorsDays })
        : 0;
      obs.auditFromReq(req, {
        action: 'maintenance.cleanup',
        entityType: 'maintenance',
        summary: `Очистка observability: журнал −${removedAudit}, решённые ошибки −${removedErrors}`,
        meta: {
          audit_days: auditDays,
          resolved_errors_days: resolvedErrorsDays,
          removed_audit: removedAudit,
          removed_errors: removedErrors,
        },
      });
      return res.json({ removed_audit: removedAudit, removed_errors: removedErrors });
    } catch (e) { next(e); }
  });

  // ---- Admin invites ----
  superApi.get('/invites', async (req, res, next) => {
    try {
      const items = (await queries.listActiveAdminInvites()).map(inviteView);
      res.json({ items });
    } catch (e) { next(e); }
  });

  superApi.post('/invites', async (req, res, next) => {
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
        return res.status(400).json({ error: 'Для расширенного доступа укажите дату окончания.' });
      }
      // The base plan (1 flat) never expires and is ignored by the sign-up handler when no paid params exist.
      if (!maxFlats || maxFlats <= 1) endDate = null;

      const token = await queries.createInviteToken('admin', null, endDate, maxFlats);
      obs.auditFromReq(req, {
        action: 'invite.create',
        entityType: 'invite',
        entityId: token.id,
        summary: `Создано приглашение арендодателя (лимит ${maxFlats || 1} кв.${endDate ? `, до ${endDate}` : ''})`,
        meta: { role: 'admin', max_flats: maxFlats, end_date: endDate },
      });
      return res.status(201).json({ invite: inviteView(token) });
    } catch (e) { next(e); }
  });

  superApi.delete('/invites/:id', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        return res.status(400).json({ error: 'Некорректный ID приглашения.' });
      }
      await queries.revokeInviteToken(id);
      obs.auditFromReq(req, {
        action: 'invite.revoke',
        entityType: 'invite',
        entityId: id,
        summary: `Отозвано приглашение арендодателя #${id}`,
      });
      return res.json({ revoked: id });
    } catch (e) { next(e); }
  });

  // ============================================================
  // Landlord API (admin)
  // ============================================================
  const landlordApi = express.Router();
  landlordApi.use(requireRole(['admin', 'super_admin'], 'Раздел доступен только арендодателю.'));

  async function getOwnedFlat(req, res) {
    const flatId = Number(req.params.id);
    if (!Number.isInteger(flatId) || flatId < 1) {
      res.status(400).json({ error: 'Некорректный номер квартиры.' });
      return null;
    }
    const flat = await queries.getFlat(flatId);
    if (!flat || !canManageFlat(req.dbUser, flat)) {
      res.status(404).json({ error: 'Квартира не найдена.' });
      return null;
    }
    return flat;
  }

  const LOCKED_FLAT_MESSAGE = 'Эта квартира доступна только для просмотра: срок расширенного доступа истёк. Продлите доступ через /support в боте.';

  // Base features are always available; only extra flats are locked after extended access expires.
  async function ensureFlatWritable(req, res, flat) {
    if (req.dbUser.role === 'super_admin') return true;
    const locked = await queries.isFlatLockedForAdmin(req.dbUser.user_id, flat.id);
    if (locked) {
      res.status(403).json({ error: LOCKED_FLAT_MESSAGE });
      return false;
    }
    return true;
  }

  async function landlordSubscriptionPayload(user) {
    if (user.role === 'super_admin') {
      return {
        subscription: {
          end_date: '9999-12-31', max_flats: 1000, active: true, free_plan: false,
          plan: 'extended', extended: true, extended_active: true, effective_max_flats: 1000,
        },
        flat_count: await queries.countFlatsForAdmin(user.user_id),
        tenant_count: await queries.countTenantsForAdmin(user.user_id),
      };
    }
    const sub = await queries.getSubscription(user.user_id);
    return {
      subscription: sub ? subscriptionView(sub) : null,
      flat_count: await queries.countFlatsForAdmin(user.user_id),
      tenant_count: await queries.countTenantsForAdmin(user.user_id),
    };
  }

  // ---- Dashboard ----
  landlordApi.get('/overview', async (req, res, next) => {
    try {
      const uid = req.dbUser.user_id;
      const mk = monthKey();
      const [subPayload, stats, flats, recent] = await Promise.all([
        landlordSubscriptionPayload(req.dbUser),
        queries.getLandlordOverviewStats(uid, mk),
        queries.listLandlordFlats(uid, mk, req.dbUser.role === 'super_admin'),
        queries.listTransactionsForAdminFiltered(uid, 8),
      ]);
      res.json({
        month: mk,
        ...subPayload,
        ...stats,
        flats,
        recent,
      });
    } catch (e) { next(e); }
  });

  landlordApi.get('/subscription', async (req, res, next) => {
    try {
      res.json(await landlordSubscriptionPayload(req.dbUser));
    } catch (e) { next(e); }
  });

  // Flats with a configured tariff that can be used as a copy source (earliest flat first).
  landlordApi.get('/tariff-sources', async (req, res, next) => {
    try {
      const items = await queries.listTariffSources(req.dbUser.user_id);
      res.json({ items });
    } catch (e) { next(e); }
  });

  // ---- Flats ----
  landlordApi.get('/flats', async (req, res, next) => {
    try {
      const items = await queries.listLandlordFlats(req.dbUser.user_id, monthKey(), req.dbUser.role === 'super_admin');
      res.json({ items });
    } catch (e) { next(e); }
  });

  landlordApi.post('/flats', async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const name = String(body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Введите название квартиры.' });
      if (name.length > 100) return res.status(400).json({ error: 'Название квартиры не должно превышать 100 символов.' });

      if (req.dbUser.role !== 'super_admin') {
        const sub = await queries.getSubscription(req.dbUser.user_id);
        const extendedActive = queries.isExtendedActive(sub);
        const limit = queries.getEffectiveFlatLimit(sub);
        const count = await queries.countFlatsForAdmin(req.dbUser.user_id);
        if (count >= limit) {
          if (!extendedActive) {
            if (queries.isExtendedPlan(sub)) {
              return res.status(400).json({ error: `Срок расширенного доступа истёк. Продлите его через /support, чтобы снова добавлять квартиры (базовый тариф — ${queries.FREE_PLAN_MAX_FLATS} квартира).` });
            }
            return res.status(400).json({ error: `Базовый тариф позволяет вести ${queries.FREE_PLAN_MAX_FLATS} квартиру. Чтобы вести несколько квартир, подключите расширенный доступ через /support.` });
          }
          return res.status(400).json({ error: `Превышен лимит квартир (${sub.max_flats}). Обратитесь к суперадминистратору через /support.` });
        }
      }

      let initialBalance = 0;
      if (body.initial_balance !== undefined && body.initial_balance !== null && body.initial_balance !== '') {
        const n = parseFiniteNumber(body.initial_balance);
        if (n === null) return res.status(400).json({ error: 'Начальный баланс должен быть числом.' });
        initialBalance = round2(n);
      }

      let initialReadings = null;
      if (body.initial_readings && typeof body.initial_readings === 'object') {
        const elec = parseNonNegative(body.initial_readings.electricity);
        const water = parseNonNegative(body.initial_readings.water);
        const gas = parseNonNegative(body.initial_readings.gas);
        if (elec === null || water === null || gas === null) {
          return res.status(400).json({ error: 'Начальные показания должны быть неотрицательными числами.' });
        }
        initialReadings = { electricity: elec, water, gas };
      }

      let tariffData = null;
      let rentEnabled = false;
      let rentAmount = 0;
      if (body.tariff && typeof body.tariff === 'object') {
        const built = buildTariffData(body.tariff, null);
        if (built.error) return res.status(400).json({ error: built.error });
        tariffData = built.data;
        if (body.rent_enabled !== undefined || body.rent_amount !== undefined) {
          const rent = body.rent_amount === undefined || body.rent_amount === ''
            ? 0
            : parseNonNegative(body.rent_amount);
          if (rent === null) return res.status(400).json({ error: 'Сумма аренды должна быть неотрицательным числом.' });
          rentEnabled = body.rent_enabled !== undefined ? !!body.rent_enabled : rent > 0;
          rentAmount = round2(rent);
        }
      }

      // Optional one-time tariff snapshot from another own flat (rent is not copied).
      let tariffSource = null;
      if (body.copy_tariff_from_flat_id !== undefined && body.copy_tariff_from_flat_id !== null && body.copy_tariff_from_flat_id !== '') {
        const sourceId = Number(body.copy_tariff_from_flat_id);
        if (!Number.isInteger(sourceId) || sourceId <= 0) {
          return res.status(400).json({ error: 'Некорректная квартира-источник тарифов.' });
        }
        const sourceFlat = await queries.getFlat(sourceId);
        if (!sourceFlat || !canManageFlat(req.dbUser, sourceFlat)) {
          return res.status(400).json({ error: 'Квартира-источник тарифов не найдена.' });
        }
        const sourceTariff = await queries.getCurrentTariff(sourceId);
        if (!sourceTariff) {
          return res.status(400).json({ error: 'У квартиры-источника не настроены тарифы.' });
        }
        tariffSource = { flat: sourceFlat, tariff: sourceTariff };
      }

      // Start from zero: the initial balance is applied exactly once via the initial transaction.
      const flat = await queries.createFlat(name, req.dbUser.user_id, 0);
      if (initialBalance !== 0) {
        await queries.createInitialBalanceTransaction(flat.id, initialBalance, req.dbUser.user_id);
      }
      if (tariffSource) {
        const firstDayStr = `${dateStrInTz(new Date(), config.TIMEZONE).slice(0, 7)}-01`;
        await queries.createTariffRecord(flat.id, queries.tariffDataFromRecord(tariffSource.tariff), firstDayStr);
      } else if (tariffData) {
        const firstDayStr = `${dateStrInTz(new Date(), config.TIMEZONE).slice(0, 7)}-01`;
        await queries.createTariffRecord(flat.id, tariffData, firstDayStr);
        if (rentEnabled) await queries.setRent(flat.id, true, rentAmount);
      } else if (rentEnabled) {
        await queries.setRent(flat.id, true, rentAmount);
      }
      if (initialReadings) {
        await queries.setInitialReadings(flat.id, initialReadings.electricity, initialReadings.water, initialReadings.gas);
      }
      await queries.setSelectedFlat(req.dbUser.user_id, flat.id);
      const fresh = await queries.getFlat(flat.id);
      obs.auditFromReq(req, {
        action: 'flat.create',
        entityType: 'flat',
        entityId: flat.id,
        flatId: flat.id,
        summary: `Создана квартира «${fresh.name}»`,
        meta: {
          initial_balance: initialBalance,
          copy_tariff_from_flat_id: tariffSource ? tariffSource.flat.id : null,
          tariff_configured: !!(tariffSource || tariffData),
          rent_enabled: rentEnabled,
          rent_amount: rentAmount,
          initial_readings_set: !!initialReadings,
        },
      });
      return res.status(201).json({ flat: fresh });
    } catch (e) { next(e); }
  });

  landlordApi.get('/flats/:id', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      const mk = monthKey();
      const [sub, currentTariff, tariffs, readings, transactions, tenants, invite, state, monthAccrual] = await Promise.all([
        req.dbUser.role === 'admin' ? queries.getSubscription(req.dbUser.user_id) : Promise.resolve(null),
        queries.getCurrentTariff(flat.id),
        queries.getFlatTariffHistory(flat.id, 24),
        queries.getFlatReadings(flat.id, 60),
        queries.listTransactionsDetailed(120, null, flat.id),
        queries.listTenantsForFlat(flat.id),
        queries.getActiveTenantInvite(flat.id),
        readingsLib.getSubmissionState(flat.id, mk),
        queries.getAccrualForMonth(flat.id, mk),
      ]);

      const activeTenants = tenants.filter((t) => t.is_active).length;
      // Extra flats become read-only after the extended access expires; the base flat is never locked.
      const isLocked = req.dbUser.role !== 'super_admin'
        && await queries.isFlatLockedForAdmin(req.dbUser.user_id, flat.id);

      return res.json({
        flat: { ...flat, balance: round2(flat.balance) },
        subscription: subscriptionView(sub),
        is_locked: isLocked,
        month: mk,
        current_tariff: currentTariff,
        tariffs,
        readings,
        transactions,
        tenants,
        active_tenant_count: activeTenants,
        invite: inviteView(invite),
        // Landlord may always submit readings when a tariff is configured,
        // even if active tenants exist: the last submission wins.
        // Superadmin may correct readings only in own flats.
        readings_context: buildReadingsContext(state, {
          canCorrectReadings: req.dbUser.role !== 'super_admin' || flat.admin_user_id === req.dbUser.user_id,
        }),
        month_accrual: monthAccrual || null,
      });
    } catch (e) { next(e); }
  });

  landlordApi.patch('/flats/:id', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      if (!(await ensureFlatWritable(req, res, flat))) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const changed = [];

      if (body.name !== undefined) {
        const name = String(body.name || '').trim();
        if (!name) return res.status(400).json({ error: 'Название квартиры не может быть пустым.' });
        if (name.length > 100) return res.status(400).json({ error: 'Название квартиры не должно превышать 100 символов.' });
        await queries.updateFlatName(flat.id, name);
        changed.push('name');
      }

      if (body.rent_enabled !== undefined || body.rent_amount !== undefined) {
        let amount = Number(flat.rent_amount) || 0;
        if (body.rent_amount !== undefined) {
          const parsed = parseNonNegative(body.rent_amount);
          if (parsed === null) return res.status(400).json({ error: 'Сумма аренды должна быть неотрицательным числом.' });
          amount = round2(parsed);
        }
        const enabled = body.rent_enabled !== undefined ? !!body.rent_enabled : true;
        await queries.setRent(flat.id, enabled, amount);
        changed.push('rent');
      }

      const fresh = await queries.getFlat(flat.id);
      if (changed.length) {
        obs.auditFromReq(req, {
          action: 'flat.update',
          entityType: 'flat',
          entityId: flat.id,
          flatId: flat.id,
          summary: `Изменена квартира «${fresh.name}» (${changed.map((c) => (c === 'name' ? 'название' : 'аренда')).join(', ')})`,
          meta: {
            changed,
            previous_name: flat.name,
            name: fresh.name,
            rent_enabled: !!fresh.rent_enabled,
            rent_amount: Number(fresh.rent_amount) || 0,
          },
        });
      }
      return res.json({ flat: { ...fresh, balance: round2(fresh.balance) } });
    } catch (e) { next(e); }
  });

  landlordApi.delete('/flats/:id', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      if (!(await ensureFlatWritable(req, res, flat))) return;
      const confirm = String(req.body && req.body.confirm !== undefined ? req.body.confirm : '').trim();
      if (confirm !== String(flat.id) && confirm !== flat.name) {
        return res.status(400).json({ error: 'Подтверждение не совпадает. Введите название квартиры для удаления.' });
      }
      await queries.deleteFlatCascade(flat.id);
      obs.auditFromReq(req, {
        action: 'flat.delete',
        entityType: 'flat',
        entityId: flat.id,
        flatId: flat.id,
        summary: `Удалена квартира «${flat.name}»`,
        meta: { name: flat.name },
      });
      return res.json({ deleted: flat.id });
    } catch (e) { next(e); }
  });

  // ---- Payments & history ----
  landlordApi.post('/flats/:id/payments', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      if (!(await ensureFlatWritable(req, res, flat))) return;
      const amount = parseFiniteNumber(req.body && req.body.amount);
      if (amount === null) return res.status(400).json({ error: 'Введите сумму платежа числом.' });
      const rounded = round2(amount);
      if (Math.round(rounded * 100) === 0) {
        return res.status(400).json({ error: 'Сумма должна быть отлична от нуля.' });
      }
      const transaction = await queries.createPayment(flat.id, monthKey(), rounded, req.dbUser.user_id);
      const balance = await queries.getBalance(flat.id);
      obs.auditFromReq(req, {
        action: 'payment.create',
        entityType: 'transaction',
        entityId: transaction.id,
        flatId: flat.id,
        summary: `${rounded > 0 ? 'Платёж' : 'Корректировка долга'} ${formatMoney(Math.abs(rounded))} по квартире «${flat.name}»`,
        meta: { amount: rounded, balance, month: transaction.month },
      });
      const tenantMsg = rounded > 0
        ? `💰 Внесён платёж на сумму ${formatMoney(rounded)}.\n${balanceStatus(balance)}`
        : `📌 Арендодатель увеличил долг на ${formatMoney(-rounded)}.\n${balanceStatus(balance)}`;
      await notifyFlatTenants(bot, flat.id, tenantMsg);
      return res.status(201).json({ transaction, balance });
    } catch (e) { next(e); }
  });

  landlordApi.delete('/transactions/:id', async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Некорректный ID операции.' });
      const txn = await queries.getTransactionById(id);
      if (!txn || txn.type !== 'payment') return res.status(404).json({ error: 'Платёж не найден.' });
      const flat = await queries.getFlat(txn.flat_id);
      if (!flat || !canManageFlat(req.dbUser, flat)) return res.status(404).json({ error: 'Платёж не найден.' });
      if (!(await ensureFlatWritable(req, res, flat))) return;
      const deleted = await queries.deletePayment(id);
      if (!deleted) return res.status(404).json({ error: 'Платёж уже удалён.' });
      const balance = await queries.getBalance(flat.id);
      obs.auditFromReq(req, {
        action: 'payment.delete',
        entityType: 'transaction',
        entityId: id,
        flatId: flat.id,
        summary: `Удалена операция ${formatMoney(Math.abs(deleted.amount))} по квартире «${flat.name}»`,
        meta: { amount: deleted.amount, month: deleted.month, balance },
      });
      const d = parseDbDate(deleted.created_at);
      const date = d && !isNaN(d) ? d.toLocaleDateString('ru-RU', { timeZone: config.TIMEZONE || 'Europe/Moscow' }) : '';
      const what = Number(deleted.amount) < 0
        ? `платёж на сумму ${formatMoney(-deleted.amount)}`
        : `корректировка долга на ${formatMoney(deleted.amount)}`;
      await notifyFlatTenants(bot, flat.id, `🗑 Арендодатель удалил ${what} от ${date}.\n${balanceStatus(balance)}`);
      return res.json({ deleted: id, balance });
    } catch (e) { next(e); }
  });

  landlordApi.get('/history', async (req, res, next) => {
    try {
      const type = req.query.type ? String(req.query.type) : null;
      if (type && !ALLOWED_TX_TYPES.includes(type)) {
        return res.status(400).json({ error: 'Неизвестный тип операции.' });
      }
      const flatId = req.query.flat_id ? Number(req.query.flat_id) : null;
      if (flatId) {
        const flat = await queries.getFlat(flatId);
        if (!flat || !canManageFlat(req.dbUser, flat)) {
          return res.status(404).json({ error: 'Квартира не найдена.' });
        }
      }
      const items = await queries.listTransactionsForAdminFiltered(
        req.dbUser.user_id,
        clampLimit(req.query.limit, 100, 500),
        type,
        flatId
      );
      return res.json({ items });
    } catch (e) { next(e); }
  });

  // ---- Tariffs ----
  landlordApi.post('/flats/:id/tariff', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      if (!(await ensureFlatWritable(req, res, flat))) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};

      let effectiveDate;
      if (body.effective_from) {
        const raw = String(body.effective_from).trim();
        const isoDate = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : parseDateInput(raw);
        if (!isoDate || !isValidIsoDate(isoDate)) {
          return res.status(400).json({ error: 'Некорректная дата начала действия тарифа.' });
        }
        effectiveDate = toFirstDayOfMonth(isoDate);
      } else {
        effectiveDate = `${dateStrInTz(new Date(), config.TIMEZONE).slice(0, 7)}-01`;
      }
      if (!isCurrentOrFutureMonth(effectiveDate)) {
        return res.status(400).json({ error: 'Дата не может быть раньше первого числа текущего месяца.' });
      }

      const currentTariff = await queries.getCurrentTariff(flat.id);
      const built = buildTariffData(body, currentTariff);
      if (built.error) return res.status(400).json({ error: built.error });

      const saved = await queries.createTariffRecord(flat.id, built.data, effectiveDate);
      obs.auditFromReq(req, {
        action: 'tariff.update',
        entityType: 'tariff',
        entityId: saved && saved.id,
        flatId: flat.id,
        summary: `Изменён тариф квартиры «${flat.name}» с ${effectiveDate}`,
        meta: { effective_from: effectiveDate, tariff: built.data, previous: currentTariff ? queries.tariffDataFromRecord(currentTariff) : null },
      });
      const msg = tariffChangeMessage(flat, 'all', currentTariff, built.data, effectiveDate);
      await notifyFlatTenants(bot, flat.id, msg);
      return res.status(201).json({ tariff: saved });
    } catch (e) { next(e); }
  });

  // One-time copy of the current tariff from another own flat (tariffs only, rent is not copied).
  landlordApi.post('/flats/:id/tariff/copy', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      if (!(await ensureFlatWritable(req, res, flat))) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};

      const sourceId = Number(body.source_flat_id);
      if (!Number.isInteger(sourceId) || sourceId <= 0) {
        return res.status(400).json({ error: 'Выберите квартиру-источник тарифов.' });
      }
      if (sourceId === flat.id) {
        return res.status(400).json({ error: 'Нельзя перенести тарифы из этой же квартиры.' });
      }
      const sourceFlat = await queries.getFlat(sourceId);
      if (!sourceFlat || !canManageFlat(req.dbUser, sourceFlat)) {
        return res.status(400).json({ error: 'Квартира-источник тарифов не найдена.' });
      }
      const sourceTariff = await queries.getCurrentTariff(sourceId);
      if (!sourceTariff) {
        return res.status(400).json({ error: 'У квартиры-источника не настроены тарифы.' });
      }

      let effectiveDate;
      if (body.effective_from) {
        const raw = String(body.effective_from).trim();
        const isoDate = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : parseDateInput(raw);
        if (!isoDate || !isValidIsoDate(isoDate)) {
          return res.status(400).json({ error: 'Некорректная дата начала действия тарифа.' });
        }
        effectiveDate = toFirstDayOfMonth(isoDate);
      } else {
        effectiveDate = `${dateStrInTz(new Date(), config.TIMEZONE).slice(0, 7)}-01`;
      }
      if (!isCurrentOrFutureMonth(effectiveDate)) {
        return res.status(400).json({ error: 'Дата не может быть раньше первого числа текущего месяца.' });
      }

      const currentTariff = await queries.getCurrentTariff(flat.id);
      if (currentTariff && queries.tariffsEqual(currentTariff, sourceTariff)) {
        return res.status(400).json({ error: `Тарифы уже совпадают с квартирой «${sourceFlat.name}».` });
      }

      const copiedData = queries.tariffDataFromRecord(sourceTariff);
      const saved = await queries.createTariffRecord(flat.id, copiedData, effectiveDate);
      obs.auditFromReq(req, {
        action: 'tariff.copy',
        entityType: 'tariff',
        entityId: saved && saved.id,
        flatId: flat.id,
        summary: `Тариф скопирован в «${flat.name}» из «${sourceFlat.name}» (с ${effectiveDate})`,
        meta: {
          source_flat_id: sourceFlat.id,
          source_flat_name: sourceFlat.name,
          effective_from: effectiveDate,
          tariff: copiedData,
        },
      });
      const msg = tariffChangeMessage(flat, 'all', currentTariff, copiedData, effectiveDate);
      await notifyFlatTenants(bot, flat.id, msg);
      return res.status(201).json({
        tariff: saved,
        source_flat: { id: sourceFlat.id, name: sourceFlat.name },
      });
    } catch (e) { next(e); }
  });

  // ---- Rent ----
  landlordApi.put('/flats/:id/rent', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      if (!(await ensureFlatWritable(req, res, flat))) return;
      const enabled = !!(req.body && req.body.rent_enabled);
      const rawAmount = req.body && req.body.rent_amount !== undefined ? req.body.rent_amount : 0;
      const amount = parseNonNegative(rawAmount);
      if (amount === null) return res.status(400).json({ error: 'Сумма аренды должна быть неотрицательным числом.' });
      await queries.setRent(flat.id, enabled, round2(amount));
      obs.auditFromReq(req, {
        action: 'rent.update',
        entityType: 'flat',
        entityId: flat.id,
        flatId: flat.id,
        summary: `Аренда «${flat.name}»: ${enabled ? `${formatMoney(round2(amount))} / мес` : 'выключена'}`,
        meta: { rent_enabled: enabled, rent_amount: round2(amount), previous: { rent_enabled: !!flat.rent_enabled, rent_amount: Number(flat.rent_amount) || 0 } },
      });
      const fresh = await queries.getFlat(flat.id);
      return res.json({ flat: { ...fresh, balance: round2(fresh.balance) } });
    } catch (e) { next(e); }
  });

  // ---- Submission context for an explicit month (default: current) ----
  landlordApi.get('/flats/:id/readings/context', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      let mk;
      try {
        mk = req.query.month ? readingsLib.validateMonthInput(String(req.query.month)) : monthKey();
      } catch (e) {
        return readingsErrorResponse(res, e);
      }
      const state = await readingsLib.getSubmissionState(flat.id, mk);
      if (!state) return res.status(404).json({ error: 'Квартира не найдена.' });
      const [balance, accrual] = await Promise.all([
        queries.getBalance(flat.id),
        queries.getAccrualForMonth(flat.id, mk),
      ]);
      return res.json({
        ...buildReadingsContext(state, {
          canCorrectReadings: req.dbUser.role !== 'super_admin' || flat.admin_user_id === req.dbUser.user_id,
        }),
        balance,
        accrual: accrual || null,
      });
    } catch (e) { next(e); }
  });

  // ---- Initial readings (baseline for the previous month) ----
  landlordApi.put('/flats/:id/readings/initial', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      if (!(await ensureFlatWritable(req, res, flat))) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const electricity = parseNonNegative(body.electricity);
      const water = parseNonNegative(body.water);
      const gas = parseNonNegative(body.gas);
      if (electricity === null || water === null || gas === null) {
        return res.status(400).json({ error: 'Все значения должны быть неотрицательными числами.' });
      }
      let result;
      try {
        result = await readingsLib.setInitialReadings({
          flatId: flat.id,
          electricity,
          water,
          gas,
          submittedBy: req.dbUser.user_id,
        });
      } catch (e) {
        return readingsErrorResponse(res, e);
      }
      const saved = result.reading;
      obs.auditFromReq(req, {
        action: 'readings.initial.update',
        entityType: 'flat',
        entityId: flat.id,
        flatId: flat.id,
        summary: `Начальные показания «${flat.name}»: эл. ${electricity}, вода ${water}, газ ${gas}`,
        meta: { electricity, water, gas, recalculated: result.recalculated },
      });
      return res.json({ reading: saved, recalculated: result.recalculated, balance: result.balance });
    } catch (e) { next(e); }
  });

  // ---- Submit / recalculate readings for an explicit month (default: current) ----
  // The landlord may submit even when active tenants exist; the last submission wins.
  // A month whose readings would cover several months requires confirm_gap (409 otherwise).
  landlordApi.post('/flats/:id/readings', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      if (!(await ensureFlatWritable(req, res, flat))) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestedMonth = body.month === undefined || body.month === null || body.month === ''
        ? monthKey()
        : String(body.month).trim();
      const confirmGap = body.confirm_gap === true || body.confirm_gap === 1 || body.confirm_gap === '1' || body.confirm_gap === 'true';
      let result;
      try {
        result = await readingsLib.submitReadings({
          flatId: flat.id,
          values: body,
          submittedBy: req.dbUser.user_id,
          mk: requestedMonth,
          confirmGap,
        });
      } catch (e) {
        return readingsErrorResponse(res, e);
      }

      obs.auditFromReq(req, {
        action: 'readings.submit',
        entityType: 'flat',
        entityId: flat.id,
        flatId: flat.id,
        summary: `Показания за ${result.month} по «${flat.name}»: начислено ${formatMoney(result.total)}`,
        meta: {
          month: result.month,
          total: result.total,
          balance: result.balance,
          electricity: body.electricity,
          water: body.water,
          gas: body.gas,
          previous_month: result.previous_month,
          gap_months: result.gap_months || null,
          confirmed_gap: !!(result.gap_months && result.gap_months.length),
          recalculated: result.recalculated,
        },
      });
      // Active tenants are notified that the landlord submitted/replaced the month's readings.
      const tenantMsg = `📋 Арендодатель передал показания за ${result.month}\n`
        + `Квартира: ${flat.name} (№${flat.id})\n\n`
        + `Детализация:\n${result.description}\n\n`
        + `Итого начислено: ${formatMoney(result.total)}\n`
        + `Текущий баланс: ${formatMoney(result.balance)}`;
      await notifyFlatTenants(bot, flat.id, tenantMsg);

      return res.status(201).json({ ok: true, ...result });
    } catch (e) { next(e); }
  });

  // ---- Landlord reading corrections (edit values and/or move month) ----
  // Superadmin may correct readings only in own flats (not in flats of other landlords).
  async function resolveReadingsCorrection(req, res) {
    const flat = await getOwnedFlat(req, res);
    if (!flat) return null;
    if (req.dbUser.role === 'super_admin' && flat.admin_user_id !== req.dbUser.user_id) {
      res.status(403).json({
        error: 'Суперадминистратор может исправлять показания только в собственных квартирах.',
      });
      return null;
    }
    if (!(await ensureFlatWritable(req, res, flat))) return null;
    const readingId = Number(req.params.readingId);
    if (!Number.isInteger(readingId) || readingId < 1) {
      res.status(400).json({ error: 'Некорректный номер показания.' });
      return null;
    }
    return { flat, readingId };
  }

  function correctionSummary(result) {
    const monthsText = (result.recalculated || [])
      .map((r) => `${r.month}: ${r.removed ? 'начисление снято' : formatMoney(r.total)}`)
      .join('; ');
    return monthsText ? ` Пересчитано — ${monthsText}.` : '';
  }

  landlordApi.patch('/flats/:id/readings/:readingId', async (req, res, next) => {
    try {
      const ctx = await resolveReadingsCorrection(req, res);
      if (!ctx) return;
      const { flat, readingId } = ctx;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const values = {};
      for (const key of readingsLib.METER_KEYS) {
        if (body[key] !== undefined) values[key] = body[key];
      }
      const month = body.month === undefined || body.month === null || body.month === ''
        ? undefined
        : String(body.month).trim();
      let result;
      try {
        result = await readingsLib.updateReading({
          flatId: flat.id,
          readingId,
          month,
          values,
          submittedBy: req.dbUser.user_id,
        });
      } catch (e) {
        return readingsErrorResponse(res, e);
      }

      const action = result.moved ? 'readings.move' : 'readings.update';
      const monthsLabel = result.moved ? `${result.from_month} → ${result.to_month}` : result.to_month;
      obs.auditFromReq(req, {
        action,
        entityType: 'reading',
        entityId: readingId,
        flatId: flat.id,
        summary: `${result.moved ? 'Перенесены показания' : 'Исправлены показания'} «${flat.name}» за ${monthsLabel}${correctionSummary(result)}`,
        meta: {
          reading_id: readingId,
          from_month: result.from_month,
          to_month: result.to_month,
          moved: result.moved,
          values: { electricity: result.reading && result.reading.electricity, water: result.reading && result.reading.water, gas: result.reading && result.reading.gas },
          previous_month: result.previous_month,
          next_month: result.next_month,
          recalculated: result.recalculated,
          balance: result.balance,
        },
      });
      const tenantMsg = result.moved
        ? `✏️ Арендодатель исправил показания\nКвартира: ${flat.name} (№${flat.id})\nПоказания перенесены: ${result.from_month} → ${result.to_month}${correctionSummary(result)}\nТекущий баланс: ${formatMoney(result.balance)}`
        : `✏️ Арендодатель исправил показания за ${result.to_month}\nКвартира: ${flat.name} (№${flat.id})${correctionSummary(result)}\nТекущий баланс: ${formatMoney(result.balance)}`;
      await notifyFlatTenants(bot, flat.id, tenantMsg);

      return res.json({ ok: true, ...result });
    } catch (e) { next(e); }
  });

  landlordApi.delete('/flats/:id/readings/:readingId', async (req, res, next) => {
    try {
      const ctx = await resolveReadingsCorrection(req, res);
      if (!ctx) return;
      const { flat, readingId } = ctx;
      let result;
      try {
        result = await readingsLib.deleteReading({
          flatId: flat.id,
          readingId,
          submittedBy: req.dbUser.user_id,
        });
      } catch (e) {
        return readingsErrorResponse(res, e);
      }
      obs.auditFromReq(req, {
        action: 'readings.delete',
        entityType: 'reading',
        entityId: readingId,
        flatId: flat.id,
        summary: `Удалены показания «${flat.name}» за ${result.month}${correctionSummary(result)}`,
        meta: {
          reading_id: readingId,
          month: result.month,
          next_month: result.next_month,
          values: { electricity: result.reading && result.reading.electricity, water: result.reading && result.reading.water, gas: result.reading && result.reading.gas },
          recalculated: result.recalculated,
          balance: result.balance,
        },
      });
      const tenantMsg = `🗑 Арендодатель удалил показания за ${result.month}\nКвартира: ${flat.name} (№${flat.id})${correctionSummary(result)}\nТекущий баланс: ${formatMoney(result.balance)}`;
      await notifyFlatTenants(bot, flat.id, tenantMsg);
      return res.json({ ok: true, ...result });
    } catch (e) { next(e); }
  });

  // ---- Invite tenant ----
  landlordApi.post('/flats/:id/invite', async (req, res, next) => {
    try {
      const flat = await getOwnedFlat(req, res);
      if (!flat) return;
      if (!(await ensureFlatWritable(req, res, flat))) return;

      if (req.dbUser.role !== 'super_admin') {
        const sub = await queries.getSubscription(req.dbUser.user_id);
        if (!queries.isExtendedActive(sub)) {
          const tenantCount = await queries.countTenantsForAdmin(req.dbUser.user_id);
          if (tenantCount >= queries.FREE_PLAN_MAX_TENANTS) {
            if (queries.isExtendedPlan(sub)) {
              return res.status(400).json({ error: `Срок расширенного доступа истёк. Продлите его через /support, чтобы приглашать новых арендаторов (базовый тариф — не более ${queries.FREE_PLAN_MAX_TENANTS} арендатора).` });
            }
            return res.status(400).json({ error: `Базовый тариф позволяет пригласить не более ${queries.FREE_PLAN_MAX_TENANTS} арендатора. Чтобы приглашать больше арендаторов, подключите расширенный доступ через /support.` });
          }
        }
      }

      // Only the newest invite link for the flat stays valid.
      await queries.invalidateInviteTokens('tenant', flat.id);
      const token = await queries.createInviteToken('tenant', flat.id);
      obs.auditFromReq(req, {
        action: 'tenant.invite.create',
        entityType: 'invite',
        entityId: token.id,
        flatId: flat.id,
        summary: `Создано приглашение арендатора для «${flat.name}»`,
        meta: { role: 'tenant', flat_name: flat.name },
      });
      return res.status(201).json({ invite: inviteView(token) });
    } catch (e) { next(e); }
  });

  // ---- Tenants ----
  landlordApi.get('/tenants', async (req, res, next) => {
    try {
      const items = await queries.listTenantsForAdmin(req.dbUser.user_id);
      res.json({ items });
    } catch (e) { next(e); }
  });

  landlordApi.delete('/tenants/:id', async (req, res, next) => {
    try {
      const targetId = Number(req.params.id);
      if (!Number.isInteger(targetId) || targetId < 1) {
        return res.status(400).json({ error: 'Некорректный ID арендатора.' });
      }
      const target = await queries.getUser(targetId);
      if (!target || target.role !== 'tenant') {
        return res.status(404).json({ error: 'Арендатор не найден.' });
      }
      const flat = target.flat_id ? await queries.getFlat(target.flat_id) : null;
      if (!flat || !canManageFlat(req.dbUser, flat)) {
        return res.status(403).json({ error: 'Этот арендатор не принадлежит вашим квартирам.' });
      }
      if (!(await ensureFlatWritable(req, res, flat))) return;
      await queries.deleteUser(targetId);
      obs.auditFromReq(req, {
        action: 'tenant.delete',
        entityType: 'user',
        entityId: targetId,
        flatId: flat.id,
        summary: `Арендатор #${targetId} удалён из квартиры «${flat.name}»`,
        meta: { flat_name: flat.name },
      });
      return res.json({ deleted: targetId });
    } catch (e) { next(e); }
  });

  api.use('/landlord', landlordApi);

  // ============================================================
  // Tenant API (tenant)
  // ============================================================
  const tenantApi = express.Router();
  tenantApi.use(requireRole(['tenant'], 'Раздел доступен только арендатору.'));

  async function getTenantFlat(req, res) {
    const flatId = req.dbUser.flat_id;
    if (!flatId) {
      res.status(404).json({ error: 'Квартира не найдена. Обратитесь к арендодателю.' });
      return null;
    }
    const flat = await queries.getFlat(flatId);
    if (!flat) {
      res.status(404).json({ error: 'Квартира не найдена. Обратитесь к арендодателю.' });
      return null;
    }
    return flat;
  }

  tenantApi.get('/overview', async (req, res, next) => {
    try {
      const flat = await getTenantFlat(req, res);
      if (!flat) return;
      const mk = monthKey();
      const [balance, latestReadings, transactions, state, monthAccrual] = await Promise.all([
        queries.getBalance(flat.id),
        queries.getLatestReadings(flat.id),
        queries.getTransactions(flat.id, 8),
        readingsLib.getSubmissionState(flat.id, mk),
        queries.getAccrualForMonth(flat.id, mk),
      ]);
      return res.json({
        flat: {
          id: flat.id,
          name: flat.name,
          rent_enabled: !!flat.rent_enabled,
          rent_amount: Number(flat.rent_amount) || 0,
          created_at: flat.created_at,
        },
        balance,
        month: mk,
        latest_readings: latestReadings || null,
        current_reading: state.existing_reading,
        month_readings_count: state.month_readings.length,
        is_interval_month: state.is_interval_month,
        tariff: state.tariff,
        meters: state.required_meters.map((key) => ({
          ...readingsLib.METER_INFO[key],
          previous: Number(state.previous_readings[key]) || 0,
        })),
        previous_readings: state.previous_readings,
        can_submit: state.can_submit,
        block_reason: state.block_reason,
        landlord_subscription_active: state.landlord_subscription_active,
        month_accrual: monthAccrual || null,
        recent: transactions,
      });
    } catch (e) { next(e); }
  });

  tenantApi.get('/readings', async (req, res, next) => {
    try {
      const flat = await getTenantFlat(req, res);
      if (!flat) return;
      let mk;
      try {
        mk = req.query.month ? readingsLib.validateMonthInput(String(req.query.month)) : monthKey();
      } catch (e) {
        return readingsErrorResponse(res, e);
      }
      const state = await readingsLib.getSubmissionState(flat.id, mk);
      const [balance, accrual] = await Promise.all([
        queries.getBalance(flat.id),
        queries.getAccrualForMonth(flat.id, mk),
      ]);
      return res.json({
        ...buildReadingsContext(state),
        balance,
        accrual: accrual || null,
      });
    } catch (e) { next(e); }
  });

  tenantApi.post('/readings', async (req, res, next) => {
    try {
      const flat = await getTenantFlat(req, res);
      if (!flat) return;

      // Same rule as the bot: an extra flat that became read-only after the extended
      // access expired does not accept readings. The base flat is never blocked.
      if (flat.admin_user_id && await queries.isFlatLockedForAdmin(flat.admin_user_id, flat.id)) {
        return res.status(403).json({ error: 'Передача показаний недоступна — у арендодателя истёк расширенный доступ. Обратитесь к арендодателю.' });
      }

      // Tenant may submit the current month or fill a missed month in order (backfill).
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const requestedMonth = body.month === undefined || body.month === null || body.month === ''
        ? monthKey()
        : String(body.month).trim();
      const confirmGap = body.confirm_gap === true || body.confirm_gap === 1 || body.confirm_gap === '1' || body.confirm_gap === 'true';
      let result;
      try {
        result = await readingsLib.submitReadings({
          flatId: flat.id,
          values: body,
          submittedBy: req.dbUser.user_id,
          mk: requestedMonth,
          confirmGap,
        });
      } catch (e) {
        return readingsErrorResponse(res, e);
      }

      if (flat.admin_user_id) {
        const adminMsg = `📋 Новые показания от арендатора\n`
          + `Квартира: ${flat.name} (№${flat.id})\n`
          + `Месяц: ${result.month}\n\n`
          + `Детализация:\n${result.description}\n\n`
          + `Итого начислено: ${formatMoney(result.total)}\n`
          + `Текущий баланс: ${formatMoney(result.balance)}`;
        await notifyUser(bot, flat.admin_user_id, adminMsg);
      }

      obs.auditFromReq(req, {
        action: 'readings.submit',
        entityType: 'flat',
        entityId: flat.id,
        flatId: flat.id,
        summary: `Показания за ${result.month} по «${flat.name}»: начислено ${formatMoney(result.total)}`,
        meta: {
          month: result.month,
          total: result.total,
          balance: result.balance,
          electricity: body.electricity,
          water: body.water,
          gas: body.gas,
          previous_month: result.previous_month,
          gap_months: result.gap_months || null,
          confirmed_gap: !!(result.gap_months && result.gap_months.length),
          recalculated: result.recalculated,
        },
      });

      return res.status(201).json({ ok: true, ...result });
    } catch (e) { next(e); }
  });

  tenantApi.get('/history', async (req, res, next) => {
    try {
      const flat = await getTenantFlat(req, res);
      if (!flat) return;
      const type = req.query.type ? String(req.query.type) : null;
      if (type && !ALLOWED_TX_TYPES.includes(type)) {
        return res.status(400).json({ error: 'Неизвестный тип операции.' });
      }
      const limit = clampLimit(req.query.limit, 100, 300);
      const [items, balance] = await Promise.all([
        queries.listTransactionsDetailed(limit, type, flat.id),
        queries.getBalance(flat.id),
      ]);
      return res.json({ items, balance });
    } catch (e) { next(e); }
  });

  tenantApi.get('/tariffs', async (req, res, next) => {
    try {
      const flat = await getTenantFlat(req, res);
      if (!flat) return;
      const [balance, currentTariff, tariffs, readings, latestReadings, monthAccrual] = await Promise.all([
        queries.getBalance(flat.id),
        queries.getCurrentTariff(flat.id),
        queries.getFlatTariffHistory(flat.id, 24),
        queries.getFlatReadings(flat.id, 36),
        queries.getLatestReadings(flat.id),
        queries.getAccrualForMonth(flat.id, monthKey()),
      ]);
      return res.json({
        flat: {
          id: flat.id,
          name: flat.name,
          rent_enabled: !!flat.rent_enabled,
          rent_amount: Number(flat.rent_amount) || 0,
          created_at: flat.created_at,
        },
        balance,
        current_tariff: currentTariff,
        tariffs,
        readings,
        latest_readings: latestReadings || null,
        month_accrual: monthAccrual || null,
      });
    } catch (e) { next(e); }
  });

  api.use('/tenant', tenantApi);

  // Unknown role-specific API routes must be JSON 404, not a superadmin 403.
  api.use(['/landlord', '/tenant'], (req, res) => {
    res.status(404).json({ error: 'Метод API не найден.' });
  });

  // Superadmin routes keep their original /api/* paths; mounted last so the
  // super_admin guard does not intercept /api/landlord/* and /api/tenant/*.
  api.use(superApi);

  // Mount the authenticated API router (all role routers live inside it).
  app.use('/api', api);

  // Unknown API route -> JSON 404 (never SPA HTML)
  app.use('/api', (req, res) => res.status(404).json({ error: 'Метод API не найден.' }));
  app.use('/api', (err, req, res, next) => { // eslint-disable-line no-unused-vars
    console.error('[API Error]', err && err.message ? err.message : err);
    if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
      if (!res.headersSent) res.status(400).json({ error: 'Некорректный запрос.' });
      return;
    }
    obs.captureError(err, {
      source: 'api',
      route: String(req.originalUrl || req.url || '').split('?')[0],
      method: req.method,
      userId: (req.actorUser && req.actorUser.user_id) || (req.dbUser && req.dbUser.user_id) || null,
      role: (req.actorUser && req.actorUser.role) || (req.dbUser && req.dbUser.role) || null,
      context: {
        impersonating: !!req.impersonation,
        on_behalf_user_id: req.impersonation ? req.impersonation.target_user_id : null,
      },
    });
    if (res.headersSent) return;
    res.status(500).json({ error: 'Внутренняя ошибка сервера.' });
  });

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
    obs.captureError(err, {
      source: 'web',
      route: String(req.originalUrl || req.url || '').split('?')[0],
      method: req.method,
    });
    if (res.headersSent) return;
    res.status(500).json({ error: 'Внутренняя ошибка сервера.' });
  });

  return app;
}

let httpServer = null;

function startWebServer(bot) {
  if (!config.WEBAPP_ENABLED) {
    console.log('[Web] Disabled by WEBAPP_ENABLED');
    return null;
  }
  const app = createApp(bot);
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
