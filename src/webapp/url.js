const config = require('../config');

// Public HTTPS URL of the Mini App.
// Priority: WEBAPP_URL -> DOMAIN (set by Bothost when "Использовать домен" is enabled).
function getWebAppUrl() {
  const explicit = String(config.WEBAPP_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const domain = String(config.DOMAIN || '').trim().replace(/\/+$/, '');
  if (!domain) return '';
  return /^https?:\/\//i.test(domain) ? domain : `https://${domain}`;
}

module.exports = { getWebAppUrl };
