// Meter reading context and accrual calculation shared by the web app
// (tenant submission and landlord submission). Landlord may submit even when
// active tenants exist; the last submission wins.
// Mirrors the logic of the Telegram bot so both entry points produce the same result.
const queries = require('../queries');
const { monthKey, parseNumber, round2 } = require('../utils');
const {
  calculateAccrual,
  calculateIntervalAccrual,
  buildAccrualDescription,
} = require('../billing');
const config = require('../config');

const METER_KEYS = ['electricity', 'water', 'gas'];

const METER_INFO = {
  electricity: { key: 'electricity', label: 'Электричество', unit: 'кВт·ч' },
  water: { key: 'water', label: 'Вода', unit: 'м³' },
  gas: { key: 'gas', label: 'Газ', unit: 'м³' },
};

class InputError extends Error {}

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

// Previous values used as the baseline for the current month:
// previous month's reading if it exists, otherwise the latest reading ever submitted.
async function getPreviousReadings(flatId, mk) {
  const [m, y] = mk.split('.').map(Number);
  const prevDate = new Date(y, m - 2, 1);
  const prevMk = `${String(prevDate.getMonth() + 1).padStart(2, '0')}.${prevDate.getFullYear()}`;
  const prevReading = await queries.getReadings(flatId, prevMk);
  if (prevReading) {
    return {
      electricity: Number(prevReading.electricity) || 0,
      water: Number(prevReading.water) || 0,
      gas: Number(prevReading.gas) || 0,
    };
  }
  const latest = await queries.getLatestReadings(flatId);
  if (latest) {
    return {
      electricity: Number(latest.electricity) || 0,
      water: Number(latest.water) || 0,
      gas: Number(latest.gas) || 0,
    };
  }
  return { electricity: 0, water: 0, gas: 0 };
}

async function getSubmissionState(flatId, mk = monthKey()) {
  const flat = await queries.getFlat(flatId);
  if (!flat) return null;
  const tariff = await queries.getCurrentTariff(flatId);
  const meters = requiredMeters(tariff);
  const prevReadings = await getPreviousReadings(flatId, mk);
  const isInterval = await queries.isIntervalMonth(flatId, mk);
  const latest = await queries.getReadings(flatId, mk);
  const monthReadings = await queries.getAllReadingsForMonth(flatId, mk);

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
    is_interval_month: isInterval,
    existing_reading: latestReading,
    month_readings: monthReadings,
    landlord_subscription_active: !landlordFlatLocked,
    can_submit: !blockReason,
    block_reason: blockReason,
  };
}

// Validates submitted values, saves readings, recalculates the month's accrual
// and returns the calculation breakdown. Throws InputError for user-facing problems.
async function submitReadings({ flatId, values, submittedBy, mk = monthKey() }) {
  const flat = await queries.getFlat(flatId);
  if (!flat) throw new InputError('Квартира не найдена.');

  const tariff = await queries.getCurrentTariff(flatId);
  if (!tariff) throw new InputError('Тарифы не настроены. Обратитесь к арендодателю.');

  const meters = requiredMeters(tariff);
  if (meters.length === 0) throw new InputError('Все тарифы равны 0. Показания не требуются.');

  const prevReadings = await getPreviousReadings(flatId, mk);
  const source = values && typeof values === 'object' ? values : {};
  const readings = { electricity: null, water: null, gas: null };

  for (const meter of meters) {
    const info = METER_INFO[meter];
    const value = parseMeterValue(source[meter]);
    if (value === null || value < 0) {
      throw new InputError(`Введите корректное показание: ${info.label}.`);
    }
    const prev = Number(prevReadings[meter]) || 0;
    if (value < prev) {
      throw new InputError(`Показание «${info.label}» (${value}) меньше предыдущего (${prev}).`);
    }
    readings[meter] = value;
  }

  const isInterval = await queries.isIntervalMonth(flatId, mk);

  // Save readings (interval-aware), then recalculate the accrual for the month.
  await queries.upsertReadings(flatId, mk, readings, prevReadings, isInterval, submittedBy);
  await queries.deleteAccrual(flatId, mk);

  let breakdown;
  let total;

  if (isInterval) {
    const allReadings = await queries.getAllReadingsForMonth(flatId, mk);
    const tariffCache = {};
    for (const r of allReadings) {
      const isoDate = r.submitted_at ? r.submitted_at.split('T')[0] : null;
      if (isoDate && !tariffCache[isoDate]) {
        tariffCache[isoDate] = await queries.getCurrentTariff(flatId, isoDate);
      }
    }
    const firstOfMonthTariff = await queries.getTariffForMonth(flatId, mk);
    tariffCache.__first__ = firstOfMonthTariff;

    const syncGetTariff = (dateStr) => {
      if (!dateStr) return tariffCache.__first__;
      const isoDate = dateStr.split('T')[0];
      return tariffCache[isoDate] || firstOfMonthTariff;
    };

    const result = calculateIntervalAccrual(allReadings, prevReadings, syncGetTariff, flat);
    breakdown = result.breakdown;
    total = result.total;
  } else {
    const monthTariff = await queries.getTariffForMonth(flatId, mk);
    if (!monthTariff) {
      throw new InputError('Тариф не найден для текущего месяца. Обратитесь к арендодателю.');
    }
    const result = calculateAccrual(readings, prevReadings, monthTariff, flat);
    breakdown = result.breakdown;
    total = result.total;
  }

  const description = buildAccrualDescription(breakdown);

  const snapshotTariff = await queries.getTariffForMonth(flatId, mk);
  const tariffsSnapshot = {
    water: snapshotTariff?.water || 0,
    electricity_threshold1: snapshotTariff?.electricity_threshold1 || 150,
    electricity_tariff1: snapshotTariff?.electricity_tariff1 || 0,
    electricity_threshold2: snapshotTariff?.electricity_threshold2 || 800,
    electricity_tariff2: snapshotTariff?.electricity_tariff2 || 0,
    electricity_tariff3: snapshotTariff?.electricity_tariff3 || 0,
    gas: snapshotTariff?.gas || 0,
    tko: snapshotTariff?.tko || 0,
    uk: snapshotTariff?.uk || 0,
    caprepair: snapshotTariff?.caprepair || 0,
    rent_enabled: flat.rent_enabled,
    rent_amount: flat.rent_amount,
  };

  const accrual = await queries.createAccrual(flatId, mk, total, description, tariffsSnapshot, submittedBy);
  const balance = await queries.getBalance(flatId);

  return {
    month: mk,
    is_interval_month: isInterval,
    readings,
    previous_readings: prevReadings,
    breakdown,
    total: round2(total),
    description,
    balance,
    accrual,
    tariff: snapshotTariff,
    timezone: config.TIMEZONE,
  };
}

module.exports = {
  METER_KEYS,
  METER_INFO,
  InputError,
  requiredMeters,
  getPreviousReadings,
  getSubmissionState,
  submitReadings,
};
