// @ts-check
/**
 * Daily scan report (spec R1). Pure data collection + rendering; bin/remind.js and the scan_report tool
 * are the only callers that touch the DB marker or send email.
 *
 * "Since the last report" (spec R1.1) is tracked in the ic_report_state singleton table (sql/008), never
 * a file: last_report_sent_at advances ONLY after a confirmed send (decision 23), mirroring
 * followups.js's stampReminded; the on-demand scan_report tool (R1.4) NEVER writes it (decision 24). Day
 * bucketing for the "NO SCAN" weekday check (decision 26) uses an explicit IANA-zone Intl formatter, never
 * naive UTC ::date math (decision 25); the zone comes from config (run.timezone, default
 * America/Chicago).
 */
import fs from 'node:fs';
import path from 'node:path';
import { formatDate } from './compact.js';
import { formatFollowup, selectDue, unsnoozeDue } from './followups.js';
import { repoRoot, DEFAULT_REPORT_HOME_MIN_PRESCORE } from './config.js';
import { normalizeLocation } from './normalize.js';
import { JobSearchError } from './errors.js';
import { UNCONFIRMED_SUBMIT_KINDS } from './applications.js';
import { collectGmailManualApply } from './gmail-detail.js';
import { collectDisabledSourceStates } from './source-state.js';
import { closedReason } from '../targets/coverage.js';
import { collectMailIntakeReport, mailIntakeLines, mailIntakeHtml, DEFAULT_REVIEW_CAP } from './mail-intake-report.js';
import { collectGoogleCapability, capabilityBannerLine } from './google-capability.js';

// Ready to apply section (spec-ready-to-apply-v1 section 8): lives in its own module, re-exported here.
export { collectReadyToApply, readyView, renderReadyToApplyText, renderReadyToApplyHtml, renderReadyToApplyMarkdown } from './report-ready.js';

/** Directory the markdown report is written to (spec R1.3), relative to the repo root; covered by the existing `/output/` .gitignore entry. */
export const REPORTS_DIR = path.join('output', 'reports');

/**
 * Wrap renderReportHtml()'s fragment in a minimal, self-contained "house CSS" page so the written
 * .html sibling (dashboard PR 1) renders reasonably as a standalone static file -- the dashboard's
 * report browser (PR 3) serves it inside a sandboxed iframe rather than re-rendering it.
 * @param {string} bodyHtml renderReportHtml() output
 * @param {string} dayKey YYYY-MM-DD
 */
export function wrapReportHtml(bodyHtml, dayKey) {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    `<title>Job scan report ${escapeHtml(dayKey)}</title>`,
    '<style>',
    ':root{color-scheme:light dark}',
    'body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;line-height:1.5;color:#1a1a1a;background:#ffffff}',
    'h2,h3{margin-top:1.75rem}',
    'ul{padding-left:1.25rem}',
    'a{color:#0b5fff}',
    '@media (prefers-color-scheme: dark){body{color:#e6e6e6;background:#14171c}a{color:#7aa7ff}}',
    '</style>',
    '</head>',
    '<body>',
    bodyHtml,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * Write the markdown report to output/reports/YYYY-MM-DD-scan-report.md (spec R1.3), overwriting a
 * same-day file on a re-run. When `opts.html` is given (renderReportHtml()'s output for the same data),
 * also writes a `.html` sibling wrapped in wrapReportHtml() -- a day written before this option existed
 * has only the `.md` file, which the dashboard (PR 3) serves as plain text.
 * @param {string} markdown
 * @param {string} dayKey YYYY-MM-DD
 * @param {{ root?: string, html?: string }} [opts]
 * @returns {string} the .md file path written
 */
export function writeReportFile(markdown, dayKey, opts = {}) {
  const root = opts.root ?? repoRoot();
  const dir = path.join(root, REPORTS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${dayKey}-scan-report.md`);
  fs.writeFileSync(file, markdown.endsWith('\n') ? markdown : markdown + '\n');
  if (opts.html) {
    const htmlFile = path.join(dir, `${dayKey}-scan-report.html`);
    fs.writeFileSync(htmlFile, wrapReportHtml(opts.html, dayKey));
  }
  return file;
}

/**
 * Home locations (spec R1.2c "Houston / Texas") for a search profile, as location_norm values.
 * Extracted from bin/remind.js and the scan_report tool (dashboard PR 1) so the dashboard's report
 * routes resolve the identical set without a third copy.
 * @param {import('pg').ClientBase} client
 * @param {string} profileName
 * @returns {Promise<string[]>}
 */
export async function homeLocationNormsFor(client, profileName) {
  const r = await client.query('SELECT locations FROM ic_search_profiles WHERE name = $1', [profileName]);
  const locations = /** @type {string[]} */ (r.rows[0]?.locations ?? []);
  return [...new Set(locations.map((l) => normalizeLocation(l).location_norm).filter((n) => n && n !== 'absent'))];
}

/**
 * Resolve the (now, sinceOverride) window a report should cover, from either a specific run_id or an
 * explicit YYYY-MM-DD date in the report timezone, or neither. Extracted from the scan_report tool
 * (dashboard PR 1) so the dashboard's report-preview route resolves the identical window.
 *
 * sinceOverride is `undefined` when neither `date` nor `run_id` was given: the caller should then omit
 * `sinceOverride` from buildScanReport() entirely (not pass `undefined` as the key), so buildScanReport
 * falls back to the DB marker (ic_report_state) rather than treating "no bound" as an explicit override.
 * @param {import('pg').ClientBase} client
 * @param {{ date?: string|null, run_id?: number|null, timezone: string }} opts
 * @returns {Promise<{ now: Date, sinceOverride: Date|null|undefined }>}
 */
export async function resolveReportWindow(client, opts) {
  const timezone = opts.timezone;
  if (opts.run_id) {
    const runRow = await client.query('SELECT id, started_at, finished_at FROM ic_scan_runs WHERE id = $1', [opts.run_id]);
    if (runRow.rowCount === 0) throw new JobSearchError('NOT_FOUND', `run ${opts.run_id} not found`);
    const row = runRow.rows[0];
    const sinceOverride = new Date(new Date(row.started_at).getTime() - 1000);
    const now = row.finished_at ? new Date(row.finished_at) : new Date();
    return { now, sinceOverride };
  }
  if (opts.date) {
    const startUtcGuess = new Date(`${opts.date}T00:00:00`);
    // Resolve the requested calendar date's midnight in the report timezone precisely: adjust a UTC
    // guess until dayKeyInTz(guess, timezone) matches the requested date (handles DST without a
    // timezone-arithmetic library).
    let start = startUtcGuess;
    for (let i = 0; i < 30 && dayKeyInTz(start, timezone) !== opts.date; i++) {
      start = new Date(start.getTime() + (dayKeyInTz(start, timezone) < opts.date ? 1 : -1) * 3600000);
    }
    const sinceOverride = new Date(start.getTime() - 1000);
    const endOfDay = new Date(start.getTime() + 24 * 3600000);
    const now = endOfDay.getTime() < Date.now() ? endOfDay : new Date();
    return { now, sinceOverride };
  }
  return { now: new Date(), sinceOverride: undefined };
}

export const REPORT_STATUS_PRIORITY = Object.freeze({ failed: 3, partial: 2, locked: 1, running: 1, ok: 0 });

/** Subject/banner label + human sentence for one warning entry, by code -- total for the two codes this
 * report gives their own top banner; any other warning code still falls through to a generic sentence
 * naming the code and remedy, never silently dropped. @param {any} entry */
function describeWarning(entry) {
  if (entry.code === 'CONFIG_LOCK_MISMATCH') {
    // entry.remedy is checkConfigLock()'s own `detail` string (config.js): already a complete, accurate
    // sentence naming either the missing files + copy remedy, or the stale-hash + --write remedy, so it is
    // rendered as-is rather than re-derived from expected/actual/missing here.
    return entry.remedy ?? `config/*.json differs from config.lock.json (expected ${entry.expected ?? 'none'}, actual ${entry.actual ?? 'unknown'}). run node bin/config-lock.js --write`;
  }
  if (entry.code === 'RUBRIC_UNLOCKED') {
    return `config/triage-candidate.md changed since its triage-candidate.lock sidecar was last written. ${entry.remedy ?? 'run node bin/config-lock.js --write in the main checkout'}`.trim();
  }
  if (entry.code === 'CHROME_LAUNCH_FAILED') {
    return `scan Chrome did not become ready after ${entry.attempts ?? '?'} attempt(s): ${entry.lastError ?? 'DevTools protocol never responded'}. ${entry.remedy ?? ''}`.trim();
  }
  if (entry.code === 'CHROME_RELAUNCHED') {
    return `scan Chrome had to be killed and relaunched (${entry.attempts ?? '?'} attempt(s)) before this run could proceed.`;
  }
  // In-run Google re-auth (spec A6/A10): these two carry their own `message` (never a `remedy`), unlike
  // every other warning code above -- fall through to it rather than the bare code below, or the
  // operator-facing text (e.g. "approve it and Gmail resumes next run") would be silently dropped.
  if (entry.code === 'AUTH_REAUTH_PENDING' || entry.code === 'AUTH_REAUTH_FAILED' || entry.code === 'DETAIL_VERIFICATION_NEEDED' || entry.code === 'INDEED_WAITING_FOR_CLICK') {
    return entry.message ?? entry.code;
  }
  return `${entry.code}${entry.remedy ? `. ${entry.remedy}` : ''}`;
}

/** Subject-prefix label for buildReportSubject(), by code. @param {string} code */
function warningBannerLabel(code) {
  return code === 'RUBRIC_UNLOCKED' ? '[RUBRIC UNLOCKED]' : '[LOCK MISMATCH]';
}

/** Per-run error-line text: a warning entry (CONFIG_LOCK_MISMATCH, RUBRIC_UNLOCKED, CHROME_LAUNCH_FAILED,
 * CHROME_RELAUNCHED) never carries its own `message` field (spec: code + structured fields only), so this
 * falls back to describeWarning() for those; a real error keeps using its own `message` as before.
 * @param {any} e */
function errorLineMessage(e) {
  if (e.severity === 'warning') return describeWarning(e);
  return String(e.message ?? '');
}

/** True when this run's errors[] carries a RUN_WALLCLOCK_EXCEEDED entry (scan-hang-timeouts fix, spec
 * item D): the run's own wall-clock cap fired and skipped remaining work, but the run still finished
 * normally (never forced to 'failed') -- so this marker rides alongside the status banner rather than
 * replacing it, since a run can hit the cap and ALSO be 'partial'/'ok' for unrelated reasons.
 * @param {RunSummary} r */
function hasWallclockMarker(r) {
  return r.errors.some((/** @type {any} */ e) => e.code === 'RUN_WALLCLOCK_EXCEEDED');
}

/**
 * First run (in collectRuns()'s ascending finished_at order, i.e. the earliest since the marker) carrying
 * a severity:'warning' error of the given `code`, or null. Never keyed off run.status -- a run carrying
 * only warnings stays 'ok' (scan-never-skip fix), so status can no longer distinguish "this run has
 * something worth a banner" from an ordinary clean run.
 * @param {RunSummary[]} runs
 * @param {string} code
 */
function findFirstWarning(runs, code) {
  for (const r of runs) {
    const hit = r.errors.find((e) => /** @type {any} */ (e).severity === 'warning' && e.code === code);
    if (hit) return { run_id: r.run_id, code, message: describeWarning(hit) };
  }
  return null;
}

/**
 * @param {Date} date
 * @param {string} timezone IANA zone
 * @returns {string} YYYY-MM-DD in that zone
 */
export function dayKeyInTz(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const get = (/** @type {string} */ t) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * @param {Date} date
 * @param {string} timezone
 * @returns {boolean} true Mon-Fri in that zone
 */
export function isWeekdayInTz(date, timezone) {
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(date);
  return !['Sat', 'Sun'].includes(wd);
}

/**
 * @param {Date} date
 * @param {string} timezone
 */
export function timeInTz(date, timezone) {
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

/** @param {import('pg').ClientBase} client */
export async function getReportState(client) {
  const r = await client.query('SELECT last_report_sent_at, last_run_id_included FROM ic_report_state WHERE id = true');
  const row = r.rows[0] ?? { last_report_sent_at: null, last_run_id_included: null };
  return { lastReportSentAt: row.last_report_sent_at ? new Date(row.last_report_sent_at) : null, lastRunIdIncluded: row.last_run_id_included ?? null };
}

/**
 * Advance the report marker. Called ONLY after a confirmed send (decision 23); the scan_report tool
 * never calls this (decision 24).
 * @param {import('pg').ClientBase} client
 * @param {Date} now
 * @param {number|null} lastRunId
 */
export async function stampReportSent(client, now, lastRunId) {
  await client.query('UPDATE ic_report_state SET last_report_sent_at = $1, last_run_id_included = coalesce($2, last_run_id_included) WHERE id = true', [now, lastRunId]);
}

/**
 * HTML-escape (spec R1.5): every listing text field in the email goes through this before rendering.
 * @param {unknown} s
 */
export function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Plain-text "Google auth" line (auth-health hardening, spec Change 3): the daily report carries the
 * classification bin/remind.js already obtained for its own send attempt, so a broken grant is visible
 * in the report even when the email itself could not go out. `state` is null when the caller never
 * attempted a classification (e.g. a scan_report call with no Google integration configured at all).
 * Never includes a token value; broken_refresh_error's code is already capped to 80 chars by
 * classifyRefreshError() in google.js.
 * @param {import('./google.js').GoogleTokenState|null} state
 */
export function googleAuthLineText(state) {
  if (!state) return 'Google auth: not checked';
  switch (state.state) {
    case 'ok':
      return `Google auth: ok${state.expiry ? ` (expires ${state.expiry})` : ''}`;
    case 'broken_missing_file':
      return 'Google auth: broken (no token file)';
    case 'broken_malformed':
      return 'Google auth: broken (token file unreadable or malformed)';
    case 'broken_no_refresh_token':
      return 'Google auth: broken (no refresh token)';
    case 'broken_missing_scopes':
      return `Google auth: broken (missing scopes: ${state.missing.join(', ')})`;
    case 'broken_invalid_grant':
      return 'Google auth: broken (invalid_grant; re-run the workspace-mcp auth flow)';
    case 'broken_refresh_error':
      return `Google auth: broken (refresh error: ${state.code})`;
    default:
      return 'Google auth: unknown';
  }
}

/**
 * Plain-text "Dashboard watchdog" banner line (self-healing watchdog + logging feature): the
 * operator-facing surface for bin/watchdog.js's JSON state file (src/core/watchdog-state.js), rendered
 * the same way googleAuthLineText() above surfaces the Google auth classification -- via a caller-passed
 * value, never re-read from disk by report.js itself (this module stays pure data collection +
 * rendering; bin/remind.js does the file I/O). Returns null when there is nothing worth a line: no
 * watchdog has ever run (state is null -- omitted rather than claimed healthy, since a printed line here
 * would look like an active check that never actually happened), or the last run was healthy with zero
 * restarts left to report since the last acknowledged send. Total classification of `state.status`
 * (default branch makes an unrecognized value visible rather than silently dropped).
 * @param {import('./watchdog-state.js').WatchdogState|null} state
 */
export function dashboardHealthLineText(state) {
  if (!state) return null;
  switch (state.status) {
    case 'down':
      return `Dashboard watchdog: DOWN (${state.consecutive_failures} consecutive failed check${state.consecutive_failures === 1 ? '' : 's'}; ${state.detail ?? 'no detail'}; last checked ${state.ts})`;
    case 'stuck_foreign_process':
      return `Dashboard watchdog: STUCK (port held by an unrecognized process; ${state.detail ?? 'no detail'}; manual intervention required; last checked ${state.ts})`;
    case 'error':
      return `Dashboard watchdog: ERROR (${state.detail ?? 'unexpected failure'}; last checked ${state.ts})`;
    case 'ok':
    case 'restarted':
      if (state.restarts_since_ack > 0) {
        return `Dashboard watchdog: restarted the dashboard ${state.restarts_since_ack} time${state.restarts_since_ack === 1 ? '' : 's'} since yesterday`;
      }
      return null;
    default:
      return `Dashboard watchdog: unrecognized status "${state.status}" in state file; last checked ${state.ts}`;
  }
}

/**
 * Structural (registry: domain + path pattern) urlguard check for report rendering (spec R1.5): does NOT
 * perform the DNS/redirect steps classifyUrl() does for a live outbound request -- a report renders an
 * ALREADY-STORED url_normalized value, it does not fetch it, so re-resolving DNS at report time would add
 * latency and a network dependency for no safety benefit. A URL that fails this check is omitted, never
 * rendered as plain unlinked text (so nothing looks like a dead/broken link either -- see get_job for the
 * real URL if this ever happens).
 * @param {string|null|undefined} urlStr
 * @param {import('./urlguard.js').Registry} registry
 */
export function urlPassesRegistry(urlStr, registry) {
  if (typeof urlStr !== 'string' || !urlStr) return false;
  /** @type {URL} */
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:') {
    if (u.protocol !== 'http:' || !registry.httpAllowedHosts.has(host)) return false;
  }
  const pathAndQuery = u.pathname + u.search;
  for (const entry of registry.entries) {
    if (!entry.domains.some((d) => host === d || host.endsWith('.' + d))) continue;
    if (entry.pathPatterns.some((p) => p.test(pathAndQuery))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Data collection
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} RunSummary
 * @property {number} run_id
 * @property {string} profile
 * @property {string} status
 * @property {string} started_at ISO
 * @property {string|null} finished_at ISO
 * @property {number|null} duration_seconds
 * @property {Record<string, number>} stats
 * @property {Array<{ source: string|null, code: string, message: string }>} errors
 * @property {Record<string, number>} pages_by_source
 */

/**
 * Run summaries since the marker (spec R1.2a). A run counts as "since last report" by finished_at
 * (a still-running row is not yet reportable).
 * @param {import('pg').ClientBase} client
 * @param {Date|null} since
 */
export async function collectRuns(client, since) {
  const r = since
    ? await client.query(`SELECT id, profile, status, started_at, finished_at, stats, errors, pages_by_source, dry_run FROM ic_scan_runs WHERE finished_at IS NOT NULL AND finished_at > $1 ORDER BY finished_at ASC`, [since])
    : await client.query(`SELECT id, profile, status, started_at, finished_at, stats, errors, pages_by_source, dry_run FROM ic_scan_runs WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1`);
  return r.rows.map((row) => ({
    run_id: Number(row.id),
    profile: row.profile,
    status: row.status,
    started_at: new Date(row.started_at).toISOString(),
    finished_at: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    duration_seconds: row.finished_at ? Math.round((new Date(row.finished_at).getTime() - new Date(row.started_at).getTime()) / 1000) : null,
    stats: row.stats ?? {},
    errors: Array.isArray(row.errors) ? row.errors : [],
    pages_by_source: row.pages_by_source ?? {},
    dry_run: Boolean(row.dry_run),
  }));
}

/**
 * "Look at these" (spec R1.2b): top N by prescore among rows first_seen since the marker, excluding
 * noise-classified rows (R2.4: noise is never hidden from query_jobs/the DB, only this section narrows).
 * Also returns "also seen via <source>" siblings (decision 2): a Lensa/aggregator row sharing
 * company_norm+title_norm with an included ok row is folded under it, not listed separately.
 * @param {import('pg').ClientBase} client
 * @param {Date} since
 * @param {number} limit
 */
export async function collectLookAtThese(client, since, limit) {
  // Strict allow-list, never NULL: an unclassified row (noise_class IS NULL -- should be rare once
  // bin/migrate.js's backfill has run, but a row inserted by a code path outside normal scan/adoption
  // could still land here) is NOT-ok by default (independent-review fix), same as any other non-ok
  // class; it surfaces in collectSuspectAndUnclassified() instead, never silently in "Look at these".
  const top = await client.query(
    `SELECT id, title, company, location, remote_mode, salary_min, salary_max, prescore, source, url_normalized, url, company_norm, title_norm, location_norm
     FROM ic_job_listings
     WHERE first_seen > $1 AND coalesce(record_kind,'listing') = 'listing' AND duplicate_of IS NULL
       AND noise_class IN ('ok','ok_manual')
     ORDER BY prescore DESC NULLS LAST, id DESC LIMIT $2`,
    [since, limit],
  );
  const excludedCount = await client.query(
    `SELECT count(*)::int AS n FROM ic_job_listings
     WHERE first_seen > $1 AND coalesce(record_kind,'listing') = 'listing' AND duplicate_of IS NULL
       AND (noise_class IS NULL OR noise_class NOT IN ('ok','ok_manual'))`,
    [since],
  );
  /** @type {Map<number, string[]>} */
  const siblings = new Map();
  if (top.rows.length) {
    const pairs = top.rows.map((r) => [r.company_norm, r.title_norm]);
    const also = await client.query(
      `SELECT company_norm, title_norm, source FROM ic_job_listings
       WHERE first_seen > $1 AND coalesce(record_kind,'listing') = 'listing' AND duplicate_of IS NULL
         AND (noise_class IS NULL OR noise_class NOT IN ('ok','ok_manual'))
         AND (company_norm, title_norm) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
      [since, pairs.map((p) => p[0]), pairs.map((p) => p[1])],
    );
    for (const row of also.rows) {
      const owner = top.rows.find((t) => t.company_norm === row.company_norm && t.title_norm === row.title_norm);
      if (!owner) continue;
      const list = siblings.get(owner.id) ?? [];
      if (!list.includes(row.source)) list.push(row.source);
      siblings.set(owner.id, list);
    }
  }
  const alsoPosted = await collectAlsoPostedStates(client, top.rows);
  return {
    rows: top.rows.map((r) => ({ ...r, also_seen_via: siblings.get(r.id) ?? [], also_posted_states: alsoPosted.get(r.id) ?? [] })),
    excludedCount: excludedCount.rows[0].n,
  };
}

/**
 * Extracts the lowercase US state abbreviation from a location_norm value produced by normalizeLocation
 * ('remote-<iso>-<st>' or 'state-<st>'); null for every other shape (city-st, country-<iso>, absent,
 * legacy-unknown, unknown:*, or a remote-<iso> value with no state suffix).
 * @param {string|null|undefined} locationNorm
 */
function stateSuffixOf(locationNorm) {
  if (typeof locationNorm !== 'string') return null;
  const m = /^(?:remote-[a-z]{2}-|state-)([a-z]{2})$/.exec(locationNorm);
  return m ? m[1] : null;
}

/**
 * "Also posted" annotation (spec R6.3 verification): when the R6 state/remote backfill has merged one or
 * more same-listing-different-state postings into a row via duplicate_of (e.g. Gartner's "Executive
 * Partner - CIO Advisory" posted separately for Oklahoma and Arkansas), the merged-away rows stop
 * appearing as their own entries -- this recovers the other state(s) so the report shows ONE row
 * annotated with every state it represents, instead of silently dropping the fact that a merge happened.
 * Only rows carrying an extractable state (via stateSuffixOf) contribute; a merge with no parseable state
 * on either side is not annotated (there is nothing state-specific to report).
 * @param {import('pg').ClientBase} client
 * @param {{id: number, location_norm?: string|null}[]} rows
 * @returns {Promise<Map<number, string[]>>}
 */
async function collectAlsoPostedStates(client, rows) {
  /** @type {Map<number, string[]>} */
  const result = new Map();
  const ids = rows.map((r) => r.id);
  if (!ids.length) return result;
  const dup = await client.query(`SELECT id, duplicate_of, location_norm FROM ic_job_listings WHERE duplicate_of = ANY($1::int[])`, [ids]);
  /** @type {Map<number, string[]>} */
  const byRoot = new Map();
  for (const d of dup.rows) {
    const list = byRoot.get(d.duplicate_of) ?? [];
    list.push(d.location_norm);
    byRoot.set(d.duplicate_of, list);
  }
  for (const r of rows) {
    const childLocs = byRoot.get(r.id);
    if (!childLocs || !childLocs.length) continue;
    const states = new Set();
    const ownState = stateSuffixOf(r.location_norm);
    if (ownState) states.add(ownState.toUpperCase());
    for (const loc of childLocs) {
      const st = stateSuffixOf(loc);
      if (st) states.add(st.toUpperCase());
    }
    if (states.size > 1) result.set(r.id, [...states].sort());
  }
  return result;
}

/**
 * Suspect / unclassified (decision 7 + independent-review fix): a short, bounded, visible list of rows
 * that are noise_class='suspect' OR still NULL (unclassified) -- both are "not confirmed ok" and both
 * are surfaced here with their class, rather than silently folded into "Look at these" or left
 * invisible. This is the "separate short list" decision 7 calls for; NULL is included alongside
 * 'suspect' per the independent review, since an unclassified row deserves the same visibility.
 * @param {import('pg').ClientBase} client
 * @param {Date} since
 * @param {number} limit
 */
export async function collectSuspectAndUnclassified(client, since, limit) {
  const r = await client.query(
    `SELECT id, title, company, location, source, noise_class
     FROM ic_job_listings
     WHERE first_seen > $1 AND coalesce(record_kind,'listing') = 'listing' AND duplicate_of IS NULL
       AND (noise_class = 'suspect' OR noise_class IS NULL)
     ORDER BY id DESC LIMIT $2`,
    [since, limit],
  );
  return r.rows.map((row) => ({ ...row, noise_class: row.noise_class ?? 'unclassified' }));
}

/**
 * "Houston / Texas" (spec R1.2c): same first_seen window, filtered to the profile's home locations, with
 * a prescore floor (run.reportHomeMinPrescore, default 40 -- independent review round 2 fix: an
 * unfiltered "any prescore" list surfaced very low-relevance rows, e.g. an RN Clinical Director posting,
 * which the spec's own "any prescore" wording did not anticipate). Excluded count is reported the same
 * way collectLookAtThese() reports its own exclusions, so the operator can see rows were filtered, not
 * silently dropped.
 * @param {import('pg').ClientBase} client
 * @param {Date} since
 * @param {string[]} locationNorms
 * @param {number} minPrescore
 */
export async function collectHomeLocations(client, since, locationNorms, minPrescore) {
  if (!locationNorms.length) return { rows: [], excludedCount: 0 };
  const r = await client.query(
    `SELECT id, title, company, location, remote_mode, salary_min, salary_max, prescore, source, url_normalized, url
     FROM ic_job_listings
     WHERE first_seen > $1 AND coalesce(record_kind,'listing') = 'listing' AND duplicate_of IS NULL
       AND location_norm = ANY($2::text[]) AND coalesce(prescore, 0) >= $3
     ORDER BY prescore DESC NULLS LAST, id DESC LIMIT 25`,
    [since, locationNorms, minPrescore],
  );
  const excluded = await client.query(
    `SELECT count(*)::int AS n FROM ic_job_listings
     WHERE first_seen > $1 AND coalesce(record_kind,'listing') = 'listing' AND duplicate_of IS NULL
       AND location_norm = ANY($2::text[]) AND coalesce(prescore, 0) < $3`,
    [since, locationNorms, minPrescore],
  );
  return { rows: r.rows, excludedCount: excluded.rows[0].n };
}

/**
 * @param {import('pg').ClientBase} client
 * @param {Date|null} [since] when given, also tallies today's bulk-separate activity (review-bulk spec
 *   S3d) by mode, from the 'resolved:separate:bulk:<mode>[:<reason>]' event note bulkResolve() writes
 *   (src/tools/review.js). `split_part(note, ':', 4)` reads the mode segment regardless of whether a
 *   reason-mode note carries a 5th `:<reason>` segment after it. `since` omitted/null reports no bulk
 *   activity (an empty array), matching every other digest section's own "no lower bound" convention.
 */
export async function collectReviewQueueSummary(client, since) {
  const total = await client.query(`SELECT count(*)::int AS n FROM ic_job_review_queue WHERE resolved_at IS NULL`);
  const reasons = await client.query(`SELECT reason, count(*)::int AS n FROM ic_job_review_queue WHERE resolved_at IS NULL GROUP BY reason ORDER BY n DESC LIMIT 5`);
  let bulkToday = [];
  if (since) {
    const bulk = await client.query(
      `SELECT split_part(note, ':', 4) AS mode, count(*)::int AS n FROM ic_job_events
       WHERE at > $1 AND note LIKE 'resolved:separate:bulk:%' GROUP BY split_part(note, ':', 4) ORDER BY n DESC`,
      [since],
    );
    bulkToday = bulk.rows.map((r) => ({ mode: r.mode, count: r.n }));
  }
  return { total: total.rows[0].n, topReasons: reasons.rows.map((r) => ({ reason: r.reason, count: r.n })), bulkToday };
}

/**
 * Latched sources (unblock-auto-apply Item 6): every ic_source_state row with manual_disable=true. A wall
 * breaker that latched (src/browser/wall.js) stays off until someone re-enables it on the dashboard Scans
 * page, so both reports open with one headline per latched source, every run, until then. `since` is the
 * last wall's time (null when none was recorded); `reason` names the wall count, or "manual disable" when
 * the latch did not come from walls.
 * @param {import('pg').ClientBase} client
 * @returns {Promise<Array<{ source: string, since: string|null, reason: string }>>}
 */
export async function collectLatchedSources(client) {
  const all = await collectDisabledSourceStates(client);
  return all.filter((s) => s.manual).map((s) => ({ source: s.source, since: s.since, reason: s.text }));
}

/**
 * Headline lines for latched sources (Item 6). Total over its input: a non-array gives no lines.
 * @param {Array<{ source: string, since: string|null, reason: string }>|null|undefined} latched
 * @returns {string[]}
 */
export function latchedSourceLines(latched) {
  if (!Array.isArray(latched)) return [];
  return latched.map((s) => `SOURCE DISABLED: ${s.source}, ${s.reason}; last failed ${s.since ?? 'at an unknown time'}; re-enable on dashboard Scans`);
}

/** Per-sender counters summed across every run in the report (Gmail intake addendum). */
const GMAIL_COUNTERS = Object.freeze(['emails', 'ok', 'partial', 'parse_empty', 'no_job_markers', 'parse_error', 'no_body', 'fetch_error', 'listings', 'matched', 'markers', 'incomplete']);

/**
 * Sum stats.gmail over the report's runs. Null when no run carries stats.gmail (gmail skipped, or an auth
 * failure stopped it before the end; the auth line covers that case).
 * @param {any[]} runs
 * `truncated` is the OR of every run's stats.gmail.list_truncated: emails read and pages summed, reasons listed
 * (null when no run was truncated).
 * @returns {{ bySender: Record<string, any>, unhandled: Record<string, number>, discovery: string|null, details: any|null, truncated: { emails_read: number, pages: number, reasons: string[] }|null }|null}
 */
export function aggregateGmailStats(runs) {
  /** @type {Record<string, any>} */
  const bySender = {};
  /** @type {Record<string, number>} */
  const unhandled = {};
  let discovery = null;
  let details = null;
  let any = false;
  /** @type {{ emails_read: number, pages: number, reasons: string[] }|null} */
  let truncated = null;
  for (const r of runs ?? []) {
    const g = r && r.stats ? r.stats.gmail : null;
    if (!g || typeof g !== 'object') continue;
    any = true;
    const lt = g.list_truncated;
    if (lt && typeof lt === 'object') {
      const t = truncated ?? (truncated = { emails_read: 0, pages: 0, reasons: [] });
      t.emails_read += Number(lt.emails_read ?? 0) || 0;
      t.pages += Number(lt.pages ?? 0) || 0;
      const reason = String(lt.reason ?? 'unknown');
      if (!t.reasons.includes(reason)) t.reasons.push(reason);
    }
    for (const [addr, s] of Object.entries(g.by_sender ?? {})) {
      const t = bySender[addr] ?? (bySender[addr] = { parser: s.parser ?? null, parser_version: s.parser_version ?? null });
      for (const k of GMAIL_COUNTERS) t[k] = (t[k] ?? 0) + Number(s[k] ?? 0);
    }
    for (const [addr, n] of Object.entries(g.unhandled_senders ?? {})) unhandled[addr] = (unhandled[addr] ?? 0) + Number(n);
    if (g.discovery && g.discovery.outcome) discovery = String(g.discovery.outcome);
    const d = r.stats.gmail_detail;
    if (d && typeof d === 'object') details = d;
  }
  return any ? { bySender, unhandled, discovery, details, truncated } : null;
}

/**
 * Headline lines for a suspected LinkedIn throttle (stats.linkedin written by the linkedin adapter's
 * source_stats event): one line per run whose every non-empty-page-1 query ended on page 2.
 * @param {any[]|null|undefined} runs
 * @returns {string[]}
 */
export function linkedinThrottleLines(runs) {
  const out = [];
  for (const r of Array.isArray(runs) ? runs : []) {
    const l = r && r.stats ? r.stats.linkedin : null;
    if (l && l.suspected_throttle === true) out.push(`LINKEDIN SUSPECTED THROTTLE: ${Number(l.eor_page2)} of ${Number(l.page1_nonempty)} queries ended on page 2`);
  }
  return out;
}

/**
 * Gmail health lines (G4 with B7). Hard: a registered sender with parse_empty or parse_error > 0 in at least
 * `minEmails` emails -> "PARSER BROKEN: ..." (also the subject prefix). Soft info: emails with no job markers
 * (news, resume reports). Ratio warning: listings under half of the job markers.
 * @param {ReturnType<typeof aggregateGmailStats>} g
 * @param {number} [minEmails]
 */
export function gmailHealthLines(g, minEmails = 1) {
  /** @type {{ broken: string[], soft: string[], truncated: string[] }} */
  const out = { broken: [], soft: [], truncated: [] };
  if (!g) return out;
  // Headline: the list read stopped early, so alert emails in the window were never read. Its own list, so the
  // [PARSER BROKEN] prefix (which keys on `broken`) is unaffected.
  if (g.truncated) out.truncated.push(`GMAIL TRUNCATED: read ${g.truncated.emails_read} emails in ${g.truncated.pages} pages; older alert emails in the window were not read`);
  for (const [addr, s] of Object.entries(g.bySender).sort(([a], [b]) => a.localeCompare(b))) {
    if ((s.emails ?? 0) >= minEmails && ((s.parse_empty ?? 0) > 0 || (s.parse_error ?? 0) > 0)) {
      out.broken.push(`PARSER BROKEN: ${addr} ${s.emails} email${s.emails === 1 ? '' : 's'}, ${s.listings} listings (parse_empty ${s.parse_empty}, parse_error ${s.parse_error})`);
    }
    if ((s.no_job_markers ?? 0) > 0) out.soft.push(`gmail info: ${addr} ${s.no_job_markers} email${s.no_job_markers === 1 ? '' : 's'} with no job markers`);
    if ((s.markers ?? 0) > 0 && (s.listings ?? 0) > 0 && s.listings < s.markers * 0.5) {
      out.soft.push(`gmail warning: ${addr} parsed ${s.listings} listing${s.listings === 1 ? '' : 's'} from ${s.markers} job markers (under 50%)`);
    }
  }
  return out;
}

/**
 * The per-report gmail lines (all runs): the totals line, then one sub-line per sender whose outcomes are
 * not all ok/no_job_markers, then the gmail details line when the description phase ran.
 * @param {ReturnType<typeof aggregateGmailStats>} g
 * @returns {string[]}
 */
export function gmailReportLines(g) {
  if (!g) return [];
  const sum = (/** @type {string} */ k) => Object.values(g.bySender).reduce((n, s) => n + Number(s[k] ?? 0), 0);
  const unhandledTotal = Object.values(g.unhandled).reduce((n, v) => n + v, 0);
  const top = Object.entries(g.unhandled).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([a, n]) => `${a}:${n}`);
  const lines = [
    `gmail: ${sum('emails')} emails; listings ${sum('listings')} (matched ${sum('matched')}); ok ${sum('ok')}, partial ${sum('partial')}, parse_empty ${sum('parse_empty')}, no_job_markers ${sum('no_job_markers')}, parse_error ${sum('parse_error')}, no_body ${sum('no_body')}, fetch_error ${sum('fetch_error')}; unhandled senders ${unhandledTotal}${top.length ? ` [${top.join(', ')}]` : ''}; discovery ${g.discovery ?? 'not run'}`,
  ];
  for (const [addr, s] of Object.entries(g.bySender).sort(([a], [b]) => a.localeCompare(b))) {
    const clean = (s.emails ?? 0) === (s.ok ?? 0) + (s.no_job_markers ?? 0);
    if (!clean) lines.push(`  ${addr} (${s.parser ?? '?'} v${s.parser_version ?? '?'}): ${s.emails} emails, ${s.listings} listings, parse_empty ${s.parse_empty}, partial ${s.partial}`);
  }
  if (g.details) lines.push(gmailDetailLine(g.details));
  return lines;
}

/**
 * "gmail details: candidates C; fetched F (linkedin a, indeed b, ats c, generic d); deduped D; empty E;
 * unwrap failed U [reason:n]; denied X; no_link N; unknown T; deferred B [reason:n]; stuck ineligible S"
 * (G3, B2).
 * @param {any} d stats.gmail_detail
 */
export function gmailDetailLine(d) {
  const f = d.fetched_by ?? {};
  const fetched = (f.linkedin ?? 0) + (f.indeed ?? 0) + (f.ats ?? 0) + (f.generic ?? 0);
  const br = (/** @type {Record<string, number>|undefined} */ m) => {
    const e = Object.entries(m ?? {}).filter(([, n]) => n);
    return e.length ? ` [${e.map(([k, n]) => `${k}:${n}`).join(', ')}]` : '';
  };
  const unwrapFailed = Object.values(d.unwrap_failed ?? {}).reduce((n, v) => n + Number(v), 0);
  const deferred = Object.values(d.deferred ?? {}).reduce((n, v) => n + Number(v), 0);
  return `gmail details: candidates ${d.candidates ?? 0}; fetched ${fetched} (linkedin ${f.linkedin ?? 0}, indeed ${f.indeed ?? 0}, ats ${f.ats ?? 0}, generic ${f.generic ?? 0}); deduped ${d.deduped ?? 0}; empty ${d.empty ?? 0}; unwrap failed ${unwrapFailed}${br(d.unwrap_failed)}; denied ${d.denied ?? 0}; no_link ${d.no_link ?? 0}; unknown ${d.unknown ?? 0}; deferred ${deferred}${br(d.deferred)}; stuck ineligible ${d.stuck_ineligible ?? 0}`;
}

/**
 * B2 manual-apply list, replaced by a pointer (Ready to apply list R5): these rows are listed, with their
 * links and resumes, in the Ready to apply section. A blank line and one pointer line; empty when none.
 * @param {Array<{ id: number, title: string|null, company: string|null, fit: number|null, link: string|null, outcome: string }>|undefined} items
 * @returns {string[]}
 */
export function gmailManualApplyLines(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  return ['', `Gmail jobs to apply to by hand: ${items.length}; see Ready to apply`];
}

/**
 * The sentence for one disabled or paused source (see source-state.js). Total over data built without a
 * `text` (older callers, hand-built report data): it still says whether the source is latched or paused.
 * @param {{ text?: string, manual?: boolean, until?: string|null }} s
 */
function disabledSourceText(s) {
  if (typeof s.text === 'string' && s.text) return s.text;
  return s.manual ? 'disabled: reason not recorded' : `paused until ${s.until ?? 'unknown'}: reason not recorded`;
}

/** @param {import('pg').ClientBase} client */
export async function collectDisabledSources(client) {
  const all = await collectDisabledSourceStates(client);
  return all.map((s) => ({ source: s.source, until: s.until, manual: s.manual, text: s.text }));
}

// ---------------------------------------------------------------------------
// buildScanReport: gathers everything, decides subject prefixes, but does NOT send or stamp anything
// ---------------------------------------------------------------------------

/**
 * @typedef {{ messageId: string, subject: string|null, from: string|null, listingId: number|null, title: string|null, company: string|null, note: string|null }} RejectionRow
 * @typedef {{ marked: RejectionRow[], ambiguous: RejectionRow[], noMatch: RejectionRow[], closed: RejectionRow[], unknown: RejectionRow[], race: RejectionRow[] }} Rejections
 */

const REJECTION_BUCKETS = Object.freeze({ marked: 'marked', ambiguous: 'ambiguous', no_match: 'noMatch', closed_report: 'closed', unknown_named: 'unknown', race: 'race' });

/**
 * Rejection mails the confirm job processed since the previous report (the same `since` every other section
 * uses): marked lost, ambiguous, no match, position closed (report only), a race, and unknown mails that name
 * a candidate company. A received-kind no_match is not a rejection and is left out.
 * @param {import('pg').ClientBase} client
 * @param {Date} since
 * @returns {Promise<Rejections>}
 */
export async function collectRejections(client, since) {
  const r = await client.query(
    `SELECT g.message_id, g.outcome, g.subject, g.from_display, g.listing_id, g.note, l.title, l.company
       FROM ic_gmail_processed_messages g LEFT JOIN ic_job_listings l ON l.id = g.listing_id
      WHERE g.processed_at >= $1
        AND ((g.outcome = ANY($2::text[]) AND g.kind IN ('rejected', 'closed')) OR g.outcome = 'unknown_named')
        AND NOT (g.outcome = 'no_match' AND g.kind <> 'rejected')
      ORDER BY g.processed_at ASC LIMIT 200`,
    [since, ['marked', 'ambiguous', 'no_match', 'closed_report', 'race']],
  );
  /** @type {Rejections} */
  const out = { marked: [], ambiguous: [], noMatch: [], closed: [], unknown: [], race: [] };
  for (const row of r.rows) {
    const bucket = /** @type {Record<string, keyof Rejections>} */ (REJECTION_BUCKETS)[row.outcome];
    if (!bucket) continue;
    out[bucket].push({
      messageId: row.message_id, subject: row.subject ?? null, from: row.from_display ?? null,
      listingId: row.listing_id === null ? null : Number(row.listing_id), title: row.title ?? null, company: row.company ?? null, note: row.note ?? null,
    });
  }
  return out;
}

const REJECTION_LABELS = Object.freeze({
  marked: 'marked lost', ambiguous: 'ambiguous, no change', noMatch: 'no matching listing', closed: 'position closed, report only',
  unknown: 'unclassified mail naming an active company', race: 'listing changed first, no change',
});

/** Section title plus one line per mail, or [] when there is nothing to show. @param {Rejections|undefined} rej */
export function rejectionEntries(rej) {
  if (!rej) return [];
  /** @type {Array<{ label: string, rows: string[] }>} */
  const groups = [];
  for (const key of /** @type {Array<keyof Rejections>} */ (['marked', 'ambiguous', 'race', 'noMatch', 'closed', 'unknown'])) {
    const rows = (rej[key] ?? []).map((x) => {
      const who = x.listingId !== null ? `#${x.listingId} ${x.title ?? 'n/a'} at ${x.company ?? 'n/a'}: ` : '';
      return `${who}"${x.subject ?? '(no subject)'}" from ${x.from ?? 'unknown sender'}`;
    });
    if (rows.length) groups.push({ label: `${REJECTION_LABELS[key]} (${rows.length})`, rows });
  }
  return groups;
}

/** @param {Rejections|undefined} rej @param {{ markdown?: boolean }} [o] */
export function rejectionLines(rej, o = {}) {
  const groups = rejectionEntries(rej);
  if (!groups.length) return [];
  const lines = [o.markdown ? '## Rejections' : '== Rejections ==', ''];
  for (const g of groups) {
    lines.push(o.markdown ? `**${g.label}**` : `${g.label}:`);
    for (const row of g.rows) lines.push(o.markdown ? `- ${row}` : `  ${row}`);
  }
  lines.push('');
  return lines;
}

/** @param {Rejections|undefined} rej @param {(s: string) => string} esc */
export function rejectionHtml(rej, esc) {
  const groups = rejectionEntries(rej);
  if (!groups.length) return [];
  const parts = ['<h3>Rejections</h3>'];
  for (const g of groups) parts.push(`<p>${esc(g.label)}:</p><ul>${g.rows.map((row) => `<li>${esc(row)}</li>`).join('')}</ul>`);
  return parts;
}

/**
 * @param {import('pg').ClientBase} client
 * @param {{ now?: Date, timezone?: string, topN?: number, homeLocationNorms?: string[], homeMinPrescore?: number, profile?: string, sinceOverride?: Date|null, mailIntakeCap?: number }} [opts]
 *   sinceOverride bypasses the DB marker read entirely (test seam / on-demand scan_report with an explicit
 *   date, spec R1.4): when provided (including explicitly null, meaning "no lower bound"), it is used as
 *   `since` instead of ic_report_state.last_report_sent_at. homeMinPrescore defaults to 40
 *   (run.reportHomeMinPrescore); see collectHomeLocations().
 */
export async function buildScanReport(client, opts = {}) {
  const now = opts.now ?? new Date();
  const timezone = opts.timezone ?? 'America/Chicago';
  const topN = opts.topN ?? 10;
  const homeMinPrescore = opts.homeMinPrescore ?? DEFAULT_REPORT_HOME_MIN_PRESCORE;
  const homeLocationNorms = opts.homeLocationNorms ?? [];
  const overriding = Object.prototype.hasOwnProperty.call(opts, 'sinceOverride');
  const state = overriding ? { lastReportSentAt: null, lastRunIdIncluded: null } : await getReportState(client);
  const effectiveSince = overriding ? opts.sinceOverride : state.lastReportSentAt;
  // Fall back to 24h ago when there is no lower bound (no prior marker and no explicit override), so the
  // first report ever sent is not empty just because there is no history to bound "since" against.
  const since = effectiveSince ?? new Date(now.getTime() - 24 * 3600000);
  const runs = await collectRuns(client, effectiveSince ? since : null);
  const noScan = runs.length === 0 && isWeekdayInTz(now, timezone);
  // Target finder stage (plan 17.5): a weekday, non-dry scan whose stats.targets.ran is not true, and any run
  // whose stage finished with a skipped, failed or partial-with-backlog source.
  const noTargetsRun = runs.some((r) => targetsExpected(r, timezone) && r.stats?.targets?.ran !== true);
  const targetsAttention = runs.some((r) => r.stats?.targets?.ran === true && r.stats.targets.attention === true);
  // Loud-warning detection (scan-never-skip fix): bin/scan.js NEVER blocks an unattended run on a
  // config-lock mismatch or an unlocked rubric any more -- it proceeds and records a severity:'warning'
  // entry on the run instead, which means the run's own `status` can be 'ok'. This scan therefore looks
  // at every run's errors directly (never keyed off status, and never restricted to a synthetic
  // "refused before the run started" row -- that mechanism no longer exists) for the two warning codes
  // bin/scan.js records before a run even starts. CONFIG_LOCK_MISMATCH takes priority over RUBRIC_UNLOCKED
  // when a run somehow carries both (a config drift is the more consequential of the two); either way the
  // full per-run error list below still prints every warning line regardless of which one wins the banner.
  const lockMismatch = findFirstWarning(runs, 'CONFIG_LOCK_MISMATCH') ?? findFirstWarning(runs, 'RUBRIC_UNLOCKED');
  const lookAtThese = await collectLookAtThese(client, since, topN);
  const suspectUnclassified = await collectSuspectAndUnclassified(client, since, 10);
  const homeLocations = await collectHomeLocations(client, since, homeLocationNorms, homeMinPrescore);
  const reviewQueue = await collectReviewQueueSummary(client, effectiveSince ? since : null);
  const disabledSources = await collectDisabledSources(client);
  const latchedSources = await collectLatchedSources(client);
  // Gmail intake addendum B2: gmail rows that cannot get a description automatically, worth a human look.
  const gmailManualApply = await collectGmailManualApply(client);
  const worstStatus = runs.reduce((worst, r) => (REPORT_STATUS_PRIORITY[r.status] ?? 0) > (REPORT_STATUS_PRIORITY[worst] ?? 0) ? r.status : worst, 'ok');
  // Personal mail intake and per-capability Google health (sql/029). A failure here (a database that has not
  // been migrated yet) never fails the report: the section says it is unavailable.
  /** @type {import('./mail-intake-report.js').MailIntakeReport} */
  let mailIntake;
  try {
    mailIntake = await collectMailIntakeReport(client, runs, { cap: opts.mailIntakeCap ?? DEFAULT_REVIEW_CAP });
  } catch (err) {
    mailIntake = { error: String(err instanceof Error ? err.message : err).slice(0, 120) };
  }
  /** @type {string|null} */
  let googleCapabilityLine = null;
  try {
    googleCapabilityLine = capabilityBannerLine(await collectGoogleCapability(client), now);
  } catch {
    googleCapabilityLine = null;
  }
  // Auto-recorded rejections (sql/034): a database not yet migrated never fails the report.
  /** @type {Rejections} */
  let rejections;
  try {
    rejections = await collectRejections(client, since);
  } catch {
    rejections = { marked: [], ambiguous: [], noMatch: [], closed: [], unknown: [], race: [] };
  }
  return {
    mailIntake,
    rejections,
    googleCapabilityLine,
    now,
    timezone,
    since: since.toISOString(),
    dayKey: dayKeyInTz(now, timezone),
    runs,
    noScan,
    noTargetsRun,
    targetsAttention,
    lockMismatch,
    worstStatus,
    lookAtThese,
    suspectUnclassified,
    homeLocations,
    reviewQueue,
    disabledSources,
    latchedSources,
    gmailManualApply,
    lastRunIdIncluded: runs.length ? runs[runs.length - 1].run_id : state.lastRunIdIncluded,
  };
}

// ---------------------------------------------------------------------------
// Rendering: text, HTML, markdown. Followups are rendered by the caller's own section (remind.js already
// has buildDigest); buildReportSubject/renderReportText/Html/Markdown below cover ONLY the scan-report
// content (R1.2 a-e); the caller concatenates its existing follow-ups section (f) after.
// ---------------------------------------------------------------------------

/**
 * @param {Awaited<ReturnType<typeof buildScanReport>>} data
 * @param {{ followupsDue?: number, readyCount?: number, readyDrift?: boolean }} [extra]
 */
export function buildReportSubject(data, extra = {}) {
  const prefixes = [];
  // Loud and specific beats the generic [SCAN FAILED]/[NO SCAN] prefixes: a config-lock mismatch or an
  // unlocked rubric is a deliberate, actionable state (someone needs to run config-lock.js --write), not
  // an ordinary scan failure -- and, since bin/scan.js never blocks the scan for either any more, the run
  // itself can otherwise look perfectly 'ok'.
  if (data.lockMismatch) prefixes.push(warningBannerLabel(data.lockMismatch.code));
  else if (data.noScan) prefixes.push('[NO SCAN]');
  else if (data.worstStatus !== 'ok') prefixes.push(`[SCAN ${String(data.worstStatus).toUpperCase()}]`);
  // Gmail intake addendum B7: the hard case only (a registered sender parsed empty or threw).
  const subjectGmailHealth = gmailHealthLines(aggregateGmailStats(data.runs), /** @type {any} */ (data).parserBrokenMinEmails ?? 1);
  if (subjectGmailHealth.broken.length) prefixes.push('[PARSER BROKEN]');
  if (subjectGmailHealth.truncated.length) prefixes.push('[GMAIL TRUNCATED]');
  // Target finder (plan 17.5): closed flags only.
  if (/** @type {any} */ (data).noTargetsRun) prefixes.push('[NO TARGETS RUN]');
  else if (/** @type {any} */ (data).targetsAttention) prefixes.push('[TARGETS PARTIAL]');
  const parts = [`Job scan report ${data.dayKey}`];
  const newCount = data.lookAtThese.rows.length;
  parts.push(`${newCount} to look at`);
  if (data.reviewQueue.total) parts.push(`${data.reviewQueue.total} in review`);
  const markedRejections = /** @type {any} */ (data).rejections?.marked?.length ?? 0;
  if (markedRejections) parts.push(`${markedRejections} rejection${markedRejections === 1 ? '' : 's'} recorded`);
  if (extra.followupsDue) parts.push(`${extra.followupsDue} follow-up${extra.followupsDue === 1 ? '' : 's'} due`);
  // Ready to apply list A9: a tripped markup-drift breaker is a headline, not a buried count.
  if (extra.readyDrift) prefixes.push('[MARKUP DRIFT]');
  const subject = [...prefixes, parts.join(', ')].join(' ');
  // Ready to apply list (spec section 8): " | ready N" whenever the section has a count.
  return typeof extra.readyCount === 'number' ? `${subject} | ready ${extra.readyCount}` : subject;
}

/**
 * Short formatted salary string (e.g. "$150k-$200k"), reused verbatim by the auto-triage model prompt
 * (src/core/triage.js's loadListingsForBatch) so the model sees the exact same shape a human reading
 * the daily report would.
 * @param {{ salary_min: number|null, salary_max: number|null }} r
 */
export function salaryText(r) {
  const hasMin = typeof r.salary_min === 'number';
  const hasMax = typeof r.salary_max === 'number';
  if (!hasMin && !hasMax) return 'n/a';
  if (hasMin && hasMax) return `$${Math.round(r.salary_min / 1000)}k-$${Math.round(r.salary_max / 1000)}k`;
  return hasMin ? `$${Math.round(r.salary_min / 1000)}k+` : `to $${Math.round(r.salary_max / 1000)}k`;
}

/**
 * Human-readable text for a rejected auto-triage model batch's reason (mirrors
 * src/core/triage.js's describeTriageFailure(), duplicated here rather than imported to avoid a
 * report.js <-> triage.js circular module dependency for one small pure mapping).
 * @param {string|null|undefined} reason
 */
function triageFailureText(reason) {
  if (typeof reason === 'string' && reason.startsWith('cli_exit_')) return `exited ${reason.slice('cli_exit_'.length)}`;
  if (reason === 'timeout') return 'timed out';
  if (reason === 'malformed_json') return 'returned malformed output';
  if (reason === 'schema_violation') return 'returned invalid results';
  if (reason === 'unknown_id') return 'returned an unrequested id';
  return 'failed';
}

/**
 * Auto-new fit-scoring clause ("K of M auto-new fit-scored", spec section 6 extension): appended to
 * the triage report line only when the model step actually ran (`m.enabled`) and there was at least
 * one auto_new id this run to fit-score (`autoNew > 0`) -- when the model step is disabled, no fit
 * scoring happened for auto_new ids either, and the base line's own "(model scoring disabled...)"
 * clause already says so, so appending a redundant "0 of N" here would not add information. Mentions
 * "already scored" / "unscored" only when nonzero, keeping the common case ("all fit-scored") compact.
 * @param {any} m triage.model
 * @param {number} autoNew triage.deterministic.auto_new
 */
function renderAutoNewFitClause(m, autoNew) {
  if (!m.enabled || !autoNew) return null;
  const scored = m.fit_only_scored ?? 0;
  const already = m.fit_only_already_scored ?? 0;
  const unscored = m.fit_only_unscored ?? 0;
  let clause = `${scored} of ${autoNew} auto-new fit-scored`;
  const extras = [];
  if (already) extras.push(`${already} already scored`);
  if (unscored) extras.push(`${unscored} unscored`);
  if (extras.length) clause += ` (${extras.join(', ')})`;
  return clause;
}

/**
 * Review-band fit-scoring clause (jobs-unscored-visibility PR, Change 1): mirrors
 * renderAutoNewFitClause() exactly, one clause below it in the same line, but reads the SEPARATE
 * `review_fit_*` counters (never `fit_only_*`, which is auto_new's own). Appended only when the model
 * step actually ran (`m.enabled`) and there was at least one `review_band` id this run (`reviewBand >
 * 0`) -- when the model step is disabled, the base line's own "(model scoring disabled...)" clause
 * already says so.
 * @param {any} m triage.model
 * @param {number} reviewBand triage.deterministic.review_band
 */
function renderReviewBandFitClause(m, reviewBand) {
  if (!m.enabled || !reviewBand) return null;
  const scored = m.review_fit_scored ?? 0;
  const already = m.review_fit_already_scored ?? 0;
  const unscored = m.review_fit_unscored ?? 0;
  let clause = `${scored} of ${reviewBand} review-band fit-scored`;
  const extras = [];
  if (already) extras.push(`${already} already scored`);
  if (unscored) extras.push(`${unscored} unscored`);
  if (extras.length) clause += ` (${extras.join(', ')})`;
  return clause;
}

/**
 * Is a target finder stage expected for this run? A weekday (in the report timezone), non-dry scan.
 * @param {{ started_at?: string, dry_run?: boolean }} r
 * @param {string} [timezone]
 * @returns {boolean}
 */
export function targetsExpected(r, timezone = 'America/Chicago') {
  if (!r || r.dry_run) return false;
  try {
    const d = new Date(/** @type {string} */ (r.started_at));
    return !Number.isNaN(d.getTime()) && isWeekdayInTz(d, timezone);
  } catch {
    return false;
  }
}

/**
 * The target finder digest line (plan 17.5) for one run's `stats.targets`. Closed reason codes only; raw
 * error text never reaches the digest. Returns null when no stage was expected and none ran (a weekend, a
 * dry run).
 *
 *   targets: N new, M new needs-review, K not-target this week; form_d complete, 8k partial (run_cap, backlog 4d),
 *   fts complete, alerts skipped (gmail_auth_expired)
 *   targets: [NO TARGETS RUN] (stage_timeout)
 *
 * A source with a backlog over 3 business days is flagged. Sources that are disabled by config are left out,
 * and a complete gap source is not listed.
 * @param {any} t
 * @param {{ expected?: boolean, drafts?: unknown }} [ctx]
 * @returns {string|null}
 */
export function renderTargetsLine(t, ctx = {}) {
  const line = renderTargetsLineBase(t, ctx);
  // The draft stage result rides beside stats.targets (stats.target_drafts), so the targets stats keep their shape.
  const d = /** @type {any} */ (ctx).drafts !== undefined ? /** @type {any} */ (ctx).drafts : (t && typeof t === 'object' ? t.drafts : undefined);
  const drafts = line !== null ? renderDraftsClause(d) : '';
  return drafts ? `${line}; ${drafts}` : line;
}

const DRAFT_SKIP_CODES = Object.freeze([
  'test_guard', 'no_time', 'facts_missing', 'facts_invalid', 'facts_placeholder', 'blocklist_unavailable', 'locked', 'stage_failed', 'stage_timeout',
]);

/**
 * The draft stage clause of the targets line (plan 19.2): counts when it ran, a closed code when it did not.
 * A weekend skip is silent. No draft or evidence text can reach it: numbers and closed codes only.
 * @param {any} d stats.targets.drafts
 * @returns {string}
 */
function renderDraftsClause(d) {
  if (!d || typeof d !== 'object') return '';
  const n = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
  if (d.ran === true) return `drafts: ${n(d.awaiting)} awaiting, ${n(d.parked)} parked`;
  const why = d.skipped ?? d.error;
  if (why === 'weekend' || why === undefined) return '';
  return `drafts skipped (${DRAFT_SKIP_CODES.includes(why) ? why : 'other'})`;
}

/**
 * @param {any} t
 * @param {{ expected?: boolean }} ctx
 * @returns {string|null}
 */
function renderTargetsLineBase(t, ctx) {
  const expected = ctx.expected !== false;
  if (!t || typeof t !== 'object') return expected ? 'targets: [NO TARGETS RUN]' : null;
  if (t.ran !== true) {
    if (t.skipped === 'weekend' && !expected) return null;
    // A stage that wrote its started marker and never wrote a result died mid-run (plan 18.7): closed code crashed.
    const why = t.error ?? t.skipped ?? (t.state === 'started' ? 'crashed' : undefined);
    return expected || why ? `targets: [NO TARGETS RUN]${why ? ` (${closedReason(why)})` : ''}` : null;
  }
  const head = `targets: ${t.new_targets ?? 0} new, ${t.new_needs_review ?? 0} new needs-review, ${t.not_target_week ?? 0} not-target this week`;
  /** @type {string[]} */
  const parts = [];
  // Fixed order (jsonb does not keep key order): the documented sources first, anything else after.
  const order = ['form_d', '8k', 'fts', 'alerts', 'gap'];
  const entries = Object.entries(t.sources ?? {}).sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99));
  for (const [name, s] of entries) {
    const src = /** @type {any} */ (s);
    if (!src || src.status === 'disabled') continue;
    if (name === 'gap' && src.status === 'complete') continue;
    /** @type {string[]} */
    const notes = [];
    if (src.reason && src.status !== 'complete') notes.push(closedReason(src.reason));
    const backlog = Number(src.backlog_days);
    if (Number.isFinite(backlog) && backlog > 0 && src.status !== 'complete') notes.push(`backlog ${backlog}d${backlog > 3 ? ' [OVER 3 DAYS]' : ''}`);
    parts.push(`${name} ${String(src.status)}${notes.length ? ` (${notes.join(', ')})` : ''}`);
  }
  let line = parts.length ? `${head}; ${parts.join(', ')}` : head;
  if (t.status === 'failed') line += `; run failed${t.error ? ` (${closedReason(t.error)})` : ''}`;
  const flags = Array.isArray(t.flags) ? t.flags.filter((/** @type {unknown} */ f) => typeof f === 'string').map(closedFlag) : [];
  if (flags.length) line += `; flags: ${[...new Set(flags)].join(', ')}`;
  return line;
}

/** @param {string} f closed flag names only @returns {string} */
function closedFlag(f) {
  return ['config_reset', 'suspicious_empty_released', 'day_overflow'].includes(f) ? f : 'other';
}

/**
 * One auto-triage report line (slice 3 spec section 6) for a single run's `stats.triage`. Returns null
 * when `triage` is absent (a run from before this feature shipped, or an old row) so the caller omits
 * the line entirely rather than printing a placeholder.
 * @param {any} triage
 */
export function renderTriageLine(triage) {
  if (!triage) return null;
  if (triage.error) return `triage: failed (${triage.error})`;
  if (!triage.configured) return 'triage: not configured (no config/triage.json; deterministic and model triage are off)';
  if (triage.coverage && typeof triage.coverage === 'object') return renderCoverageTriageLine(triage);
  const d = triage.deterministic ?? {};
  const m = triage.model ?? {};
  const autoSkipped = (d.skip_noise ?? 0) + (d.skip_low ?? 0);
  const autoNew = d.auto_new ?? 0;
  const reviewBand = d.review_band ?? 0;
  const base = `triage: ${autoSkipped} auto-skipped, ${autoNew} auto-new`;
  const fitClause = renderAutoNewFitClause(m, autoNew);
  const reviewFitClause = renderReviewBandFitClause(m, reviewBand);
  const clauses = [fitClause, reviewFitClause].filter(Boolean);
  const suffix = clauses.length ? `, ${clauses.join(', ')}` : '';
  if (!m.enabled) {
    const reasonText = m.reason === 'candidate_summary_missing' ? ': candidate summary missing' : '';
    return `${base}, ${d.model_band ?? 0} sent to model (model scoring disabled${reasonText})`;
  }
  const sentToModel = (m.scored ?? 0) + (m.unscored ?? 0);
  if (m.batches_failed > 0) {
    return `${base}, ${sentToModel} sent to model, ${m.scored ?? 0} of ${sentToModel} scored, claude -p ${triageFailureText(m.last_failure_reason)}${suffix}`;
  }
  if (m.batches_zero_scored > 0) {
    return `${base}, ${sentToModel} sent to model, ${m.scored ?? 0} scored, ${m.batches_zero_scored} of ${m.batches_sent} batches scored nothing (check the prompt)${suffix}`;
  }
  return `${base}, ${sentToModel} sent to model, ${m.scored ?? 0} scored${suffix}`;
}

/**
 * Coverage triage line (unblock-auto-apply Item 4), for a run whose stats.triage carries `coverage` (every
 * run since that change; older runs keep renderTriageLine's original wording):
 * "triage: sent M (band a, low b, auto_new c, review d, backlog e); scored S; unscored U; capped C;
 * skip_low K; noise J", with ", rescore r" and ", reskip s" (earlier automatic skip_low rows re-sent)
 * inside the parentheses only when nonzero, then the model step's
 * failure or disabled reason when there is one. skip_low and noise include the backlog sweep's own marks.
 * @param {any} triage
 */
function renderCoverageTriageLine(triage) {
  const cov = triage.coverage;
  const d = triage.deterministic ?? {};
  const b = triage.backlog ?? {};
  const m = triage.model ?? {};
  const k = cov.by_kind ?? {};
  const kinds = [`band ${k.band ?? 0}`, `low ${k.low ?? 0}`, `auto_new ${k.auto_new ?? 0}`, `review ${k.review ?? 0}`, `backlog ${k.backlog ?? 0}`];
  if (k.rescore) kinds.push(`rescore ${k.rescore}`);
  if (k.reskip) kinds.push(`reskip ${k.reskip}`);
  const parts = [
    `sent ${cov.sent ?? 0} (${kinds.join(', ')})`, `scored ${cov.scored ?? 0}`, `unscored ${cov.failed ?? 0}`, `capped ${cov.capped ?? 0}`,
    `skip_low ${(d.skip_low ?? 0) + (b.skip_low ?? 0)}`, `noise ${(d.skip_noise ?? 0) + (b.skip_noise ?? 0)}`,
  ];
  let line = `triage: ${parts.join('; ')}`;
  if (!m.enabled) line += m.reason === 'candidate_summary_missing' ? ' (model scoring disabled: candidate summary missing)' : ' (model scoring disabled)';
  else if (m.batches_failed > 0) line += `; claude -p ${triageFailureText(m.last_failure_reason)}`;
  return line;
}

/**
 * One line per source (spec R4 item 3): `details: <src> fetched a / empty b / error c / skipped d`,
 * skipped being the sum of skipped_budget + skipped_gate + skipped_cancelled (not_queued is deliberately
 * excluded: it is not a detail-fetch attempt of any kind, so it would only dilute this line). Returns an
 * empty array (renders nothing) when a run's stats predate this fix (no details_by_source at all), so an
 * old run's report is unchanged rather than showing a block of zeros.
 *
 * fix/detail-fit-sweep spec S3: every line also carries a `fit sweep queued N / fetched M` suffix,
 * ALWAYS -- even 0/0 -- for every source present in details_by_source at all (scan-run.js's
 * ensureDetailsBucket seeds fit_sweep_queued/fit_sweep_fetched at 0 the moment a source's bucket is first
 * created, whether by the ordinary detail-queue path or the fit-sweep path itself, so both fields are
 * always real numbers here, never undefined, for any run produced after this fix). A run whose stats
 * predate this fix entirely has no details_by_source at all and still renders nothing (the early return
 * above); a run produced by this fix's own scan-run.js but before some OTHER future change might in
 * principle lack these two fields on an old bucket -- the `?? 0` below covers that gracefully by showing
 * "fit sweep queued 0 / fetched 0" rather than "undefined".
 * @param {Record<string, any>|undefined} stats
 * @returns {string[]}
 */
function detailsBySourceLines(stats) {
  const bySource = stats && stats.details_by_source;
  if (!bySource || typeof bySource !== 'object') return [];
  return Object.entries(bySource).map(([src, d]) => {
    const skipped = (d.skipped_budget ?? 0) + (d.skipped_gate ?? 0) + (d.skipped_cancelled ?? 0);
    // timeout (scan-hang-timeouts fix, spec item D) is a sub-count of `error` above, not an additional
    // total -- shown only when non-zero so an old run's report line, and every run with none, is unchanged.
    const timeoutSuffix = d.timeout ? ` / timeout ${d.timeout}` : '';
    const fitSweepSuffix = ` / fit sweep queued ${d.fit_sweep_queued ?? 0} / fetched ${d.fit_sweep_fetched ?? 0}`;
    return `details: ${src} fetched ${d.fetched ?? 0} / empty ${d.empty ?? 0} / error ${d.error ?? 0} / skipped ${skipped}${timeoutSuffix}${fitSweepSuffix}`;
  });
}

/**
 * Detail-block fix (S6): one line for detail pages that came back as a verification or challenge page this
 * run, "Blocked detail pages: N (source: reason, ...)". Null when none (and for runs that predate this field).
 * @param {Record<string, any>|undefined} stats
 * @returns {string|null}
 */
export function blockedDetailLine(stats) {
  const by = stats && stats.detail_blocked_by_source;
  if (!by || typeof by !== 'object') return null;
  let total = 0;
  /** @type {string[]} */
  const parts = [];
  for (const [src, reasons] of Object.entries(by)) {
    for (const [reason, n] of Object.entries(/** @type {Record<string, number>} */ (reasons))) {
      total += Number(n) || 0;
      parts.push(`${src}: ${reason}`);
    }
  }
  if (total === 0) return null;
  return `Blocked detail pages: ${total} (${parts.join(', ')})`;
}

/**
 * Plain-text rendering (spec R1.2, no em-dashes, US English).
 * @param {Awaited<ReturnType<typeof buildScanReport>>} data
 * @param {import('./urlguard.js').Registry} [registry] when given, a listing's url is printed if it passes urlguard (R1.5)
 * @param {import('./google.js').GoogleTokenState|null} [googleAuthState] auth-health hardening (spec Change 3): the caller's own classification, rendered as-is
 * @param {import('./watchdog-state.js').WatchdogState|null} [dashboardHealthState] self-healing watchdog feature: the caller's own read of the watchdog state file, rendered as-is via dashboardHealthLineText()
 */
export function renderReportText(data, registry, googleAuthState, dashboardHealthState) {
  const lines = [];
  // The Google capability line is the FIRST line when a capability is broken; the recruiter mail section follows.
  const capLine = /** @type {any} */ (data).googleCapabilityLine;
  if (capLine) lines.push(capLine, '');
  lines.push(...mailIntakeLines(/** @type {any} */ (data).mailIntake));
  // Item 6: a latched source opens the report, every run, until re-enabled.
  const latched = latchedSourceLines(/** @type {any} */ (data).latchedSources);
  if (latched.length) lines.push(...latched, '');
  lines.push(`Job scan report for ${data.dayKey} (times ${data.timezone})`);
  lines.push('');
  if (data.lockMismatch) {
    const label = data.lockMismatch.code === 'RUBRIC_UNLOCKED' ? 'RUBRIC UNLOCKED' : 'LOCK MISMATCH';
    lines.push(`${label}: ${data.lockMismatch.message}`);
    lines.push('');
  } else if (data.noScan) {
    lines.push('NO SCAN: no scan run has completed since the last report, on a day one was expected.');
    lines.push('');
  }
  const gmailAgg = aggregateGmailStats(data.runs);
  const gmailHealth = gmailHealthLines(gmailAgg, /** @type {any} */ (data).parserBrokenMinEmails ?? 1);
  if (gmailHealth.broken.length) lines.push(...gmailHealth.broken, '');
  if (gmailHealth.truncated.length) lines.push(...gmailHealth.truncated, '');
  const liThrottle = linkedinThrottleLines(data.runs);
  if (liThrottle.length) lines.push(...liThrottle, '');
  if (googleAuthState !== undefined) {
    lines.push(googleAuthLineText(googleAuthState));
    lines.push('');
  }
  const dashboardLine =dashboardHealthLineText(dashboardHealthState ?? null);
  if (dashboardLine) {
    lines.push(dashboardLine);
    lines.push('');
  }
  lines.push(...rejectionLines(/** @type {any} */ (data).rejections));
  lines.push('== Runs since last report ==');
  if (data.runs.length === 0) lines.push('(none)');
  for (const r of data.runs) {
    const s = r.stats;
    const banner = (r.status !== 'ok' ? `[${String(r.status).toUpperCase()}] ` : '') + (hasWallclockMarker(r) ? '[WALLCLOCK] ' : '');
    lines.push(`${banner}run #${r.run_id} | profile ${r.profile} | status ${r.status} | started ${r.started_at} | duration ${r.duration_seconds ?? '?'}s`);
    lines.push(`  fetched ${s.fetched ?? 0} | new ${s.new ?? 0} | updated ${s.updated ?? 0} | repost ${s.repost ?? 0} | ambiguous ${s.ambiguous ?? 0} | detail_skipped_budget ${s.detail_skipped_budget ?? 0}`);
    if (Object.keys(r.pages_by_source).length) lines.push(`  pages by source: ${Object.entries(r.pages_by_source).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    for (const dline of detailsBySourceLines(s)) lines.push(`  ${dline}`);
    const blockedLine = blockedDetailLine(s);
    if (blockedLine) lines.push(`  ${blockedLine}`);
    const triageLine = renderTriageLine(s.triage);
    if (triageLine) lines.push(`  ${triageLine}`);
    const targetsLine = renderTargetsLine(s.targets, { expected: targetsExpected(r, data.timezone), drafts: s.target_drafts });
    if (targetsLine) lines.push(`  ${targetsLine}`);
    for (const e of r.errors.slice(0, 5)) lines.push(`  error: ${e.source ?? 'run'} ${e.code}: ${errorLineMessage(e).slice(0, 200)}`);
  }
  if (gmailAgg) {
    lines.push('');
    lines.push('== Gmail intake ==');
    lines.push(...gmailReportLines(gmailAgg), ...gmailHealth.soft);
  }
  for (const l of gmailManualApplyLines(/** @type {any} */ (data).gmailManualApply)) lines.push(l);
  lines.push('');
  lines.push(`== Look at these (top ${data.lookAtThese.rows.length}) ==`);
  if (data.lookAtThese.excludedCount) lines.push(`(${data.lookAtThese.excludedCount} noise-classified row(s) excluded from this list; they are still in the database)`);
  if (data.lookAtThese.rows.length === 0) lines.push('(none)');
  for (const r of data.lookAtThese.rows) {
    const url = urlPassesRegistry(r.url_normalized ?? r.url, registry ?? { entries: [], httpAllowedHosts: new Set() }) ? (r.url_normalized ?? r.url) : null;
    const also = r.also_seen_via.length ? ` (also seen via ${r.also_seen_via.join(', ')})` : '';
    const alsoPosted = r.also_posted_states && r.also_posted_states.length ? ` (also posted: ${r.also_posted_states.join(', ')})` : '';
    lines.push(`#${r.id} | ${r.title} | ${r.company} | ${r.location ?? 'n/a'} | ${salaryText(r)} | ps ${r.prescore ?? 0} | ${r.source}${also}${alsoPosted}${url ? ` | ${url}` : ''}`);
  }
  lines.push('');
  lines.push(`== Suspect / unclassified (${data.suspectUnclassified.length}) ==`);
  if (data.suspectUnclassified.length === 0) lines.push('(none)');
  for (const r of data.suspectUnclassified) lines.push(`#${r.id} | ${r.title} | ${r.company} | ${r.location ?? 'n/a'} | ${r.source} | ${r.noise_class}`);
  lines.push('');
  lines.push('== Houston / Texas ==');
  if (data.homeLocations.excludedCount) lines.push(`(${data.homeLocations.excludedCount} row(s) below the prescore floor excluded from this list; they are still in the database)`);
  if (data.homeLocations.rows.length === 0) lines.push('(none)');
  for (const r of data.homeLocations.rows) {
    const url = urlPassesRegistry(r.url_normalized ?? r.url, registry ?? { entries: [], httpAllowedHosts: new Set() }) ? (r.url_normalized ?? r.url) : null;
    lines.push(`#${r.id} | ${r.title} | ${r.company} | ${r.location ?? 'n/a'} | ${salaryText(r)} | ps ${r.prescore ?? 0} | ${r.source}${url ? ` | ${url}` : ''}`);
  }
  lines.push('');
  lines.push(`== Review queue: ${data.reviewQueue.total} open ==`);
  for (const t of data.reviewQueue.topReasons) lines.push(`  ${t.reason}: ${t.count}`);
  for (const b of data.reviewQueue.bulkToday ?? []) lines.push(`Review queue: ${b.count} returned to untriaged by bulk ${b.mode}`);
  lines.push('');
  lines.push('== Disabled sources ==');
  if (data.disabledSources.length === 0) lines.push('(none)');
  for (const s of data.disabledSources) lines.push(`  ${s.source}: ${disabledSourceText(s)}`);
  return lines.join('\n');
}

/**
 * HTML rendering (spec R1.2, every listing text field escaped per R1.5).
 * @param {Awaited<ReturnType<typeof buildScanReport>>} data
 * @param {import('./urlguard.js').Registry} [registry]
 * @param {import('./google.js').GoogleTokenState|null} [googleAuthState] auth-health hardening (spec Change 3): rendered through the same escapeHtml as every other field
 * @param {import('./watchdog-state.js').WatchdogState|null} [dashboardHealthState] self-healing watchdog feature
 */
export function renderReportHtml(data, registry, googleAuthState, dashboardHealthState) {
  const esc = escapeHtml;
  const reg = registry ?? { entries: [], httpAllowedHosts: new Set() };
  const linkOrText = (/** @type {any} */ r) => {
    const url = urlPassesRegistry(r.url_normalized ?? r.url, reg) ? (r.url_normalized ?? r.url) : null;
    return url ? `<a href="${esc(url)}">${esc(r.title)}</a>` : esc(r.title);
  };
  const rowLi = (/** @type {any} */ r, /** @type {boolean} */ withAlso) => {
    const also = withAlso && r.also_seen_via && r.also_seen_via.length ? ` (also seen via ${esc(r.also_seen_via.join(', '))})` : '';
    const alsoPosted = withAlso && r.also_posted_states && r.also_posted_states.length ? ` (also posted: ${esc(r.also_posted_states.join(', '))})` : '';
    return `<li>#${r.id} ${linkOrText(r)} at ${esc(r.company)}, ${esc(r.location ?? 'n/a')}, ${esc(salaryText(r))}, ps ${r.prescore ?? 0}, ${esc(r.source)}${also}${alsoPosted}</li>`;
  };
  const parts = [];
  if (/** @type {any} */ (data).googleCapabilityLine) parts.push(`<p><strong>${esc(/** @type {any} */ (data).googleCapabilityLine)}</strong></p>`);
  parts.push(...mailIntakeHtml(/** @type {any} */ (data).mailIntake, esc));
  for (const line of latchedSourceLines(/** @type {any} */ (data).latchedSources)) parts.push(`<p><strong>${esc(line)}</strong></p>`);
  parts.push(`<h2>Job scan report for ${esc(data.dayKey)} (times ${esc(data.timezone)})</h2>`);
  if (data.lockMismatch) {
    const label = data.lockMismatch.code === 'RUBRIC_UNLOCKED' ? 'RUBRIC UNLOCKED' : 'LOCK MISMATCH';
    parts.push(`<p><strong>${esc(label)}</strong>: ${esc(data.lockMismatch.message)}</p>`);
  } else if (data.noScan) parts.push('<p><strong>NO SCAN</strong>: no scan run has completed since the last report, on a day one was expected.</p>');
  const gmailAgg = aggregateGmailStats(data.runs);
  const gmailHealth = gmailHealthLines(gmailAgg, /** @type {any} */ (data).parserBrokenMinEmails ?? 1);
  for (const l of [...gmailHealth.broken, ...gmailHealth.truncated]) parts.push(`<p><strong>${esc(l)}</strong></p>`);
  for (const l of linkedinThrottleLines(data.runs)) parts.push(`<p><strong>${esc(l)}</strong></p>`);
  if (googleAuthState !== undefined) parts.push(`<p>${esc(googleAuthLineText(googleAuthState))}</p>`);
  const dashboardLineHtml = dashboardHealthLineText(dashboardHealthState ?? null);
  if (dashboardLineHtml) parts.push(`<p>${esc(dashboardLineHtml)}</p>`);
  parts.push(...rejectionHtml(/** @type {any} */ (data).rejections, esc));
  parts.push('<h3>Runs since last report</h3>');
  if (data.runs.length === 0) parts.push('<p>(none)</p>');
  else {
    parts.push('<ul>');
    for (const r of data.runs) {
      const s = r.stats;
      const banner = (r.status !== 'ok' ? `<strong>[${esc(String(r.status).toUpperCase())}]</strong> ` : '') + (hasWallclockMarker(r) ? '<strong>[WALLCLOCK]</strong> ' : '');
      const errs = r.errors.slice(0, 5).map((e) => `<br>error: ${esc(e.source ?? 'run')} ${esc(e.code)}: ${esc(errorLineMessage(e).slice(0, 200))}`).join('');
      const triageLine = renderTriageLine(s.triage);
      const targetsLine = renderTargetsLine(s.targets, { expected: targetsExpected(r, data.timezone), drafts: s.target_drafts });
      const triageHtml = (triageLine ? `<br>${esc(triageLine)}` : '') + (targetsLine ? `<br>${esc(targetsLine)}` : '');
      const blockedHtmlLine = blockedDetailLine(s);
      const detailsHtml = detailsBySourceLines(s).map((dline) => `<br>${esc(dline)}`).join('') + (blockedHtmlLine ? `<br>${esc(blockedHtmlLine)}` : '');
      parts.push(`<li>${banner}run #${r.run_id}, profile ${esc(r.profile)}, status ${esc(r.status)}, started ${esc(r.started_at)}, duration ${r.duration_seconds ?? '?'}s<br>fetched ${s.fetched ?? 0}, new ${s.new ?? 0}, updated ${s.updated ?? 0}, repost ${s.repost ?? 0}, ambiguous ${s.ambiguous ?? 0}, detail_skipped_budget ${s.detail_skipped_budget ?? 0}${detailsHtml}${triageHtml}${errs}</li>`);
    }
    parts.push('</ul>');
  }
  if (gmailAgg) {
    parts.push('<h3>Gmail intake</h3>');
    parts.push(`<ul>${[...gmailReportLines(gmailAgg), ...gmailHealth.soft].map((l) => `<li>${esc(l.trim())}</li>`).join('')}</ul>`);
  }
  const manual = gmailManualApplyLines(/** @type {any} */ (data).gmailManualApply);
  if (manual.length) parts.push(`<p>${esc(manual[1])}</p>`);
  parts.push(`<h3>Look at these (top ${data.lookAtThese.rows.length})</h3>`);
  if (data.lookAtThese.excludedCount) parts.push(`<p>(${data.lookAtThese.excludedCount} noise-classified row(s) excluded from this list; they are still in the database)</p>`);
  parts.push(data.lookAtThese.rows.length ? `<ul>${data.lookAtThese.rows.map((r) => rowLi(r, true)).join('')}</ul>` : '<p>(none)</p>');
  parts.push(`<h3>Suspect / unclassified (${data.suspectUnclassified.length})</h3>`);
  parts.push(data.suspectUnclassified.length ? `<ul>${data.suspectUnclassified.map((r) => `<li>#${r.id} ${esc(r.title)} at ${esc(r.company)}, ${esc(r.location ?? 'n/a')}, ${esc(r.source)}, ${esc(r.noise_class)}</li>`).join('')}</ul>` : '<p>(none)</p>');
  parts.push('<h3>Houston / Texas</h3>');
  if (data.homeLocations.excludedCount) parts.push(`<p>(${data.homeLocations.excludedCount} row(s) below the prescore floor excluded from this list; they are still in the database)</p>`);
  parts.push(data.homeLocations.rows.length ? `<ul>${data.homeLocations.rows.map((r) => rowLi(r, false)).join('')}</ul>` : '<p>(none)</p>');
  parts.push(`<h3>Review queue: ${data.reviewQueue.total} open</h3>`);
  parts.push(data.reviewQueue.topReasons.length ? `<ul>${data.reviewQueue.topReasons.map((t) => `<li>${esc(t.reason)}: ${t.count}</li>`).join('')}</ul>` : '<p>(none)</p>');
  for (const b of data.reviewQueue.bulkToday ?? []) parts.push(`<p>Review queue: ${b.count} returned to untriaged by bulk ${esc(b.mode)}</p>`);
  parts.push('<h3>Disabled sources</h3>');
  parts.push(data.disabledSources.length ? `<ul>${data.disabledSources.map((s) => `<li>${esc(s.source)}: ${esc(disabledSourceText(s))}</li>`).join('')}</ul>` : '<p>(none)</p>');
  return parts.join('\n');
}

/**
 * Markdown rendering for output/reports/YYYY-MM-DD-scan-report.md (spec R1.3): the same content as the
 * text rendering, in markdown headings, so it reads well both as a file and pasted into a session.
 * @param {Awaited<ReturnType<typeof buildScanReport>>} data
 * @param {import('./urlguard.js').Registry} [registry]
 * @param {import('./google.js').GoogleTokenState|null} [googleAuthState] auth-health hardening (spec Change 3)
 * @param {import('./watchdog-state.js').WatchdogState|null} [dashboardHealthState] self-healing watchdog feature
 */
export function renderReportMarkdown(data, registry, googleAuthState, dashboardHealthState) {
  const reg = registry ?? { entries: [], httpAllowedHosts: new Set() };
  const lines = [];
  if (/** @type {any} */ (data).googleCapabilityLine) lines.push(`**${/** @type {any} */ (data).googleCapabilityLine}**`, '');
  lines.push(...mailIntakeLines(/** @type {any} */ (data).mailIntake, { markdown: true }));
  const latched = latchedSourceLines(/** @type {any} */ (data).latchedSources);
  if (latched.length) lines.push(...latched.map((l) => `**${l}**`), '');
  lines.push(`# Job scan report for ${data.dayKey}`);
  lines.push('');
  lines.push(`Times shown in ${data.timezone}.`);
  lines.push('');
  if (data.lockMismatch) {
    const label = data.lockMismatch.code === 'RUBRIC_UNLOCKED' ? 'RUBRIC UNLOCKED' : 'LOCK MISMATCH';
    lines.push(`**${label}**: ${data.lockMismatch.message}`);
    lines.push('');
  } else if (data.noScan) {
    lines.push('**NO SCAN**: no scan run has completed since the last report, on a day one was expected.');
    lines.push('');
  }
  const gmailAgg = aggregateGmailStats(data.runs);
  const gmailHealth = gmailHealthLines(gmailAgg, /** @type {any} */ (data).parserBrokenMinEmails ?? 1);
  if (gmailHealth.broken.length) lines.push(...gmailHealth.broken.map((l) => `**${l}**`), '');
  if (gmailHealth.truncated.length) lines.push(...gmailHealth.truncated.map((l) => `**${l}**`), '');
  const liThrottleMd = linkedinThrottleLines(data.runs);
  if (liThrottleMd.length) lines.push(...liThrottleMd.map((l) => `**${l}**`), '');
  if (googleAuthState !== undefined) {
    lines.push(googleAuthLineText(googleAuthState));
    lines.push('');
  }
  const dashboardLineMd = dashboardHealthLineText(dashboardHealthState ?? null);
  if (dashboardLineMd) {
    lines.push(dashboardLineMd);
    lines.push('');
  }
  lines.push(...rejectionLines(/** @type {any} */ (data).rejections, { markdown: true }));
  lines.push('## Runs since last report');
  lines.push('');
  if (data.runs.length === 0) lines.push('(none)');
  for (const r of data.runs) {
    const s = r.stats;
    const banner = (r.status !== 'ok' ? `**[${String(r.status).toUpperCase()}]** ` : '') + (hasWallclockMarker(r) ? '**[WALLCLOCK]** ' : '');
    lines.push(`- ${banner}run #${r.run_id}, profile ${r.profile}, status ${r.status}, started ${r.started_at}, duration ${r.duration_seconds ?? '?'}s`);
    lines.push(`  fetched ${s.fetched ?? 0}, new ${s.new ?? 0}, updated ${s.updated ?? 0}, repost ${s.repost ?? 0}, ambiguous ${s.ambiguous ?? 0}, detail_skipped_budget ${s.detail_skipped_budget ?? 0}`);
    if (Object.keys(r.pages_by_source).length) lines.push(`  pages by source: ${Object.entries(r.pages_by_source).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    for (const dline of detailsBySourceLines(s)) lines.push(`  ${dline}`);
    const blockedLine2 = blockedDetailLine(s);
    if (blockedLine2) lines.push(`  ${blockedLine2}`);
    const triageLine = renderTriageLine(s.triage);
    if (triageLine) lines.push(`  ${triageLine}`);
    const targetsLine = renderTargetsLine(s.targets, { expected: targetsExpected(r, data.timezone), drafts: s.target_drafts });
    if (targetsLine) lines.push(`  ${targetsLine}`);
    for (const e of r.errors.slice(0, 5)) lines.push(`  error: ${e.source ?? 'run'} ${e.code}: ${errorLineMessage(e).slice(0, 200)}`);
  }
  if (gmailAgg) {
    lines.push('');
    lines.push('## Gmail intake');
    lines.push('');
    for (const l of [...gmailReportLines(gmailAgg), ...gmailHealth.soft]) lines.push(`- ${l.trim()}`);
  }
  const manualMd = gmailManualApplyLines(/** @type {any} */ (data).gmailManualApply);
  if (manualMd.length) lines.push('', manualMd[1]);
  lines.push('');
  lines.push(`## Look at these (top ${data.lookAtThese.rows.length})`);
  lines.push('');
  if (data.lookAtThese.excludedCount) lines.push(`(${data.lookAtThese.excludedCount} noise-classified row(s) excluded from this list; they are still in the database)`);
  if (data.lookAtThese.rows.length === 0) lines.push('(none)');
  for (const r of data.lookAtThese.rows) {
    const url = urlPassesRegistry(r.url_normalized ?? r.url, reg) ? (r.url_normalized ?? r.url) : null;
    const also = r.also_seen_via.length ? ` (also seen via ${r.also_seen_via.join(', ')})` : '';
    const alsoPosted = r.also_posted_states && r.also_posted_states.length ? ` (also posted: ${r.also_posted_states.join(', ')})` : '';
    lines.push(`- #${r.id} ${r.title} at ${r.company}, ${r.location ?? 'n/a'}, ${salaryText(r)}, ps ${r.prescore ?? 0}, ${r.source}${also}${alsoPosted}${url ? ` (${url})` : ''}`);
  }
  lines.push('');
  lines.push(`## Suspect / unclassified (${data.suspectUnclassified.length})`);
  lines.push('');
  if (data.suspectUnclassified.length === 0) lines.push('(none)');
  for (const r of data.suspectUnclassified) lines.push(`- #${r.id} ${r.title} at ${r.company}, ${r.location ?? 'n/a'}, ${r.source}, ${r.noise_class}`);
  lines.push('');
  lines.push('## Houston / Texas');
  lines.push('');
  if (data.homeLocations.excludedCount) lines.push(`(${data.homeLocations.excludedCount} row(s) below the prescore floor excluded from this list; they are still in the database)`);
  if (data.homeLocations.rows.length === 0) lines.push('(none)');
  for (const r of data.homeLocations.rows) {
    const url = urlPassesRegistry(r.url_normalized ?? r.url, reg) ? (r.url_normalized ?? r.url) : null;
    lines.push(`- #${r.id} ${r.title} at ${r.company}, ${r.location ?? 'n/a'}, ${salaryText(r)}, ps ${r.prescore ?? 0}, ${r.source}${url ? ` (${url})` : ''}`);
  }
  lines.push('');
  lines.push(`## Review queue: ${data.reviewQueue.total} open`);
  lines.push('');
  for (const t of data.reviewQueue.topReasons) lines.push(`- ${t.reason}: ${t.count}`);
  for (const b of data.reviewQueue.bulkToday ?? []) lines.push(`- Review queue: ${b.count} returned to untriaged by bulk ${b.mode}`);
  lines.push('');
  lines.push('## Disabled sources');
  lines.push('');
  if (data.disabledSources.length === 0) lines.push('(none)');
  for (const s of data.disabledSources) lines.push(`- ${s.source}: ${disabledSourceText(s)}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Auto-apply section (auto-apply PR B, docs/auto-apply-spec.md). There is no ic_scan_runs-equivalent
// table for an auto-apply run -- bin/auto-apply.js's own `--json` output IS the durable record of one
// run, mirroring how googleAuthLineText()/dashboardHealthLineText() above render a CALLER-SUPPLIED
// classification rather than this module doing its own file I/O (report.js stays pure data collection +
// rendering; whatever caller wires this section into the daily email is responsible for reading that JSON
// file off disk, exactly as bin/remind.js already does for the Google-auth and watchdog lines).
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} AutoApplySummary bin/auto-apply.js's own --json output shape (only the fields this
 *   section reads are declared)
 * @property {boolean} [dry_run]
 * @property {{ results?: Array<{ listingId: number, reason: string }>, cap_used?: number, cap_remaining?: number }} [select]
 * @property {Array<{ listingId: number, applicationId?: number, outcome: string }>} [applied]
 * @property {boolean} [ok]
 * @property {{ file: string, message: string }} [no_apply] apply exclusion gate: a missing/invalid
 *   config/apply-exclusions.json aborted the run before select ever ran (bin/auto-apply.js exits non-zero
 *   on this; the report renders a loud [NO APPLY] line naming the file, mirroring [NO SCAN]/[LOCK MISMATCH]).
 * @property {string} [phase] scan-wait fix (spec amendment A2): 'waiting'|'preparing'|'selecting'|
 *   'applying'|'done', written at process start and rewritten at every phase change so bin/remind.js's
 *   digest can tell a run still in flight from a completed one with genuinely zero results. Absent on
 *   every summary written before this fix -- collectAutoApply treats that the same as 'done'.
 * @property {string} [started_at] ISO instant the run began (set alongside `phase`).
 * @property {Array<{ code: string, severity: 'warning', [k: string]: any }>} [warnings] spec amendment A7:
 *   SCAN_NOT_FINISHED / SCAN_STILL_RUNNING_AT_DEADLINE / SCAN_FAILED / SCAN_STATE_UNKNOWN /
 *   CHROME_LAUNCH_FAILED, rendered in that fixed order regardless of push order.
 * @property {any} [prepare] bin/auto-apply.js's runPrepare() stats for this run, or null when prepare was
 *   skipped (spec amendment A2's still-running-at-deadline path never runs it).
 * @property {string} [outcome] runLifecycle fix: 'ok'|'scan_still_running'|'locked'|'error', set only once
 *   `phase` reaches 'done' -- distinguishes a genuinely completed run (possibly with zero results) from one
 *   that died before finishing (locked/error), which must never render as either in-progress or a quiet
 *   zero-result success.
 * @property {{ message: string, code: string|null }} [error] present only when `outcome` is 'error'.
 */

/**
 * @typedef {Object} AutoApplyReportData
 * @property {boolean} dryRun
 * @property {number} appliedCount
 * @property {number} cappedCount
 * @property {number|null} capUsed
 * @property {number|null} capRemaining
 * @property {Record<string, number>} skippedByReason every non-'eligible', non-'daily_cap' reason -> count
 * @property {Array<{ id: number, title: string, company: string, source: string|null, url: string|null, linkedinDeepLink: string|null }>} unresolved
 * @property {Array<{ code: string, severity: 'warning', [k: string]: any }>} warnings
 * @property {Record<string, number>|null} funnel spec amendment A5's sequential gate counts, or null when
 *   this run's summary carries none (older summaries, or the read-only still-running-at-deadline path
 *   before select ever wrote one -- never thrown, never fabricated).
 * @property {number|null} dailyCap
 * @property {{ attempted?: number, resolved?: number, unresolved?: number, skipped?: number, skippedByReason?: Record<string, number>, stoppedBy?: string|null, remaining?: number }|null} prepare
 *   the prepare-phase stats bin/auto-apply.js's runPrepare() returned, or null when prepare was skipped
 *   this run (the still-running-at-deadline path, dry-run before any prepare ran, or an older summary).
 * @property {Array<{ applicationId: number, listingId: number, title: string|null, company: string|null, ats: string|null, state: string, submittedAt: string|null, reviewVerdict?: string|null }>} [submittedDb]
 *   unattended submit spec item 7: submissions read from the DATABASE (submitted_at in the last 24h),
 *   whatever path produced them, not only this run's summary (D6).
 * @property {Array<{ applicationId: number, listingId: number, title: string|null, company: string|null, ats: string|null, reason: string }>} [submitUnconfirmed]
 *   unattended submit spec item 7: every unconfirmed submit, in its own section.
 * @property {number} submittedReviewFail submit-on-resume spec section 1: of `appliedCount`, how many
 *   carried an advisory review_verdict of 'FAIL' -- submitted anyway, never blocked.
 * @property {number} submittedNoVerdict submit-on-resume spec section 1: of `appliedCount`, how many
 *   carried no review verdict at all (a review-runner throw, timeout, or unparseable result).
 * @property {Array<{ applicationId: number, listingId: number, title: string|null, company: string|null, reason: string }>} needsHuman
 *   submit-on-resume spec section 3: every application currently parked at needs_human (a CURRENT
 *   database snapshot, not scoped to this run), so a resume failure or any other park reason is never
 *   invisible to the operator.
 * @property {Array<{ applicationId: number, listingId: number, title: string|null, company: string|null, error: string|null }>} failed
 *   single-path-chrome fix: every application currently in state 'failed' (a CURRENT database snapshot,
 *   not scoped to this run -- same semantics as `needsHuman` above), so a failed submission is never
 *   invisible to the operator and always carries the `--application <id>` re-drive it needs. `error` is
 *   truncated to 120 characters.
 */

/** Fixed rendering order for auto-apply warnings (spec amendment A7) -- any code not in this list still
 * renders, appended after every known code, never silently dropped. */
export const AUTO_APPLY_WARNING_ORDER = Object.freeze([
  'SCAN_NOT_FINISHED', 'SCAN_STILL_RUNNING_AT_DEADLINE', 'SCAN_FAILED', 'SCAN_STATE_UNKNOWN', 'CHROME_LAUNCH_FAILED',
]);

/**
 * @param {Array<{ code: string, [k: string]: any }>} warnings
 * @returns {Array<{ code: string, [k: string]: any }>}
 */
function orderedWarnings(warnings) {
  const list = Array.isArray(warnings) ? warnings.filter(Boolean) : [];
  const known = AUTO_APPLY_WARNING_ORDER.flatMap((code) => list.filter((w) => w.code === code));
  const unknown = list.filter((w) => !AUTO_APPLY_WARNING_ORDER.includes(w.code));
  return [...known, ...unknown];
}

/** Funnel gate names in rendered order (matches src/core/auto-apply-select.js's own FUNNEL_STAGES). */
const FUNNEL_LINE_STAGES = Object.freeze([
  'exclusions', 'fit', 'duplicate_of', 'not_us', 'salary_below_floor', 'active_application', 'no_description',
  'easy_apply_only', 'apply_target_unresolved', 'ats_not_allowed', 'confidence_not_exact', 'hourly_pay', 'eligible',
]);

/**
 * "funnel: considered N > exclusions N > fit N > ... > eligible N, applied N of cap M" (spec amendment A7).
 * Returns null when `data.funnel` is absent (an older summary, or the still-running-at-deadline path
 * before a funnel was ever computed).
 * @param {AutoApplyReportData} data
 * @returns {string|null}
 */
function funnelLine(data) {
  if (!data.funnel || typeof data.funnel !== 'object') return null;
  if (/** @type {any} */ (data.funnel).version === 2) return funnelLineV2(/** @type {any} */ (data.funnel), data);
  const parts = [`considered ${data.funnel.considered ?? 0}`];
  for (const stage of FUNNEL_LINE_STAGES) parts.push(`${stage} ${data.funnel[stage] ?? 0}`);
  const cap = data.dailyCap ?? '?';
  return `funnel: ${parts.join(' > ')}, applied ${data.appliedCount} of cap ${cap}`;
}

/** Reasons each multi-reason gate breaks down into on the v2 funnel line (mirrors auto-apply-select.js GATES). */
const FUNNEL_GATE_REASONS = Object.freeze({
  fit: Object.freeze(['not_scored', 'below_fit', 'human_fit_override', 'fit_unverified']),
  easy_apply_only: Object.freeze(['easy_apply_only', 'easy_apply_assisted']),
});

/**
 * Version 2 funnel line (unblock-auto-apply Item 4): "funnel: considered N; eliminated <gate> n, fit n
 * (not_scored a, below_fit b), ...; eligible E; applied A of cap C". Only nonzero eliminations are listed,
 * in gate order, then any eliminated key the gate list does not know (never dropped). "eliminated none"
 * when nothing was eliminated.
 * @param {{ considered?: number, eliminated?: Record<string, number>, reasons?: Record<string, number>, eligible?: number }} f
 * @param {AutoApplyReportData} data
 */
function funnelLineV2(f, data) {
  const eliminated = f.eliminated ?? {};
  const reasons = f.reasons ?? {};
  const order = [...FUNNEL_LINE_STAGES.filter((s) => s !== 'eligible'), ...Object.keys(eliminated).filter((k) => !FUNNEL_LINE_STAGES.includes(k))];
  const items = [];
  for (const gate of order) {
    const n = eliminated[gate] ?? 0;
    if (!n) continue;
    const sub = /** @type {Record<string, readonly string[]>} */ (FUNNEL_GATE_REASONS)[gate];
    const breakdown = sub ? sub.filter((r) => reasons[r]).map((r) => `${r} ${reasons[r]}`) : [];
    items.push(breakdown.length > 1 ? `${gate} ${n} (${breakdown.join(', ')})` : `${gate} ${n}`);
  }
  const cap = data.dailyCap ?? '?';
  return `funnel: considered ${f.considered ?? 0}; eliminated ${items.length ? items.join(', ') : 'none'}; eligible ${f.eligible ?? 0}; applied ${data.appliedCount} of cap ${cap}`;
}

/** @param {Record<string, number>|undefined|null} m */
function bracketCounts(m) {
  const entries = Object.entries(m ?? {}).filter(([, n]) => n);
  return entries.length ? ` [${entries.map(([k, n]) => `${k}:${n}`).join(', ')}]` : '';
}

/**
 * Approved-driver line (unblock-auto-apply Item 1): "approved: N; drove K (ok a, parked b, deferred c
 * [reason:n]); parked P [reason:n]; reroute R; easy_apply_path E", plus every other outcome by name. Null
 * when the run recorded no driver phase (older summaries); a driver failure is a visible line.
 * @param {AutoApplyReportData} data
 */
function approvedDriverText(data) {
  const ad = /** @type {any} */ (data).approvedDriver;
  if (!ad || typeof ad !== 'object') return null;
  if (ad.error) return `approved: driver failed (${ad.error})`;
  const c = ad.counts ?? {};
  let line = `approved: ${c.approved ?? 0}; drove ${c.drove ?? 0} (ok ${c.drove_ok ?? 0}, parked ${c.drove_parked ?? 0}, deferred ${c.drove_deferred ?? 0}${bracketCounts(c.deferred_reasons)})`
    + `; parked ${c.parked ?? 0}${bracketCounts(c.parked_reasons)}; reroute ${c.reroute ?? 0}; easy_apply_path ${c.easy_apply_path ?? 0}`;
  if (c.other) line += `; other ${c.other}${bracketCounts(c.other_outcomes)}`;
  if (ad.dry_run) line += ' (dry run: classified only)';
  return line;
}

/**
 * Reroute line (unblock-auto-apply Item 2): "reroute: N; rerouted K [ats:n]; parked P [reason:n]; deferred
 * D [reason:n]", plus every other outcome by name. Null when the run recorded no reroute.
 * @param {AutoApplyReportData} data
 */
function rerouteText(data) {
  const r = /** @type {any} */ (data).reroute;
  if (!r || typeof r !== 'object') return null;
  if (r.error) return `reroute: failed (${r.error})`;
  let line = `reroute: ${r.attempted ?? 0}; rerouted ${r.rerouted ?? 0}${bracketCounts(r.by_ats)}; parked ${r.parked ?? 0}${bracketCounts(r.parked_reasons)}; deferred ${r.deferred ?? 0}${bracketCounts(r.deferred_reasons)}`;
  if (r.other) line += `; other ${r.other}${bracketCounts(r.other_outcomes)}`;
  return line;
}

/**
 * Shape one auto-apply run's JSON summary into report data, looking up title/company/source for the
 * listings that ended up 'apply_target_unresolved' or 'easy_apply_only' (the summary itself only carries
 * bare listing ids) so the report reads like every other section's listing rows. When `summary` is
 * missing (the feature never ran today, or its state file could not be read), this returns
 * `{ hasRun: false }` rather than `null`: the section is ALWAYS rendered (see renderAutoApplyText/Html/
 * Markdown below), never silently omitted -- a missing run is itself something the operator should see,
 * not something that quietly disappears from the email.
 * @param {import('pg').ClientBase} client
 * @param {AutoApplySummary|null|undefined} summary
 * @returns {Promise<{ hasRun: false, noApply?: { file: string, message: string } } | { hasRun: true, inProgress: true, phase: string, startedAt: string|null } | ({ hasRun: true } & AutoApplyReportData)>}
 */
export async function collectAutoApply(client, summary) {
  if (!summary || typeof summary !== 'object') return { hasRun: false };
  if (summary.ok === false && summary.no_apply) {
    return { hasRun: false, noApply: { file: summary.no_apply.file, message: summary.no_apply.message } };
  }
  // Scan-wait fix (spec amendment A2): a summary written mid-run (phase set and not yet 'done') is a
  // DIFFERENT thing from a completed run that genuinely selected/applied zero -- render that distinction
  // rather than silently reading partial fields as if the run had finished. A summary with no `phase` at
  // all (every summary written before this fix) is never treated as in-progress.
  if (typeof summary.phase === 'string' && summary.phase !== 'done') {
    return { hasRun: true, inProgress: true, phase: summary.phase, startedAt: typeof summary.started_at === 'string' ? summary.started_at : null };
  }
  // runLifecycle fix (bin/auto-apply.js): a run that reached phase 'done' via a LOCKED exit or an uncaught
  // error carries an explicit `outcome` of 'locked'/'error' rather than 'ok' -- render that as a loud
  // warning line, never as a completed run that happened to select/apply zero (the same distinction the
  // in-progress branch above draws for a mid-run summary).
  if (summary.outcome === 'locked') {
    return { hasRun: true, outcome: 'locked' };
  }
  if (summary.outcome === 'error') {
    return { hasRun: true, outcome: 'error', error: summary.error && typeof summary.error === 'object' ? summary.error : null };
  }
  const results = Array.isArray(summary.select?.results) ? /** @type {Array<{ listingId: number, reason: string }>} */ (summary.select.results) : [];
  const applied = Array.isArray(summary.applied) ? summary.applied : [];
  const appliedCount = applied.filter((a) => a && a.outcome === 'applied').length;
  // Advisory review (submit-on-resume spec section 1): every 'applied' outcome is a submission that
  // actually went out regardless of what review found -- these two counts break appliedCount down by
  // what the (advisory-only) review verdict was, so the operator can see how many of today's submissions
  // went out DESPITE a FAIL or with no verdict at all (review-runner threw, timed out, or produced
  // something unparseable), never silently folded into the same "applied" number as a clean PASS.
  const submittedReviewFail = applied.filter((a) => a && a.outcome === 'applied' && a.review_verdict === 'FAIL').length;
  const submittedNoVerdict = applied.filter((a) => a && a.outcome === 'applied' && (a.review_verdict === null || a.review_verdict === undefined)).length;

  /** @type {Record<string, number>} */
  const skippedByReason = {};
  for (const r of results) {
    if (!r || r.reason === 'eligible') continue;
    skippedByReason[r.reason] = (skippedByReason[r.reason] ?? 0) + 1;
  }
  const cappedCount = skippedByReason.daily_cap ?? 0;

  const unresolvedIds = [...new Set(
    results.filter((r) => r && (r.reason === 'apply_target_unresolved' || r.reason === 'easy_apply_only')).map((r) => Number(r.listingId)),
  )];
  /** @type {any[]} */
  let unresolvedRows = [];
  if (unresolvedIds.length) {
    const r = await client.query(`SELECT id, title, company, source, url, url_normalized FROM ic_job_listings WHERE id = ANY($1::int[])`, [unresolvedIds]);
    unresolvedRows = r.rows;
  }
  const needsHuman = await collectNeedsHumanApplications(client);
  const failed = await collectFailedApplications(client);
  const submissions = await collectSubmissions(client);
  return {
    hasRun: true,
    dryRun: Boolean(summary.dry_run),
    appliedCount,
    submittedDb: submissions.submitted,
    submitUnconfirmed: submissions.unconfirmed,
    submittedReviewFail,
    submittedNoVerdict,
    cappedCount,
    capUsed: typeof summary.select?.cap_used === 'number' ? summary.select.cap_used : null,
    capRemaining: typeof summary.select?.cap_remaining === 'number' ? summary.select.cap_remaining : null,
    skippedByReason,
    warnings: orderedWarnings(/** @type {any} */ (summary).warnings ?? []),
    funnel: /** @type {any} */ (summary).select?.funnel && typeof /** @type {any} */ (summary).select.funnel === 'object' ? /** @type {any} */ (summary).select.funnel : null,
    dailyCap: typeof /** @type {any} */ (summary).select?.dailyCap === 'number' ? /** @type {any} */ (summary).select.dailyCap : null,
    prepare: summary.prepare && typeof summary.prepare === 'object' ? /** @type {any} */ (summary.prepare) : null,
    // Unblock-auto-apply Items 1-2: the approved-driver and reroute phase summaries, passed through as-is.
    approvedDriver: /** @type {any} */ (summary).approved_driver && typeof /** @type {any} */ (summary).approved_driver === 'object' ? /** @type {any} */ (summary).approved_driver : null,
    reroute: /** @type {any} */ (summary).reroute && typeof /** @type {any} */ (summary).reroute === 'object' ? /** @type {any} */ (summary).reroute : null,
    unresolved: unresolvedRows.map((r) => {
      const url = r.url_normalized ?? r.url ?? null;
      const isLinkedin = typeof r.source === 'string' && r.source === 'linkedin';
      return { id: Number(r.id), title: r.title, company: r.company, source: r.source ?? null, url, linkedinDeepLink: isLinkedin ? url : null };
    }),
    needsHuman,
    failed,
  };
}

/** Auto-apply report itemization: caps an error string at 120 characters, tolerant of a missing/non-string
 * value (returns null rather than throwing). @param {unknown} err */
function truncateErrorText(err) {
  if (typeof err !== 'string' || err.length === 0) return null;
  return err.length > 120 ? `${err.slice(0, 120)}...` : err;
}

/**
 * Every application currently in state 'failed' (single-path-chrome fix), itemized alongside
 * collectNeedsHumanApplications above so a failed submission -- itself re-drivable via
 * `node bin/auto-apply.js --application <id>` -- is never invisible to the daily report. A snapshot of
 * CURRENT database state, not scoped to this run, matching collectNeedsHumanApplications's own semantics.
 * Capped at 50 rows; newest-failed first.
 * @param {import('pg').ClientBase} client
 * @returns {Promise<Array<{ applicationId: number, listingId: number, title: string|null, company: string|null, error: string|null }>>}
 */
export async function collectFailedApplications(client) {
  const r = await client.query(`
    SELECT a.id AS application_id, a.listing_id, a.error, l.title, l.company
    FROM ic_job_applications a
    JOIN ic_job_listings l ON l.id = a.listing_id
    WHERE a.state = 'failed'
    ORDER BY a.updated_at DESC
    LIMIT 50
  `);
  return r.rows.map((row) => ({
    applicationId: Number(row.application_id),
    listingId: Number(row.listing_id),
    title: row.title ?? null,
    company: row.company ?? null,
    error: truncateErrorText(row.error),
  }));
}

/**
 * Visible resume failure (spec section 3): every application currently parked at needs_human, itemized
 * so a stuck-in-drafting-turned-needs_human row (resume-runner.js's own fail() park, or a dashboard
 * one-click apply park, or a screening question awaiting /apply-answer) is never invisible to the daily
 * report. A snapshot of CURRENT database state -- not scoped to "since the last report" or to this one
 * auto-apply run -- so a row parked yesterday and still unresolved keeps showing up until a human acts on
 * it, exactly like collectReviewQueueSummary's own always-current-state semantics elsewhere in this file.
 * Capped at 50 rows (an operator-facing digest, not a full export); newest-parked first.
 * @param {import('pg').ClientBase} client
 * @returns {Promise<Array<{ applicationId: number, listingId: number, title: string|null, company: string|null, reason: string }>>}
 */
export async function collectNeedsHumanApplications(client) {
  // Unconfirmed submits have their own section (collectSubmissions below), so they are not listed twice.
  const r = await client.query(`
    SELECT a.id AS application_id, a.listing_id, a.pending_question, l.title, l.company
    FROM ic_job_applications a
    JOIN ic_job_listings l ON l.id = a.listing_id
    WHERE a.state = 'needs_human' AND coalesce(a.pending_question->>'kind', '') <> ALL($1::text[])
    ORDER BY a.updated_at DESC
    LIMIT 50
  `, [UNCONFIRMED_SUBMIT_KINDS]);
  return r.rows.map((row) => ({
    applicationId: Number(row.application_id),
    listingId: Number(row.listing_id),
    title: row.title ?? null,
    company: row.company ?? null,
    reason: row.pending_question && typeof row.pending_question.label === 'string' ? row.pending_question.label : 'Needs your attention.',
  }));
}

/**
 * Submissions read from the DATABASE (unattended submit spec item 7, D6 fix): every application that
 * reached 'submitted' in the last 24 hours (submitted_at, whatever started it: the morning run, the
 * dashboard, a Resume, or the Gmail cross-check of an unconfirmed submit; a row that has since confirmed
 * still counts), and every unconfirmed submit (needs_human parked as submit_unconfirmed or the legacy
 * post_submit_uncertain) in its own list. A CURRENT snapshot, capped at 50 rows each.
 * @param {import('pg').ClientBase} client
 * @returns {Promise<{ submitted: Array<{ applicationId: number, listingId: number, title: string|null, company: string|null, ats: string|null, state: string, submittedAt: string|null }>, unconfirmed: Array<{ applicationId: number, listingId: number, title: string|null, company: string|null, ats: string|null, reason: string }> }>}
 */
export async function collectSubmissions(client) {
  const s = await client.query(`
    SELECT a.id AS application_id, a.listing_id, a.ats_type, a.state, a.submitted_at, a.review_verdict, l.title, l.company
    FROM ic_job_applications a
    JOIN ic_job_listings l ON l.id = a.listing_id
    WHERE a.state IN ('submitted', 'confirmed') AND a.submitted_at >= now() - interval '24 hours'
    ORDER BY a.submitted_at DESC
    LIMIT 50
  `);
  const u = await client.query(`
    SELECT a.id AS application_id, a.listing_id, a.ats_type, a.pending_question, l.title, l.company
    FROM ic_job_applications a
    JOIN ic_job_listings l ON l.id = a.listing_id
    WHERE a.state = 'needs_human' AND a.pending_question->>'kind' = ANY($1::text[])
    ORDER BY a.updated_at DESC
    LIMIT 50
  `, [UNCONFIRMED_SUBMIT_KINDS]);
  return {
    submitted: s.rows.map((row) => ({
      applicationId: Number(row.application_id), listingId: Number(row.listing_id), title: row.title ?? null, company: row.company ?? null,
      ats: row.ats_type ?? null, state: String(row.state), submittedAt: row.submitted_at ? new Date(row.submitted_at).toISOString() : null,
      reviewVerdict: row.review_verdict ?? null,
    })),
    unconfirmed: u.rows.map((row) => ({
      applicationId: Number(row.application_id), listingId: Number(row.listing_id), title: row.title ?? null, company: row.company ?? null,
      ats: row.ats_type ?? null, reason: row.pending_question && typeof row.pending_question.label === 'string' ? row.pending_question.label : 'Submitted, unconfirmed.',
    })),
  };
}

/** Ready to apply list R5: the one-line pointer that replaced the unresolved-target list. @param {any} data */
function unresolvedPointer(data) {
  const n = Array.isArray(data.unresolved) ? data.unresolved.length : 0;
  return `unresolved apply targets: ${n}; see Ready to apply`;
}

/** Rendered skipped-reasons clause shared by all three renderers below (excludes 'daily_cap', already its own `cappedCount`). @param {AutoApplyReportData} data */
function skippedReasonsText(data) {
  const parts = Object.entries(data.skippedByReason).filter(([k]) => k !== 'daily_cap').map(([k, v]) => `${k}=${v}`);
  return parts.length ? parts.join(', ') : '(none)';
}

/** One rendered line per warning, in AUTO_APPLY_WARNING_ORDER order (see orderedWarnings). @param {{ code: string, [k: string]: any }} w */
function warningLineText(w) {
  const extra = [];
  if (w.state) extra.push(`state=${w.state}`);
  if (w.err_message) extra.push(String(w.err_message));
  if (typeof w.attempts === 'number') extra.push(`attempts=${w.attempts}`);
  return `[${w.code}]${extra.length ? ` ${extra.join(' ')}` : ''}`;
}

/** Submit-on-resume spec section 1: "of the N applied, M went out despite a review FAIL / P with no
 * verdict at all" -- null when both counts are zero (every applied submission had a clean PASS, or this
 * is an older summary predating review_verdict/review_reason on `applied[]` entries), so the common case
 * never grows an extra line for nothing. @param {AutoApplyReportData} data */
function submittedAdvisoryText(data) {
  const fail = data.submittedReviewFail ?? 0;
  const noVerdict = data.submittedNoVerdict ?? 0;
  if (!fail && !noVerdict) return null;
  return `submitted despite review: fail ${fail}, no verdict ${noVerdict}`;
}

/** Prepare-phase stats line (spec amendment A7: "probed, resolved, skipped by reason, stopped_by"), or null
 * when prepare never ran this run. @param {AutoApplyReportData} data */
function prepareStatsText(data) {
  if (!data.prepare) return null;
  const p = data.prepare;
  const reasons = Object.entries(p.skippedByReason ?? {}).map(([k, v]) => `${k}=${v}`);
  const parts = [
    `probed ${p.attempted ?? 0}`, `resolved ${p.resolved ?? 0}`, `unresolved ${p.unresolved ?? 0}`,
    `skipped ${p.skipped ?? 0}${reasons.length ? ` (${reasons.join(', ')})` : ''}`,
  ];
  if (p.stoppedBy) parts.push(`stopped_by=${p.stoppedBy} remaining=${p.remaining ?? 0}`);
  // Unblock-auto-apply Item 3: never-probed rows go first; the line says how many got a probe this run.
  if (typeof p.neverProbedSeen === 'number') {
    parts.push(`never_probed attempted ${p.neverProbedAttempted ?? 0} of ${p.neverProbedSeen}`);
    parts.push(`not_us_location ${p.skippedByReason?.not_us_location ?? 0}`);
  }
  return `prepare: ${parts.join(', ')}`;
}

/**
 * Item 6: prefix a rendered auto-apply section with one SOURCE DISABLED headline per latched source (the
 * caller attaches `latchedSources` to the data; see src/core/remind.js). Total: no data or no latched
 * sources leaves the section unchanged.
 * @param {any} data
 * @param {string} rendered
 * @param {'text'|'markdown'|'html'} format
 */
function withLatchedHeadline(data, rendered, format) {
  const lines = latchedSourceLines(data && typeof data === 'object' ? data.latchedSources : null);
  if (!lines.length) return rendered;
  if (format === 'html') return `${lines.map((l) => `<p><strong>${escapeHtml(l)}</strong></p>`).join('\n')}\n${rendered}`;
  if (format === 'markdown') return `${lines.map((l) => `**${l}**`).join('\n')}\n\n${rendered}`;
  return `${lines.join('\n')}\n${rendered}`;
}

// ---------------------------------------------------------------------------
// Run report: every app from every auto-apply run JSON written since the last digest, one row per app,
// exactly one outcome each. One line builder (runReportLines) feeds the text, HTML and markdown renderers.
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} RunReportRow
 * @property {number|null} applicationId
 * @property {number|null} listingId
 * @property {string|null} title
 * @property {string|null} company
 * @property {'submitted'|'parked'|'failed'|'skipped-needs-human'|'other'} outcome
 * @property {string|null} detail the reason, or for 'other' the raw value
 */

/**
 * @typedef {Object} RunReport
 * @property {string} file
 * @property {'apps'|'zero'|'locked'|'error'|'unfinished'|'no_apply'} kind
 * @property {string|null} message
 * @property {RunReportRow[]} rows
 */

/**
 * Map one raw result entry of a run JSON to exactly one outcome. src is the JSON path the entry came from.
 * Unknown values are never dropped: they come back as 'other' carrying the raw value.
 * @param {any} entry
 * @param {'applied'|'approved_driver'|'easy_apply'} src
 * @returns {{ outcome: RunReportRow['outcome'], detail: string|null }}
 */
export function classifyRunEntry(entry, src) {
  const raw = String(entry?.outcome ?? entry?.status ?? 'unknown');
  const reason = typeof entry?.reason === 'string' && entry.reason ? entry.reason : null;
  const ws = typeof entry?.workerStatus === 'string' ? entry.workerStatus : null;
  const PARKED_STATUS = ['needs_human', 'awaiting_submit'];
  if (src === 'applied') {
    if (raw === 'applied') return { outcome: 'submitted', detail: null };
    if (raw === 'apply_failed') return PARKED_STATUS.includes(ws ?? '') ? { outcome: 'parked', detail: reason ?? ws } : { outcome: 'failed', detail: reason ?? ws ?? raw };
    if (['create_failed', 'resume_failed', 'approve_failed', 'retry_failed'].includes(raw)) return { outcome: 'failed', detail: reason ? `${raw}: ${reason}` : raw };
    if (raw === 'refused') return { outcome: 'skipped-needs-human', detail: reason };
    return { outcome: 'other', detail: reason ? `${raw}:${reason}` : raw };
  }
  if (src === 'approved_driver') {
    if (raw === 'drove_ok') return { outcome: 'submitted', detail: null };
    if (raw === 'drove_parked' || raw === 'parked') return { outcome: 'parked', detail: reason };
    if (raw === 'drove_failed') return { outcome: 'failed', detail: reason };
    return { outcome: 'other', detail: reason ? `${raw}:${reason}` : raw };
  }
  if (raw === 'submitted' || raw === 'applied') return { outcome: 'submitted', detail: null };
  if (raw === 'needs_human' || raw === 'parked_unverified' || raw === 'awaiting_submit') return { outcome: 'parked', detail: reason ?? entry?.branch ?? null };
  if (['failed', 'create_failed', 'resume_failed'].includes(raw)) return { outcome: 'failed', detail: reason ? `${raw}: ${reason}` : raw };
  return { outcome: 'other', detail: reason ? `${raw}:${reason}` : raw };
}

/** @param {unknown} s @param {number} [n] */
function clip(s, n = 160) {
  const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
  return t.length > n ? `${t.slice(0, n)}...` : t;
}

/**
 * Shape the run JSONs read since the last digest into rows. App titles, companies and the real park or
 * failure reason come from the database when the entry names an application (the run JSON itself carries
 * only worker statuses); a failed lookup leaves the row with what the JSON had, never drops it.
 * @param {import('pg').ClientBase} client
 * @param {Array<{ file: string, summary: any }>} runs
 * @returns {Promise<RunReport[]>}
 */
export async function collectAutoApplyRuns(client, runs) {
  /** @type {RunReport[]} */
  const out = [];
  for (const { file, summary } of runs) {
    if (summary.outcome === 'locked') { out.push({ file, kind: 'locked', message: null, rows: [] }); continue; }
    if (summary.outcome === 'error') { out.push({ file, kind: 'error', message: clip(summary.error?.message) || 'unknown error', rows: [] }); continue; }
    if (summary.ok === false && summary.no_apply) { out.push({ file, kind: 'no_apply', message: clip(summary.no_apply.message), rows: [] }); continue; }
    if (typeof summary.phase === 'string' && summary.phase !== 'done') { out.push({ file, kind: 'unfinished', message: summary.phase, rows: [] }); continue; }
    /** @type {Array<{ entry: any, src: 'applied'|'approved_driver'|'easy_apply' }>} */
    const entries = [
      ...(Array.isArray(summary.applied) ? summary.applied : []).map((/** @type {any} */ entry) => ({ entry, src: /** @type {const} */ ('applied') })),
      ...(Array.isArray(summary.approved_driver?.results) ? summary.approved_driver.results : []).map((/** @type {any} */ entry) => ({ entry, src: /** @type {const} */ ('approved_driver') })),
      ...(Array.isArray(summary.easy_apply?.results) ? summary.easy_apply.results : []).map((/** @type {any} */ entry) => ({ entry, src: /** @type {const} */ ('easy_apply') })),
    ].filter((e) => e.entry && typeof e.entry === 'object');
    /** @type {Set<number>} */
    const seen = new Set();
    /** @type {RunReportRow[]} */
    const rows = [];
    for (const { entry, src } of entries) {
      const appId = Number.isInteger(Number(entry.applicationId)) && Number(entry.applicationId) > 0 ? Number(entry.applicationId) : null;
      if (appId !== null) { if (seen.has(appId)) continue; seen.add(appId); }
      const c = classifyRunEntry(entry, src);
      rows.push({
        applicationId: appId, listingId: Number.isInteger(Number(entry.listingId)) && Number(entry.listingId) > 0 ? Number(entry.listingId) : null,
        title: null, company: null, outcome: c.outcome, detail: c.detail,
      });
    }
    try {
      const appIds = rows.map((r) => r.applicationId).filter((x) => x !== null);
      const listingIds = rows.filter((r) => r.applicationId === null).map((r) => r.listingId).filter((x) => x !== null);
      const byApp = new Map();
      const byListing = new Map();
      if (appIds.length) {
        const r = await client.query(
          `SELECT a.id, a.state, a.error, a.pending_question, a.listing_id, l.title, l.company
             FROM ic_job_applications a JOIN ic_job_listings l ON l.id = a.listing_id WHERE a.id = ANY($1::int[])`, [appIds]);
        for (const x of r.rows) byApp.set(Number(x.id), x);
      }
      if (listingIds.length) {
        const r = await client.query('SELECT id, title, company FROM ic_job_listings WHERE id = ANY($1::int[])', [listingIds]);
        for (const x of r.rows) byListing.set(Number(x.id), x);
      }
      for (const row of rows) {
        const a = row.applicationId !== null ? byApp.get(row.applicationId) : null;
        const l = a ?? (row.listingId !== null ? byListing.get(row.listingId) : null);
        if (l) { row.title = l.title ?? null; row.company = l.company ?? null; if (row.listingId === null && a) row.listingId = Number(a.listing_id); }
        if (a && row.outcome === 'parked' && a.pending_question && typeof a.pending_question === 'object') {
          const pq = a.pending_question;
          const why = [pq.kind, pq.reason].filter((v) => typeof v === 'string' && v).join(': ');
          if (why) row.detail = clip(why);
        }
        if (a && row.outcome === 'failed' && a.error) row.detail = clip(a.error);
      }
    } catch {
      /* rows keep what the run JSON carried */
    }
    out.push({ file, kind: rows.length ? 'apps' : 'zero', message: null, rows });
  }
  return out;
}

/**
 * The run report as plain lines (one builder for all three renderers). A run with no apps, a locked run
 * and an errored run each get exactly one line.
 * @param {RunReport[]|undefined|null} runs
 * @returns {Array<{ text: string, indent: boolean }>}
 */
export function runReportLines(runs) {
  /** @type {Array<{ text: string, indent: boolean }>} */
  const lines = [];
  for (const run of runs ?? []) {
    const stamp = run.file.replace(/^auto-apply-/, '').replace(/\.json$/, '');
    if (run.kind === 'locked') { lines.push({ text: `run ${stamp}: LOCKED, could not acquire the advisory lock`, indent: false }); continue; }
    if (run.kind === 'error') { lines.push({ text: `run ${stamp}: ERROR, ${run.message}`, indent: false }); continue; }
    if (run.kind === 'no_apply') { lines.push({ text: `run ${stamp}: NO APPLY, ${run.message}`, indent: false }); continue; }
    if (run.kind === 'unfinished') { lines.push({ text: `run ${stamp}: did not finish (phase ${run.message})`, indent: false }); continue; }
    if (run.kind === 'zero') { lines.push({ text: `run ${stamp}: 0 apps`, indent: false }); continue; }
    lines.push({ text: `run ${stamp}: ${run.rows.length} app${run.rows.length === 1 ? '' : 's'}`, indent: false });
    for (const r of run.rows) {
      const outcome = r.outcome === 'other' ? `other (${r.detail ?? 'unknown'})`
        : (r.detail && r.outcome !== 'submitted' ? `${r.outcome} (${r.detail})` : r.outcome);
      lines.push({ text: `app ${r.applicationId ?? 'n/a'} | #${r.listingId ?? 'n/a'} | ${r.title ?? 'n/a'} | ${r.company ?? 'n/a'} | ${outcome}`, indent: true });
    }
  }
  return lines;
}

/** @param {any} data */
function runReportText(data) {
  const lines = runReportLines(data?.runReport);
  return lines.length ? `\nrun report (since the last digest):\n${lines.map((l) => (l.indent ? '  ' : '') + l.text).join('\n')}` : '';
}

/** @param {any} data */
function runReportHtml(data) {
  const lines = runReportLines(data?.runReport);
  if (!lines.length) return '';
  return `\n<p>run report (since the last digest):</p><ul>${lines.map((l) => `<li>${l.indent ? '&nbsp;&nbsp;' : ''}${escapeHtml(l.text)}</li>`).join('')}</ul>`;
}

/** @param {any} data */
function runReportMarkdown(data) {
  const lines = runReportLines(data?.runReport);
  return lines.length ? `\n\nrun report (since the last digest):\n\n${lines.map((l) => (l.indent ? '  - ' : '- ') + l.text).join('\n')}` : '';
}

/**
 * Plain-text auto-apply section, opened by any SOURCE DISABLED headline (Item 6). See
 * renderAutoApplyTextBody for the section itself.
 * @param {any} data
 * @param {import('./urlguard.js').Registry} [registry]
 * @returns {string}
 */
export function renderAutoApplyText(data, registry) {
  return withLatchedHeadline(data, renderAutoApplyTextBody(data, registry) + runReportText(data), 'text');
}

/**
 * HTML auto-apply section, opened by any SOURCE DISABLED headline (Item 6).
 * @param {any} data
 * @param {import('./urlguard.js').Registry} [registry]
 * @returns {string}
 */
export function renderAutoApplyHtml(data, registry) {
  return withLatchedHeadline(data, renderAutoApplyHtmlBody(data, registry) + runReportHtml(data), 'html');
}

/**
 * Markdown auto-apply section, opened by any SOURCE DISABLED headline (Item 6).
 * @param {any} data
 * @param {import('./urlguard.js').Registry} [registry]
 * @returns {string}
 */
export function renderAutoApplyMarkdown(data, registry) {
  return withLatchedHeadline(data, renderAutoApplyMarkdownBody(data, registry) + runReportMarkdown(data), 'markdown');
}

/**
 * Plain-text auto-apply section. ALWAYS renders a section (see collectAutoApply's own doc comment): a
 * `{ hasRun: false }` (or falsy/absent) `data` renders a distinct "no run recorded" line rather than
 * being omitted.
 * @param {({ hasRun: true } & AutoApplyReportData) | { hasRun: false } | null | undefined} data
 * @param {import('./urlguard.js').Registry} [registry]
 * @returns {string}
 */
function renderAutoApplyTextBody(data, registry) {
  if (data && !data.hasRun && data.noApply) {
    return `== Auto-apply ==\n[NO APPLY]: config/apply-exclusions.json is missing or invalid (${data.noApply.file}): ${data.noApply.message}`;
  }
  if (data && data.hasRun && /** @type {any} */ (data).inProgress) {
    const d = /** @type {any} */ (data);
    return `== Auto-apply (in progress) ==\nphase: ${d.phase}${d.startedAt ? ` (started ${d.startedAt})` : ''}`;
  }
  if (data && data.hasRun && /** @type {any} */ (data).outcome === 'locked') {
    return '== Auto-apply ==\n[AUTO-APPLY LOCKED]: could not acquire the advisory lock before the deadline';
  }
  if (data && data.hasRun && /** @type {any} */ (data).outcome === 'error') {
    const msg = /** @type {any} */ (data).error?.message ?? 'unknown error';
    return `== Auto-apply ==\n[AUTO-APPLY ERROR]: ${msg}`;
  }
  if (!data || !data.hasRun) return '== Auto-apply ==\n(no auto-apply run recorded today)';
  const reg = registry ?? { entries: [], httpAllowedHosts: new Set() };
  const lines = [];
  lines.push(`== Auto-apply${data.dryRun ? ' (dry run)' : ''} ==`);
  for (const w of (data.warnings ?? [])) lines.push(warningLineText(w));
  const fLine = funnelLine(data);
  if (fLine) lines.push(fLine);
  const pLine = prepareStatsText(data);
  if (pLine) lines.push(pLine);
  for (const extra of [rerouteText(data), approvedDriverText(data)]) if (extra) lines.push(extra);
  lines.push(`applied ${data.appliedCount} | capped ${data.cappedCount} | cap used ${data.capUsed ?? '?'} | cap remaining ${data.capRemaining ?? '?'}`);
  const advisoryLine = submittedAdvisoryText(data);
  if (advisoryLine) lines.push(advisoryLine);
  const submittedDb = data.submittedDb ?? [];
  lines.push(`submitted in the last 24h, from the database (${submittedDb.length}):`);
  for (const s of submittedDb) lines.push(`  #${s.listingId} | app ${s.applicationId} | ${s.title ?? 'n/a'} | ${s.company ?? 'n/a'} | ${s.ats ?? 'n/a'} | ${s.state} | review ${s.reviewVerdict ?? 'none'}`);
  const unconfirmedRows = data.submitUnconfirmed ?? [];
  lines.push(`submitted, unconfirmed (${unconfirmedRows.length}):`);
  for (const u of unconfirmedRows) lines.push(`  #${u.listingId} | app ${u.applicationId} | ${u.title ?? 'n/a'} | ${u.company ?? 'n/a'} | ${u.ats ?? 'n/a'}`);
  lines.push(`skipped: ${skippedReasonsText(data)}`);
  // Ready to apply list R5: the unresolved rows are listed (with links and resumes) in that section.
  lines.push(unresolvedPointer(data));
  const needsHuman = data.needsHuman ?? [];
  lines.push(`needs human input (${needsHuman.length}):`);
  for (const n of needsHuman) {
    lines.push(`  #${n.listingId} | app ${n.applicationId} | ${n.title ?? 'n/a'} | ${n.company ?? 'n/a'} | ${n.reason}`);
  }
  const failed = data.failed ?? [];
  lines.push(`failed (${failed.length}):`);
  for (const f of failed) {
    lines.push(`  #${f.listingId} | app ${f.applicationId} | ${f.title ?? 'n/a'} | ${f.company ?? 'n/a'} | ${f.error ?? 'n/a'}`);
  }
  return lines.join('\n');
}

/**
 * HTML auto-apply section (every field escaped, spec R1.5's discipline applied identically here). ALWAYS
 * renders a section -- see renderAutoApplyText's own doc comment.
 * @param {({ hasRun: true } & AutoApplyReportData) | { hasRun: false } | null | undefined} data
 * @param {import('./urlguard.js').Registry} [registry]
 * @returns {string}
 */
function renderAutoApplyHtmlBody(data, registry) {
  const esc = escapeHtml;
  if (data && !data.hasRun && data.noApply) {
    return `<h3>Auto-apply</h3><p><strong>[NO APPLY]</strong>: config/apply-exclusions.json is missing or invalid (${esc(data.noApply.file)}): ${esc(data.noApply.message)}</p>`;
  }
  if (data && data.hasRun && /** @type {any} */ (data).inProgress) {
    const d = /** @type {any} */ (data);
    return `<h3>Auto-apply (in progress)</h3><p>phase: ${esc(d.phase)}${d.startedAt ? ` (started ${esc(d.startedAt)})` : ''}</p>`;
  }
  if (data && data.hasRun && /** @type {any} */ (data).outcome === 'locked') {
    return '<h3>Auto-apply</h3><p><strong>[AUTO-APPLY LOCKED]</strong>: could not acquire the advisory lock before the deadline</p>';
  }
  if (data && data.hasRun && /** @type {any} */ (data).outcome === 'error') {
    const msg = /** @type {any} */ (data).error?.message ?? 'unknown error';
    return `<h3>Auto-apply</h3><p><strong>[AUTO-APPLY ERROR]</strong>: ${esc(msg)}</p>`;
  }
  if (!data || !data.hasRun) return '<h3>Auto-apply</h3><p>(no auto-apply run recorded today)</p>';
  const reg = registry ?? { entries: [], httpAllowedHosts: new Set() };
  const parts = [];
  parts.push(`<h3>Auto-apply${data.dryRun ? ' (dry run)' : ''}</h3>`);
  for (const w of (data.warnings ?? [])) parts.push(`<p><strong>${esc(warningLineText(w))}</strong></p>`);
  const fLine = funnelLine(data);
  if (fLine) parts.push(`<p>${esc(fLine)}</p>`);
  const pLine = prepareStatsText(data);
  if (pLine) parts.push(`<p>${esc(pLine)}</p>`);
  for (const extra of [rerouteText(data), approvedDriverText(data)]) if (extra) parts.push(`<p>${esc(extra)}</p>`);
  parts.push(`<p>applied ${data.appliedCount}, capped ${data.cappedCount}, cap used ${data.capUsed ?? '?'}, cap remaining ${data.capRemaining ?? '?'}</p>`);
  const advisoryLine = submittedAdvisoryText(data);
  if (advisoryLine) parts.push(`<p>${esc(advisoryLine)}</p>`);
  const submittedDb = data.submittedDb ?? [];
  if (submittedDb.length) {
    parts.push(`<p>submitted in the last 24h, from the database (${submittedDb.length}):</p><ul>`);
    for (const s of submittedDb) parts.push(`<li>#${s.listingId} (app ${s.applicationId}) ${esc(s.title ?? 'n/a')} at ${esc(s.company ?? 'n/a')}, ${esc(s.ats ?? 'n/a')}, ${esc(s.state)}, review ${esc(s.reviewVerdict ?? 'none')}</li>`);
    parts.push('</ul>');
  } else {
    parts.push('<p>submitted in the last 24h, from the database: (none)</p>');
  }
  const unconfirmedRows = data.submitUnconfirmed ?? [];
  if (unconfirmedRows.length) {
    parts.push(`<p>submitted, unconfirmed (${unconfirmedRows.length}):</p><ul>`);
    for (const u of unconfirmedRows) parts.push(`<li>#${u.listingId} (app ${u.applicationId}) ${esc(u.title ?? 'n/a')} at ${esc(u.company ?? 'n/a')}, ${esc(u.ats ?? 'n/a')}</li>`);
    parts.push('</ul>');
  } else {
    parts.push('<p>submitted, unconfirmed: (none)</p>');
  }
  parts.push(`<p>skipped: ${esc(skippedReasonsText(data))}</p>`);
  parts.push(`<p>${esc(unresolvedPointer(data))}</p>`);
  const needsHuman = data.needsHuman ?? [];
  if (needsHuman.length) {
    parts.push(`<p>needs human input (${needsHuman.length}):</p><ul>`);
    for (const n of needsHuman) {
      parts.push(`<li>#${n.listingId} (app ${n.applicationId}) ${esc(n.title ?? 'n/a')} at ${esc(n.company ?? 'n/a')}: ${esc(n.reason)}</li>`);
    }
    parts.push('</ul>');
  } else {
    parts.push('<p>needs human input: (none)</p>');
  }
  const failed = data.failed ?? [];
  if (failed.length) {
    parts.push(`<p>failed (${failed.length}):</p><ul>`);
    for (const f of failed) {
      parts.push(`<li>#${f.listingId} (app ${f.applicationId}) ${esc(f.title ?? 'n/a')} at ${esc(f.company ?? 'n/a')}: ${esc(f.error ?? 'n/a')}</li>`);
    }
    parts.push('</ul>');
  } else {
    parts.push('<p>failed: (none)</p>');
  }
  return parts.join('\n');
}

/**
 * Markdown auto-apply section. ALWAYS renders a section -- see renderAutoApplyText's own doc comment.
 * @param {({ hasRun: true } & AutoApplyReportData) | { hasRun: false } | null | undefined} data
 * @param {import('./urlguard.js').Registry} [registry]
 * @returns {string}
 */
function renderAutoApplyMarkdownBody(data, registry) {
  if (data && !data.hasRun && data.noApply) {
    return `## Auto-apply\n\n**[NO APPLY]**: config/apply-exclusions.json is missing or invalid (${data.noApply.file}): ${data.noApply.message}`;
  }
  if (data && data.hasRun && /** @type {any} */ (data).inProgress) {
    const d = /** @type {any} */ (data);
    return `## Auto-apply (in progress)\n\nphase: ${d.phase}${d.startedAt ? ` (started ${d.startedAt})` : ''}`;
  }
  if (data && data.hasRun && /** @type {any} */ (data).outcome === 'locked') {
    return '## Auto-apply\n\n**[AUTO-APPLY LOCKED]**: could not acquire the advisory lock before the deadline';
  }
  if (data && data.hasRun && /** @type {any} */ (data).outcome === 'error') {
    const msg = /** @type {any} */ (data).error?.message ?? 'unknown error';
    return `## Auto-apply\n\n**[AUTO-APPLY ERROR]**: ${msg}`;
  }
  if (!data || !data.hasRun) return '## Auto-apply\n\n(no auto-apply run recorded today)';
  const reg = registry ?? { entries: [], httpAllowedHosts: new Set() };
  const lines = [];
  lines.push(`## Auto-apply${data.dryRun ? ' (dry run)' : ''}`);
  lines.push('');
  for (const w of (data.warnings ?? [])) lines.push(`**${warningLineText(w)}**`);
  if ((data.warnings ?? []).length) lines.push('');
  const fLine = funnelLine(data);
  if (fLine) { lines.push(fLine); lines.push(''); }
  const pLine = prepareStatsText(data);
  if (pLine) { lines.push(pLine); lines.push(''); }
  for (const extra of [rerouteText(data), approvedDriverText(data)]) if (extra) { lines.push(extra); lines.push(''); }
  lines.push(`applied ${data.appliedCount}, capped ${data.cappedCount}, cap used ${data.capUsed ?? '?'}, cap remaining ${data.capRemaining ?? '?'}`);
  lines.push('');
  const advisoryLine = submittedAdvisoryText(data);
  if (advisoryLine) { lines.push(advisoryLine); lines.push(''); }
  const submittedDb = data.submittedDb ?? [];
  lines.push(`submitted in the last 24h, from the database (${submittedDb.length}):`);
  if (submittedDb.length === 0) lines.push('(none)');
  for (const s of submittedDb) lines.push(`- #${s.listingId} (app ${s.applicationId}) ${s.title ?? 'n/a'} at ${s.company ?? 'n/a'}, ${s.ats ?? 'n/a'}, ${s.state}, review ${s.reviewVerdict ?? 'none'}`);
  lines.push('');
  const unconfirmedRows = data.submitUnconfirmed ?? [];
  lines.push(`submitted, unconfirmed (${unconfirmedRows.length}):`);
  if (unconfirmedRows.length === 0) lines.push('(none)');
  for (const u of unconfirmedRows) lines.push(`- #${u.listingId} (app ${u.applicationId}) ${u.title ?? 'n/a'} at ${u.company ?? 'n/a'}, ${u.ats ?? 'n/a'}`);
  lines.push('');
  lines.push(`skipped: ${skippedReasonsText(data)}`);
  lines.push('');
  lines.push(unresolvedPointer(data));
  lines.push('');
  const needsHuman = data.needsHuman ?? [];
  lines.push(`needs human input (${needsHuman.length}):`);
  if (needsHuman.length === 0) lines.push('(none)');
  for (const n of needsHuman) {
    lines.push(`- #${n.listingId} (app ${n.applicationId}) ${n.title ?? 'n/a'} at ${n.company ?? 'n/a'}: ${n.reason}`);
  }
  lines.push('');
  const failed = data.failed ?? [];
  lines.push(`failed (${failed.length}):`);
  if (failed.length === 0) lines.push('(none)');
  for (const f of failed) {
    lines.push(`- #${f.listingId} (app ${f.applicationId}) ${f.title ?? 'n/a'} at ${f.company ?? 'n/a'}: ${f.error ?? 'n/a'}`);
  }
  return lines.join('\n');
}

// Re-exported so callers building the combined follow-ups + scan-report email do not need a second
// import for the follow-ups helpers report.js itself does not otherwise depend on.
export { formatFollowup, selectDue, unsnoozeDue, formatDate };
