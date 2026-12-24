// Meter reading context and accrual calculation shared by the web app
// (tenant submission and landlord submission). Landlord may submit even when
// active tenants exist; the last submission wins.
// Mirrors the logic of the Telegram bot so both entry points produce the same result.
const queries = require('../queries');
const {
  monthKey,
  prevMonthKey,
  parseMonthKey,
  compareMonthKeys,
  addMonths,
  monthRange,
  parseNumber,
  round2,
} = require('../utils');
const {
  calculateAccrual,
  calculateIntervalAccrual,
  buildAccrualDescription,
} = require('../billing');
const config = require('../config');

const METER_KEYS = ['electricity', 'water', 'gas'];
const MAX_MONTH_LOOKBACK = 60;

const METER_INFO = {
  electricity: { key: 'electricity', label: 'Электричество', unit: 'кВт·ч' },
  water: { key: 'water', label: 'Вода', unit: 'м³' },
  gas: { key: 'gas', label: 'Газ', unit: 'м³' },
};

class InputError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.name = 'InputError';
    this.status = status;
    if (code) this.code = code;
  }
}

class GapError extends Error {
  constructor(gap) {
    const monthsText = gap.months.join(', ');
    super(`Показания за ${gap.month} охватывают несколько месяцев (${monthsText}) после показаний за ${gap.previous_month}. Подтвердите начисление сразу за весь период или вводите показания по месяцам.`);
    this.name = 'GapError';
    this.code = 'readings_gap';
    this.status = 409;
    this.gap = gap;
  }
}

function parseMeterValue(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  if (!s) return null;
  return parseNumber(s);
}

function electricityEnabled(tariff) {
  if (!tariff) return false;
  return (Number(tariff.electricity_tariff1) || 0) > 0
    || (Number(tariff.electricity_tariff2) || 0) > 0
    || (Number(tariff.electricity_tariff3) || 0) > 0;
}

// Meters that must be submitted for the given tariff (tariff > 0).
function requiredMeters(tariff) {
  if (!tariff) return [];
  const meters = [];
  if (electricityEnabled(tariff)) meters.push('electricity');
  if ((Number(tariff.water) || 0) > 0) meters.push('water');
  if ((Number(tariff.gas) || 0) > 0) meters.push('gas');
  return meters;
}

function readingValues(row) {
  return {
    electricity: row ? (Number(row.electricity) || 0) : 0,
    water: row ? (Number(row.water) || 0) : 0,
    gas: row ? (Number(row.gas) || 0) : 0,
  };
}

function rawReadingValues(row) {
  return {
    electricity: row && row.electricity !== null && row.electricity !== undefined ? Number(row.electricity) : null,
    water: row && row.water !== null && row.water !== undefined ? Number(row.water) : null,
    gas: row && row.gas !== null && row.gas !== undefined ? Number(row.gas) : null,
  };
}

function validateMonthInput(raw, fallback = monthKey()) {
  const mk = raw === undefined || raw === null || raw === '' ? fallback : String(raw).trim();
  const parsed = parseMonthKey(mk);
  if (!parsed) {
    throw new InputError('Некорректный месяц. Укажите месяц в формате ММ.ГГГГ.');
  }
  const current = parseMonthKey(monthKey());
  if (compareMonthKeys(mk, monthKey()) > 0) {
    throw new InputError('Нельзя передать показания за будущий месяц.');
  }
  const diff = (current.year - parsed.year) * 12 + (current.month - parsed.month);
  if (diff > MAX_MONTH_LOOKBACK) {
    throw new InputError(`Можно передать показания не более чем за ${MAX_MONTH_LOOKBACK} месяцев назад.`);
  }
  return mk;
}

async function resolveTariffForMonth(flatId, mk) {
  let tariff = await queries.getTariffForMonth(flatId, mk);
  if (!tariff && mk === monthKey()) {
    tariff = await queries.getCurrentTariff(flatId);
  }
  return tariff || null;
}

// Required meters for an explicit month. For interval months (tariff changes inside
// the month) we take the union of all tariffs effective during that month.
async function requiredMetersForMonth(flatId, mk, baseTariff) {
  const tariffs = [];
  if (baseTariff) tariffs.push(baseTariff);
  const changes = await queries.getTariffChangesInMonth(flatId, mk);
  for (const t of changes || []) tariffs.push(t);
  const keys = new Set();
  for (const t of tariffs) {
    for (const key of requiredMeters(t)) keys.add(key);
  }
  return METER_KEYS.filter((key) => keys.has(key));
}

async function getPreviousReadings(flatId, mk) {
  const prevRow = await queries.getPreviousReadingBefore(flatId, mk);
  return readingValues(prevRow);
}

// Gap means: the month has no submitted reading yet and the latest earlier reading
// is older than the immediately preceding calendar month. The new readings then
// cover several months at once.
async function getGapInfo(flatId, mk, previousRow) {
  const prevRow = previousRow !== undefined ? previousRow : await queries.getPreviousReadingBefore(flatId, mk);
  if (!prevRow) return null;
  const expectedPrev = addMonths(mk, -1);
  if (!expectedPrev || compareMonthKeys(prevRow.month, expectedPrev) >= 0) return null;
  const months = monthRange(addMonths(prevRow.month, 1), mk);
  if (months.length <= 1) return null;
  return {
    month: mk,
    previous_month: prevRow.month,
    previous_readings: readingValues(prevRow),
    months,
    from_month: months[0],
    to_month: mk,
  };
}

async function getSubmissionState(flatId, mk = monthKey()) {
  const flat = await queries.getFlat(flatId);
  if (!flat) return null;
  const tariff = await resolveTariffForMonth(flatId, mk);
  const meters = tariff ? await requiredMetersForMonth(flatId, mk, tariff) : [];
  const prevRow = await queries.getPreviousReadingBefore(flatId, mk);
  const prevReadings = readingValues(prevRow);
  const isInterval = await queries.isIntervalMonth(flatId, mk);
  const latest = await queries.getReadings(flatId, mk);
  const monthReadings = await queries.getAllReadingsForMonth(flatId, mk);
  const gap = monthReadings.length === 0 ? await getGapInfo(flatId, mk, prevRow) : null;

  let landlordFlatLocked = false;
  if (flat.admin_user_id) {
    landlordFlatLocked = await queries.isFlatLockedForAdmin(flat.admin_user_id, flat.id);
  }

  let blockReason = null;
  if (!tariff) blockReason = 'Тарифы не настроены. Обратитесь к арендодателю.';
  else if (meters.length === 0) blockReason = 'Все тарифы равны 0. Показания не требуются.';
  else if (landlordFlatLocked) blockReason = 'Передача показаний недоступна — у арендодателя истёк расширенный доступ. Обратитесь к арендодателю.';

  // Attach the author role of the latest submission (tenant or landlord) for the UI.
  let latestReading = latest || null;
  if (latestReading && !latestReading.submitted_by_role && latestReading.submitted_by) {
    const submitter = await queries.getUser(latestReading.submitted_by);
    latestReading = {
      ...latestReading,
      submitted_by_role: submitter ? submitter.role : null,
    };
  }

  return {
    month: mk,
    flat,
    tariff,
    required_meters: meters,
    previous_readings: prevReadings,
    previous_month: prevRow ? prevRow.month : null,
    gap,
    is_interval_month: isInterval,
    existing_reading: latestReading,
    month_readings: monthReadings,
    landlord_subscription_active: !landlordFlatLocked,
    can_submit: !blockReason,
    block_reason: blockReason,
  };
}

function buildTariffsSnapshot(tariff, flat) {
  return {
    water: tariff?.water || 0,
    electricity_threshold1: tariff?.electricity_threshold1 || 150,
    electricity_tariff1: tariff?.electricity_tariff1 || 0,
    electricity_threshold2: tariff?.electricity_threshold2 || 800,
    electricity_tariff2: tariff?.electricity_tariff2 || 0,
    electricity_tariff3: tariff?.electricity_tariff3 || 0,
    gas: tariff?.gas || 0,
    tko: tariff?.tko || 0,
    uk: tariff?.uk || 0,
    caprepair: tariff?.caprepair || 0,
    rent_enabled: flat ? flat.rent_enabled : 0,
    rent_amount: flat ? flat.rent_amount : 0,
  };
}

// Calculates the accrual for an existing reading month without writing anything.
async function calculateMonthAccrual(flatId, mk, flatArg = null) {
  const flat = flatArg || await queries.getFlat(flatId);
  if (!flat) return null;
  const allReadings = await queries.getAllReadingsForMonth(flatId, mk);
  if (!allReadings.length) return null;

  const prevReadings = await getPreviousReadings(flatId, mk);
  const isInterval = (await queries.isIntervalMonth(flatId, mk)) || allReadings.length > 1;

  let breakdown;
  let total;
  let snapshotTariff;

  if (isInterval) {
    const tariffCache = {};
    for (const r of allReadings) {
      const isoDate = r.submitted_at ? String(r.submitted_at).split('T')[0] : null;
      if (isoDate && !tariffCache[isoDate]) {
        tariffCache[isoDate] = await queries.getCurrentTariff(flatId, isoDate);
      }
    }
    const firstOfMonthTariff = await resolveTariffForMonth(flatId, mk);
    tariffCache.__first__ = firstOfMonthTariff;

    const syncGetTariff = (dateStr) => {
      if (!dateStr) return tariffCache.__first__;
      const isoDate = String(dateStr).split('T')[0];
      return tariffCache[isoDate] || firstOfMonthTariff;
    };

    const result = calculateIntervalAccrual(allReadings, prevReadings, syncGetTariff, flat);
    breakdown = result.breakdown;
    total = result.total;
    snapshotTariff = firstOfMonthTariff;
  } else {
    const monthTariff = await resolveTariffForMonth(flatId, mk);
    if (!monthTariff) {
      throw new InputError(`Тариф не найден для месяца ${mk}. Обратитесь к арендодателю.`);
    }
    const latest = allReadings[allReadings.length - 1];
    const result = calculateAccrual(rawReadingValues(latest), prevReadings, monthTariff, flat);
    breakdown = result.breakdown;
    total = result.total;
    snapshotTariff = monthTariff;
  }

  return {
    month: mk,
    is_interval_month: isInterval,
    readings: rawReadingValues(allReadings[allReadings.length - 1]),
    previous_readings: prevReadings,
    breakdown,
    total: round2(total),
    description: buildAccrualDescription(breakdown),
    tariffs_snapshot: buildTariffsSnapshot(snapshotTariff, flat),
    tariff: snapshotTariff || null,
    readings_count: allReadings.length,
  };
}

// Recalculates accruals for the given months, removing accruals for months that no
// longer have readings. Calculations are all prepared before any writes.
async function recalculateMonths(flatId, months, submittedBy = null) {
  const unique = [...new Set((months || []).filter(Boolean))];
  if (!unique.length) return [];
  const flat = await queries.getFlat(flatId);
  const prepared = [];
  for (const mk of unique) {
    prepared.push({ month: mk, built: await calculateMonthAccrual(flatId, mk, flat) });
  }
  const results = [];
  for (const { month, built } of prepared) {
    await queries.deleteAccrual(flatId, month);
    if (!built) {
      results.push({ month, removed: true, total: 0, is_interval_month: false });
      continue;
    }
    const accrual = await queries.createAccrual(
      flatId, month, built.total, built.description, built.tariffs_snapshot, submittedBy
    );
    results.push({ ...built, accrual, removed: false });
  }
  return results;
}

async function recalculateMonth(flatId, mk, submittedBy = null) {
  const results = await recalculateMonths(flatId, [mk], submittedBy);
  return results[0] || null;
}

function summaryRecalculated(results) {
  return (results || []).map((r) => ({
    month: r.month,
    total: round2(r.total || 0),
    removed: !!r.removed,
    is_interval_month: !!r.is_interval_month,
  }));
}

// Validates submitted values, saves readings for an explicit month, recalculates
// the month (and the next month with readings) and returns the calculation breakdown.
// Throws GapError (409) when new readings cover several months and confirmGap is false.
async function submitReadings({ flatId, values, submittedBy, mk = monthKey(), confirmGap = false }) {
  const flat = await queries.getFlat(flatId);
  if (!flat) throw new InputError('Квартира не найдена.');

  const requestedMonth = validateMonthInput(mk);

  const tariff = await resolveTariffForMonth(flatId, requestedMonth);
  if (!tariff) throw new InputError('Тарифы не настроены. Обратитесь к арендодателю.');

  const meters = await requiredMetersForMonth(flatId, requestedMonth, tariff);
  if (meters.length === 0) throw new InputError('Все тарифы равны 0. Показания не требуются.');

  const source = values && typeof values === 'object' ? values : {};
  const readings = { electricity: null, water: null, gas: null };
  for (const meter of meters) {
    const info = METER_INFO[meter];
    const value = parseMeterValue(source[meter]);
    if (value === null || value < 0) {
      throw new InputError(`Введите корректное показание: ${info.label}.`);
    }
    readings[meter] = value;
  }

  const prevRow = await queries.getPreviousReadingBefore(flatId, requestedMonth);
  const prevReadings = readingValues(prevRow);
  const isInterval = await queries.isIntervalMonth(flatId, requestedMonth);
  const existingRows = await queries.getAllReadingsForMonth(flatId, requestedMonth);
  const gap = existingRows.length === 0 ? await getGapInfo(flatId, requestedMonth, prevRow) : null;
  if (gap && !confirmGap) throw new GapError(gap);

  // Lower bound: previous chronological reading. When appending another interval
  // reading within the same month, it must also be >= the latest reading of the month.
  const lower = { ...prevReadings };
  if (isInterval && existingRows.length) {
    const last = existingRows[existingRows.length - 1];
    for (const meter of meters) {
      lower[meter] = Math.max(Number(lower[meter]) || 0, Number(last[meter]) || 0);
    }
  }
  for (const meter of meters) {
    const info = METER_INFO[meter];
    const prev = Number(lower[meter]) || 0;
    if (readings[meter] < prev) {
      throw new InputError(`Показание «${info.label}» (${readings[meter]}) меньше предыдущего (${prev}).`);
    }
  }

  // Upper bound: must not exceed the next chronological reading.
  const nextRow = await queries.getNextReadingAfter(flatId, requestedMonth);
  if (nextRow) {
    for (const meter of meters) {
      const nextVal = nextRow[meter];
      if (nextVal !== null && nextVal !== undefined && readings[meter] > Number(nextVal)) {
        const info = METER_INFO[meter];
        throw new InputError(`Показание «${info.label}» (${readings[meter]}) больше показания за ${nextRow.month} (${nextVal}).`);
      }
    }
  }

  await queries.upsertReadings(flatId, requestedMonth, readings, prevReadings, isInterval, submittedBy);

  const nextMonth = await queries.getNextMonthWithReading(flatId, requestedMonth);
  const monthsToRecalc = [requestedMonth];
  if (nextMonth) monthsToRecalc.push(nextMonth);
  const recalculated = await recalculateMonths(flatId, monthsToRecalc, submittedBy);
  const primary = recalculated.find((r) => r.month === requestedMonth) || {};

  const balance = await queries.getBalance(flatId);
  return {
    month: requestedMonth,
    is_interval_month: isInterval,
    readings,
    previous_readings: prevReadings,
    previous_month: prevRow ? prevRow.month : null,
    breakdown: primary.breakdown,
    total: round2(primary.total || 0),
    description: primary.description || '',
    balance,
    accrual: primary.accrual,
    tariff: primary.tariff || tariff,
    timezone: config.TIMEZONE,
    gap_months: gap ? gap.months : undefined,
    recalculated: summaryRecalculated(recalculated),
  };
}

// Landlord correction: edits meter values and/or moves the reading to another month.
// Recalculates old/new months and the next month with readings so the chain stays consistent.
async function updateReading({ flatId, readingId, month, values, submittedBy }) {
  const flat = await queries.getFlat(flatId);
  if (!flat) throw new InputError('Квартира не найдена.');
  const id = Number(readingId);
  if (!Number.isInteger(id) || id < 1) throw new InputError('Некорректный номер показания.');
  const existing = await queries.getReadingById(id);
  if (!existing || existing.flat_id !== flat.id) {
    throw new InputError('Показание не найдено.', 404, 'readings_not_found');
  }

  const oldMonth = existing.month;
  const newMonth = month === undefined || month === null || month === ''
    ? oldMonth
    : validateMonthInput(String(month));
  const moving = newMonth !== oldMonth;

  const next = rawReadingValues(existing);
  const source = values && typeof values === 'object' ? values : {};
  for (const meter of METER_KEYS) {
    if (source[meter] === undefined) continue;
    const raw = source[meter];
    if (raw === null || String(raw).trim() === '') {
      next[meter] = null;
      continue;
    }
    const parsed = parseMeterValue(raw);
    if (parsed === null || parsed < 0) {
      throw new InputError(`Введите корректное показание: ${METER_INFO[meter].label}.`);
    }
    next[meter] = parsed;
  }

  const tariff = await resolveTariffForMonth(flatId, newMonth);
  if (!tariff) throw new InputError(`Тариф не найден для месяца ${newMonth}. Обратитесь к арендодателю.`);
  const required = await requiredMetersForMonth(flatId, newMonth, tariff);
  for (const meter of required) {
    if (next[meter] === null || next[meter] === undefined) {
      throw new InputError(`Укажите показание: ${METER_INFO[meter].label}.`);
    }
  }

  if (moving) {
    const targetRows = await queries.getAllReadingsForMonth(flatId, newMonth);
    if (targetRows.length > 0) {
      throw new InputError(`За ${newMonth} уже есть показания. Сначала перенесите или удалите их.`, 409, 'readings_month_conflict');
    }
    const oldRows = await queries.getAllReadingsForMonth(flatId, oldMonth);
    const oldInterval = await queries.isIntervalMonth(flatId, oldMonth);
    const newInterval = await queries.isIntervalMonth(flatId, newMonth);
    if (oldRows.length > 1 || oldInterval || newInterval) {
      throw new InputError('Нельзя перенести показание из месяца со сменой тарифа или в такой месяц.', 409, 'readings_move_interval');
    }
  }

  // Find chronological neighbours excluding the corrected row.
  const rows = (await queries.getAllReadingsChronological(flatId)).filter((r) => r.id !== id);
  const sortKey = (monthStr, submittedAt, rowId) => {
    const [m, y] = String(monthStr).split('.').map(Number);
    return `${String(y).padStart(4, '0')}${String(m).padStart(2, '0')}|${submittedAt || ''}|${String(rowId).padStart(12, '0')}`;
  };
  const list = rows.map((r) => ({ row: r, key: sortKey(r.month, r.submitted_at, r.id) }));
  const candidateKey = sortKey(newMonth, existing.submitted_at, existing.id);
  let insertAt = list.findIndex((item) => item.key > candidateKey);
  if (insertAt < 0) insertAt = list.length;
  const prevRow = insertAt > 0 ? list[insertAt - 1].row : null;
  const nextRow = insertAt < list.length ? list[insertAt].row : null;

  for (const meter of METER_KEYS) {
    if (next[meter] === null || next[meter] === undefined) continue;
    const info = METER_INFO[meter];
    const value = Number(next[meter]);
    const lower = prevRow ? (Number(prevRow[meter]) || 0) : 0;
    if (value < lower) {
      throw new InputError(`Показание «${info.label}» (${value}) меньше предыдущего (${lower})${prevRow ? ` за ${prevRow.month}` : ''}.`);
    }
    if (nextRow && nextRow[meter] !== null && nextRow[meter] !== undefined) {
      const upper = Number(nextRow[meter]);
      if (value > upper) {
        throw new InputError(`Показание «${info.label}» (${value}) больше следующего (${upper}) за ${nextRow.month}.`);
      }
    }
  }

  const prevValues = readingValues(prevRow);
  await queries.updateReadingRow(id, {
    month: newMonth,
    electricity: next.electricity,
    water: next.water,
    gas: next.gas,
    previous_electricity: prevValues.electricity,
    previous_water: prevValues.water,
    previous_gas: prevValues.gas,
    updated_at: new Date().toISOString(),
  });

  const affected = new Set([oldMonth, newMonth]);
  const oldNext = await queries.getNextMonthWithReading(flatId, oldMonth);
  if (oldNext) affected.add(oldNext);
  const newNext = await queries.getNextMonthWithReading(flatId, newMonth);
  if (newNext) affected.add(newNext);

  const recalculated = await recalculateMonths(flatId, [...affected], submittedBy);
  const balance = await queries.getBalance(flatId);
  const fresh = await queries.getReadingById(id);
  return {
    action: moving ? 'readings.move' : 'readings.update',
    reading: fresh,
    from_month: oldMonth,
    to_month: newMonth,
    moved: moving,
    previous_month: prevRow ? prevRow.month : null,
    next_month: nextRow ? nextRow.month : null,
    recalculated: summaryRecalculated(recalculated),
    balance,
  };
}

// Deletes a reading and recalculates the month (accrual is removed if no readings
// remain) and the next month with readings.
async function deleteReading({ flatId, readingId, submittedBy }) {
  const flat = await queries.getFlat(flatId);
  if (!flat) throw new InputError('Квартира не найдена.');
  const id = Number(readingId);
  if (!Number.isInteger(id) || id < 1) throw new InputError('Некорректный номер показания.');
  const existing = await queries.getReadingById(id);
  if (!existing || existing.flat_id !== flat.id) {
    throw new InputError('Показание не найдено.', 404, 'readings_not_found');
  }
  const oldMonth = existing.month;
  const nextMonth = await queries.getNextMonthWithReading(flatId, oldMonth);
  await queries.deleteReadingRow(id);

  const affected = [oldMonth];
  if (nextMonth) affected.push(nextMonth);
  const recalculated = await recalculateMonths(flatId, affected, submittedBy);
  const balance = await queries.getBalance(flatId);
  return {
    action: 'readings.delete',
    reading: existing,
    month: oldMonth,
    next_month: nextMonth || null,
    recalculated: summaryRecalculated(recalculated),
    balance,
  };
}

// Updates the initial baseline and recalculates the next month with readings.
// Rejects silently overwriting real previous-month readings.
async function setInitialReadings({ flatId, electricity, water, gas, submittedBy }) {
  const flat = await queries.getFlat(flatId);
  if (!flat) throw new InputError('Квартира не найдена.');
  let saved;
  try {
    saved = await queries.setInitialReadings(flatId, electricity, water, gas);
  } catch (e) {
    if (e && e.code === 'readings_initial_conflict') throw new InputError(e.message, 409, e.code);
    throw e;
  }
  const pmk = prevMonthKey();
  const nextMonth = await queries.getNextMonthWithReading(flatId, pmk);
  const recalculated = nextMonth
    ? await recalculateMonths(flatId, [nextMonth], submittedBy)
    : [];
  const balance = await queries.getBalance(flatId);
  return {
    reading: saved,
    recalculated: summaryRecalculated(recalculated),
    balance,
  };
}

module.exports = {
  METER_KEYS,
  METER_INFO,
  MAX_MONTH_LOOKBACK,
  InputError,
  GapError,
  requiredMeters,
  requiredMetersForMonth,
  validateMonthInput,
  getPreviousReadings,
  getGapInfo,
  getSubmissionState,
  submitReadings,
  updateReading,
  deleteReading,
  recalculateMonth,
  recalculateMonths,
  setInitialReadings,
};
