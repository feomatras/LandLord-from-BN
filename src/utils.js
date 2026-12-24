// Utility functions for formatting, dates, and validation

function groupThousands(intStr) {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function formatMoney(amount) {
  const n = Number(amount) || 0;
  // work in kopecks to avoid "100 коп." rounding bug
  const totalKop = Math.round(Math.abs(n) * 100);
  const rub = Math.floor(totalKop / 100);
  const kop = totalKop % 100;
  const sign = n < 0 && totalKop > 0 ? '-' : '';
  return `${sign}${groupThousands(String(rub))} руб. ${String(kop).padStart(2, '0')} коп.`;
}

function formatMoneyShort(amount) {
  const n = Number(amount) || 0;
  const [i, d] = Math.abs(n).toFixed(2).split('.');
  const sign = n < 0 && Number(`${i}.${d}`) > 0 ? '-' : '';
  return `${sign}${groupThousands(i)}.${d} руб.`;
}

// Human-readable balance status with emoji marker
function balanceStatus(balance) {
  const b = Math.round((Number(balance) || 0) * 100) / 100;
  if (b > 0) return `🔴 Долг: ${formatMoney(b)}`;
  if (b < 0) return `🟢 Переплата: ${formatMoney(-b)}`;
  return '⚪️ Баланс нулевой';
}

// SQLite CURRENT_TIMESTAMP is UTC "YYYY-MM-DD HH:MM:SS" without zone
function parseDbDate(str) {
  if (!str) return null;
  const s = String(str);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return new Date(s.replace(' ', 'T') + 'Z');
  return new Date(s);
}

function monthKey(date = new Date()) {
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const y = date.getFullYear();
  return `${m}.${y}`;
}

function prevMonthKey(date = new Date()) {
  const d = new Date(date.getFullYear(), date.getMonth() - 1, 1);
  return monthKey(d);
}

function monthKeyToDate(mk) {
  const [m, y] = mk.split('.').map(Number);
  return new Date(y, m - 1, 1);
}

// Strict MM.YYYY parser used for explicit reading months/corrections.
function parseMonthKey(mk) {
  if (typeof mk !== 'string') return null;
  const match = /^(0[1-9]|1[0-2])\.(\d{4})$/.exec(mk);
  if (!match) return null;
  const month = Number(match[1]);
  const year = Number(match[2]);
  return { month, year, order: year * 100 + month };
}

function monthOrder(mk) {
  const parsed = parseMonthKey(mk);
  return parsed ? parsed.order : null;
}

// Compare two MM.YYYY keys chronologically (negative when a < b).
function compareMonthKeys(a, b) {
  const pa = parseMonthKey(a);
  const pb = parseMonthKey(b);
  if (!pa || !pb) return 0;
  return pa.order - pb.order;
}

function addMonths(mk, delta) {
  const parsed = parseMonthKey(mk);
  if (!parsed) return null;
  const d = new Date(parsed.year, parsed.month - 1 + Number(delta || 0), 1);
  return monthKey(d);
}

function monthRange(startMk, endMk) {
  const start = parseMonthKey(startMk);
  const end = parseMonthKey(endMk);
  if (!start || !end || start.order > end.order) return [];
  const out = [];
  let cur = startMk;
  while (compareMonthKeys(cur, endMk) <= 0) {
    out.push(cur);
    cur = addMonths(cur, 1);
  }
  return out;
}

// Parse DD.MM.YYYY (or DD.MM.YY) user input → ISO date string (YYYY-MM-DD)
function parseDateInput(str) {
  if (!str) return null;
  const m = String(str).trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (!m) return null;
  let day = parseInt(m[1], 10);
  let mon = parseInt(m[2], 10);
  let yr = parseInt(m[3], 10);
  if (yr < 100) yr += 2000;
  if (mon < 1 || mon > 12) return null;
  const d = new Date(yr, mon - 1, day);
  if (d.getDate() !== day || d.getMonth() !== mon - 1 || d.getFullYear() !== yr) return null;
  return `${yr}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// Format ISO date → DD.MM.YYYY for display
function formatDate(date) {
  if (!date) return 'бессрочно';
  // Sentinel end date used for the free plan.
  if (String(date).startsWith('9999-12-31')) return 'бессрочно';
  const d = new Date(date);
  if (isNaN(d.getTime())) return String(date);
  const day = String(d.getDate()).padStart(2, '0');
  const mon = String(d.getMonth() + 1).padStart(2, '0');
  const yr = d.getFullYear();
  return `${day}.${mon}.${yr}`;
}

function isValidDateStr(str) {
  return parseDateInput(str) !== null;
}

function isCurrentOrFutureMonth(dateStr) {
  if (!dateStr) return false;
  // Accept both DD.MM.YYYY and YYYY-MM-DD formats
  const iso = parseDateInput(dateStr) || (isValidIsoDate(dateStr) ? dateStr : null);
  if (!iso) return false;
  const d = new Date(iso);
  const now = new Date();
  const firstOfCurrent = new Date(now.getFullYear(), now.getMonth(), 1);
  return d >= firstOfCurrent;
}

function isValidIsoDate(str) {
  return /^\d{4}-\d{2}-\d{2}$/.test(str) && !isNaN(new Date(str).getTime());
}

function isValidPositiveNumber(str) {
  if (str == null) return false;
  const n = parseNumber(str);
  return n !== null && n >= 0;
}

// parseNumber: replace comma with dot, strip spaces, validate
function parseNumber(str) {
  if (str == null) return null;
  const cleaned = String(str).trim().replace(/\s/g, '').replace(',', '.');
  if (!/^-?\d+([.]\d+)?$/.test(cleaned)) return null;
  const n = parseFloat(cleaned);
  return isNaN(n) ? null : n;
}

function normalizeNumber(str) {
  return parseNumber(str);
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function generateToken() {
  return require('crypto').randomBytes(16).toString('hex');
}

function escapeMarkdown(text) {
  if (text == null) return '';
  return String(text).replace(/([_*\[\]()~`>#+\-=|{}.!])/g, '\\$1');
}

function toFirstDayOfMonth(dateStr) {
  const iso = parseDateInput(dateStr) || dateStr;
  const d = new Date(iso);
  const first = new Date(d.getFullYear(), d.getMonth(), 1);
  // Use local components instead of toISOString() to avoid a UTC day shift.
  return `${first.getFullYear()}-${String(first.getMonth() + 1).padStart(2, '0')}-01`;
}

// Returns YYYY-MM-DD for the given date in the specified IANA timezone.
// Used so subscription expiry / tariff selection do not depend on server UTC.
function dateStrInTz(date = new Date(), tz = 'Europe/Moscow') {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

// Get the last day of a month as ISO date string
function lastDayOfMonth(year, month) {
  const d = new Date(year, month, 0);
  return `${year}-${String(month).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

module.exports = {
  balanceStatus,
  parseDbDate,
  formatMoney,
  formatMoneyShort,
  monthKey,
  prevMonthKey,
  monthKeyToDate,
  parseMonthKey,
  monthOrder,
  compareMonthKeys,
  addMonths,
  monthRange,
  parseDateInput,
  isValidDateStr,
  isCurrentOrFutureMonth,
  isValidPositiveNumber,
  parseNumber,
  normalizeNumber,
  round2,
  generateToken,
  escapeMarkdown,
  formatDate,
  toFirstDayOfMonth,
  dateStrInTz,
  lastDayOfMonth,
};
