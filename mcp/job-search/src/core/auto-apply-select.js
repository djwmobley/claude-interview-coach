// @ts-check
/**
 * Auto-apply candidate selection (auto-apply PR B, docs/auto-apply-spec.md). bin/auto-apply.js's "select"
 * phase: given every listing the "prepare" phase already tried to resolve an apply target for, decide
 * which ones are eligible to actually submit through today, and WHY every other one is not -- a total,
 * closed classification (CLOSED_REASONS below), never an allow-list. Every listing this module looks at
 * maps to exactly one reason, `eligible` included, so a listing this code has never seen a shape for still
 * gets a visible, correctable reason rather than silently vanishing from the report.
 *
 * isUsLocation is likewise total over src/core/normalize.js's REAL location_norm vocabulary (see that
 * module and src/core/salary-floor.js's own doc comment for the exact shapes): 'country-us', any
 * 'state-<abbr>' value (normalizeLocation only ever produces that prefix for a recognized US state name),
 * any 'remote-us*' value, and a bare '<slug>-<US state abbreviation>' city form are US; every other value
 * -- including 'country-<other-iso>', 'remote-<other-iso>*', a bare 'remote' with no country signal,
 * 'absent', 'legacy-unknown', and any 'unknown:<sha1>' value -- is non-US. The bare city-form branch is
 * checked LAST and only after every other prefixed shape has already been ruled out, specifically so a
 * value like 'country-de' (Germany) is never mistaken for a US state just because its ISO code happens to
 * collide with a state abbreviation (Delaware, 'de') -- the same defensive ordering
 * src/core/salary-floor.js's own TEXAS_RE comment calls out for the identical class of collision.
 */
import { US_ABBRS } from './normalize.js';
import { resolveFloor } from './salary-floor.js';
import { ABSENT_LOCATION, LEGACY_UNKNOWN_LOCATION } from './normalize.js';
import { HOURLY_RE } from '../apply/answers.js';
import { classifyExclusion, EXCLUSION_BRANCHES, loadExclusionConfig, loadAppliedSet } from '../apply/exclusions.js';
import { loadConfig } from './config.js';
import { isExactTarget } from '../apply/apply-target.js';
import { classifyTitle } from './title-gate.js';
import { loadActiveManualLocks, lockMatches, lockSubjectFromRow } from './manual-lock.js';
import { normalizeTargetKey } from './ready-link.js';

/**
 * apply_url of every application not withdrawn, for the host+path exclusion in selectCandidates.
 * @param {import('pg').ClientBase} client
 * @returns {Promise<string[]>}
 */
export async function loadApplicationTargetUrls(client) {
  // The shared applied set (src/apply/exclusions.js): non-withdrawn applications plus applied-status listings.
  const set = await loadAppliedSet(client);
  return set.flatMap((e) => e.urls);
}

/**
 * Hourly-pay signal (Damian's ruling, spec item D): true when `salaryPeriod === 'hour'` (the structured,
 * migration-016 column -- authoritative whenever set), OR `salaryPeriod` is null/undefined AND
 * `salaryRaw` (NEVER `description` -- a job's prose routinely mentions "hourly" in unrelated benefits
 * copy) contains the same HOURLY_RE cue answers.js's compensation gate uses, with the cue within 12
 * characters of a dollar figure either direction -- "Pays $45/hr" and "$45 hourly rate" both signal;
 * "Hourly wellness stipend available; $65,000/year base" does not, because the dollar figure nearest the
 * hourly cue in that string is well outside a 12-character window. A listing with neither a period nor a
 * salary_raw carrying this proximity pattern is simply unaffected -- this function returns false, never a
 * third "unknown" outcome that would need its own handling.
 * @param {string|null|undefined} salaryPeriod
 * @param {string|null|undefined} salaryRaw
 * @returns {boolean}
 */
export const HOURLY_NEAR_DOLLAR_RE = new RegExp(
  `\\$\\s?\\d[\\d,.]*.{0,12}(?:${HOURLY_RE.source})|(?:${HOURLY_RE.source}).{0,12}\\$\\s?\\d[\\d,.]*`,
  'i',
);

export function isHourlyPaySignal(salaryPeriod, salaryRaw) {
  if (salaryPeriod === 'hour') return true;
  if ((salaryPeriod === null || salaryPeriod === undefined) && typeof salaryRaw === 'string' && HOURLY_NEAR_DOLLAR_RE.test(salaryRaw)) {
    return true;
  }
  return false;
}

/**
 * Total classification: every string maps to US or non-US, never a third "unknown" branch. See the
 * module doc comment for the exact vocabulary and the Germany/Delaware ("country-de") collision this
 * ordering deliberately avoids.
 * @param {string|null|undefined} locationNorm
 * @returns {boolean}
 */
export function isUsLocation(locationNorm) {
  const loc = typeof locationNorm === 'string' ? locationNorm.trim().toLowerCase() : '';
  if (!loc) return false;
  if (loc === ABSENT_LOCATION || loc === LEGACY_UNKNOWN_LOCATION) return false;
  if (loc.startsWith('unknown:')) return false;
  if (loc === 'country-us') return true;
  if (loc.startsWith('country-')) return false;
  if (loc.startsWith('state-')) return true;
  if (loc.startsWith('remote-us')) return true;
  if (loc.startsWith('remote-')) return false;
  if (loc === 'remote') return false;
  const m = /^[a-z0-9'.-]+-([a-z]{2})$/.exec(loc);
  return Boolean(m && US_ABBRS.has(m[1]));
}

/** The closed, total reason enum every candidate maps to (see the module doc comment). Order here is also
 * the evaluation precedence: the first matching branch wins, exactly like src/core/salary-floor.js's own
 * "first match wins" total classification. */
export const CLOSED_REASONS = Object.freeze([
  // Apply exclusion gate (src/apply/exclusions.js): runs before every reason below, one 'exclusion_'-
  // prefixed reason per non-eligible EXCLUSION_BRANCHES entry (its own 'eligible' branch simply falls
  // through to the checks below, never adding a reason of its own).
  ...EXCLUSION_BRANCHES.filter((b) => b !== 'eligible').map((b) => `exclusion_${b}`),
  // Recruiter-mail listings (source 'recruiter_mail') are never applied to automatically: a human replies.
  'recruiter_mail_source',
  'duplicate_of', 'director_level', 'non_tech_function', 'level_unknown',
  'not_scored', 'below_fit', 'human_fit_override', 'fit_unverified', 'not_us', 'salary_below_floor',
  'active_application', 'no_description', 'apply_target_unresolved', 'easy_apply_only', 'easy_apply_assisted', 'ats_not_allowed',
  'confidence_not_exact', 'hourly_pay', 'manual_only', 'daily_cap', 'eligible',
]);

/**
 * Ordered funnel gates (spec amendment A5): a reporting-only view over CLOSED_REASONS' own declared
 * evaluation-precedence order, collapsing every exclusion_* reason into one "exclusions" stage and the
 * three fit-related reasons (not_scored/below_fit/human_fit_override) into one "fit" stage. Built directly
 * from a single classify() pass per row -- never a second evaluation -- so `funnel[gate]` is simply
 * "rows whose already-computed reason has not yet been consumed by this gate or an earlier one".
 * `daily_cap` is deliberately excluded: the spec applies the cap AFTER the funnel's own `eligible` count
 * and reports it separately ("applied N of cap 5"), never as a funnel stage.
 */
export const GATES = Object.freeze([
  { name: 'exclusions', reasons: Object.freeze(EXCLUSION_BRANCHES.filter((b) => b !== 'eligible').map((b) => `exclusion_${b}`)) },
  { name: 'fit', reasons: Object.freeze(['not_scored', 'below_fit', 'human_fit_override', 'fit_unverified']) },
  { name: 'recruiter_mail_source', reasons: Object.freeze(['recruiter_mail_source']) },
  { name: 'duplicate_of', reasons: Object.freeze(['duplicate_of']) },
  { name: 'title_gate', reasons: Object.freeze(['director_level', 'non_tech_function', 'level_unknown']) },
  { name: 'not_us', reasons: Object.freeze(['not_us']) },
  { name: 'salary_below_floor', reasons: Object.freeze(['salary_below_floor']) },
  { name: 'active_application', reasons: Object.freeze(['active_application']) },
  { name: 'no_description', reasons: Object.freeze(['no_description']) },
  // 'easy_apply_assisted' (a LinkedIn easy-apply-only listing) leaves the ordinary funnel here exactly like
  // 'easy_apply_only' does: it is routed to the assisted LinkedIn Easy Apply path (selectCandidates'
  // easyApplyEligible), never submitted through the ordinary worker, never counted against dailyCap.
  { name: 'easy_apply_only', reasons: Object.freeze(['easy_apply_only', 'easy_apply_assisted']) },
  { name: 'apply_target_unresolved', reasons: Object.freeze(['apply_target_unresolved']) },
  { name: 'ats_not_allowed', reasons: Object.freeze(['ats_not_allowed']) },
  { name: 'confidence_not_exact', reasons: Object.freeze(['confidence_not_exact']) },
  { name: 'hourly_pay', reasons: Object.freeze(['hourly_pay']) },
  // Ready to apply list R8: a listing already shown to Damian on the Ready list is manual only until he
  // hands it back (src/core/manual-lock.js); applied after classification, before dedup and the cap.
  { name: 'manual_only', reasons: Object.freeze(['manual_only']) },
]);

/** Gate names in the funnel's own rendered order, `eligible` last (see GATES' own doc comment). */
export const FUNNEL_STAGES = Object.freeze([...GATES.map((g) => g.name), 'eligible']);

/**
 * Pure, total funnel (version 2, unblock-auto-apply Item 4 "funnel labels"): `considered` (input length),
 * `eliminated[gate]` (how many rows' reason falls in that GATES entry), `reasons[reason]` (the per-reason
 * count, so a gate like fit can be broken down), and `eligible`. Every GATES name is present in
 * `eliminated`, even at 0. A reason no gate claims (never expected, since GATES partitions CLOSED_REASONS)
 * is still eliminated under its own name rather than dropped, so eliminated + eligible = considered always
 * holds. No second classification pass: every count comes from the reason a single classify() call gave.
 * Version-less summaries written before this change are rendered by report.js as the old "remaining after
 * each gate" line.
 * @param {Array<{ row: CandidateRow, reason: string }>} classified rows already classified (pre-dedup, pre-cap)
 * @returns {{ version: 2, considered: number, eliminated: Record<string, number>, reasons: Record<string, number>, eligible: number }}
 */
export function computeFunnel(classified) {
  /** @type {Record<string, number>} */
  const reasons = {};
  for (const entry of classified) reasons[entry.reason] = (reasons[entry.reason] ?? 0) + 1;
  /** @type {Record<string, number>} */
  const eliminated = {};
  const claimed = new Set(['eligible']);
  for (const gate of GATES) {
    eliminated[gate.name] = gate.reasons.reduce((sum, r) => sum + (reasons[r] ?? 0), 0);
    for (const r of gate.reasons) claimed.add(r);
  }
  for (const [reason, n] of Object.entries(reasons)) {
    if (!claimed.has(reason)) eliminated[reason] = (eliminated[reason] ?? 0) + n;
  }
  return { version: 2, considered: classified.length, eliminated, reasons, eligible: reasons.eligible ?? 0 };
}

/**
 * @typedef {Object} CandidateRow
 * @property {number} listingId
 * @property {number|null} fitScore ic_job_listings.fit_score
 * @property {string|null} fitActor actor of the most recent ic_job_events kind='fit' row for this
 *   listing, or null when no fit event has ever been recorded (a listing whose fit_score was set some
 *   other way, or never scored at all)
 * @property {string|null} [fitBasis] ic_job_listings.fit_basis (sql/021): 'no_description' marks a model fit
 *   made without a description (reason fit_unverified); 'description' or null is trusted as before
 * @property {string|null} [statusActor] actor of the most recent ic_job_events kind='status' row for this
 *   listing, or null when none exists. Left undefined by callers that did not load it, which disables the
 *   title gate (director_level / non_tech_function / level_unknown) for that row; only null and 'auto' are gated.
 * @property {number|null} duplicateOf ic_job_listings.duplicate_of
 * @property {string|null} locationNorm
 * @property {string|null} remoteMode
 * @property {number|null} salaryMax
 * @property {string|null} [salaryPeriod] ic_job_listings.salary_period ('hour'|'day'|'week'|'month'|
 *   'year'|'unknown'), or null for a pre-migration-016 row
 * @property {string|null} [salaryRaw] ic_job_listings.salary_raw -- consulted for the hourly_pay signal
 *   ONLY when salaryPeriod is null/undefined; never `description`, which routinely mentions "hourly" in
 *   unrelated benefits copy
 * @property {boolean} hasActiveApplication a non-withdrawn ic_job_applications row already exists
 * @property {string|null} description
 * @property {string|null} applyUrl
 * @property {string|null} applyAts
 * @property {string|null} applyConfidence
 * @property {boolean} applyEasyOnly
 * @property {string|null} [source] ic_job_listings.source -- a LinkedIn easy-apply-only listing routes to
 *   the assisted Easy Apply path ('easy_apply_assisted'); any other easy-apply-only source stays
 *   'easy_apply_only'
 * @property {string|null} [company] ic_job_listings.company -- apply exclusion gate input
 * @property {string|null} [companyNorm] ic_job_listings.company_norm -- apply exclusion gate input
 * @property {string|null} [title] ic_job_listings.title -- apply exclusion gate input
 * @property {string|null} [titleNorm] ic_job_listings.title_norm -- apply exclusion gate input
 * @property {string|null} [sourceUrl] ic_job_listings.url_normalized (falling back to url) -- apply
 *   exclusion gate's blocked_company_suspect check
 */

/**
 * Classify one candidate row against the closed reason enum. Pure, total, never throws: an unrecognized
 * shape still falls through the ordered checks to a real branch (missing salaryMax never disqualifies on
 * its own -- only a POSITIVELY KNOWN salary max below the floor does, mirroring resolveFloor's own
 * "friction over silent escape" ethos of never inventing a disqualifying category from absent data).
 * @param {CandidateRow} row
 * @param {{ fitFloor: number, floors: import('./salary-floor.js').SalaryFloors, atsAllow: string[] }} ctx
 * @returns {Exclude<typeof CLOSED_REASONS[number], 'daily_cap'>}
 */
export function classifyCandidate(row, ctx) {
  if (row.source === 'recruiter_mail') return 'recruiter_mail_source';
  if (row.duplicateOf !== null && row.duplicateOf !== undefined) return 'duplicate_of';
  // Title gate (src/core/title-gate.js). Applies only when the caller loaded the latest status-event actor
  // (statusActor !== undefined): null (no status event) or 'auto' is gated; any other actor is a human
  // decision the gate must not override. A caller that did not load it (the approved-application re-drive)
  // is never gated.
  if (row.statusActor === null || row.statusActor === 'auto') {
    const gate = classifyTitle(row.title ?? '');
    if (gate.verdict === 'drop') return /** @type {'director_level'|'non_tech_function'|'level_unknown'} */ (gate.reason);
  }
  if (row.fitScore === null || row.fitScore === undefined) return 'not_scored';
  if (row.fitScore < ctx.fitFloor) {
    // Human-set fit always wins over model fit (locked decision): a below-floor score a human deliberately
    // set is reported distinctly from an automatic model-driven exclusion, even though both exclude the
    // candidate identically.
    return row.fitActor && row.fitActor !== 'auto' ? 'human_fit_override' : 'below_fit';
  }
  // Unblock-auto-apply A2: a model fit computed without a description is not trusted for an unattended
  // submit until a description exists and src/core/triage.js rescored it (fit_basis becomes 'description').
  if (row.fitBasis === 'no_description') return 'fit_unverified';
  if (!isUsLocation(row.locationNorm)) return 'not_us';
  const floor = resolveFloor({ locationNorm: row.locationNorm, remoteMode: row.remoteMode }, ctx.floors);
  if (typeof row.salaryMax === 'number' && row.salaryMax < floor) return 'salary_below_floor';
  if (row.hasActiveApplication) return 'active_application';
  if (typeof row.description !== 'string' || row.description.trim().length === 0) return 'no_description';
  if (row.applyEasyOnly) {
    // Assisted LinkedIn Easy Apply (operator decision 2026-10-04): only LinkedIn, and hourly pay still
    // excludes it exactly as it excludes an ordinary candidate further down.
    if (row.source !== 'linkedin') return 'easy_apply_only';
    if (isHourlyPaySignal(row.salaryPeriod ?? null, row.salaryRaw ?? null)) return 'hourly_pay';
    return 'easy_apply_assisted';
  }
  if (!row.applyUrl || !row.applyAts) return 'apply_target_unresolved';
  if (!ctx.atsAllow.includes(row.applyAts)) return 'ats_not_allowed';
  if (!isExactTarget({ ats: row.applyAts, tenant: null, confidence: /** @type {any} */ (row.applyConfidence) }, row.applyUrl)) return 'confidence_not_exact';
  if (isHourlyPaySignal(row.salaryPeriod ?? null, row.salaryRaw ?? null)) return 'hourly_pay';
  return 'eligible';
}

/**
 * Total classification: the apply exclusion gate (src/apply/exclusions.js), then -- only when that
 * returns 'eligible' -- everything classifyCandidate() already checks. Requires a DB client because the
 * exclusion gate's already_applied_listing/previously_withdrawn/already_applied_history branches all query
 * ic_job_listings/ic_job_applications (dedup-tree walking and title similarity are not computable from a
 * plain row object alone).
 * @param {import('pg').ClientBase} client
 * @param {CandidateRow} row
 * @param {{ fitFloor: number, floors: import('./salary-floor.js').SalaryFloors, atsAllow: string[], exclusionConfig: import('../apply/exclusions.js').ExclusionConfig }} ctx
 * @returns {Promise<Exclude<typeof CLOSED_REASONS[number], 'daily_cap'>>}
 */
export async function classifyCandidateWithExclusions(client, row, ctx) {
  const excl = await classifyExclusion(
    {
      id: row.listingId, company: row.company ?? null, companyNorm: row.companyNorm ?? null,
      title: row.title ?? null, titleNorm: row.titleNorm ?? null, applyUrl: row.applyUrl ?? null,
      sourceUrl: row.sourceUrl ?? null, description: row.description ?? null,
    },
    { client, config: ctx.exclusionConfig },
  );
  if (excl.branch !== 'eligible') return /** @type {any} */ (`exclusion_${excl.branch}`);
  return classifyCandidate(row, ctx);
}

/**
 * Dedup on the resolved (ats, url) pair (spec: "dedup on resolved (apply_ats, apply_url) before
 * selection"): among rows classifyCandidate already marked 'eligible', keep only the FIRST occurrence of
 * each distinct pair in the given order (callers pass rows already sorted best-first, e.g. fit_score
 * descending) -- every later row sharing that exact pair is downgraded to 'duplicate_of', the same
 * listing-level dedup outcome a shared ic_job_listings.duplicate_of would have produced, just discovered
 * one level later (after apply-target resolution rather than before it).
 * @param {Array<{ row: CandidateRow, reason: string }>} classified rows already classified, in priority order
 * @returns {Array<{ row: CandidateRow, reason: string }>}
 */
export function dedupResolvedTargets(classified) {
  /** @type {Set<string>} */
  const seen = new Set();
  return classified.map((entry) => {
    if (entry.reason !== 'eligible') return entry;
    // ' || ' is a safe delimiter here: applyAts is a lowercase ATS identifier (e.g. 'workday',
    // 'icims') and applyUrl is a URL string, neither of which contains this sequence.
    // Keyed on the normalized host+path (ready-link.js normalizeTargetKey: case, www, trailing slash and
    // tracking params folded), not the raw ats+url pair, so two listings pointing at one careers page collapse.
    const key = `${entry.row.applyAts} || ${normalizeTargetKey(entry.row.applyUrl) ?? entry.row.applyUrl}`;
    if (seen.has(key)) return { row: entry.row, reason: 'duplicate_of' };
    seen.add(key);
    return entry;
  });
}

/**
 * Applies the daily cap (spec: "Cap counts only actor=auto approved transitions since America/Chicago
 * midnight... a review FAIL never consumes a slot"): among rows still 'eligible' after dedup, in the given
 * order, keeps only the first `remaining` and downgrades the rest to 'daily_cap'. `remaining` is computed
 * by the caller (selectCandidates below) from the day's already-consumed slots; this function itself is a
 * pure slicing operation with no notion of time or the database.
 * @param {Array<{ row: CandidateRow, reason: string }>} classified rows already dedup'd, in priority order
 * @param {number} remaining
 * @returns {Array<{ row: CandidateRow, reason: string }>}
 */
export function applyDailyCap(classified, remaining) {
  let slots = Math.max(0, remaining);
  return classified.map((entry) => {
    if (entry.reason !== 'eligible') return entry;
    if (slots > 0) {
      slots--;
      return entry;
    }
    return { row: entry.row, reason: 'daily_cap' };
  });
}

/**
 * @param {Date} date
 * @param {string} timezone IANA zone
 * @returns {string} YYYY-MM-DD in that zone (mirrors src/core/report.js's dayKeyInTz -- duplicated rather
 *   than imported to avoid a report.js <-> auto-apply-select.js circular dependency for one small helper)
 */
function dayKeyInTz(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const get = (/** @type {string} */ t) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * The instant of local midnight, in `timezone`, for the calendar day `now` falls on. No timezone-
 * arithmetic library dependency (same technique src/core/report.js's resolveReportWindow already uses):
 * step backward from `now` until the local day key changes, then refine to the minute.
 * @param {Date} now
 * @param {string} timezone
 * @returns {Date}
 */
export function startOfDayInTz(now, timezone) {
  const targetKey = dayKeyInTz(now, timezone);
  let t = now.getTime();
  const stepMs = 15 * 60000;
  while (dayKeyInTz(new Date(t - stepMs), timezone) === targetKey) t -= stepMs;
  let boundary = t;
  while (dayKeyInTz(new Date(boundary - 60000), timezone) === targetKey) boundary -= 60000;
  return new Date(boundary);
}

/**
 * Count of today's already-consumed auto-apply slots (spec: actor='auto' approved transitions since local
 * midnight; a review FAIL never reaches 'approved' so it never consumes a slot -- no separate filter is
 * needed here for that, it falls out of only counting the 'approved' transition itself).
 * @param {import('pg').ClientBase} client
 * @param {Date} now
 * @param {string} timezone
 * @returns {Promise<number>}
 */
export async function countAutoApprovedToday(client, now, timezone) {
  const since = startOfDayInTz(now, timezone);
  const r = await client.query(
    `SELECT count(*)::int AS n FROM ic_job_application_events WHERE kind = 'state' AND to_state = 'approved' AND actor = 'auto' AND created_at >= $1`,
    [since],
  );
  return Number(r.rows[0].n);
}

/**
 * Default candidate-row fetch: every non-expired, non-duplicate listing row that has EVER been probed for
 * an apply target (apply_probed_at IS NOT NULL) OR already carries a description, restricted to the
 * triage/untriaged pipeline group (never a listing already applied/closed) with no active application.
 * Overridable via opts.fetchCandidateRows for tests, which never touch a real database.
 * @param {import('pg').ClientBase} client
 * @returns {Promise<CandidateRow[]>}
 */
export async function fetchCandidateRows(client) {
  const r = await client.query(`
    SELECT
      l.id AS listing_id, l.fit_score, l.fit_basis, l.duplicate_of, l.location_norm, l.remote_mode,
      l.salary_max, l.salary_period, l.salary_raw, l.description, l.apply_url, l.apply_ats, l.apply_ats_confidence, l.apply_easy_only,
      l.company, l.company_norm, l.title, l.title_norm, coalesce(l.url_normalized, l.url) AS source_url, l.source, l.manual_apply_url,
      (SELECT t.final_url FROM ic_gmail_targets t WHERE t.listing_id = l.id) AS gmail_final_url,
      (SELECT actor FROM ic_job_events e WHERE e.listing_id = l.id AND e.kind = 'fit' ORDER BY e.at DESC, e.id DESC LIMIT 1) AS fit_actor,
      (SELECT actor FROM ic_job_events e WHERE e.listing_id = l.id AND e.kind = 'status' ORDER BY e.at DESC, e.id DESC LIMIT 1) AS status_actor,
      EXISTS (SELECT 1 FROM ic_job_applications a WHERE a.listing_id = l.id AND a.state <> 'withdrawn') AS has_active_application
    FROM ic_job_listings l
    WHERE coalesce(l.record_kind, 'listing') = 'listing'
      AND l.duplicate_of IS NULL
      AND l.expired_at IS NULL
      AND coalesce(l.source, '') <> 'recruiter_mail'
      AND (l.status IS NULL OR l.status IN ('new', 'maybe', 'shortlisted'))
    ORDER BY l.fit_score DESC NULLS LAST, l.id ASC
  `);
  return r.rows.map((row) => ({
    listingId: Number(row.listing_id),
    fitScore: row.fit_score === null ? null : Number(row.fit_score),
    fitActor: row.fit_actor ?? null,
    statusActor: row.status_actor ?? null,
    fitBasis: row.fit_basis ?? null,
    duplicateOf: row.duplicate_of === null ? null : Number(row.duplicate_of),
    locationNorm: row.location_norm ?? null,
    remoteMode: row.remote_mode ?? null,
    salaryMax: row.salary_max === null ? null : Number(row.salary_max),
    salaryPeriod: row.salary_period ?? null,
    salaryRaw: row.salary_raw ?? null,
    hasActiveApplication: Boolean(row.has_active_application),
    description: row.description ?? null,
    applyUrl: row.apply_url ?? null,
    applyAts: row.apply_ats ?? null,
    applyConfidence: row.apply_ats_confidence ?? null,
    applyEasyOnly: Boolean(row.apply_easy_only),
    company: row.company ?? null,
    companyNorm: row.company_norm ?? null,
    title: row.title ?? null,
    titleNorm: row.title_norm ?? null,
    sourceUrl: row.source_url ?? null,
    source: row.source ?? null,
    manualApplyUrl: row.manual_apply_url ?? null,
    gmailFinalUrl: row.gmail_final_url ?? null,
  }));
}

/**
 * True when an active manual-only lock covers this candidate (src/core/manual-lock.js lockMatches).
 * @param {CandidateRow} row
 * @param {Array<import('./manual-lock.js').LockSubject>} locks
 */
export function isManualOnly(row, locks) {
  if (!locks.length) return false;
  const r = /** @type {any} */ (row);
  const subject = lockSubjectFromRow({
    id: row.listingId, duplicate_of: row.duplicateOf, company: row.company ?? null, company_norm: row.companyNorm ?? null, title_norm: row.titleNorm ?? null,
    location_norm: row.locationNorm, urls: [row.sourceUrl, row.applyUrl, r.manualApplyUrl, r.gmailFinalUrl],
  });
  return locks.some((l) => lockMatches(l, subject));
}

/**
 * @typedef {Object} SelectResult
 * @property {Array<{ listingId: number, reason: string }>} results every considered row, one reason each
 * @property {CandidateRow[]} eligible the rows selected to actually apply through this run, in order
 * @property {CandidateRow[]} easyApplyEligible LinkedIn easy-apply-only rows for the assisted path, in order,
 *   deduplicated by source URL (their own cap is linkedin.easyApplyDaily, enforced by the worker)
 * @property {number} capUsed slots already consumed today before this run
 * @property {number} capRemaining slots left after `eligible` (never negative)
 * @property {number} dailyCap the configured daily cap this run used (spec amendment A7: "applied N of cap 5")
 * @property {ReturnType<typeof computeFunnel>} funnel sequential gate counts (spec amendment A5), computed
 *   from the same single classify() pass as `results` -- never a second evaluation.
 */

/**
 * Full select phase: fetch, classify, dedup, cap. Total and deterministic given the same input rows and
 * `now` -- no randomness, no hidden state.
 * @param {import('pg').ClientBase} client
 * @param {{ fitFloor: number, floors: import('./salary-floor.js').SalaryFloors, atsAllow: string[], dailyCap: number, now: Date, timezone: string, fetchCandidateRows?: (client: import('pg').ClientBase) => Promise<CandidateRow[]>, countAutoApprovedToday?: (client: import('pg').ClientBase, now: Date, timezone: string) => Promise<number>, exclusionConfig?: import('../apply/exclusions.js').ExclusionConfig, classifyCandidateWithExclusions?: (client: import('pg').ClientBase, row: CandidateRow, ctx: any) => Promise<string>, loadManualLocks?: (client: import('pg').ClientBase) => Promise<any[]>, loadApplicationTargetUrls?: (client: import('pg').ClientBase) => Promise<string[]> }} opts
 * @returns {Promise<SelectResult>}
 */
export async function selectCandidates(client, opts) {
  const fetchRows = opts.fetchCandidateRows ?? fetchCandidateRows;
  const countToday = opts.countAutoApprovedToday ?? countAutoApprovedToday;
  // Test seam: a caller exercising only the dedup/cap logic (no real DB client, no apply-exclusions.json
  // on disk) can inject a stub here -- e.g. `async (c, row, ctx) => classifyCandidate(row, ctx)` -- to skip
  // the exclusion gate's own DB queries entirely. Production code (bin/auto-apply.js) never sets this.
  const classify = opts.classifyCandidateWithExclusions ?? classifyCandidateWithExclusions;
  const rows = await fetchRows(client);
  // Apply exclusion gate config (spec: "auto-apply loads once per run"): loaded once here, reused for
  // every row this call classifies. A missing/invalid file throws CONFIG_INVALID and this whole select
  // phase aborts -- bin/auto-apply.js's own top-level catch turns that into the run's non-zero exit and
  // [NO APPLY] report line (spec section 2), exactly like every other hard-error config in this pipeline.
  const exclusionConfig = opts.exclusionConfig ?? loadExclusionConfig(loadConfig().configDir);
  const ctx = { fitFloor: opts.fitFloor, floors: opts.floors, atsAllow: opts.atsAllow, exclusionConfig };
  // Manual-only lockout (Ready to apply list R8): loaded once. The DB-free test seam (an injected
  // classifyCandidateWithExclusions) also skips the lock load unless locks are injected explicitly.
  const loadLocks = opts.loadManualLocks ?? (opts.classifyCandidateWithExclusions ? async () => [] : loadActiveManualLocks);
  const locks = await loadLocks(client);
  // Existing applications by normalized host+path: a different listing pointing at a careers page that
  // already has an application is not applied to again (same DB-free seam as the lock load above).
  const loadAppUrls = opts.loadApplicationTargetUrls ?? (opts.classifyCandidateWithExclusions ? async () => [] : loadApplicationTargetUrls);
  const appKeys = new Set((await loadAppUrls(client)).map((u) => normalizeTargetKey(u)).filter((k) => k !== null));
  const classified = [];
  for (const row of rows) {
    let reason = await classify(client, row, ctx);
    if (reason === 'eligible' && appKeys.has(normalizeTargetKey(row.applyUrl))) reason = 'active_application';
    classified.push({ row, reason: (reason === 'eligible' || reason === 'easy_apply_assisted') && isManualOnly(row, locks) ? 'manual_only' : reason });
  }
  const funnel = computeFunnel(classified);
  const deduped = dedupResolvedTargets(classified);
  const capUsed = await countToday(client, opts.now, opts.timezone);
  const remaining = Math.max(0, opts.dailyCap - capUsed);
  const capped = applyDailyCap(deduped, remaining);
  const eligible = capped.filter((e) => e.reason === 'eligible').map((e) => e.row);
  /** @type {Set<string>} */
  const seenAssisted = new Set();
  const finalRows = capped.map((e) => {
    if (e.reason !== 'easy_apply_assisted') return e;
    const key = String(e.row.sourceUrl ?? `listing:${e.row.listingId}`);
    if (seenAssisted.has(key)) return { row: e.row, reason: 'duplicate_of' };
    seenAssisted.add(key);
    return e;
  });
  const easyApplyEligible = finalRows.filter((e) => e.reason === 'easy_apply_assisted').map((e) => e.row);
  return {
    results: finalRows.map((e) => ({ listingId: e.row.listingId, reason: e.reason })),
    eligible,
    easyApplyEligible,
    capUsed,
    capRemaining: Math.max(0, remaining - eligible.length),
    dailyCap: opts.dailyCap,
    funnel,
  };
}
