// Scheduler: cron-based reminders and notifications
const cron = require('node-cron');
const queries = require('./queries');
const config = require('./config');
const { formatMoney, formatMoneyShort, monthKey, prevMonthKey, dateStrInTz } = require('./utils');
const keyboards = require('./keyboards');
const { calculateFixedOnlyAccrual, buildAccrualDescription } = require('./billing');

function setupScheduler(bot) {
  // 23rd of each month at 10:00 — remind tenants to submit readings
  cron.schedule('0 10 23 * *', async () => {
    await remindTenantsToSubmit(bot);
    await autoAccrualNoReadings(bot);
  }, { timezone: 'Europe/Moscow' });

  // 24th at 10:00 — second reminder
  cron.schedule('0 10 24 * *', async () => {
    await remindTenantsToSubmit(bot);
  }, { timezone: 'Europe/Moscow' });

  // 26th at 10:00 — notify landlords about unsubmitted readings
  cron.schedule('0 10 26 * *', async () => {
    await notifyLandlordsAboutMissingReadings(bot);
  }, { timezone: 'Europe/Moscow' });

  // 8th at 10:00 — payment reminders
  cron.schedule('0 10 8 * *', async () => {
    await remindAboutPayment(bot);
  }, { timezone: 'Europe/Moscow' });

  // Daily check for expired subscriptions data deletion
  cron.schedule('0 3 * * *', async () => {
    await cleanupExpiredSubscriptions(bot);
  }, { timezone: 'Europe/Moscow' });

  console.log('[Scheduler] Cron jobs initialized');
}

async function remindTenantsToSubmit(bot) {
  const mk = monthKey();
  const allTenants = await queries.getAllActiveTenants();
  if (!allTenants) return;

  for (const tenant of allTenants) {
    const readings = await queries.getReadings(tenant.flat_id, mk);
    if (!readings) {
      try {
        await bot.telegram.sendMessage(
          tenant.user_id,
          `📅 Напоминание: пожалуйста, передайте показания счётчиков до 25 числа.\nИспользуйте команду /submit`
        );
      } catch (e) { /* ignore */ }
    }
  }
}

// Auto-accrual for flats with tenants but no readings (23rd, 10:00)
async function autoAccrualNoReadings(bot) {
  const mk = monthKey();
  const flats = await queries.getFlatsWithTenantsNoReadings(mk);
  if (!flats || flats.length === 0) return;

  for (const flat of flats) {
    // Check if accrual already exists
    const existing = await queries.getAccrualForMonth(flat.id, mk);
    if (existing) continue;

    // Get tariff active on 1st of month
    const tariff = await queries.getTariffForMonth(flat.id, mk);
    if (!tariff) continue;

    const { breakdown, total } = calculateFixedOnlyAccrual(tariff, flat);
    if (total === 0) continue;

    const description = buildAccrualDescription(breakdown);
    const tariffsSnapshot = {
      water: tariff.water,
      electricity_tariff1: tariff.electricity_tariff1,
      electricity_tariff2: tariff.electricity_tariff2,
      electricity_tariff3: tariff.electricity_tariff3,
      gas: tariff.gas,
      tko: tariff.tko,
      uk: tariff.uk,
      caprepair: tariff.caprepair,
      rent_enabled: flat.rent_enabled,
      rent_amount: flat.rent_amount,
    };

    await queries.createAccrual(flat.id, mk, total, description, tariffsSnapshot, null);
    console.log(`[Scheduler] Auto-accrual for flat ${flat.id} (${mk}): ${total}`);

    // Notify landlord
    if (flat.admin_user_id) {
      try {
        let msg = `📋 Автоматическое начисление (нет показаний)\n`;
        msg += `Квартира: ${flat.name} (№${flat.id})\n`;
        msg += `Месяц: ${mk}\n\n`;
        msg += `${description}\n\n`;
        msg += `Итого: ${formatMoney(total)}\n`;
        const balance = await queries.getBalance(flat.id);
        msg += `Баланс: ${formatMoney(balance)}`;
        await bot.telegram.sendMessage(flat.admin_user_id, msg);
      } catch (e) { /* ignore */ }
    }
  }
}

async function notifyLandlordsAboutMissingReadings(bot) {
  const mk = monthKey();
  const flats = await queries.getAllFlats();
  if (!flats) return;

  const byAdmin = {};
  for (const flat of flats) {
    const readings = await queries.getReadings(flat.id, mk);
    if (!readings) {
      if (!byAdmin[flat.admin_user_id]) byAdmin[flat.admin_user_id] = [];
      byAdmin[flat.admin_user_id].push(flat);
    }
  }

  for (const [adminId, flatList] of Object.entries(byAdmin)) {
    const adminIdNum = parseInt(adminId);
    // Remind only about writable flats: extra flats locked after the extended
    // access expired stay read-only, but base features keep working.
    const writable = [];
    for (const flat of flatList) {
      if (!(await queries.isFlatLockedForAdmin(adminIdNum, flat.id))) writable.push(flat);
    }
    if (!writable.length) continue;
    const names = writable.map(f => `№${f.id} ${f.name}`).join(', ');
    try {
      await bot.telegram.sendMessage(
        adminIdNum,
        `⚠️ Не все арендаторы сдали показания за ${mk}.\nКвартиры: ${names}`
      );
    } catch (e) { /* ignore */ }
  }
}

async function remindAboutPayment(bot) {
  const flats = await queries.getAllFlats();
  if (!flats) return;

  for (const flat of flats) {
    // Locked extra flats are read-only — no payment reminders for them.
    if (await queries.isFlatLockedForAdmin(flat.admin_user_id, flat.id)) continue;

    const balance = await queries.getBalance(flat.id);
    let msg;
    if (balance > 0.01) {
      msg = `Напоминание: по квартире №${flat.id} «${flat.name}» задолженность составляет ${formatMoney(balance)}. Пожалуйста, получите оплату от арендатора.`;
    } else {
      msg = `Напоминание: по квартире №${flat.id} «${flat.name}» задолженность отсутствует. Не забудьте своевременно оплатить коммунальные услуги поставщикам, чтобы избежать пеней.`;
    }
    try {
      await bot.telegram.sendMessage(flat.admin_user_id, msg, keyboards.payKeyboard());
    } catch (e) { /* ignore */ }
  }
}

// Data is never auto-deleted when paid extras expire: the base flat, its tenant
// and all history stay intact. Kept as a no-op for scheduler compatibility.
async function cleanupExpiredSubscriptions(bot) { // eslint-disable-line no-unused-vars
  return;
}

module.exports = { setupScheduler };
