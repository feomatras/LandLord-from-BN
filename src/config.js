require('dotenv').config();
const path = require('path');

// Bothost provides DATA_DIR=/app/data (persistent folder, excluded from Git sync).
// Priority: DB_PATH -> DATA_DIR -> <project>/data
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');

module.exports = {
  BOT_TOKEN: process.env.BOT_TOKEN || '',
  DATA_DIR: dataDir,
  DB_PATH: process.env.DB_PATH || path.join(dataDir, 'rental_bot.db'),
  SETUP_KEY: process.env.SETUP_KEY || '',
  BOT_USERNAME: process.env.BOT_USERNAME || 'rental_utility_bot',
  SUPPORT_CONTACT: process.env.SUPPORT_CONTACT || '@Cheatgtp',
  TIMEZONE: process.env.TZ || 'Europe/Moscow',
  INVITE_EXPIRY_DAYS: 7,
  DATA_RETENTION_MONTHS: 3,
  // Web panel (Telegram Mini App)
  PORT: Number(process.env.PORT) || 3000,
  DOMAIN: process.env.DOMAIN || '',
  WEBAPP_URL: process.env.WEBAPP_URL || '',
  WEBAPP_ENABLED: process.env.WEBAPP_ENABLED !== '0' && process.env.WEBAPP_ENABLED !== 'false',
};
