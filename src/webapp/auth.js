// Telegram Mini App initData validation (HMAC-SHA256).
// Docs: https://core.telegram.org/bots/webapps#validating-data-for-your-mini-app
const crypto = require('crypto');

const MAX_AGE_SECONDS = 24 * 60 * 60; // accept initData issued within the last day

function parseInitData(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const params = new URLSearchParams(raw);
  const hash = params.get('hash');
  if (!hash) return null;

  // `signature` is used by the separate Ed25519 flow and must not be part of the HMAC check.
  params.delete('hash');
  params.delete('signature');

  const pairs = [];
  for (const [key, value] of params.entries()) pairs.push([key, value]);
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([key, value]) => `${key}=${value}`).join('\n');

  return { hash, dataCheckString, params };
}

function validateInitData(raw, botToken) {
  if (!botToken) return null;
  const parsed = parseInitData(raw);
  if (!parsed) return null;

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calculated = crypto.createHmac('sha256', secretKey).update(parsed.dataCheckString).digest('hex');

  const expected = Buffer.from(parsed.hash, 'hex');
  const actual = Buffer.from(calculated, 'hex');
  if (expected.length !== actual.length || expected.length === 0) return null;
  if (!crypto.timingSafeEqual(expected, actual)) return null;

  const authDate = Number(parsed.params.get('auth_date') || 0);
  if (!authDate) return null;
  const age = Math.floor(Date.now() / 1000) - authDate;
  if (age < -300 || age > MAX_AGE_SECONDS) return null;

  let user = null;
  try {
    user = JSON.parse(parsed.params.get('user') || 'null');
  } catch (e) {
    return null;
  }
  if (!user || !user.id) return null;

  return {
    user,
    authDate,
    startParam: parsed.params.get('start_param') || null,
  };
}

module.exports = { validateInitData, parseInitData };
