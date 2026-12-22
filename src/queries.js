// Data access layer: all database queries via better-sqlite3
const { query, queryOne, queryAll, db } = require('./db');
const { prevMonthKey, monthKey, generateToken, parseDateInput, dateStrInTz } = require('./utils');
const config = require('./config');

// Base (free) plan: always available, 1 flat and 1 tenant.
const FREE_PLAN_MAX_FLATS = 1;
const FREE_PLAN_MAX_TENANTS = 1;

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// Data is never deleted automatically: base access is free and unlimited in time,
// and expired extended access only makes extra flats read-only.
function subscriptionDeletionDate() {
  return null;
}

// ---- Users ----
async function getUser(userId) {
  return queryOne('SELECT * FROM users WHERE user_id = ?', [userId]);
}

async function createUser(userId, role, flatId = null) {
  return queryOne(
    `INSERT INTO users (user_id, role, flat_id, is_active)
     VALUES (?, ?, ?, 1) RETURNING *`,
    [userId, role, flatId]
  );
}

async function deactivateUser(userId) {
  await query('UPDATE users SET is_active = 0 WHERE user_id = ?', [userId]);
}

async function deleteUser(userId) {
  await query('DELETE FROM users WHERE user_id = ?', [userId]);
}

async function toggleUserActive(userId) {
  const user = await getUser(userId);
  if (!user) return null;
  const newActive = user.is_active ? 0 : 1;
  await query('UPDATE users SET is_active = ? WHERE user_id = ?', [newActive, userId]);
  return { ...user, is_active: newActive };
}

// Idempotent version used by the web panel.
async function setUserActive(userId, active) {
  await query('UPDATE users SET is_active = ? WHERE user_id = ?', [active ? 1 : 0, userId]);
  return getUser(userId);
}

async function setSelectedFlat(userId, flatId) {
  await query('UPDATE users SET selected_flat_id = ? WHERE user_id = ?', [flatId, userId]);
}

async function listUsersForAdmin(adminUserId) {
  return queryAll(
    `SELECT u.user_id, u.role, u.flat_id, u.is_active
     FROM users u
     JOIN flats f ON u.flat_id = f.id
     WHERE f.admin_user_id = ? AND u.role = 'tenant'
     ORDER BY u.user_id`,
    [adminUserId]
  );
}

async function listAllUsers() {
  return queryAll('SELECT * FROM users ORDER BY created_at DESC');
}

// ---- Bot State ----
async function getBotState() {
  return queryOne('SELECT * FROM bot_state WHERE id = 1');
}

async function initBotState(setupKey) {
  const existing = await getBotState();
  if (existing) return existing;
  return queryOne(
    'INSERT INTO bot_state (id, setup_key, setup_complete) VALUES (1, ?, 0) RETURNING *',
    [setupKey]
  );
}

async function setSuperAdmin(userId) {
  await query(
    'UPDATE bot_state SET super_admin_user_id = ?, setup_complete = 1 WHERE id = 1',
    [userId]
  );
}

// ---- Flats ----
async function getFlat(flatId) {
  return queryOne('SELECT * FROM flats WHERE id = ?', [flatId]);
}

async function listFlatsForAdmin(adminUserId) {
  return queryAll('SELECT * FROM flats WHERE admin_user_id = ? ORDER BY id ASC', [adminUserId]);
}

async function countFlatsForAdmin(adminUserId) {
  const row = await queryOne('SELECT COUNT(*) AS count FROM flats WHERE admin_user_id = ?', [adminUserId]);
  return row ? row.count : 0;
}

async function createFlat(name, adminUserId, initialBalance = 0) {
  return queryOne(
    `INSERT INTO flats (name, admin_user_id, balance) VALUES (?, ?, ?) RETURNING *`,
    [name, adminUserId, initialBalance]
  );
}

async function deleteFlat(flatId) {
  await query('DELETE FROM flats WHERE id = ?', [flatId]);
}

async function updateFlatName(flatId, name) {
  return queryOne('UPDATE flats SET name = ? WHERE id = ? RETURNING *', [name, flatId]);
}

// Deletes a flat together with its readings, tariffs, transactions, invites and tenant links.
async function deleteFlatCascade(flatId) {
  return db.transaction(() => {
    query('DELETE FROM meter_readings WHERE flat_id = ?', [flatId]);
    query('DELETE FROM tariff_history WHERE flat_id = ?', [flatId]);
    query('DELETE FROM transactions WHERE flat_id = ?', [flatId]);
    query('DELETE FROM invite_tokens WHERE flat_id = ?', [flatId]);
    query('DELETE FROM users WHERE flat_id = ? AND role = ?', [flatId, 'tenant']);
    query('UPDATE users SET selected_flat_id = NULL WHERE selected_flat_id = ?', [flatId]);
    query('DELETE FROM flats WHERE id = ?', [flatId]);
  })();
}

async function setRent(flatId, enabled, amount = 0) {
  await query(
    'UPDATE flats SET rent_enabled = ?, rent_amount = ? WHERE id = ?',
    [enabled ? 1 : 0, amount, flatId]
  );
}

// Balance is rounded to kopecks on every change to avoid float drift.
function updateFlatBalanceSync(flatId, delta) {
  db.prepare('UPDATE flats SET balance = ROUND(balance + ?, 2) WHERE id = ?').run(delta, flatId);
}

async function updateFlatBalance(flatId, delta) {
  updateFlatBalanceSync(flatId, delta);
}

async function setFlatBalance(flatId, balance) {
  await query('UPDATE flats SET balance = ? WHERE id = ?', [balance, flatId]);
}

// ---- Tariffs ----
async function getCurrentTariff(flatId, date = new Date()) {
  const isoDate = typeof date === 'string' ? date : dateStrInTz(date, config.TIMEZONE);
  return queryOne(
    `SELECT * FROM tariff_history
     WHERE flat_id = ? AND effective_from <= ?
     ORDER BY effective_from DESC, id DESC LIMIT 1`,
    [flatId, isoDate]
  );
}

async function getTariffForMonth(flatId, monthKeyStr) {
  const [m, y] = monthKeyStr.split('.').map(Number);
  const isoDate = `${y}-${String(m).padStart(2, '0')}-01`;
  return queryOne(
    `SELECT * FROM tariff_history
     WHERE flat_id = ? AND effective_from <= ?
     ORDER BY effective_from DESC, id DESC LIMIT 1`,
    [flatId, isoDate]
  );
}

// Plain tariff values from a tariff_history row, ready for createTariffRecord.
// Used when copying a tariff snapshot into another flat (rent is stored on the flat and is not copied).
function tariffDataFromRecord(record) {
  if (!record) return null;
  const tiered = (Number(record.electricity_tariff2) || 0) > 0 || (Number(record.electricity_tariff3) || 0) > 0;
  return {
    water: Number(record.water) || 0,
    gas: Number(record.gas) || 0,
    tko: Number(record.tko) || 0,
    uk: Number(record.uk) || 0,
    caprepair: Number(record.caprepair) || 0,
    electricity_threshold1: tiered ? (Number(record.electricity_threshold1) || 150) : 999999,
    electricity_threshold2: tiered ? (Number(record.electricity_threshold2) || 800) : 999999,
    electricity_tariff1: Number(record.electricity_tariff1) || 0,
    electricity_tariff2: tiered ? (Number(record.electricity_tariff2) || 0) : 0,
    electricity_tariff3: tiered ? (Number(record.electricity_tariff3) || 0) : 0,
  };
}

// Compare two tariffs by effective values (thresholds are ignored for single-rate electricity).
function tariffsEqual(a, b) {
  const na = tariffDataFromRecord(a);
  const nb = tariffDataFromRecord(b);
  if (!na || !nb) return false;
  return Object.keys(na).every((key) => Number(na[key]) === Number(nb[key]));
}

// Landlord's flats that have a configured tariff, ordered from the earliest flat.
async function listTariffSources(adminUserId) {
  const flats = await queryAll(
    'SELECT id, name, created_at FROM flats WHERE admin_user_id = ? ORDER BY id ASC',
    [adminUserId]
  );
  const out = [];
  for (const flat of flats) {
    const tariff = await getCurrentTariff(flat.id);
    if (tariff) out.push({ id: flat.id, name: flat.name, created_at: flat.created_at, current_tariff: tariff });
  }
  return out;
}

// Check if a tariff change exists within the given month
async function isIntervalMonth(flatId, monthKeyStr) {
  const [m, y] = monthKeyStr.split('.').map(Number);
  const firstDay = `${y}-${String(m).padStart(2, '0')}-01`;
  const lastDayDate = new Date(y, m, 0);
  const lastDay = `${y}-${String(m).padStart(2, '0')}-${String(lastDayDate.getDate()).padStart(2, '0')}`;
  const row = await queryOne(
    `SELECT COUNT(*) AS count FROM tariff_history
     WHERE flat_id = ? AND effective_from >= ? AND effective_from <= ?`,
    [flatId, firstDay, lastDay]
  );
  return row ? row.count > 0 : false;
}

async function createTariffRecord(flatId, tariffData, effectiveFrom) {
  return queryOne(
    `INSERT INTO tariff_history
     (flat_id, water, electricity_threshold1, electricity_tariff1,
      electricity_threshold2, electricity_tariff2, electricity_tariff3,
      gas, tko, uk, caprepair, effective_from)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
    [
      flatId,
      tariffData.water || 0,
      tariffData.electricity_threshold1 || 150,
      tariffData.electricity_tariff1 || 0,
      tariffData.electricity_threshold2 || 800,
      tariffData.electricity_tariff2 || 0,
      tariffData.electricity_tariff3 || 0,
      tariffData.gas || 0,
      tariffData.tko || 0,
      tariffData.uk || 0,
      tariffData.caprepair || 0,
      effectiveFrom,
    ]
  );
}

async function createDefaultTariff(flatId) {
  const firstDayStr = `${dateStrInTz(new Date(), config.TIMEZONE).slice(0, 7)}-01`;
  return createTariffRecord(flatId, {}, firstDayStr);
}

// ---- Meter Readings ----
// Reading rows carry the author role (tenant / admin / super_admin) for the UI.
async function getReadings(flatId, mk) {
  return queryOne(
    `SELECT mr.*, u.role AS submitted_by_role
       FROM meter_readings mr
       LEFT JOIN users u ON u.user_id = mr.submitted_by
      WHERE mr.flat_id = ? AND mr.month = ?
      ORDER BY mr.submitted_at DESC, mr.id DESC LIMIT 1`,
    [flatId, mk]
  );
}

async function getLatestReadings(flatId) {
  return queryOne(
    `SELECT mr.*, u.role AS submitted_by_role
       FROM meter_readings mr
       LEFT JOIN users u ON u.user_id = mr.submitted_by
      WHERE mr.flat_id = ?
      ORDER BY mr.month DESC, mr.submitted_at DESC, mr.id DESC LIMIT 1`,
    [flatId]
  );
}

async function getAllReadingsForMonth(flatId, mk) {
  return queryAll(
    `SELECT mr.*, u.role AS submitted_by_role
       FROM meter_readings mr
       LEFT JOIN users u ON u.user_id = mr.submitted_by
      WHERE mr.flat_id = ? AND mr.month = ?
      ORDER BY mr.submitted_at ASC, mr.id ASC`,
    [flatId, mk]
  );
}

// Saves the month's readings. The last submission wins: for a normal month the
// existing row is updated (author and submission time move to the latest one),
// for an interval month a new row is appended.
async function upsertReadings(flatId, mk, readings, prevReadings, isInterval, submittedBy = null) {
  const nowIso = new Date().toISOString();
  const author = submittedBy === undefined ? null : submittedBy;
  if (isInterval) {
    // Interval month: always insert a new row
    return queryOne(
      `INSERT INTO meter_readings
       (flat_id, month, electricity, water, gas, previous_electricity, previous_water, previous_gas, submitted_at, updated_at, submitted_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
      [
        flatId, mk, readings.electricity, readings.water, readings.gas,
        prevReadings.electricity, prevReadings.water, prevReadings.gas,
        nowIso, nowIso, author,
      ]
    );
  }
  // Normal month: upsert (one row per month)
  const existing = await queryOne(
    'SELECT * FROM meter_readings WHERE flat_id = ? AND month = ? ORDER BY submitted_at DESC, id DESC LIMIT 1',
    [flatId, mk]
  );
  if (existing) {
    return queryOne(
      `UPDATE meter_readings SET
        electricity = ?, water = ?, gas = ?,
        previous_electricity = ?, previous_water = ?, previous_gas = ?,
        submitted_at = ?, updated_at = ?, submitted_by = ?
       WHERE id = ? RETURNING *`,
      [
        readings.electricity, readings.water, readings.gas,
        prevReadings.electricity, prevReadings.water, prevReadings.gas,
        nowIso, nowIso, author, existing.id,
      ]
    );
  }
  return queryOne(
    `INSERT INTO meter_readings
     (flat_id, month, electricity, water, gas, previous_electricity, previous_water, previous_gas, submitted_at, updated_at, submitted_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
    [
      flatId, mk, readings.electricity, readings.water, readings.gas,
      prevReadings.electricity, prevReadings.water, prevReadings.gas,
      nowIso, nowIso, author,
    ]
  );
}

async function setInitialReadings(flatId, electricity, water, gas) {
  const pmk = prevMonthKey();
  const existing = await getReadings(flatId, pmk);
  const nowIso = new Date().toISOString();
  if (existing) {
    return queryOne(
      `UPDATE meter_readings SET
        electricity = ?, water = ?, gas = ?,
        previous_electricity = ?, previous_water = ?, previous_gas = ?,
        updated_at = ?
       WHERE id = ? RETURNING *`,
      [electricity, water, gas, electricity, water, gas, nowIso, existing.id]
    );
  }
  return queryOne(
    `INSERT INTO meter_readings
     (flat_id, month, electricity, water, gas, previous_electricity, previous_water, previous_gas, submitted_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *`,
    [flatId, pmk, electricity, water, gas, electricity, water, gas, nowIso, nowIso]
  );
}

// ---- Transactions ----
async function getTransactions(flatId, limit = 50) {
  return queryAll(
    'SELECT * FROM transactions WHERE flat_id = ? ORDER BY created_at DESC LIMIT ?',
    [flatId, limit]
  );
}

async function getTransactionsForUser(userId) {
  const user = await queryOne('SELECT flat_id FROM users WHERE user_id = ?', [userId]);
  if (!user || !user.flat_id) return [];
  return getTransactions(user.flat_id);
}

async function getAccrualForMonth(flatId, mk) {
  return queryOne(
    `SELECT * FROM transactions WHERE flat_id = ? AND month = ? AND type = 'accrual'`,
    [flatId, mk]
  );
}

async function createAccrual(flatId, mk, amount, description, tariffsSnapshot, createdBy) {
  // Insert + balance update in one DB transaction (all or nothing)
  return db.transaction(() => {
    const txn = queryOne(
      `INSERT INTO transactions (flat_id, month, amount, type, description, tariffs_snapshot, created_by)
       VALUES (?, ?, ?, 'accrual', ?, ?, ?) RETURNING *`,
      [flatId, mk, amount, description, JSON.stringify(tariffsSnapshot), createdBy]
    );
    updateFlatBalanceSync(flatId, amount);
    return txn;
  })();
}

async function deleteAccrual(flatId, mk) {
  db.transaction(() => {
    // Reverse ALL accruals of the month (there may be more than one)
    const rows = queryAll(
      `SELECT amount FROM transactions WHERE flat_id = ? AND month = ? AND type = 'accrual'`,
      [flatId, mk]
    );
    const total = rows.reduce((s, r) => s + Number(r.amount || 0), 0);
    if (total) updateFlatBalanceSync(flatId, -total);
    query(`DELETE FROM transactions WHERE flat_id = ? AND month = ? AND type = 'accrual'`, [flatId, mk]);
  })();
}

// amount > 0 — received payment (debt decreases)
// amount < 0 — correction (debt increases)
async function createPayment(flatId, mk, amount, createdBy) {
  const n = Math.round(Number(amount) * 100) / 100;
  if (!n) throw new Error('Payment amount must be non-zero');
  const payAmount = -n;
  const description = n > 0 ? 'Платёж от арендатора' : 'Корректировка: увеличение долга';
  return db.transaction(() => {
    const txn = queryOne(
      `INSERT INTO transactions (flat_id, month, amount, type, description, created_by)
       VALUES (?, ?, ?, 'payment', ?, ?) RETURNING *`,
      [flatId, mk, payAmount, description, createdBy]
    );
    updateFlatBalanceSync(flatId, payAmount);
    return txn;
  })();
}

async function getTransactionById(id) {
  return queryOne('SELECT * FROM transactions WHERE id = ?', [id]);
}

async function countTransactions(flatId) {
  const r = queryOne('SELECT COUNT(*) AS c FROM transactions WHERE flat_id = ?', [flatId]);
  return r ? r.c : 0;
}

async function getTransactionsPage(flatId, limit, offset) {
  return queryAll(
    'SELECT * FROM transactions WHERE flat_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
    [flatId, limit, offset]
  );
}

// Deletes a payment row and reverses its effect on the balance.
// Returns the deleted row or null.
async function deletePayment(id) {
  return db.transaction(() => {
    const txn = queryOne(`SELECT * FROM transactions WHERE id = ? AND type = 'payment'`, [id]);
    if (!txn) return null;
    query('DELETE FROM transactions WHERE id = ?', [id]);
    updateFlatBalanceSync(txn.flat_id, -Number(txn.amount));
    return txn;
  })();
}

async function createInitialBalanceTransaction(flatId, amount, createdBy) {
  return db.transaction(() => {
    const txn = queryOne(
      `INSERT INTO transactions (flat_id, month, amount, type, description, created_by)
       VALUES (?, ?, ?, 'initial', 'Начальный баланс', ?) RETURNING *`,
      [flatId, monthKey(), amount, createdBy]
    );
    updateFlatBalanceSync(flatId, amount);
    return txn;
  })();
}

async function getBalance(flatId) {
  const flat = await queryOne('SELECT balance FROM flats WHERE id = ?', [flatId]);
  return flat ? Math.round(flat.balance * 100) / 100 : 0;
}

// ---- Subscriptions ----
async function getSubscription(adminUserId) {
  return queryOne('SELECT * FROM subscriptions WHERE admin_user_id = ?', [adminUserId]);
}

async function createSubscription(adminUserId, endDate, maxFlats) {
  return queryOne(
    `INSERT INTO subscriptions (admin_user_id, end_date, max_flats, deletion_scheduled_at)
     VALUES (?, ?, ?, ?) RETURNING *`,
    [adminUserId, endDate, maxFlats, subscriptionDeletionDate(endDate)]
  );
}

// Free plan subscription: no expiry, 1 flat. Created automatically on sign-up.
async function createFreeSubscription(adminUserId) {
  return queryOne(
    `INSERT INTO subscriptions (admin_user_id, end_date, max_flats, deletion_scheduled_at)
     VALUES (?, '9999-12-31', ?, NULL) RETURNING *`,
    [adminUserId, FREE_PLAN_MAX_FLATS]
  );
}

function isFreePlan(sub) {
  return !sub || sub.max_flats == null || Number(sub.max_flats) <= FREE_PLAN_MAX_FLATS;
}

// Extended plan: bought access to more flats than the base limit.
function isExtendedPlan(sub) {
  return !!sub && sub.max_flats != null && Number(sub.max_flats) > FREE_PLAN_MAX_FLATS;
}

// Extended features are available only while the extended plan has not expired.
function isExtendedActive(sub) {
  if (!isExtendedPlan(sub)) return false;
  return isSubscriptionActive(sub);
}

// Maximum number of flats available right now (base limit if extended is not active).
function getEffectiveFlatLimit(sub) {
  return isExtendedActive(sub) ? Number(sub.max_flats) : FREE_PLAN_MAX_FLATS;
}

// The first (earliest) flat of a landlord stays fully functional on the base plan.
async function getBasicFlatId(adminUserId) {
  const row = await queryOne(
    'SELECT id FROM flats WHERE admin_user_id = ? ORDER BY id ASC LIMIT 1',
    [adminUserId]
  );
  return row ? row.id : null;
}

// Extra flats beyond the base one become read-only when extended access has expired.
async function isFlatLockedForAdmin(adminUserId, flatId) {
  const sub = await getSubscription(adminUserId);
  if (isExtendedActive(sub)) return false;
  const basicId = await getBasicFlatId(adminUserId);
  return basicId !== null && Number(flatId) !== Number(basicId);
}

async function updateSubscription(adminUserId, endDate, maxFlats) {
  return queryOne(
    `UPDATE subscriptions SET end_date = ?, max_flats = ?, deletion_scheduled_at = ?
     WHERE admin_user_id = ? RETURNING *`,
    [endDate, maxFlats, subscriptionDeletionDate(endDate), adminUserId]
  );
}

async function listAllSubscriptions() {
  return queryAll(
    `SELECT s.*, u.user_id FROM subscriptions s
     JOIN users u ON s.admin_user_id = u.user_id
     ORDER BY s.created_at DESC`
  );
}

function isSubscriptionActive(sub) {
  if (!sub) return false;
  // Free plan never expires; paid plans are valid through the end date (in bot timezone).
  if (isFreePlan(sub)) return true;
  if (!sub.end_date) return false;
  return String(sub.end_date) >= dateStrInTz(new Date(), config.TIMEZONE);
}

// Count total active tenants across all flats owned by an admin
async function countTenantsForAdmin(adminUserId) {
  const row = await queryOne(
    `SELECT COUNT(*) AS count FROM users u
     JOIN flats f ON u.flat_id = f.id
     WHERE f.admin_user_id = ? AND u.role = 'tenant' AND u.is_active = 1`,
    [adminUserId]
  );
  return row ? row.count : 0;
}

// Get all active tenants for flats belonging to an admin (with flat info)
async function getActiveTenantsForAdmin(adminUserId) {
  return queryAll(
    `SELECT u.user_id, u.flat_id, f.name AS flat_name
     FROM users u
     JOIN flats f ON u.flat_id = f.id
     WHERE f.admin_user_id = ? AND u.role = 'tenant' AND u.is_active = 1
     ORDER BY u.user_id`,
    [adminUserId]
  );
}

// ---- Invite Tokens ----
async function createInviteToken(role, flatId = null, subEndDate = null, subMaxFlats = null) {
  const token = generateToken();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 7);
  return queryOne(
    `INSERT INTO invite_tokens (token, role, flat_id, expires_at, sub_end_date, sub_max_flats)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
    [token, role, flatId, expiresAt.toISOString(), subEndDate, subMaxFlats]
  );
}

async function getInviteToken(token) {
  return queryOne('SELECT * FROM invite_tokens WHERE token = ?', [token]);
}

async function markTokenUsed(tokenId) {
  await query('UPDATE invite_tokens SET used = 1 WHERE id = ?', [tokenId]);
}

// Invalidate previous unused invite links so only the newest one works.
async function invalidateInviteTokens(role, flatId = null) {
  if (flatId == null) {
    await query('UPDATE invite_tokens SET used = 1 WHERE used = 0 AND role = ?', [role]);
  } else {
    await query('UPDATE invite_tokens SET used = 1 WHERE used = 0 AND role = ? AND flat_id = ?', [role, flatId]);
  }
}

// ---- Tenants ----
async function getTenantsForFlat(flatId) {
  return queryAll(
    `SELECT * FROM users WHERE flat_id = ? AND role = 'tenant' AND is_active = 1`,
    [flatId]
  );
}

async function getAllActiveTenants() {
  return queryAll(
    `SELECT user_id, flat_id, is_active, role FROM users
     WHERE role = 'tenant' AND is_active = 1`
  );
}

async function getAllFlats() {
  return queryAll('SELECT * FROM flats');
}

// Get flats that have at least one active tenant but no readings for the current month
async function getFlatsWithTenantsNoReadings(mk) {
  return queryAll(
    `SELECT f.* FROM flats f
     WHERE EXISTS (SELECT 1 FROM users u WHERE u.flat_id = f.id AND u.role = 'tenant' AND u.is_active = 1)
     AND NOT EXISTS (SELECT 1 FROM meter_readings mr WHERE mr.flat_id = f.id AND mr.month = ?)`,
    [mk]
  );
}

// ---- Stats ----
async function getGlobalStats() {
  const adminRow = await queryOne(`SELECT COUNT(*) AS count FROM users WHERE role = 'admin'`);
  const flatRow = await queryOne(`SELECT COUNT(*) AS count FROM flats`);
  const today = dateStrInTz(new Date(), config.TIMEZONE);
  const subRow = await queryOne(
    `SELECT COUNT(*) AS count FROM subscriptions WHERE max_flats <= 1 OR end_date >= ?`,
    [today]
  );
  const debtRow = await queryOne(
    `SELECT COALESCE(SUM(balance), 0) AS total FROM flats`
  );
  return {
    adminCount: adminRow ? adminRow.count : 0,
    flatCount: flatRow ? flatRow.count : 0,
    activeSubs: subRow ? subRow.count : 0,
    totalDebt: debtRow ? Math.round(debtRow.total * 100) / 100 : 0,
  };
}

// ---- Web panel data (superadmin) ----

async function listLandlordsWithStats() {
  const rows = await queryAll(
    `SELECT u.user_id, u.created_at, u.is_active,
            s.end_date, s.max_flats,
            (SELECT COUNT(*) FROM flats f WHERE f.admin_user_id = u.user_id) AS flat_count,
            (SELECT COUNT(*) FROM users t
               JOIN flats ft ON t.flat_id = ft.id
              WHERE ft.admin_user_id = u.user_id AND t.role = 'tenant') AS tenant_count,
            (SELECT COALESCE(SUM(fb.balance), 0) FROM flats fb WHERE fb.admin_user_id = u.user_id) AS total_balance
       FROM users u
       LEFT JOIN subscriptions s ON s.admin_user_id = u.user_id
      WHERE u.role = 'admin'
      ORDER BY u.created_at DESC, u.user_id DESC`
  );
  return rows.map((row) => ({
    ...row,
    total_balance: round2(row.total_balance),
    subscription_active: isSubscriptionActive(row),
    free_plan: isFreePlan(row),
    extended: isExtendedPlan(row),
    extended_active: isExtendedActive(row),
    plan: isExtendedPlan(row) ? 'extended' : 'basic',
  }));
}

async function listTenantsDetailed() {
  return queryAll(
    `SELECT t.user_id, t.created_at, t.is_active, t.flat_id,
            f.name AS flat_name, f.admin_user_id,
            a.is_active AS landlord_active
       FROM users t
       LEFT JOIN flats f ON t.flat_id = f.id
       LEFT JOIN users a ON f.admin_user_id = a.user_id
      WHERE t.role = 'tenant'
      ORDER BY t.created_at DESC, t.user_id DESC`
  );
}

async function listFlatsDetailed() {
  return queryAll(
    `SELECT f.*, u.is_active AS owner_active,
            (SELECT COUNT(*) FROM users t WHERE t.flat_id = f.id AND t.role = 'tenant') AS tenant_count,
            (SELECT COUNT(*) FROM users t2 WHERE t2.flat_id = f.id AND t2.role = 'tenant' AND t2.is_active = 1) AS active_tenant_count
       FROM flats f
       LEFT JOIN users u ON f.admin_user_id = u.user_id
      ORDER BY f.id DESC`
  );
}

async function getFlatDetail(flatId) {
  const flat = await getFlat(flatId);
  if (!flat) return null;
  const owner = flat.admin_user_id ? await getUser(flat.admin_user_id) : null;
  const tariffs = await queryAll(
    `SELECT * FROM tariff_history WHERE flat_id = ? ORDER BY effective_from DESC, id DESC`,
    [flatId]
  );
  const readings = await queryAll(
    `SELECT mr.*, u.role AS submitted_by_role
       FROM meter_readings mr
       LEFT JOIN users u ON u.user_id = mr.submitted_by
      WHERE mr.flat_id = ?
      ORDER BY mr.month DESC, mr.submitted_at DESC, mr.id DESC LIMIT 120`,
    [flatId]
  );
  const transactions = await queryAll(
    `SELECT * FROM transactions WHERE flat_id = ? ORDER BY created_at DESC, id DESC LIMIT 200`,
    [flatId]
  );
  const tenants = await queryAll(
    `SELECT user_id, is_active, created_at FROM users WHERE flat_id = ? AND role = 'tenant' ORDER BY created_at DESC`,
    [flatId]
  );
  return { flat, owner, tariffs, readings, transactions, tenants };
}

async function listTransactionsDetailed(limit = 100, type = null, flatId = null) {
  const where = [];
  const params = [];
  if (type) { where.push('t.type = ?'); params.push(type); }
  if (flatId) { where.push('t.flat_id = ?'); params.push(flatId); }
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 500));
  return queryAll(
    `SELECT t.id, t.flat_id, t.month, t.amount, t.type, t.description, t.created_at,
            f.name AS flat_name, f.admin_user_id
       FROM transactions t
       JOIN flats f ON t.flat_id = f.id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT ?`,
    params
  );
}

async function listTransactionsForAdmin(adminUserId, limit = 100) {
  return queryAll(
    `SELECT t.id, t.flat_id, t.month, t.amount, t.type, t.description, t.created_at,
            f.name AS flat_name
       FROM transactions t
       JOIN flats f ON t.flat_id = f.id
      WHERE f.admin_user_id = ?
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT ?`,
    [adminUserId, Math.min(Math.max(Number(limit) || 100, 1), 500)]
  );
}

async function listTenantsForAdmin(adminUserId) {
  return queryAll(
    `SELECT t.user_id, t.created_at, t.is_active, t.flat_id, f.name AS flat_name
       FROM users t
       JOIN flats f ON t.flat_id = f.id
      WHERE f.admin_user_id = ? AND t.role = 'tenant'
      ORDER BY t.created_at DESC, t.user_id DESC`,
    [adminUserId]
  );
}

async function listActiveAdminInvites() {
  return queryAll(
    `SELECT * FROM invite_tokens
      WHERE role = 'admin' AND used = 0 AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at DESC`,
    [new Date().toISOString()]
  );
}

async function revokeInviteToken(id) {
  await query('UPDATE invite_tokens SET used = 1 WHERE id = ?', [id]);
}

async function getOverviewStats() {
  const today = dateStrInTz(new Date(), config.TIMEZONE);
  const mk = monthKey();

  const userRows = await queryAll(
    `SELECT role, is_active, COUNT(*) AS count FROM users GROUP BY role, is_active`
  );
  const flatRow = await queryOne(
    `SELECT COUNT(*) AS count,
            COALESCE(SUM(CASE WHEN balance > 0 THEN balance ELSE 0 END), 0) AS debt,
            COALESCE(SUM(CASE WHEN balance < 0 THEN -balance ELSE 0 END), 0) AS overpay
       FROM flats`
  );
  const activeSubsRow = await queryOne(
    `SELECT COUNT(*) AS count FROM subscriptions WHERE max_flats <= 1 OR end_date >= ?`,
    [today]
  );
  const invitesRow = await queryOne(
    `SELECT COUNT(*) AS count FROM invite_tokens
      WHERE role = 'admin' AND used = 0 AND (expires_at IS NULL OR expires_at > ?)`,
    [new Date().toISOString()]
  );
  const readingsRow = await queryOne(
    `SELECT COUNT(*) AS count FROM meter_readings WHERE month = ?`, [mk]
  );
  const txnRow = await queryOne(
    `SELECT COUNT(*) AS count,
            COALESCE(SUM(CASE WHEN type = 'payment' THEN -amount ELSE 0 END), 0) AS paid
       FROM transactions WHERE month = ?`, [mk]
  );

  const counts = { admin: { total: 0, active: 0 }, tenant: { total: 0, active: 0 } };
  for (const row of userRows) {
    if (!counts[row.role]) counts[row.role] = { total: 0, active: 0 };
    counts[row.role].total += row.count;
    if (row.is_active) counts[row.role].active += row.count;
  }

  return {
    landlords: counts.admin.total,
    activeLandlords: counts.admin.active,
    tenants: counts.tenant.total,
    activeTenants: counts.tenant.active,
    flats: flatRow ? flatRow.count : 0,
    activeSubs: activeSubsRow ? activeSubsRow.count : 0,
    totalDebt: flatRow ? round2(flatRow.debt) : 0,
    totalOverpay: flatRow ? round2(flatRow.overpay) : 0,
    activeInvites: invitesRow ? invitesRow.count : 0,
    monthReadings: readingsRow ? readingsRow.count : 0,
    monthTransactions: txnRow ? txnRow.count : 0,
    monthPaid: txnRow ? round2(txnRow.paid) : 0,
    month: mk,
  };
}

// ---- Web app: landlord & tenant data ----

async function getFlatTariffHistory(flatId, limit = 24) {
  return queryAll(
    `SELECT * FROM tariff_history WHERE flat_id = ?
      ORDER BY effective_from DESC, id DESC LIMIT ?`,
    [flatId, Math.min(Math.max(Number(limit) || 24, 1), 200)]
  );
}

async function getFlatReadings(flatId, limit = 60) {
  return queryAll(
    `SELECT mr.*, u.role AS submitted_by_role
       FROM meter_readings mr
       LEFT JOIN users u ON u.user_id = mr.submitted_by
      WHERE mr.flat_id = ?
      ORDER BY mr.month DESC, mr.submitted_at DESC, mr.id DESC LIMIT ?`,
    [flatId, Math.min(Math.max(Number(limit) || 60, 1), 500)]
  );
}

async function listTenantsForFlat(flatId) {
  return queryAll(
    `SELECT user_id, created_at, is_active, flat_id
       FROM users
      WHERE flat_id = ? AND role = 'tenant'
      ORDER BY created_at DESC, user_id DESC`,
    [flatId]
  );
}

async function getActiveTenantInvite(flatId) {
  return queryOne(
    `SELECT * FROM invite_tokens
      WHERE role = 'tenant' AND flat_id = ? AND used = 0
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [flatId, new Date().toISOString()]
  );
}

async function listLandlordFlats(adminUserId, mk, unlimited = false) {
  const rows = await queryAll(
    `SELECT f.*,
            (SELECT COUNT(*) FROM users t WHERE t.flat_id = f.id AND t.role = 'tenant') AS tenant_count,
            (SELECT COUNT(*) FROM users t2 WHERE t2.flat_id = f.id AND t2.role = 'tenant' AND t2.is_active = 1) AS active_tenant_count,
            (SELECT COUNT(*) FROM meter_readings mr WHERE mr.flat_id = f.id AND mr.month = ?) AS month_readings_count
       FROM flats f
      WHERE f.admin_user_id = ?
      ORDER BY f.id ASC`,
    [mk, adminUserId]
  );
  let basicId = rows.length ? rows[0].id : null;
  let lockedFrom = null;
  if (!unlimited) {
    const sub = await getSubscription(adminUserId);
    if (!isExtendedActive(sub)) lockedFrom = basicId;
  }
  return rows.map((row) => ({
    ...row,
    balance: round2(row.balance),
    has_month_reading: row.month_readings_count > 0,
    is_locked: lockedFrom !== null && row.id !== lockedFrom,
  }));
}

async function listTransactionsForAdminFiltered(adminUserId, limit = 100, type = null, flatId = null) {
  const where = ['f.admin_user_id = ?'];
  const params = [adminUserId];
  if (type) { where.push('t.type = ?'); params.push(type); }
  if (flatId) { where.push('t.flat_id = ?'); params.push(flatId); }
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 500));
  return queryAll(
    `SELECT t.id, t.flat_id, t.month, t.amount, t.type, t.description, t.created_at,
            f.name AS flat_name
       FROM transactions t
       JOIN flats f ON t.flat_id = f.id
      WHERE ${where.join(' AND ')}
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT ?`,
    params
  );
}

async function getLandlordOverviewStats(adminUserId, mk) {
  const flatsRow = await queryOne(
    `SELECT COUNT(*) AS flats_count,
            COALESCE(SUM(CASE WHEN balance > 0 THEN balance ELSE 0 END), 0) AS total_debt,
            COALESCE(SUM(CASE WHEN balance < 0 THEN -balance ELSE 0 END), 0) AS total_overpay
       FROM flats WHERE admin_user_id = ?`,
    [adminUserId]
  );
  const tenantsRow = await queryOne(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN t.is_active = 1 THEN 1 ELSE 0 END), 0) AS active
       FROM users t
       JOIN flats f ON t.flat_id = f.id
      WHERE f.admin_user_id = ? AND t.role = 'tenant'`,
    [adminUserId]
  );
  const readingsRow = await queryOne(
    `SELECT COUNT(DISTINCT mr.flat_id) AS count
       FROM meter_readings mr
       JOIN flats f ON mr.flat_id = f.id
      WHERE f.admin_user_id = ? AND mr.month = ?`,
    [adminUserId, mk]
  );
  const monthRow = await queryOne(
    `SELECT COALESCE(SUM(CASE WHEN t.type = 'accrual' THEN t.amount ELSE 0 END), 0) AS accrued,
            COALESCE(SUM(CASE WHEN t.type = 'payment' THEN -t.amount ELSE 0 END), 0) AS paid
       FROM transactions t
       JOIN flats f ON t.flat_id = f.id
      WHERE f.admin_user_id = ? AND t.month = ?`,
    [adminUserId, mk]
  );
  return {
    flats_count: flatsRow ? flatsRow.flats_count : 0,
    total_debt: flatsRow ? round2(flatsRow.total_debt) : 0,
    total_overpay: flatsRow ? round2(flatsRow.total_overpay) : 0,
    tenants_total: tenantsRow ? tenantsRow.total : 0,
    tenants_active: tenantsRow ? tenantsRow.active : 0,
    month_readings_flats: readingsRow ? readingsRow.count : 0,
    month_accrued: monthRow ? round2(monthRow.accrued) : 0,
    month_paid: monthRow ? round2(monthRow.paid) : 0,
  };
}

// ---- Cleanup ----
async function deleteUserAndData(userId) {
  const flats = await listFlatsForAdmin(userId);
  for (const flat of flats) {
    await deleteFlat(flat.id);
  }
  await query('DELETE FROM subscriptions WHERE admin_user_id = ?', [userId]);
  await query('DELETE FROM users WHERE user_id = ?', [userId]);
}

module.exports = {
  getUser,
  createUser,
  deactivateUser,
  deleteUser,
  toggleUserActive,
  setUserActive,
  setSelectedFlat,
  listUsersForAdmin,
  listAllUsers,
  getBotState,
  initBotState,
  setSuperAdmin,
  getFlat,
  listFlatsForAdmin,
  countFlatsForAdmin,
  createFlat,
  deleteFlat,
  setRent,
  updateFlatBalance,
  setFlatBalance,
  getCurrentTariff,
  getTariffForMonth,
  isIntervalMonth,
  createTariffRecord,
  createDefaultTariff,
  tariffDataFromRecord,
  tariffsEqual,
  listTariffSources,
  getReadings,
  getLatestReadings,
  getAllReadingsForMonth,
  upsertReadings,
  setInitialReadings,
  getTransactions,
  getTransactionsForUser,
  getAccrualForMonth,
  createAccrual,
  deleteAccrual,
  createPayment,
  getTransactionById,
  countTransactions,
  getTransactionsPage,
  deletePayment,
  createInitialBalanceTransaction,
  getBalance,
  getSubscription,
  createSubscription,
  createFreeSubscription,
  updateSubscription,
  listAllSubscriptions,
  isSubscriptionActive,
  isFreePlan,
  isExtendedPlan,
  isExtendedActive,
  getEffectiveFlatLimit,
  getBasicFlatId,
  isFlatLockedForAdmin,
  FREE_PLAN_MAX_FLATS,
  FREE_PLAN_MAX_TENANTS,
  countTenantsForAdmin,
  getActiveTenantsForAdmin,
  createInviteToken,
  getInviteToken,
  markTokenUsed,
  invalidateInviteTokens,
  getTenantsForFlat,
  getAllActiveTenants,
  getAllFlats,
  getFlatsWithTenantsNoReadings,
  getGlobalStats,
  listLandlordsWithStats,
  listTenantsDetailed,
  listFlatsDetailed,
  getFlatDetail,
  listTransactionsDetailed,
  listTransactionsForAdmin,
  listTenantsForAdmin,
  listActiveAdminInvites,
  revokeInviteToken,
  getOverviewStats,
  deleteUserAndData,
  updateFlatName,
  deleteFlatCascade,
  getFlatTariffHistory,
  getFlatReadings,
  listTenantsForFlat,
  getActiveTenantInvite,
  listLandlordFlats,
  listTransactionsForAdminFiltered,
  getLandlordOverviewStats,
};
