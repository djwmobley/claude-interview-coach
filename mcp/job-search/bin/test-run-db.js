// @ts-check
/**
 * Pure helpers for bin/run-tests.js's per-run scratch databases. No database access in this file's
 * pure functions; dropRunDb / sweepOrphans take an injected pg-like admin client.
 *
 * Run name: `<source>_r<YYYYMMDDtHHMMSS>_<pid>_test` (UTC). Always ends in "_test", so the guards in
 * bin/bootstrap-test-db.js and src/core/config.js are untouched.
 */

export const MAX_DB_NAME_BYTES = 63;
export const MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** Longest tail after `<source>`: `_r` + 15 (timestamp) + `_` + 10 (pid digits) + `_test`. */
const TAIL_BUDGET = '_r'.length + 15 + 1 + 10 + '_test'.length;

/** @param {string} s */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The source name as used in run names and the sweep pattern. Truncated by a fixed budget (never the
 * suffix), so creation and sweep always agree on the prefix.
 * @param {string} sourceDbName
 */
export function runPrefix(sourceDbName) {
  const max = MAX_DB_NAME_BYTES - TAIL_BUDGET;
  let s = sourceDbName;
  while (Buffer.byteLength(s) > max) s = s.slice(0, -1);
  return s;
}

/** @param {Date} d UTC timestamp as YYYYMMDDtHHMMSS */
export function formatStamp(d) {
  const p = (/** @type {number} */ n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}t${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

/**
 * @param {string} sourceDbName
 * @param {Date} now
 * @param {number} pid
 */
export function runDbName(sourceDbName, now, pid) {
  return `${runPrefix(sourceDbName)}_r${formatStamp(now)}_${pid}_test`;
}

/** @param {string} sourceDbName */
export function sweepRegex(sourceDbName) {
  return new RegExp(`^${escapeRe(runPrefix(sourceDbName))}_r(\\d{8})t(\\d{6})_\\d+_test$`);
}

/**
 * Epoch ms embedded in a run name, or null when the name does not match the exact pattern.
 * @param {string} name
 * @param {string} sourceDbName
 */
export function runNameTime(name, sourceDbName) {
  const m = sweepRegex(sourceDbName).exec(name);
  if (!m) return null;
  const d = m[1], t = m[2];
  const ms = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Safe to drop at all: matches the exact pattern and is neither the source nor the legacy `<source>_test`.
 * @param {string} name
 * @param {string} sourceDbName
 */
export function isRunDbName(name, sourceDbName) {
  if (name === sourceDbName || name === `${sourceDbName}_test`) return false;
  return sweepRegex(sourceDbName).test(name);
}

/**
 * @param {string} name
 * @param {string} sourceDbName
 * @param {number} nowMs
 * @param {number} [maxAgeMs]
 */
export function isOrphan(name, sourceDbName, nowMs, maxAgeMs = MAX_AGE_MS) {
  if (!isRunDbName(name, sourceDbName)) return false;
  const t = runNameTime(name, sourceDbName);
  return t !== null && nowMs - t > maxAgeMs;
}

/**
 * Drop one database this process may drop. Re-checks the name against the exact pattern first.
 * @param {{ query: (sql: string, params?: any[]) => Promise<any> }} admin
 * @param {string} name
 * @param {string} sourceDbName
 * @param {string} ownName the only name this run created
 */
export async function dropRunDb(admin, name, sourceDbName, ownName) {
  if (name !== ownName || !isRunDbName(name, sourceDbName)) {
    throw new Error(`refusing to drop "${name}": not this run's scratch database`);
  }
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

/**
 * Drop orphaned run databases older than the cutoff. Lists from pg_database via the given admin client.
 * @param {{ query: (sql: string, params?: any[]) => Promise<any> }} admin
 * @param {string} sourceDbName
 * @param {number} nowMs
 * @param {(msg: string) => void} log
 * @returns {Promise<string[]>} dropped names
 */
export async function sweepOrphans(admin, sourceDbName, nowMs, log) {
  const res = await admin.query('SELECT datname FROM pg_database');
  const dropped = [];
  for (const row of res.rows) {
    const name = row.datname;
    if (!isOrphan(name, sourceDbName, nowMs)) continue;
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    log(`test-db-sweep: dropped orphan "${name}"`);
    dropped.push(name);
  }
  return dropped;
}

/**
 * @param {string} dsn
 * @param {string} newDbName
 */
export function withDbName(dsn, newDbName) {
  const u = new URL(dsn);
  u.pathname = '/' + newDbName;
  return u.toString();
}

/** @param {string} dsn */
export function dbNameFromDsn(dsn) {
  return decodeURIComponent(new URL(dsn).pathname.replace(/^\//, ''));
}
