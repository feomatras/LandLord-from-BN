// Access control and session management
const queries = require('./queries');

async function getUserRole(ctx) {
  const userId = ctx.from?.id;
  if (!userId) return null;
  const user = await queries.getUser(userId);
  return user;
}

function isTenant(user) {
  return user && user.role === 'tenant' && user.is_active;
}

function isAdmin(user) {
  return user && (user.role === 'admin' || user.role === 'super_admin');
}

function isSuperAdmin(user) {
  return user && user.role === 'super_admin';
}

// A flat can be managed by its owner; super_admin may act on any flat.
// Used as a second line of defense against a stale/foreign selected_flat_id.
function canManageFlat(user, flat) {
  if (!user || !flat) return false;
  if (user.role === 'super_admin') return true;
  return flat.admin_user_id === user.user_id;
}

function isTenantAccessValid(user) {
  if (!user) return false;
  if (user.role !== 'tenant') return true;
  return !!user.is_active;
}

async function checkSubscriptionActive(adminUserId) {
  const sub = await queries.getSubscription(adminUserId);
  return queries.isSubscriptionActive(sub);
}

module.exports = {
  getUserRole,
  isTenant,
  isAdmin,
  isSuperAdmin,
  canManageFlat,
  isTenantAccessValid,
  checkSubscriptionActive,
};
