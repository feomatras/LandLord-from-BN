// Telegram keyboard builders
const { Markup } = require('telegraf');
const { getWebAppUrl } = require('./webapp/url');

// Full-width reply-keyboard button that opens the Mini App directly (only when a public URL exists).
function webAppButtonRow() {
  const url = getWebAppUrl();
  return url ? [Markup.button.webApp('📱 Открыть приложение', url)] : null;
}

// Main menu contains only the core scenarios; everything else is available via
// text commands (/history, /flats, /tariffs, /support, ...) or inside the Mini App.
// New button labels are mapped to the legacy labels in BUTTON_ALIASES,
// so users with an old cached keyboard keep working too.
function adminMainMenu(role = 'admin') {
  const isSuperAdmin = role === 'super_admin';
  const rows = [];
  const webRow = webAppButtonRow();
  if (webRow) rows.push(webRow);
  rows.push(['💰 Платёж', '📥 Показания']);
  rows.push(['💳 Баланс', isSuperAdmin ? '🔗 Пригласить арендодателя' : '🔗 Пригласить арендатора']);
  rows.push(['🆘 Поддержка', '☰ Главное меню']);
  return Markup.keyboard(rows).resize();
}

function tariffsMenu() {
  return Markup.keyboard([
    ['Изменить тариф Воды', 'Изменить тариф Электричества'],
    ['Изменить тариф Газа', 'Изменить тариф ТКО'],
    ['Изменить тариф УК', 'Изменить Капремонт'],
    ['🔄 Перенести тарифы'],
    ['⬅️ Назад'],
  ]).resize();
}

function tenantMainMenu() {
  const rows = [];
  const webRow = webAppButtonRow();
  if (webRow) rows.push(webRow);
  rows.push(['📥 Передать показания', '💳 Баланс']);
  rows.push(['🆘 Поддержка', '☰ Главное меню']);
  return Markup.keyboard(rows).resize();
}

function cancelKeyboard() {
  return Markup.keyboard([['❌ Отмена']]).resize();
}

const BUTTON_ALIASES = {
  '💰 Платёж': 'Внести платеж',
  '📥 Показания': 'Ввести показания',
  '📜 История': 'История платежей',
  '🏠 Квартиры': 'Мои квартиры',
  '🏷 Аренда': 'Настройка аренды',
  '🔗 Пригласить арендатора': 'Пригласить арендатора',
  '🔗 Пригласить арендодателя': 'Пригласить арендодателя',
  '🆘 Поддержка': 'Поддержка',
  '☰ Главное меню': 'Главное меню',
  '⬅️ Назад': 'Главное меню',
  '📥 Передать показания': 'Передать показания',
  '💳 Баланс': 'Баланс',
  '📊 Статистика': 'Статистика',
  '❌ Отмена': 'отмена',
};

function panelKeyboard(url, label = '🖥 Открыть панель') {
  return Markup.inlineKeyboard([
    [Markup.button.webApp(label, url)],
  ]);
}

function confirmKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('✅ Подтвердить', 'confirm_reading'),
      Markup.button.callback('🔄 Ввести заново', 'retry_reading'),
    ],
  ]);
}

function payKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('💳 Внести платеж', 'pay_action')],
  ]);
}

function deleteConfirmKeyboard(flatId) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('✅ Да, удалить', `confirm_delete_flat_${flatId}`),
      Markup.button.callback('❌ Отмена', 'cancel_delete_flat'),
    ],
  ]);
}

// Month picker for landlord reading submission (last 12 months, current first).
function readingMonthsKeyboard(months) {
  const rows = [];
  for (let i = 0; i < months.length; i += 3) {
    rows.push(months.slice(i, i + 3).map((mk) => Markup.button.callback(mk, `rd_month_${mk}`)));
  }
  return Markup.inlineKeyboard(rows);
}

// Explicit gap choice: accrue everything at once or fill months one by one.
function readingsGapKeyboard(gap) {
  return Markup.inlineKeyboard([
    [Markup.button.callback(`Сразу всё за ${gap.month}`, 'gap_all')],
    [Markup.button.callback(`Поэтапно с ${gap.from_month}`, 'gap_step')],
  ]);
}

function deleteMeConfirmKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('✅ Да, удалить', 'confirm_delete_me'),
      Markup.button.callback('❌ Отмена', 'cancel_delete_me'),
    ],
  ]);
}

function flatListKeyboard(flats) {
  const buttons = flats.map(f => [Markup.button.callback(`${f.id}. ${f.name}`, `select_flat_${f.id}`)]);
  return Markup.inlineKeyboard(buttons);
}

function removeKeyboard() {
  return Markup.removeKeyboard();
}

module.exports = {
  tariffsMenu,
  cancelKeyboard,
  BUTTON_ALIASES,
  adminMainMenu,
  tenantMainMenu,
  panelKeyboard,
  confirmKeyboard,
  readingMonthsKeyboard,
  readingsGapKeyboard,
  payKeyboard,
  deleteConfirmKeyboard,
  deleteMeConfirmKeyboard,
  flatListKeyboard,
  removeKeyboard,
};
