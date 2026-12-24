// Observability helpers: action journal (audit_log) and error monitoring (app_errors).
// All writes are best-effort and must never break a user-facing request or bot update.
const crypto = require('crypto');
const { db } = require('./db');

function truncate(value, max) {
  if (value === null || value === undefined) return null;
  return String(value).slice(0, max);
}

function stringifySafe(value, max = 4000) {
  if (value === null || value === undefined) return null;
  try {
    const json = typeof value === 'string' ? value : JSON.stringify(value);
    if (json === undefined) return null;
    return json.slice(0, max);
  } catch (e) {
    return null;
  }
}

function logAudit(entry) {
  try {
    if (!entry || !entry.action) return null;
    const info = db.prepare(
      `INSERT INTO audit_log
         (actor_user_id, actor_role, on_behalf_user_id, action, entity_type, entity_id,
          flat_id, summary, details, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      entry.actorId === undefined || entry.actorId === null ? null : Number(entry.actorId) || null,
      entry.actorRole || null,
      entry.onBehalfOf === undefined || entry.onBehalfOf === null ? null : Number(entry.onBehalfOf) || null,
      String(entry.action).slice(0, 100),
      entry.entityType ? String(entry.entityType).slice(0, 60) : null,
      entry.entityId === undefined || entry.entityId === null ? null : String(entry.entityId).slice(0, 100),
      entry.flatId === undefined || entry.flatId === null ? null : Number(entry.flatId) || null,
      truncate(entry.summary, 500),
      stringifySafe(entry.meta, 4000),
      entry.source || 'web'
    );
    return Number(info.lastInsertRowid);
  } catch (e) {
    console.error('[Audit] Failed to write entry:', e && e.message ? e.message : e);
    return null;
  }
}

// Logs an action performed by the real authenticated actor of an API request.
// During read-only impersonation the real actor is req.actorUser and the target is stored in on_behalf_user_id.
function auditFromReq(req, entry) {
  const actor = (req && (req.actorUser || req.dbUser)) || {};
  const impersonation = req && req.impersonation;
  return logAudit({
    actorId: actor.user_id || null,
    actorRole: actor.role || null,
    onBehalfOf: impersonation ? impersonation.target_user_id : null,
    source: 'web',
    ...entry,
  });
}

function normalizeError(err) {
  if (err instanceof Error) {
    return {
      message: truncate(err.message || err.name || 'Error', 1000) || 'Error',
      stack: truncate(err.stack || '', 4000) || '',
    };
  }
  if (err && typeof err === 'object' && typeof err.message === 'string') {
    return {
      message: truncate(err.message || 'Error', 1000) || 'Error',
      stack: truncate(err.stack || '', 4000) || '',
    };
  }
  if (typeof err === 'string') {
    return { message: truncate(err, 1000) || 'Error', stack: '' };
  }
  let message = 'Unknown error';
  try {
    message = JSON.stringify(err);
  } catch (e) { /* ignore */ }
  return { message: truncate(message || String(err), 1000) || 'Unknown error', stack: '' };
}

function fingerprintError(source, message, stack) {
  const top = String(stack || '').split('\n').slice(0, 2).join('\n');
  return crypto.createHash('sha1').update(`${source}|${message}|${top}`).digest('hex');
}

// Upserts an error by fingerprint; a recurring resolved error is reopened.
function captureError(err, context = {}) {
  try {
    const source = String(context.source || 'unknown').slice(0, 30);
    const { message, stack } = normalizeError(err);
    const fingerprint = fingerprintError(source, message, stack);
    const route = truncate(context.route || null, 300);
    const method = truncate(context.method || null, 16);
    const userId = context.userId === undefined || context.userId === null ? null : Number(context.userId) || null;
    const role = truncate(context.role || null, 30);
    const ctxJson = stringifySafe(context.context || context.meta || null, 4000);
    db.prepare(
      `INSERT INTO app_errors
         (fingerprint, source, message, stack, route, method, user_id, role, context,
          first_seen, last_seen, occurrences, resolved)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1, 0)
       ON CONFLICT(fingerprint) DO UPDATE SET
         source = excluded.source,
         message = excluded.message,
         stack = excluded.stack,
         route = excluded.route,
         method = excluded.method,
         user_id = excluded.user_id,
         role = excluded.role,
         context = excluded.context,
         last_seen = CURRENT_TIMESTAMP,
         occurrences = occurrences + 1,
         resolved = 0,
         resolved_at = NULL,
         resolved_by = NULL`
    ).run(fingerprint, source, message, stack, route, method, userId, role, ctxJson);
    return { fingerprint };
  } catch (e) {
    console.error('[ErrorMonitor] Failed to capture error:', e && e.message ? e.message : e);
    return null;
  }
}

function cleanupAudit(days) {
  const n = Math.min(Math.max(Math.floor(Number(days) || 0), 1), 3650);
  const info = db.prepare(`DELETE FROM audit_log WHERE created_at < datetime('now', ?)`).run(`-${n} days`);
  return info.changes || 0;
}

function cleanupAppErrors({ resolvedOnly = false, olderThanDays = null } = {}) {
  const where = [];
  const params = [];
  if (resolvedOnly) where.push('resolved = 1');
  if (olderThanDays !== null && olderThanDays !== undefined && olderThanDays !== '') {
    const n = Math.min(Math.max(Math.floor(Number(olderThanDays) || 0), 1), 3650);
    where.push(`last_seen < datetime('now', ?)`);
    params.push(`-${n} days`);
  }
  if (!where.length) return 0;
  const info = db.prepare(`DELETE FROM app_errors WHERE ${where.join(' AND ')}`).run(params);
  return info.changes || 0;
}

module.exports = {
  logAudit,
  auditFromReq,
  captureError,
  fingerprintError,
  cleanupAudit,
  cleanupAppErrors,
};
