// Tenant command handlers
const queries = require('../queries');
const {
  formatMoney,
  formatMoneyShort,
  monthKey,
  addMonths,
  compareMonthKeys,
  isValidPositiveNumber,
  parseNumber,
  normalizeNumber,
  formatDate,
} = require('../utils');
const {
  calculateAccrual,
  calculateIntervalAccrual,
  calculateFixed,
  buildAccrualDescription,
} = require('../billing');
const keyboards = require('../keyboards');
const session = require('../session');
const { canManageFlat } = require('../auth');
const obs = require('../observability');
const readingsLib = require('../webapp/readings');

async function tenantStart(ctx, user) {
  const flat = await queries.getFlat(user.flat_id);
  let msg = `Здравствуйте! Вы вошли как арендатор.\n`;
  if (flat) msg += `Квартира: ${flat.name}\n\n`;
  msg += `Доступные команды:\n`;
  msg += `/submit — передать показания счётчиков\n`;
  msg += `/balance — показать баланс и историю\n`;
  msg += `/stats — показать статистику по квартире\n`;
  msg += `/panel или кнопка «📱 Открыть приложение» — открыть приложение (удобно с телефона)\n`;
  msg += `В меню: «📥 Передать показания», «💳 Баланс», «🆘 Поддержка». Статистика — /stats, поддержка — /support`;
  msg += `/cancel — отменить текущее действие\n`;
  msg += `/help — инструкция`;
  await ctx.reply(msg, keyboards.tenantMainMenu());
}

async function tenantHelp(ctx) {
  const msg = `📋 Инструкция для арендатора

📊 Показания:
• /submit — передать показания счётчиков
• Показания запрашиваются только для услуг с тарифом > 0
• Порядок: электричество → вода → газ
• Показания не могут быть меньше предыдущих
• Можно повторно передать показания до конца месяца

💰 Баланс:
• /balance — показать текущий баланс и историю операций
• Положительный баланс = задолженность
• Отрицательный баланс = переплата (предоплата)

📱 /panel или кнопка «📱 Открыть приложение» — открыть веб-приложение: баланс, показания, история и тарифы в одном окне
📊 /stats — статистика по квартире (кнопки «Статистика» в меню больше нет)

📨 /support — связь с поддержкой (можно прикрепить фото/документ)

🗑 /delete_me — удалить свой аккаунт и покинуть систему

❌ /cancel — отменить любое незавершённое действие

❓ По всем вопросам обращайтесь к арендодателю.`;
  await ctx.reply(msg);
}

async function tenantBalance(ctx, user) {
  const flat = await queries.getFlat(user.flat_id);
  if (!flat) return ctx.reply('Квартира не найдена.');
  const balance = await queries.getBalance(user.flat_id);
  const txns = await queries.getTransactions(user.flat_id, 20);

  let msg = `Квартира: ${flat.name}\n`;
  msg += `Текущий баланс: ${formatMoney(balance)}\n`;
  msg += balance > 0 ? ` (задолженность)\n` : balance < 0 ? ` (переплата)\n` : ` (нет долга)\n\n`;

  if (txns.length) {
    msg += `Последние операции:\n`;
    for (const t of txns.slice(0, 10)) {
      const date = new Date(t.created_at).toLocaleDateString('ru-RU');
      const sign = t.type === 'accrual' || t.type === 'initial' ? '+' : '-';
      const typeLabel = t.type === 'accrual' ? 'Начисление' : t.type === 'initial' ? 'Нач.баланс' : 'Платёж';
      msg += `${date} | ${typeLabel} | ${sign}${formatMoneyShort(Math.abs(t.amount))} | ${t.month}\n`;
    }
  }
  await ctx.reply(msg);
}

// Start meter reading submission flow
async function submitReadings(ctx, user, bot) {
  const isLandlord = user.role === 'admin' || user.role === 'super_admin';
  const flatId = isLandlord ? user.selected_flat_id : user.flat_id;
  if (!flatId) {
    return ctx.reply(isLandlord ? 'Сначала выберите квартиру: /select_flat <номер>' : 'Квартира не найдена.');
  }
  const flat = await queries.getFlat(flatId);
  if (!flat) return ctx.reply('Квартира не найдена.');
  if (isLandlord && !canManageFlat(user, flat)) return ctx.reply('Квартира не найдена.');

  // Base features never expire. An extra flat that became read-only after the
  // landlord's extended access expired does not accept readings.
  if (isLandlord) {
    if (user.role !== 'super_admin' && await queries.isFlatLockedForAdmin(user.user_id, flat.id)) {
      return ctx.reply('Эта квартира доступна только для просмотра: срок расширенного доступа истёк. Продлите доступ через /support в боте.');
    }
  } else if (flat.admin_user_id && await queries.isFlatLockedForAdmin(flat.admin_user_id, flat.id)) {
    return ctx.reply('Передача показаний недоступна — у арендодателя истёк расширенный доступ. Обратитесь к арендодателю.');
  }

  if (isLandlord) {
    const cur = monthKey();
    const months = [];
    for (let i = 0; i < 12; i++) months.push(addMonths(cur, -i));
    const msg = `📊 Передача показаний\n🏠 ${flat.name}\n\nВыберите месяц, за который вносите показания.\nОбычно это текущий месяц — ${cur}.`;
    return ctx.reply(msg, keyboards.readingMonthsKeyboard(months));
  }

  return startReadingFlow(ctx, user, bot, { flat, mk: monthKey(), isLandlord: false });
}

function readingsGapMessage(gap) {
  return `⚠️ Показания за ${gap.month} охватывают несколько месяцев\n\n`
    + `Последние сохранённые показания — за ${gap.previous_month}.\n`
    + `Пропущены месяцы: ${gap.months.join(', ')}.\n\n`
    + `Выберите способ внесения:\n`
    + `• «Сразу всё за ${gap.month}» — ввести текущее показание и начислить за весь период по тарифам месяцев.\n`
    + `• «Поэтапно с ${gap.from_month}» — заполнить пропущенные месяцы по порядку (${gap.months.join(' → ')}).`;
}

async function startReadingFlow(ctx, user, bot, { flat, mk, isLandlord, targetMonth = null, confirmGap = false }) {
  let requestedMonth;
  try {
    requestedMonth = readingsLib.validateMonthInput(mk);
  } catch (e) {
    return ctx.reply(e instanceof Error ? e.message : 'Некорректный месяц.');
  }

  let tariff = await queries.getTariffForMonth(flat.id, requestedMonth);
  if (!tariff && requestedMonth === monthKey()) tariff = await queries.getCurrentTariff(flat.id);
  if (!tariff) return ctx.reply(`Тарифы на ${requestedMonth} не настроены. Обратитесь к арендодателю.`);

  const meters = await readingsLib.requiredMetersForMonth(flat.id, requestedMonth, tariff);
  if (meters.length === 0) {
    return ctx.reply('Все тарифы равны 0. Показания не требуются.');
  }

  const prevRow = await queries.getPreviousReadingBefore(flat.id, requestedMonth);
  const prevReadings = {
    electricity: prevRow ? Number(prevRow.electricity) || 0 : 0,
    water: prevRow ? Number(prevRow.water) || 0 : 0,
    gas: prevRow ? Number(prevRow.gas) || 0 : 0,
  };
  const nextRow = await queries.getNextReadingAfter(flat.id, requestedMonth);
  const nextReadings = nextRow ? {
    electricity: Number(nextRow.electricity) || 0,
    water: Number(nextRow.water) || 0,
    gas: Number(nextRow.gas) || 0,
  } : null;

  const existingRows = await queries.getAllReadingsForMonth(flat.id, requestedMonth);
  const isInterval = (await queries.isIntervalMonth(flat.id, requestedMonth)) || existingRows.length > 1;
  if (isInterval && existingRows.length) {
    // Interval month appends readings: lower bound is also the latest reading of the month.
    const last = existingRows[existingRows.length - 1];
    for (const key of ['electricity', 'water', 'gas']) {
      prevReadings[key] = Math.max(prevReadings[key], Number(last[key]) || 0);
    }
  }

  const gap = existingRows.length === 0
    ? await readingsLib.getGapInfo(flat.id, requestedMonth, prevRow)
    : null;
  const needsChoice = !!(gap && !confirmGap);

  session.setSession(user.user_id, {
    flow: 'meter_readings',
    step: needsChoice ? 'gap' : 'input',
    flatId: flat.id,
    flatName: flat.name,
    mk: requestedMonth,
    isLandlord,
    meters,
    currentIndex: 0,
    readings: {},
    prevReadings,
    nextReadings,
    nextMonth: nextRow ? nextRow.month : null,
    previousMonth: prevRow ? prevRow.month : null,
    isInterval,
    gap,
    targetMonth: targetMonth || requestedMonth,
  });

  if (needsChoice) {
    return ctx.reply(readingsGapMessage(gap), keyboards.readingsGapKeyboard(gap));
  }
  return askForReading(ctx, user, bot);
}

// Callback: landlord picked the month to enter readings for.
async function chooseReadingMonth(ctx, user, bot) {
  const isLandlord = user.role === 'admin' || user.role === 'super_admin';
  if (!isLandlord) return ctx.answerCbQuery('Нет доступа');
  const flatId = user.selected_flat_id;
  const flat = flatId ? await queries.getFlat(flatId) : null;
  if (!flat || !canManageFlat(user, flat)) return ctx.answerCbQuery('Квартира не найдена');
  if (user.role !== 'super_admin' && await queries.isFlatLockedForAdmin(user.user_id, flat.id)) {
    return ctx.answerCbQuery('Квартира только для просмотра', { show_alert: true });
  }
  const mk = ctx.match && ctx.match[1];
  await ctx.answerCbQuery(`Месяц ${mk}`);
  try { await ctx.editMessageReplyMarkup(undefined); } catch (e) { /* message may be old */ }
  return startReadingFlow(ctx, user, bot, { flat, mk, isLandlord: true });
}

// Callback: gap choice — accrue everything at once for the selected month.
async function chooseGapAll(ctx, user, bot) {
  const sess = session.getSession(user.user_id);
  if (!sess || sess.flow !== 'meter_readings' || !sess.gap) {
    return ctx.answerCbQuery('Выбор уже неактуален');
  }
  await ctx.answerCbQuery(`Сразу всё за ${sess.mk}`);
  session.updateSession(user.user_id, { step: 'input', gap: null, gapConfirmed: true });
  try { await ctx.editMessageReplyMarkup(undefined); } catch (e) { /* ignore */ }
  return askForReading(ctx, user, bot);
}

// Callback: gap choice — fill missed months in order starting from the earliest missing month.
async function chooseGapStep(ctx, user, bot) {
  const sess = session.getSession(user.user_id);
  if (!sess || sess.flow !== 'meter_readings' || !sess.gap) {
    return ctx.answerCbQuery('Выбор уже неактуален');
  }
  const gap = sess.gap;
  const flat = await queries.getFlat(sess.flatId);
  if (!flat) return ctx.answerCbQuery('Квартира не найдена');
  await ctx.answerCbQuery(`Поэтапно с ${gap.from_month}`);
  try { await ctx.editMessageReplyMarkup(undefined); } catch (e) { /* ignore */ }
  await ctx.reply(`📆 Заполняем по порядку, начиная с ${gap.from_month}.`);
  return startReadingFlow(ctx, user, bot, {
    flat,
    mk: gap.from_month,
    isLandlord: !!sess.isLandlord,
    targetMonth: sess.targetMonth || sess.mk,
  });
}

async function askForReading(ctx, user, bot) {
  const sess = session.getSession(user.user_id);
  if (!sess) return;
  if (sess.currentIndex >= sess.meters.length) {
    await finalizeReadings(ctx, user, bot);
    return;
  }

  const meter = sess.meters[sess.currentIndex];
  const meterNames = {
    electricity: 'Электричество',
    water: 'Вода',
    gas: 'Газ',
  };
  const units = {
    electricity: 'кВт·ч',
    water: 'м³',
    gas: 'м³',
  };

  const prev = sess.prevReadings[meter] || 0;
  let msg = `📊 Передача показаний за ${sess.mk} (${sess.currentIndex + 1}/${sess.meters.length})\n\n`;
  msg += `${meterNames[meter]} (тариф > 0)\n`;
  msg += `Предыдущее показание: ${prev} ${units[meter]}\n`;
  if (sess.nextReadings && sess.nextMonth) {
    msg += `Следующее показание (за ${sess.nextMonth}): ${sess.nextReadings[meter]} ${units[meter]}\n`;
  }
  msg += `\nВведите текущее показание:`;
  await ctx.reply(msg, keyboards.cancelKeyboard());
}

// Handle meter reading text input
async function handleReadingInput(ctx, user) {
  const sess = session.getSession(user.user_id);
  if (!sess || sess.flow !== 'meter_readings') return;
  if (sess.step === 'gap') {
    return ctx.reply('Сначала выберите способ внесения кнопками под сообщением: «Сразу всё» или «Поэтапно».');
  }
  const text = ctx.message.text.trim().replace(',', '.');

  if (!isValidPositiveNumber(text)) {
    return ctx.reply('Введите положительное число (разделитель — точка или запятая). Попробуйте снова:');
  }

  const value = normalizeNumber(text);
  const meter = sess.meters[sess.currentIndex];
  const prev = sess.prevReadings[meter] || 0;

  if (value < prev) {
    return ctx.reply(
      `❌ Показание (${value}) меньше предыдущего (${prev}). Введите корректное значение:`
    );
  }
  if (sess.nextReadings && sess.nextMonth && value > sess.nextReadings[meter]) {
    return ctx.reply(
      `❌ Показание (${value}) больше показания за ${sess.nextMonth} (${sess.nextReadings[meter]}). Введите корректное значение:`
    );
  }

  const consumption = value - prev;
  const tariff = await queries.getTariffForMonth(sess.flatId, sess.mk);
  let amount = 0;
  if (meter === 'electricity') {
    const { calculateElectricity } = require('../billing');
    amount = calculateElectricity(consumption, tariff);
  } else {
    const rate = Number(tariff[meter]) || 0;
    amount = Math.round(consumption * rate * 100) / 100;
  }

  const meterNames = { electricity: 'Электричество', water: 'Вода', gas: 'Газ' };
  const units = { electricity: 'кВт·ч', water: 'м³', gas: 'м³' };

  session.updateSession(user.user_id, {
    pendingReading: { meter, value, prev, consumption, amount },
  });

  let msg = `Вы ввели показания за ${sess.mk}: ${value}\n`;
  msg += `Прошлые показания: ${prev}\n`;
  msg += `Расход: ${consumption} ${units[meter]}\n`;
  msg += `Сумма: ${formatMoney(amount)}`;
  await ctx.reply(msg, keyboards.confirmKeyboard());
}

// Confirm reading callback
async function confirmReading(ctx, user, bot) {
  const sess = session.getSession(user.user_id);
  if (!sess || !sess.pendingReading) return;

  const { meter, value } = sess.pendingReading;
  sess.readings[meter] = value;
  sess.currentIndex++;
  session.updateSession(user.user_id, {
    readings: sess.readings,
    currentIndex: sess.currentIndex,
    pendingReading: null,
  });
  await ctx.answerCbQuery('✅ Показание сохранено');
  await askForReading(ctx, user, bot);
}

// Retry reading callback
async function retryReading(ctx, user, bot) {
  session.updateSession(user.user_id, { pendingReading: null });
  await ctx.answerCbQuery('Введите заново');
  await askForReading(ctx, user, bot);
}

function recalculatedSummary(recalculated, excludeMonth) {
  const extra = (recalculated || []).filter((r) => r.month !== excludeMonth);
  if (!extra.length) return '';
  return '\n\nТакже пересчитано:\n' + extra
    .map((r) => `• ${r.month}: ${r.removed ? 'начисление снято' : `начислено ${formatMoney(r.total)}`}`)
    .join('\n');
}

// After a backfill step, moves to the next missing month or finishes.
async function continueBackfillFlow(ctx, user, bot, sess, savedMonth) {
  const target = sess.targetMonth;
  if (!target || compareMonthKeys(savedMonth, target) >= 0) return false;
  const flat = await queries.getFlat(sess.flatId);
  if (!flat) return false;

  const targetRows = await queries.getAllReadingsForMonth(flat.id, target);
  const prevRow = await queries.getPreviousReadingBefore(flat.id, target);
  const expectedPrev = addMonths(target, -1);
  const targetHasGap = !prevRow || compareMonthKeys(prevRow.month, expectedPrev) < 0;

  if (targetRows.length > 0 && !targetHasGap) return false; // target is filled
  let nextMk = target;
  if (targetHasGap) {
    const earliest = addMonths(prevRow ? prevRow.month : savedMonth, 1);
    nextMk = compareMonthKeys(earliest, target) < 0 ? earliest : target;
    if (compareMonthKeys(nextMk, savedMonth) <= 0) {
      nextMk = addMonths(savedMonth, 1);
      if (compareMonthKeys(nextMk, target) > 0) return false;
    }
  }
  if (targetRows.length > 0 && compareMonthKeys(nextMk, target) === 0) return false;
  await startReadingFlow(ctx, user, bot, {
    flat,
    mk: nextMk,
    isLandlord: !!sess.isLandlord,
    targetMonth: target,
  });
  return true;
}

// Finalize: save readings and recalculate accrual(s) via the shared readings service.
async function finalizeReadings(ctx, user, bot) {
  const sess = session.getSession(user.user_id);
  if (!sess) return;
  const flat = await queries.getFlat(sess.flatId);
  if (!flat) {
    session.clearSession(user.user_id);
    return ctx.reply('Квартира не найдена.');
  }

  const readings = {
    electricity: sess.readings.electricity ?? null,
    water: sess.readings.water ?? null,
    gas: sess.readings.gas ?? null,
  };
  const mk = sess.mk;

  let result;
  try {
    result = await readingsLib.submitReadings({
      flatId: sess.flatId,
      values: readings,
      submittedBy: user.user_id,
      mk,
      confirmGap: true,
    });
  } catch (e) {
    session.clearSession(user.user_id);
    return ctx.reply(e instanceof Error ? e.message : 'Не удалось сохранить показания.', keyboards.cancelKeyboard());
  }

  const description = result.description || '';
  const total = result.total || 0;
  const balance = result.balance || 0;

  obs.logAudit({
    actorId: user.user_id,
    actorRole: user.role,
    action: 'readings.submit',
    entityType: 'flat',
    entityId: sess.flatId,
    flatId: sess.flatId,
    summary: `Показания за ${result.month} по «${flat.name}»: начислено ${formatMoney(total)} (бот)`,
    meta: {
      month: result.month,
      total,
      balance,
      readings,
      is_interval: !!result.is_interval_month,
      submitted_by_landlord: !!sess.isLandlord,
      previous_month: result.previous_month,
      gap_months: result.gap_months || null,
      confirmed_gap: !!(result.gap_months && result.gap_months.length),
      recalculated: result.recalculated,
      source_flow: 'bot',
    },
    source: 'bot',
  });

  // Notify submitter
  let submitterMsg = `✅ Показания сохранены за ${result.month}\n\n`;
  submitterMsg += `Детализация начисления:\n${description}\n\n`;
  submitterMsg += `Итого начислено: ${formatMoney(total)}\n`;
  submitterMsg += `Текущий баланс: ${formatMoney(balance)}`;
  submitterMsg += recalculatedSummary(result.recalculated, result.month);
  const replyKeyboard = sess.isLandlord ? keyboards.adminMainMenu(user.role) : keyboards.tenantMainMenu();
  await ctx.reply(submitterMsg, replyKeyboard);

  // Notify landlord (only if submitter is a tenant)
  if (bot && flat.admin_user_id && !sess.isLandlord) {
    try {
      let adminMsg = `📋 Новые показания от арендатора\n`;
      adminMsg += `Квартира: ${flat.name} (№${flat.id})\n`;
      adminMsg += `Месяц: ${result.month}\n\n`;
      adminMsg += `Детализация:\n${description}\n\n`;
      adminMsg += `Итого начислено: ${formatMoney(total)}\n`;
      adminMsg += `Текущий баланс: ${formatMoney(balance)}`;
      adminMsg += recalculatedSummary(result.recalculated, result.month);
      await bot.telegram.sendMessage(flat.admin_user_id, adminMsg, keyboards.payKeyboard());
    } catch (e) {
      // landlord may not have started bot yet
    }
  }

  // Landlord submitted readings: notify active tenants that the month was (re)calculated.
  if (bot && sess.isLandlord) {
    try {
      const tenants = await queries.getTenantsForFlat(sess.flatId);
      const tenantMsg = `📋 Арендодатель передал показания за ${result.month}\n`
        + `Квартира: ${flat.name} (№${flat.id})\n\n`
        + `Детализация:\n${description}\n\n`
        + `Итого начислено: ${formatMoney(total)}\n`
        + `Текущий баланс: ${formatMoney(balance)}`
        + recalculatedSummary(result.recalculated, result.month);
      for (const tenant of tenants) {
        try { await bot.telegram.sendMessage(tenant.user_id, tenantMsg); } catch (e) { /* blocked bot */ }
      }
    } catch (e) { /* notifications must never break the flow */ }
  }

  session.clearSession(user.user_id);

  // Backfill "поэтапно": move on to the next missing month (or finish at target).
  if (sess.targetMonth && compareMonthKeys(result.month, sess.targetMonth) < 0) {
    try {
      const continued = await continueBackfillFlow(ctx, user, bot, sess, result.month);
      if (!continued) {
        await ctx.reply(`Все пропущенные месяцы до ${sess.targetMonth} заполнены. Показания за ${sess.targetMonth} сохранены.`);
      }
    } catch (e) { /* next step is optional */ }
  }
}

async function tenantStats(ctx, user) {
  const flatId = user.flat_id;
  if (!flatId) return ctx.reply('Квартира не найдена. Обратитесь к арендодателю.');
  const flat = await queries.getFlat(flatId);
  if (!flat) return ctx.reply('Квартира не найдена. Обратитесь к арендодателю.');

  const tariff = await queries.getCurrentTariff(flatId);
  const readings = await queries.getLatestReadings(flatId);
  const balance = await queries.getBalance(flatId);

  let msg = `Квартира: ${flat.id}. ${flat.name}\n\n`;
  msg += `Текущие тарифы:\n`;
  msg += `  Вода: ${tariff?.water || 0} руб./м³\n`;
  msg += `  Электричество: т1=${tariff?.electricity_threshold1 || 150} т2=${tariff?.electricity_threshold2 || 800}\n`;
  msg += `    тариф1=${tariff?.electricity_tariff1 || 0} тариф2=${tariff?.electricity_tariff2 || 0} тариф3=${tariff?.electricity_tariff3 || 0}\n`;
  msg += `  Газ: ${tariff?.gas || 0} руб./м³\n`;
  msg += `  ТКО: ${tariff?.tko || 0} руб.\n`;
  msg += `  УК: ${tariff?.uk || 0} руб.\n`;
  msg += `  Капремонт: ${tariff?.caprepair || 0} руб.\n`;
  msg += `  Аренда: ${flat.rent_enabled ? formatMoneyShort(flat.rent_amount) : 'выключена'}\n`;
  if (tariff) {
    msg += `  Действуют с: ${formatDate(tariff.effective_from)}\n`;
  }
  msg += `\n`;
  if (readings) {
    msg += `Последние показания (${readings.month}):\n`;
    msg += `  Электричество: ${readings.electricity || '—'}\n`;
    msg += `  Вода: ${readings.water || '—'}\n`;
    msg += `  Газ: ${readings.gas || '—'}\n\n`;
  }
  msg += `Текущий баланс: ${formatMoney(balance)}`;
  await ctx.reply(msg);
}

// /delete_me — tenant self-deletion with confirmation
async function deleteMe(ctx, user, bot) {
  const flat = await queries.getFlat(user.flat_id);
  session.setSession(user.user_id, { flow: 'delete_me', flatId: user.flat_id, flatAdminId: flat?.admin_user_id });
  await ctx.reply(
    '⚠️ Вы уверены, что хотите удалить свой аккаунт?\n\n' +
    'Ваши данные (показания, транзакции) будут сохранены для истории у арендодателя.\n' +
    'После удаления вы сможете заново зарегистрироваться в боте по новой пригласительной ссылке ' +
    '(например, как арендодатель или арендатор другой квартиры).',
    keyboards.deleteMeConfirmKeyboard()
  );
}

async function confirmDeleteMe(ctx, user, bot) {
  const sess = session.getSession(user.user_id);
  if (!sess || sess.flow !== 'delete_me') return;

  const flatAdminId = sess.flatAdminId;
  const flatId = sess.flatId;

  await queries.deleteUser(user.user_id);
  obs.logAudit({
    actorId: user.user_id,
    actorRole: user.role,
    action: 'user.delete',
    entityType: 'user',
    entityId: user.user_id,
    flatId: flatId || null,
    summary: `Арендатор #${user.user_id} удалил свой аккаунт (бот)`,
    meta: { self_delete: true },
    source: 'bot',
  });

  session.clearSession(user.user_id);
  await ctx.answerCbQuery('Аккаунт удалён');
  await ctx.editMessageText(
    '✅ Ваш аккаунт удалён. ' +
    'Если захотите зарегистрироваться заново (например, как арендодатель), ' +
    'используйте соответствующую пригласительную ссылку или команду /start.'
  );

  if (bot && flatAdminId) {
    try {
      await bot.telegram.sendMessage(
        flatAdminId,
        `👤 Арендатор ${user.user_id} покинул систему и удалён из базы данных.`
      );
    } catch (e) { /* landlord may have blocked bot */ }
  }
}

async function cancelDeleteMe(ctx, user) {
  session.clearSession(user.user_id);
  await ctx.answerCbQuery('Удаление отменено');
  await ctx.editMessageText('❌ Удаление аккаунта отменено. Вы остаётесь в системе.');
}

module.exports = {
  tenantStart,
  tenantHelp,
  tenantBalance,
  tenantStats,
  submitReadings,
  chooseReadingMonth,
  chooseGapAll,
  chooseGapStep,
  handleReadingInput,
  confirmReading,
  retryReading,
  finalizeReadings,
  deleteMe,
  confirmDeleteMe,
  cancelDeleteMe,
};
