// @ts-check
/**
 * The scan run loop (spec sections 4, 5, 6). Shared by the search_jobs
 * tool (trigger 'mcp'), bin/scan.js (trigger 'cli' or, from the dashboard, 'dashboard').
 *
 * Order of operations:
 *   1. validate sources against config + adapter registry
 *   2. pg_try_advisory_lock on a DEDICATED client (released in finally);
 *      contention returns {ok:false, status:'locked'} in under a second
 *   3. reaper: running rows with a stale heartbeat become failed
 *   4. insert the ic_scan_runs row (wait=false returns {run_id} here)
 *   5. profile-change reset of absent_runs, then adoption of Python-inserted
 *      rows (spec 2.2 item 5), both skipped on dryRun
 *   6. fan-out plan and per-run cap (BUDGET_EXCEEDED refuses the run)
 *   7. per source: enabled check, scheduler drives the adapter; every
 *      listing is normalized, prescored, classified, optionally detail
 *      fetched (prescore gate + details budget), embedded, and persisted in
 *      its own transaction; every page reserves daily budget first
 *   8. expiry pass per completed source (spec 3.2 rules)
 *   9. finalize the run row, close pages, disconnect, unlock
 *   10. slice 3 auto-triage (docs/slice3-auto-triage-spec.md): AFTER the advisory lock releases and this
 *       run's own client closes, on a fresh dedicated connection -- deterministic skip/new routing, then
 *       a gated claude -p fit-scoring step for the plausible middle band. Never runs for a dry run; never
 *       changes this run's own status/exit code, only stats.triage.
 *
 * Network side effects are identical with dryRun; only database writes for
 * listings, queue, run items, expiry, and adoption are skipped (the run row
 * and the daily budget are still written, since the network activity is
 * real).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn as defaultSpawn } from 'node:child_process';
import { loadConfig, getEnv, packageRoot } from './config.js';
import { classifyGoogleTokenState } from './google.js';
import { reauthorizeGoogle, resolveRedirectUris } from './google-reauth.js';
import { reauthPendingMessage } from './reauth-consent.js';
import { makeStartUrlLauncher } from './open-dashboard.js';
import { connectDedicated as defaultConnectDedicated, withTransaction } from './db.js';
import { JobSearchError, errFields } from './errors.js';
import { log as defaultLog } from './logger.js';
import { normalizeListing } from './normalize.js';
import { classify, makePgLookups } from './dedup.js';
import { applyDecision, adoptUnclassifiedRows, updateListing } from './upsert.js';
import { loadScopeProfiles } from './scope.js';
import { buildScanFitSweepQuery } from './detail-fit-sweep.js';
import { prescore } from './prescore.js';
import { classifyNoise, weightedPrescore, getDefaultNoiseRules } from './noise.js';
import { embedSafe, embeddingText } from './embed.js';
import { compactRows, capResponse, MAX_ROWS, MAX_RESPONSE_CHARS, untrustedRows, ROWS_WRAP_OVERHEAD_CHARS } from './compact.js';
import { buildRegistry, guardedFetch, guardUrl } from './urlguard.js';
import { runGmailDetail } from './gmail-detail.js';
import { loadKnownMailIds, persistMailIntake } from './mail-intake-store.js';
import { runMailScoreStage } from './mail-score.js';
import { recordCapabilityOutcomes, outcomesFromTokenState } from './google-capability.js';
import { SCOPE_GMAIL_READONLY } from './google.js';
import { planPages, assertPlanWithinCap, reserveBudget } from './budget.js';
import { makeRateLimiter } from './ratelimit.js';
import { runSearch } from './scheduler.js';
import { classifyPage, isVerificationWall, recordWall, recordClean, sourceEnabled, classifyDetail, isBlockedClass, detailWallKey, normalizeSourceName } from '../browser/wall.js';
import { DETAIL_OUTCOME_VALUES } from './store-description.js';
import { createVerifyCoordinator, listWallVerify } from './detail-verify.js';
import { connectSession as defaultConnectSession, applyTargetMarkerPath } from '../browser/session.js';
import { makeCapability } from '../browser/capability.js';
import { ADAPTERS, getAdapter } from '../adapters/index.js';
import { GMAIL_MAX_PAGES } from '../adapters/gmail.js';
import { runTriage } from './triage.js';
import { pingIndeedWaiting } from './indeed-ping.js';
import { runTargetsStage } from '../targets/stage.js';
import { runDraftStage } from '../targets/draft-stage.js';
import { createSnapshotSaver } from './linkedin-snapshot.js';
import { persistApplyTargetForListing, buildScanProbeRegistry } from './apply-target-persist.js';

/** Hydration reloads a source may use per run (LinkedIn's Ember list is client-rendered); sources not listed get none. */
const RELOAD_CAP_BY_SOURCE = Object.freeze(/** @type {Record<string, number>} */ ({ linkedin: 3 }));

/**
 * One reserver per source per run: true while the source has reloads left, false once its cap is spent.
 * @param {string} sourceName
 * @returns {() => boolean}
 */
export function makeReloadReserver(sourceName) {
  const cap = RELOAD_CAP_BY_SOURCE[sourceName] ?? 0;
  let used = 0;
  return () => {
    if (used >= cap) return false;
    used++;
    return true;
  };
}

/** Advisory lock key shared by MCP and CLI (spec section 5). */
export const LOCK_KEY = 730193001;

/** Plan 19.7 (F13): the stats write after the target stages gets a bounded connect and a bounded statement. */
export const A8_CONNECT_TIMEOUT_MS = 10_000;
export const A8_STATEMENT_TIMEOUT_MS = 15_000;

/** Scoring-done marker write (merges into stats, never touches finished_at). Outcome: 'ok' | 'error' | 'skipped'. */
const SCORING_MARKER_SQL = `UPDATE ic_scan_runs SET stats = coalesce(stats,'{}'::jsonb) || jsonb_build_object('scoring', jsonb_build_object('done', true, 'outcome', $2::text)) WHERE id = $1`;

/**
 * Open a connection, but never wait longer than `ms` for it. A connection that arrives after the timeout is
 * closed so it cannot leak.
 * @template {{ end?: () => Promise<void> }} C
 * @param {() => Promise<C>} open
 * @param {number} ms
 * @returns {Promise<C>}
 */
export async function connectBounded(open, ms) {
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  const attempt = Promise.resolve().then(open);
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('connect timeout')), ms); });
  try {
    return /** @type {C} */ (await Promise.race([attempt, timeout]));
  } catch (err) {
    attempt.then((c) => (c && typeof c.end === 'function' ? c.end().catch(() => {}) : undefined), () => {});
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export const HEARTBEAT_MS = 20000;
export const USER_AGENT = 'job-search-mcp/0.1 (interview-coach; read-only scanner)';
/** Bound on session.closeAll() at the end of a run (independent review Finding 1): page.close() takes no
 * timeout of its own and is exactly the kind of CDP call that can hang when the underlying browser is
 * wedged -- the same condition that caused run 2127's cookies()/goto() to hang, just at a different call
 * site. Matches teardownCapability's own 10s bound above. */
export const CLOSE_ALL_TIMEOUT_MS = 10000;

/**
 * @typedef {Object} RunArgs
 * @property {string} profile
 * @property {string[]} [sources]
 * @property {number} [postedWithinDays]
 * @property {number} [maxPages]
 * @property {boolean} dryRun
 * @property {number} [limit]
 * @property {number} [minPrescore]
 * @property {boolean} [wait]
 */

/**
 * @typedef {Object} RunDeps
 * @property {import('./config.js').LoadedConfig|null} [config]
 * @property {import('./config.js').Env} [env]
 * @property {(opts?: { connectTimeoutMs?: number, statementTimeoutMs?: number }) => Promise<import('pg').Client>} [connectDedicated]
 * @property {(opts: { cdpUrl: string }) => Promise<import('../browser/session.js').Session>} [connectSession]
 * @property {typeof fetch} [fetch]
 * @property {import('./urlguard.js').Lookup} [lookup]
 * @property {(ms: number, signal?: AbortSignal) => Promise<void>} [sleep]
 * @property {() => number} [random]
 * @property {typeof reserveBudget} [reserveBudget] tests inject an in-memory reservation so fixture runs never consume the real daily budget
 * @property {typeof runTargetsStage} [runTargetsStage] test seam over the target finder stage (src/targets/stage.js)
 * @property {typeof runDraftStage} [runTargetDraftStage] test seam over the target draft stage (src/targets/draft-stage.js)
 * @property {Parameters<typeof runDraftStage>[0]['callModel']} [targetCallModel] explicit model caller for the draft stage; without it the
 *   stage refuses to run under a test runner (so no test can start a real claude process by accident)
 * @property {typeof fetch} [targetsFetch] explicit fetch for the target finder stage; without it the stage refuses to run
 *   under a test runner (so no test can reach the real SEC or Gmail by accident)
 * @property {typeof defaultSpawn} [spawn] unattended Google re-auth (spec A6): the child_process.spawn
 *   used to fire-and-forget bin/google-reauth.js. Tests inject a fake to assert the spawn args (command,
 *   detached/windowsHide/stdio) without actually launching a process.
 * @property {(url: string, startUrl?: string) => (void|Promise<void>)} [openUrl] interactive Google re-auth (spec A5): passed
 *   through to reauthorizeGoogle() as its own openUrl. Tests inject a no-op so no real browser opens.
 * @property {typeof reauthorizeGoogle} [reauthorizeGoogle] test seam over the real function.
 * @property {string} [reauthLockFile] test seam: reauth lock path read for the AUTH_REAUTH_PENDING
 *   report line's consent link (default logs/google-reauth.lock).
 * @property {string} [reauthConsentFile] test seam: consent file path (default derived from the lock).
 * @property {typeof classifyGoogleTokenState} [classifyGoogleTokenState] test seam over the real function.
 * @property {Function} [execFile] slice 3 auto-triage's model step (src/core/triage.js's runModelTriage)
 *   seam for a fake `claude` CLI script in tests, mirroring render.js's `opts.execFile` pattern. The
 *   binary NAME is separately overridable via the JOBSEARCH_TRIAGE_CLAUDE_BIN env var (mirrors
 *   JOBSEARCH_FIXTURE_MAP), for a child-process-level test that cannot pass a JS function across the
 *   process boundary.
 * @property {import('./claude-spawn.js').runClaudeText} [indeedPingRun] test seam: the Indeed park phone-ping child (never a real claude in tests).
 * @property {(code: number) => void} [exit] independent review Finding 1, item (c): defaults to
 *   `process.exit`. Called ONLY when browser-session teardown timed out (CLOSE_ALL_TIMEOUT_MS) AND
 *   opts.trigger is not 'mcp' -- a wedged CDP connection is a live handle that can keep a one-shot
 *   CLI/dashboard-triggered process (bin/scan.js) alive past the point everything this run needed to do
 *   (finalize the row, release the advisory lock, close this run's own DB client) is already done. Never
 *   called for an 'mcp' trigger, which runs inside the long-lived MCP/dashboard server process and must
 *   keep serving other tool calls regardless of one scan's teardown timing out. Tests inject a fake here
 *   to assert the call happened without actually exiting the test process.
 */

/**
 * @typedef {Object} RunOpts
 * @property {'mcp'|'cli'|'dashboard'} trigger
 * @property {(fields: Record<string, string|number|boolean|null>) => void} [progress]
 * @property {(fields: Record<string, string|number|boolean|null>) => void} [log]
 * @property {AbortSignal} [signal] external cancel (SIGINT)
 * @property {Date} [now]
 * @property {(runId: number) => void} [onRunStarted] fired synchronously right after the ic_scan_runs
 *   INSERT returns (dashboard PR 2's marker-file correlation: bin/scan.js's `--run-marker` writes the
 *   run id to a file from this callback, before any further work happens, so the dashboard never
 *   correlates a spawn by timing).
 * @property {Array<{ source: string|null, code: string, severity: 'warning', [k: string]: any }>} [preRunWarnings]
 *   Warnings the caller already knows about before this run even started (scan-never-skip fix): a
 *   config-lock mismatch, an unlocked rubric, or a self-healed/failed Chrome launch, all discovered in
 *   bin/scan.js before runScan() is called. Seeded into this run's own `errors` array at the very start of
 *   executeRun() so they land in the same finalize UPDATE as everything else and are visible on the run row
 *   -- but status computation ignores every entry whose `severity` is 'warning', so a run carrying ONLY
 *   these stays 'ok'.
 * @property {boolean} [interactive] Google re-auth policy (spec A5/A6): true pops a real consent window
 *   in-run when Gmail's auth is broken and waits on it (ctx.reauthGoogle, bound in makeCtx below); false
 *   (or omitted) fires the unattended policy instead -- a detached bin/google-reauth.js CLI spawned once
 *   the run row exists, Gmail reordered last so it gets the longest chance to resolve before its own
 *   source turn. Defaults to `trigger === 'dashboard' || trigger === 'mcp'` when not explicitly set
 *   (bin/scan.js only ever passes 'cli' or 'dashboard' as a trigger; 'mcp' comes from search_jobs.js).
 */

/**
 * @typedef {Object} RunStats
 * @property {number} fetched
 * @property {number} new
 * @property {number} updated
 * @property {number} cross_source_dup
 * @property {number} repost
 * @property {number} ambiguous
 * @property {number} errors
 * @property {number} unembedded
 * @property {number} stale_dropped
 * @property {number} detail_fetched rows whose detail_outcome this run is 'fetched' (description >= DETAIL_MIN_CHARS)
 * @property {number} detail_empty rows whose detail_outcome this run is 'empty' (fetch ran, description falsy or too short)
 * @property {number} detail_error rows whose detail_outcome this run is 'error' (a non-budget throw from the adapter's fetchDetail)
 * @property {number} detail_skipped_budget rows queued for a detail fetch (outcome new/ambiguous/update, prescore gate met) but skipped because the source's daily/per-run budget ran out mid-source (spec R4.2, decision 22)
 * @property {number} detail_skipped_run_cap subset of detail_skipped_budget above whose specific cause was the per-source maxDetailsPerRun cap (detail-pacing fix) rather than the daily dailyDetails pool running out; every row counted here is ALSO counted in detail_skipped_budget (same latch, same outcome), so this is informational granularity, not an additional total.
 * @property {number} detail_skipped_gate rows with a detail-capable adapter, outcome new/ambiguous, but below the prescore gate
 * @property {number} detail_skipped_cancelled rows still queued when the run's abort signal fired mid-runDetailPass
 * @property {number} detail_not_queued rows never eligible for the detail queue at all (cross_source_dup/repost, or update rows already fetched/attempts-capped)
 * @property {number} detail_timeout informational count (scan-hang-timeouts fix, spec item A), layered on top of `detail_error` exactly the way detail_skipped_run_cap layers on top of detail_skipped_budget: a row counted here is ALSO counted in detail_error (same finalized outcome), this is just "how many of those errors were specifically a per-item DETAIL_TIMEOUT" for reporting.
 * @property {number} detail_fit_sweep_queued (fix/detail-fit-sweep spec S3) rows selected by the fit-sweep predicate (src/core/detail-fit-sweep.js) across every source this run, regardless of outcome. Deliberately a SEPARATE counter from detail_fetched/detail_not_queued/etc. above -- a fit-sweep row was never seen on this run's own list pages, so folding it into those list-page-derived counters would conflate two different discovery mechanisms. Always present, even 0.
 * @property {number} detail_fit_sweep_fetched (fix/detail-fit-sweep spec S3) subset of detail_fit_sweep_queued above whose detail fetch outcome was 'fetched' (description >= DETAIL_MIN_CHARS). Always present, even 0.
 * @property {Record<string, { fetched: number, empty: number, error: number, skipped_budget: number, skipped_gate: number, skipped_cancelled: number, timeout: number, fit_sweep_queued: number, fit_sweep_fetched: number }>} details_by_source per-source breakdown of the six outcomes above (not_queued excluded) plus `timeout` (a sub-count of `error`, see detail_timeout above) and the fit_sweep_queued/fit_sweep_fetched pair (spec S3, always present for any source whose adapter exports fetchDetail -- not gated on "queued at least one row" the way the rest of this bucket historically was)
 * @property {number} dedup_sticky_skip_merged rows that would otherwise have created a review-queue row
 *   but instead auto-merged into a STICKY-ELIGIBLE skip/passed/lost root (sticky-skip spec part B,
 *   src/core/upsert.js's findStickySkipRoot()); also counted under `cross_source_dup` above, since the
 *   persisted shape is the same (a new row, duplicate_of the root, no queue entry) -- this is the count
 *   of that subset specifically caused by sticky-skip rather than an ordinary corroborated cross-source
 *   match.
 * @property {number} dedup_scope_separated rows whose would-be review-queue pair the relevance gate closed
 *   instead (dedup scope-gate spec A4/B3, src/core/upsert.js's scopeGateRule()): inserted as an ordinary
 *   new row with an already-resolved audit queue row; also counted under `new` above.
 * @property {number} adopted
 * @property {number} expired
 * @property {Record<string, number>} pages_by_source
 */

/**
 * Total classification of a queued (or would-have-been-queued) listing's detail-fetch outcome (spec R4
 * item 2). Every item that ever reaches finalizeListing carries exactly one of these -- there is no
 * "unclassified" state, enforced by the assertion inside finalizeListing itself.
 */
export const DETAIL_OUTCOMES = DETAIL_OUTCOME_VALUES;
const DETAIL_OUTCOME_SET = new Set(DETAIL_OUTCOMES);

/** stats counter key for each DETAIL_OUTCOMES value. */
const DETAIL_OUTCOME_STAT_KEYS = Object.freeze({
  fetched: 'detail_fetched',
  empty: 'detail_empty',
  error: 'detail_error',
  skipped_budget: 'detail_skipped_budget',
  skipped_gate: 'detail_skipped_gate',
  skipped_cancelled: 'detail_skipped_cancelled',
  not_queued: 'detail_not_queued',
});

/** stats counter for any DETAIL_OUTCOMES value (detail-block fix): blocked:* and transient get their own counters; too_short and unverified are fetched-but-unusable and count with 'empty'. @param {string} outcome */
function detailStatKey(outcome) {
  if (outcome.startsWith('blocked:')) return 'detail_blocked';
  if (outcome === 'transient') return 'detail_transient';
  if (outcome === 'too_short' || outcome === 'unverified') return 'detail_empty';
  return /** @type {Record<string, string>} */ (DETAIL_OUTCOME_STAT_KEYS)[outcome];
}

/** details_by_source bucket field for any DETAIL_OUTCOMES value. @param {string} outcome */
function detailBucketKey(outcome) {
  if (outcome.startsWith('blocked:')) return 'blocked';
  if (outcome === 'too_short' || outcome === 'unverified') return 'empty';
  return outcome;
}

/** @param {unknown} err */
function errRecord(err, source = null) {
  const f = errFields(err);
  const details = err instanceof JobSearchError ? err.details : {};
  return { source, code: f.err_code, message: f.err_message, ...(details && typeof details === 'object' ? { details } : {}) };
}

/**
 * Start time of this profile's latest run whose Gmail read was complete (finished, not a dry run, same profile
 * revision, no list_truncated and not aborted), or null. The next run's Gmail window starts there.
 * @param {any} client
 * @param {{ name: string, rev: any }} profile
 * @param {number} runId
 * @returns {Promise<Date|null>}
 */
export async function lastCompleteGmailRead(client, profile, runId) {
  const r = await client.query(
    `SELECT started_at FROM ic_scan_runs
      WHERE profile = $1 AND profile_rev IS NOT DISTINCT FROM $2 AND id < $3 AND dry_run = false AND finished_at IS NOT NULL
        AND status IN ('ok','partial') AND stats->'gmail' IS NOT NULL AND stats->'gmail'->'list_truncated' IS NULL
        AND coalesce((stats->'gmail'->>'aborted')::boolean, false) = false
      ORDER BY id DESC LIMIT 1`,
    [profile.name, profile.rev, runId],
  );
  return r.rowCount ? new Date(r.rows[0].started_at) : null;
}

/**
 * Load a profile row and apply per-run overrides.
 * @param {import('pg').ClientBase} client
 * @param {RunArgs} args
 */
async function loadProfile(client, args) {
  const r = await client.query('SELECT name, keywords, phrases, exclude_terms, locations, remote, posted_within_days, max_pages, sources, rev FROM ic_search_profiles WHERE name = $1', [args.profile]);
  if (r.rowCount === 0) throw new JobSearchError('NOT_FOUND', `profile ${args.profile} not found`, { hint: 'profiles({action:"list"}) or profiles({action:"upsert", profile:{...}})' });
  const p = r.rows[0];
  return {
    name: String(p.name),
    keywords: p.keywords ?? [],
    phrases: p.phrases ?? [],
    exclude_terms: p.exclude_terms ?? [],
    locations: p.locations ?? [],
    remote: String(p.remote ?? 'any'),
    posted_within_days: Number(args.postedWithinDays ?? p.posted_within_days ?? 7),
    max_pages: Number(args.maxPages ?? p.max_pages ?? 3),
    sources: p.sources ?? [],
    rev: String(p.rev),
  };
}

/**
 * Resolve and validate the sources for a run. Total: every name maps to a
 * known adapter with config, or the run is refused.
 * @param {string[]} names
 * @param {import('./config.js').LoadedConfig} config
 */
export function resolveSources(names, config) {
  const out = [];
  for (const raw of names) {
    if (!String(raw).trim()) continue;
    const name = normalizeSourceName(String(raw));
    const adapter = getAdapter(name);
    const cfg = config.adapters.adapters[name];
    if (!cfg) throw new JobSearchError('CONFIG_INVALID', `source ${name} has no entry in adapters.json`);
    if (!out.some((s) => s.name === name)) out.push({ name, adapter, cfg });
  }
  if (out.length === 0) throw new JobSearchError('VALIDATION', 'no sources selected', { hint: `sources: one or more of ${Object.keys(ADAPTERS).join(', ')}` });
  return out;
}

/**
 * Reap 'running' rows nothing is coming back to finish (spec item C). Two independent staleness rules,
 * either one sufficient on its own:
 *   - heartbeat_at stale (the pre-existing rule): the run's own heartbeat interval has stopped ticking.
 *   - started_at older than the run's own wall-clock cap plus 30 minutes, REGARDLESS of heartbeat_at: a
 *     heartbeat can keep ticking even while the run's main loop is wedged on a hung detail fetch (the
 *     2026-09-07 incident this fix exists for) -- a fresh heartbeat alone is not proof of real progress
 *     once a run has run well past its own cap.
 * Runs on `client` directly with no advisory lock of its own (a plain UPDATE gated only on time), so it
 * executes even while another process still holds LOCK_KEY -- the whole point is that a run hung holding
 * that lock must never be able to block itself from ever being reaped. Best-effort: a failure here is
 * logged, never thrown, so a reaper hiccup can never prevent the scan that called it from proceeding.
 * @param {import('pg').ClientBase} client
 * @param {{ heartbeatStaleMinutes: number, runTimeoutMinutes: number }} runCfg
 * @param {(f: any) => void} log
 */
async function reapStaleRuns(client, runCfg, log) {
  try {
    const reaped = await client.query(
      `UPDATE ic_scan_runs SET status = 'failed', finished_at = now(), errors = errors || '[{"code":"STALE_HEARTBEAT"}]'::jsonb
       WHERE status = 'running' AND (
         heartbeat_at < now() - ($1::int * interval '1 minute')
         OR started_at < now() - ($2::int * interval '1 minute')
       ) RETURNING id`,
      [runCfg.heartbeatStaleMinutes, runCfg.runTimeoutMinutes + 30],
    );
    if (reaped.rowCount) log({ evt: 'runs_reaped', count: reaped.rowCount });
  } catch (err) {
    log({ evt: 'reaper_failed', ...errFields(err) });
  }
}

/**
 * Run a scan. Never throws for per-source problems; run-level failures are
 * recorded on the run row and returned as {ok:false}.
 * @param {RunArgs} args
 * @param {RunDeps} deps
 * @param {RunOpts} opts
 * @returns {Promise<object>}
 */
export async function runScan(args, deps, opts) {
  const log = opts.log ?? ((f) => defaultLog.info(f));
  const progress = opts.progress ?? (() => {});
  const config = deps.config ?? loadConfig();
  const env = deps.env ?? getEnv();
  const connectDedicated = deps.connectDedicated ?? (() => defaultConnectDedicated());
  const connectSession = deps.connectSession ?? defaultConnectSession;
  const now = opts.now ?? new Date();
  const dryRun = Boolean(args.dryRun);

  // 1. explicit sources are validated before any connection (unknown names never touch the DB or the lock)
  if (args.sources && args.sources.length > 0) resolveSources(args.sources, config);

  // 2. dedicated lock client
  const client = await connectDedicated();
  let locked = false;
  let handedOff = false; // executeRun owns unlock + end once started
  try {
    // 3. reaper (spec item C): runs unconditionally, BEFORE and independent of the advisory-lock attempt
    // below. The old placement (after pg_try_advisory_lock succeeded) meant a run hung holding LOCK_KEY
    // made this code unreachable for as long as that lock was held -- every later scan trigger's own
    // pg_try_advisory_lock call is non-blocking and fails immediately, returning {status:'locked'} before
    // ever reaching the reaper, so a hung run could never be marked failed by anything but a human.
    await reapStaleRuns(client, config.adapters.run, log);

    const lockRes = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS ok', [LOCK_KEY]);
    locked = Boolean(lockRes.rows[0].ok);
    if (!locked) {
      log({ evt: 'scan_locked', trigger: opts.trigger });
      return { ok: false, status: 'locked', hint: 'another scan holds the lock; scans({action:"status", last:1}) shows it, or retry later' };
    }
    const profile = await loadProfile(client, args);
    // Relevance gate (dedup scope-gate spec A3, F12): EVERY ic_search_profiles row, loaded once per run
    // beside the run's own profile, so a listing in scope for any profile keeps its pair queued.
    const scopeProfiles = await loadScopeProfiles(client);
    const sources = resolveSources(args.sources && args.sources.length > 0 ? args.sources : profile.sources, config);

    // 4. run row
    const ins = await client.query(
      `INSERT INTO ic_scan_runs (profile, profile_rev, trigger, dry_run, config_hash, status) VALUES ($1, $2, $3, $4, $5, 'running') RETURNING id, started_at`,
      [profile.name, profile.rev, opts.trigger, dryRun, config.hash],
    );
    const runId = Number(ins.rows[0].id);
    if (opts.onRunStarted) {
      try {
        opts.onRunStarted(runId);
      } catch (err) {
        log({ evt: 'on_run_started_failed', run_id: runId, ...errFields(err) });
      }
    }
    log({ evt: 'run_started', run_id: runId, profile: profile.name, trigger: opts.trigger, dry_run: dryRun, sources: sources.map((s) => s.name).join(',') });

    const execute = () => executeRun({ client, runId, profile, scopeProfiles, sources, config, env, args, deps, opts, log, progress, now, connectSession });
    handedOff = true;
    if (args.wait === false) {
      // Detach: the lock and client are released by executeRun's finally.
      execute().catch((err) => log({ evt: 'run_detached_failed', run_id: runId, ...errFields(err) }));
      return { ok: true, run_id: runId, status: 'running', hint: `scans({action:"status", run_id:${runId}}) to poll; query_jobs({runId:${runId}}) for rows` };
    }
    return await execute();
  } finally {
    if (!handedOff) {
      if (locked) {
        try {
          await client.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK_KEY]);
        } catch {
          /* connection gone */
        }
      }
      try {
        await client.end();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * @param {{ client: import('pg').Client, runId: number, profile: any, scopeProfiles: import('./scope.js').ScopeProfile[], sources: Array<{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }>, config: import('./config.js').LoadedConfig, env: import('./config.js').Env, args: RunArgs, deps: RunDeps, opts: RunOpts, log: (f: any) => void, progress: (f: any) => void, now: Date, connectSession: any }} p
 */
async function executeRun(p) {
  const { client, runId, profile, scopeProfiles, sources, config, env, args, deps, opts, log, progress, now } = p;
  const dryRun = Boolean(args.dryRun);
  const runCfg = config.adapters.run;
  const dedupCfg = config.adapters.dedup;
  // Google re-auth policy (spec A5/A6): interactive iff explicitly set, else trigger dashboard/mcp.
  const interactive = typeof opts.interactive === 'boolean' ? opts.interactive : (opts.trigger === 'dashboard' || opts.trigger === 'mcp');
  const runStartMs = Date.now();
  const runTimeoutMs = runCfg.runTimeoutMinutes * 60000;
  /** Remaining wall clock minus a 5-minute safety margin, clamped to [1000, GOOGLE_REAUTH_TIMEOUT_MS default 600000] (spec A5). */
  function reauthTimeoutMs() {
    const remaining = runTimeoutMs - (Date.now() - runStartMs) - 5 * 60000;
    const configured = Number(env.GOOGLE_REAUTH_TIMEOUT_MS) > 0 ? Number(env.GOOGLE_REAUTH_TIMEOUT_MS) : 600000;
    return Math.max(1000, Math.min(configured, remaining));
  }
  const classifyOpts = {
    now,
    repostGapDays: dedupCfg.repostGapDays,
    titleSimilarity: dedupCfg.titleSimilarity,
    companySimilarity: dedupCfg.companySimilarity,
    postedAtCorroborationDays: dedupCfg.postedAtCorroborationDays,
  };
  const windowStart = new Date(now.getTime() - profile.posted_within_days * 86400000);
  const windowDate = windowStart.toISOString().slice(0, 10);
  // Resolved once per run (spec R2): the noise rule set and the known-adapter-name set for the terminal
  // source check, so every listing in this run is classified against the same snapshot.
  const noiseRules = config.noiseRules ?? getDefaultNoiseRules();
  const noiseKnownSources = new Set(Object.keys(config.adapters.adapters));

  /** @type {RunStats} */
  const stats = {
    fetched: 0, new: 0, updated: 0, cross_source_dup: 0, repost: 0, ambiguous: 0, errors: 0, unembedded: 0, stale_dropped: 0,
    detail_fetched: 0, detail_empty: 0, detail_error: 0, detail_skipped_budget: 0, detail_skipped_run_cap: 0, detail_skipped_gate: 0, detail_skipped_cancelled: 0, detail_not_queued: 0, detail_timeout: 0,
    detail_blocked: 0, detail_transient: 0, detail_skipped_blocked: 0, detail_blocked_by_source: {},
    detail_fit_sweep_queued: 0, detail_fit_sweep_fetched: 0,
    details_by_source: {},
    dedup_sticky_skip_merged: 0, dedup_scope_separated: 0, adopted: 0, expired: 0, pages_by_source: {},
  };
  /**
   * Shared per-source details_by_source bucket, always carrying the fit-sweep counters (spec S3) alongside
   * the six pre-existing ones -- a single creation point so every caller (the ordinary detail-queue path
   * and the fit-sweep path below) gets the identical shape rather than two independently-typed literals
   * drifting apart.
   * @param {string} name
   */
  function ensureDetailsBucket(name) {
    return (stats.details_by_source[name] ??= { fetched: 0, empty: 0, error: 0, skipped_budget: 0, skipped_gate: 0, skipped_cancelled: 0, timeout: 0, blocked: 0, transient: 0, fit_sweep_queued: 0, fit_sweep_fetched: 0 });
  }
  // Seeded with anything the caller already knew about before this run started (scan-never-skip fix): a
  // config-lock mismatch, an unlocked rubric, or a self-healed/failed Chrome launch. Each carries
  // severity:'warning' so the status computation at finalize below ignores it; a run-level failure this
  // file itself detects (SOURCE_DISABLED, BUDGET_EXCEEDED, a source's own thrown error, etc.) never sets
  // severity, so it counts toward 'partial'/'failed' exactly as before.
  /** @type {Array<{ source: string|null, code: string, message?: string, severity?: 'warning', [k: string]: any }>} */
  const errors = Array.isArray(opts.preRunWarnings) ? [...opts.preRunWarnings] : [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {any[]} */
  const rows = [];
  const seenKeys = new Set();
  let partial = false;
  let cancelled = false;
  // Wall-clock cap fix (spec item B): distinct from `cancelled` above. A genuine external cancel
  // (opts.signal, or the heartbeat loop below observing the run row flipped away from 'running') means
  // the run is truly dead and must finish 'failed'. The wall-clock cap firing is NOT that -- per the
  // unattended-run operating principle (warn and proceed, never exit 1), hitting the cap skips remaining
  // sources/detail items but still lets the run finish normally (triage, report, run_finished) with only
  // a RUN_WALLCLOCK_EXCEEDED warning, never forced to 'failed'.
  let wallclockExceeded = false;

  const controller = new AbortController();
  const signal = controller.signal;
  const timeout = setTimeout(() => {
    wallclockExceeded = true;
    controller.abort();
    errors.push({ source: null, code: 'RUN_WALLCLOCK_EXCEEDED', message: `run exceeded ${runCfg.runTimeoutMinutes} minutes`, severity: 'warning' });
  }, runCfg.runTimeoutMinutes * 60000);
  const onExternalAbort = () => {
    cancelled = true;
    controller.abort();
  };
  if (opts.signal) {
    if (opts.signal.aborted) onExternalAbort();
    else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  // Heartbeat + cancel check (scans({action:'cancel'}) flips the row to failed).
  let heartbeatBusy = false;
  const heartbeat = setInterval(async () => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    try {
      const r = await client.query(`UPDATE ic_scan_runs SET heartbeat_at = now() WHERE id = $1 AND status = 'running' RETURNING id`, [runId]);
      if (r.rowCount === 0) {
        cancelled = true;
        controller.abort();
      }
    } catch {
      /* next tick retries */
    } finally {
      heartbeatBusy = false;
    }
  }, HEARTBEAT_MS);

  const registry = buildRegistry(config);
  // Auto-apply PR B (docs/auto-apply-spec.md): the OPPORTUNISTIC half of apply-target resolution -- a
  // SEPARATE, host-only-gate registry (never a relaxation of `registry` above; see probe-registry.js's own
  // doc comment) built once per run, plus a per-source, per-run counter enforcing
  // config/auto-apply.json's probeCapPerSource. Only ever consulted from finalizeListing/
  // maybeSaveApplyTarget below, and only when an adapter's fetchDetail returned an apply-target hint.
  const probeRegistry = buildScanProbeRegistry(config);
  /** @type {Map<string, number>} */
  const probeCountBySource = new Map();
  /**
   * @param {string} sourceName
   * @param {number} listingId
   * @param {import('./normalize.js').NormalizedListing} rec
   * @param {import('./apply-target-persist.js').ApplyDetail} applyDetail
   */
  async function maybeSaveApplyTarget(sourceName, listingId, rec, applyDetail) {
    const used = probeCountBySource.get(sourceName) ?? 0;
    if (used >= config.autoApply.probeCapPerSource) return;
    try {
      const cur = await client.query('SELECT apply_probed_at, probe_attempts FROM ic_job_listings WHERE id = $1', [listingId]);
      if (cur.rowCount === 0) return;
      const listingState = {
        id: listingId, url: null, url_normalized: rec.url_normalized,
        apply_probed_at: cur.rows[0].apply_probed_at, probe_attempts: Number(cur.rows[0].probe_attempts ?? 0),
      };
      const result = await persistApplyTargetForListing(client, listingState, applyDetail, {
        probeRegistry, reprobeAfterHours: config.autoApply.reprobeAfterHours, now, dryRun: false, fetch: deps.fetch, lookup: deps.lookup,
      });
      if (result.outcome === 'resolved' || result.outcome === 'unresolved') probeCountBySource.set(sourceName, used + 1);
    } catch (err) {
      log({ evt: 'apply_target_persist_failed', source: sourceName, listing_id: listingId, ...errFields(err) });
    }
  }
  /** @type {import('../browser/session.js').Session|null} */
  let session = null;
  let sessionFailed = false;
  /** @type {Map<string, import('../browser/capability.js').Capability>} */
  const caps = new Map();
  /** Raw Playwright page behind each cached capability above (scan-hang-timeouts fix, spec item A): kept
   * in a parallel map, keyed the same as `caps`, purely so a detail-fetch hard timeout can forcibly close
   * and drop the page for one source without capability.js ever exposing the page itself to an adapter. */
  /** @type {Map<string, import('playwright-core').Page>} */
  const capPages = new Map();
  /** @type {Map<string, import('./ratelimit.js').RateLimiter>} */
  const capLimiters = new Map();
  /**
   * Sources currently draining their detail queue (detail-pacing fix, spec item 2): capFor()'s shared
   * capability object is built once per source and reused across BOTH the list pass and the detail pass
   * (the adapter calls ctx.capFor(source) from inside both search() and fetchDetail()), so the onPage hook
   * cannot be fixed at construction time -- it has to check, on every navigation, whether THIS call is
   * happening during the source's detail pass and pick limiter.wait() vs limiter.waitDetail()
   * accordingly. Toggled around the runDetailPass() call below, never read from anywhere else.
   * @type {Set<string>}
   */
  const detailPhaseSources = new Set();

  async function getSession() {
    if (session) return session;
    if (sessionFailed) return null;
    try {
      session = await p.connectSession({ cdpUrl: env.SCAN_CDP_URL });
      // Apply pipeline slice 5 fix (orchestrator review): reconcile CDP targets a crashed apply run left
      // open in this SAME shared scan Chrome, using the SAME stable marker file src/apply/worker.js
      // writes to (applyTargetMarkerPath). This must run at the start of every scan session too, not only
      // every apply run -- otherwise a crashed apply page sits alongside whatever pages this scan run
      // opens indefinitely, until an operator notices. Deliberately a SEPARATE try/catch from the one
      // around this whole function: reconcileTargets() only ever closes target ids it reads back from
      // that one marker file (never an arbitrary open page), and any failure here is swallowed and logged
      // rather than marking the scan Chrome itself unavailable -- a target-reconcile hiccup is pure
      // housekeeping, not a reason to degrade this scan to 'partial'.
      try {
        await session.reconcileTargets(applyTargetMarkerPath(env.JOBSEARCH_LOG_DIR));
      } catch (err) {
        log({ evt: 'scan_target_reconcile_failed', ...errFields(err) });
      }
      await session.reconcile();
      return session;
    } catch (err) {
      sessionFailed = true;
      errors.push(errRecord(err));
      partial = true;
      log({ evt: 'browser_unavailable', ...errFields(err) });
      return null;
    }
  }

  /**
   * One rate limiter per browser source, built from that source's
   * configured delayMs (spec section 4 applies to browser navigation the
   * same as it does to fetchText; a source with no resolved config here is a
   * defect in the caller, so it throws rather than skip the delay silently).
   * exec boards call capFor with a per-board key (`exec:<slug>`, see
   * adapters/exec-generic.js) that never appears in the resolved `sources`
   * list itself (only the base `exec` entry does); the limiter is still
   * cached and keyed per exec:<slug> (each board is its own page and its own
   * wait chain, same granularity as capFor's own `caps` map), but its
   * delayMs config is read from the shared `exec` adapter entry, matching
   * the same source-vs-exec: fallback used elsewhere in this file
   * (expiryPass's `source LIKE 'exec:%'`, fetchDetailForRow's `startsWith`).
   * @param {string} source
   */
  function limiterFor(source) {
    const existing = capLimiters.get(source);
    if (existing) return existing;
    const cfgName = source.startsWith('exec:') ? 'exec' : source;
    const s = sources.find((x) => x.name === cfgName);
    if (!s) throw new JobSearchError('INTERNAL', `capFor: no resolved config for source ${source}`, { details: { source } });
    const limiter = makeRateLimiter({ delayMs: s.cfg.delayMs, detailDelayMs: s.cfg.detailDelayMs, backoff: runCfg.backoff, sleep: deps.sleep, random: deps.random });
    capLimiters.set(source, limiter);
    return limiter;
  }

  /** @param {string} source */
  async function capFor(source) {
    const existing = caps.get(source);
    if (existing) return existing;
    const s = await getSession();
    if (!s) return null;
    const page = await s.attachPage({ signal });
    const limiter = limiterFor(source);
    // detail-pacing fix (spec item 2): list-page navigations pace on limiter.wait() (delayMs); anything
    // that happens while this source is draining its detail queue (detailPhaseSources, toggled around
    // runDetailPass below) paces on limiter.waitDetail() (detailDelayMs, falling back to delayMs) instead.
    const cap = makeCapability(page, {
      registry, source, signal, lookup: deps.lookup, policyFor: (/** @type {any} */ pg) => s.policyFor(pg),
      onPage: () => (detailPhaseSources.has(source) ? limiter.waitDetail(source, signal) : limiter.wait(source, signal)),
    });
    caps.set(source, cap);
    capPages.set(source, page);
    return cap;
  }

  /**
   * Forcibly close and drop the cached page/capability for one source (spec item A): the only way to
   * actually interrupt Playwright's context.cookies()/page.goto() once they are in flight, since neither
   * accepts nor honors an AbortSignal. Closing the page typically also makes an abandoned in-flight call
   * on it settle (Playwright rejects pending protocol commands on a closed page), but that page or its
   * whole browser may be just as wedged as the call that timed out -- so this close is itself capped at
   * 10s; past that, the caller abandons the rest of this source's detail queue rather than risk hanging
   * again on the very thing that would not close. The next call to capFor(source) builds a brand new page.
   * @param {string} source
   * @returns {Promise<boolean>} true when teardown completed within the 10s budget (or there was nothing to close)
   */
  async function teardownCapability(source) {
    caps.delete(source);
    const page = capPages.get(source);
    capPages.delete(source);
    if (!page) return true;
    const closed = (async () => {
      try {
        await page.close();
      } catch {
        /* already gone, or the close itself failed -- either way nothing left to reuse */
      }
      return true;
    })();
    return Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve(false), 10000))]);
  }

  /**
   * Per-capability Google health (sql/029). Skipped on a dry run; a failure here is logged and never fails the scan.
   * @param {import('./google-capability.js').CapabilityOutcome[]} outcomes
   */
  async function recordCapabilitySafe(outcomes) {
    if (dryRun || outcomes.length === 0) return;
    try {
      await recordCapabilityOutcomes(client, outcomes, new Date());
    } catch (err) {
      log({ evt: 'google_capability_record_failed', run_id: runId, ...errFields(err) });
    }
  }

  /**
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @returns {import('../adapters/base.js').AdapterCtx}
   */
  function makeCtx(s) {
    const limiter = makeRateLimiter({ delayMs: s.cfg.delayMs, backoff: runCfg.backoff, sleep: deps.sleep, random: deps.random });
    const caps_ = { dailyPages: s.cfg.dailyPages, dailyDetails: s.cfg.dailyDetails };
    const reserve = deps.reserveBudget ?? reserveBudget;
    // Per-run page cap (spec R5.1: Indeed's list pages per run drop to a config cap, default 12,
    // regardless of how many queries the profile plans). Independent of and in addition to the daily
    // budget below; reuses the same BUDGET_EXHAUSTED code so the scheduler/adapter stop this source the
    // same way they already do for the daily cap.
    let pagesThisRun = 0;
    const reserveReload = makeReloadReserver(s.name);
    /** @type {import('../adapters/base.js').AdapterCtx['fetchText']} */
    const fetchText = async (url, o = {}) => {
      const method = o.method ?? 'GET';
      let host = '';
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        throw new JobSearchError('URL_REJECTED', 'url refused: invalid_url');
      }
      const res = await limiter.withRetry(host, async () => {
        const r = await guardedFetch(url, registry, {
          method,
          headers: { 'user-agent': USER_AGENT, accept: 'application/json, text/html;q=0.9', ...(o.headers ?? {}) },
          body: o.body,
          source: o.source ?? s.name,
          fetch: deps.fetch,
          lookup: deps.lookup,
          signal,
          timeoutMs: 30000,
        });
        log({ evt: 'fetch', source: s.name, host, method, status: r.status, hops: r.hops, bytes: r.text.length });
        return r;
      }, { signal, onRetry: (f) => log({ evt: 'fetch_retry', source: s.name, host, ...f }) });
      return { status: res.status, url: res.url, text: res.text, contentType: res.contentType };
    };
    return {
      signal,
      now,
      windowStart,
      // Gmail reads its whole window up to its own ceiling; the profile's browser-board maxPages never applies.
      maxPages: s.name === 'gmail' ? GMAIL_MAX_PAGES : Math.max(1, Math.min(profile.max_pages, s.cfg.maxPagesPerQuery)),
      fetchText,
      async fetchJson(url, o = {}) {
        const r = await fetchText(url, { ...o, headers: { accept: 'application/json', ...(o.headers ?? {}) } });
        let json = null;
        try {
          json = JSON.parse(r.text);
        } catch {
          json = null;
        }
        return { status: r.status, url: r.url, json };
      },
      async reservePage() {
        const perRunCap = s.cfg.maxPagesPerRun;
        if (typeof perRunCap === 'number' && pagesThisRun >= perRunCap) {
          throw new JobSearchError('BUDGET_EXHAUSTED', `per-run page cap (${perRunCap}) reached for ${s.name}`, { details: { source: s.name, cap: perRunCap, scope: 'run' } });
        }
        const r = await reserve(client, s.name, { pages: 1 }, caps_, now);
        if (!r.ok) throw new JobSearchError('BUDGET_EXHAUSTED', `daily page budget exhausted for ${s.name}`, { details: { source: s.name, remaining_pages: r.remainingPages } });
        pagesThisRun++;
      },
      // A hydration reload (LinkedIn): bounded per run, reserves no page budget (the page was already paid for).
      reserveReload,
      async reserveDetail() {
        const r = await reserve(client, s.name, { details: 1 }, caps_, now);
        if (!r.ok) throw new JobSearchError('BUDGET_EXHAUSTED', `daily detail budget exhausted for ${s.name}`, { details: { source: s.name, remaining_details: r.remainingDetails } });
      },
      capFor,
      config,
      env: { GOOGLE_TOKEN_FILE: env.GOOGLE_TOKEN_FILE },
      interactive,
      // Personal mail intake (sql/029): the ids the Gmail intake pass can skip. Gmail only.
      ...(s.name === 'gmail' ? { lastCompleteGmailRead: () => lastCompleteGmailRead(client, profile, runId) } : {}),
      ...(s.name === 'gmail' ? { mailIntakeKnown: (/** @type {string} */ rulesVersion) => loadKnownMailIds(client, rulesVersion) } : {}),
      // LinkedIn diagnosability: a sanitized snapshot of any wall / unrecognized / end-of-results page,
      // under the gitignored logs tree, capped per run inside the saver.
      ...(s.name === 'linkedin' && env.JOBSEARCH_LOG_DIR ? { saveSnapshot: createSnapshotSaver({ dir: path.join(env.JOBSEARCH_LOG_DIR, 'linkedin-snapshots'), runId }) } : {}),
      // Spec A5/A8: bound so an adapter never sees tokenFile/timeoutMs/signal wiring. Only meaningful
      // when `interactive` is true -- the unattended policy (spec A6) is handled entirely around the
      // source loop below, never through this ctx method.
      async reauthGoogle() {
        const doReauth = deps.reauthorizeGoogle ?? reauthorizeGoogle;
        // Production default: actually pop the OS browser (dashboard-triggered runs are interactive by
        // default -- someone needs to SEE the consent tab). Tests always inject deps.openUrl instead.
        // Launch the SHORT loopback start URL (the helper's /start 302s to the consent URL), never the
        // ~2800-char consent URL itself: a rejection (e.g. url_too_long) is logged by reauthorizeGoogle
        // and the run proceeds (unattended: warn and proceed).
        const doOpenUrl = deps.openUrl ?? makeStartUrlLauncher({ spawnImpl: deps.spawn ?? defaultSpawn, platform: process.platform });
        return doReauth({
          tokenFile: env.GOOGLE_TOKEN_FILE,
          redirectUris: resolveRedirectUris(env.GOOGLE_OAUTH_REDIRECT_URIS),
          timeoutMs: reauthTimeoutMs(),
          signal,
          openUrl: doOpenUrl,
          log: (f) => log({ source: s.name, evt: 'google_reauth', ...f }),
          now,
        });
      },
      log: (f) => log({ source: s.name, ...f }),
    };
  }

  const lookups = makePgLookups(client);

  // ---- Detail-block handling (detail-block fix, S5/S6) ----
  /** Sources whose detail fetches are stopped for the rest of this run (a block was observed or their detail backoff is active). */
  const blockedDetailSources = new Set();
  let indeedPingedThisRun = false;
  const verify = createVerifyCoordinator({
    interactive,
    capFor,
    sleep: (ms) => (deps.sleep ? deps.sleep(ms, signal) : new Promise((resolve) => setTimeout(resolve, ms))),
    signal,
    log,
    async notify(source, message) {
      const entry = { source, code: 'DETAIL_VERIFICATION_NEEDED', severity: /** @type {const} */ ('warning'), message };
      errors.push(entry);
      progress({ run_id: runId, source, notice: message });
      if (source === 'indeed' && parkApplies() && !indeedPingedThisRun) {
        // Nobody is watching a scheduled run: reuse the existing phone ping so the owner knows to click.
        indeedPingedThisRun = true;
        const ping = await pingIndeedWaiting({ configDir: config.configDir, signal, run: deps.indeedPingRun });
        if (!ping.ok) log({ evt: 'indeed_ping_failed', run_id: runId, reason: ping.reason });
      }
      if (!dryRun) {
        try {
          await client.query("UPDATE ic_scan_runs SET errors = coalesce(errors, '[]'::jsonb) || $2::jsonb WHERE id = $1 AND status = 'running'", [runId, JSON.stringify([entry])]);
        } catch {
          /* the in-memory entry still lands in the finalize write */
        }
      }
    },
  });

  /**
   * Classify an adapter's fetchDetail result together with the page signals it gathered.
   * @param {any} d
   * @param {string} source
   * @param {string|null|undefined} url
   */
  function classifyFetchedDetail(d, source, url) {
    const sig = d && d.detailSignals ? d.detailSignals : {};
    return classifyDetail({ text: d ? d.description : null, url: sig.url ?? url ?? null, source, httpStatus: sig.httpStatus ?? null, cfMitigated: sig.cfMitigated ?? null, wallSignals: sig.wallSignals ?? null });
  }

  /**
   * True when this source's detail fetches are stopped: blocked earlier this run, or its separate
   * '<source>:detail' backoff (never the source's own list/apply wall state) is active.
   * @param {{ name: string }} s
   */
  async function detailLatched(s) {
    if (blockedDetailSources.has(s.name)) return true;
    const en = await sourceEnabled(client, detailWallKey(s.name), now);
    if (!en.enabled) {
      blockedDetailSources.add(s.name);
      return true;
    }
    return false;
  }

  // ---- Indeed verification park (sql/032) ----
  const INDEED_WAITING_MESSAGE = 'Indeed is waiting for your click.';
  let indeedParkedThisRun = false;

  function pushIndeedWaitingWarning() {
    errors.push({ source: 'indeed', code: 'INDEED_WAITING_FOR_CLICK', severity: /** @type {const} */ ('warning'), message: INDEED_WAITING_MESSAGE });
  }

  /** True for an unattended, real run: the only case that parks. Interactive runs pop and wait instead. */
  function parkApplies() {
    return !interactive && !dryRun;
  }

  /**
   * Park Indeed on a verification challenge: record where, leave that one tab open, make no further Indeed
   * requests this run, add the report line, and send one phone ping. No wall is recorded.
   * @param {string|null|undefined} url
   */
  async function parkIndeed(url) {
    if (indeedParkedThisRun) return;
    indeedParkedThisRun = true;
    blockedDetailSources.add('indeed');
    let targetId = null;
    try {
      const page = capPages.get('indeed');
      if (page && session) targetId = await session.targetIdOf(page);
      if (targetId) session?.keepOpen(targetId);
    } catch (err) {
      log({ evt: 'indeed_park_target_failed', run_id: runId, ...errFields(err) });
    }
    try {
      await client.query(
        `INSERT INTO ic_source_state (source, parked_at, park_url, park_target_id) VALUES ('indeed', now(), $1, $2)
         ON CONFLICT (source) DO UPDATE SET parked_at = now(), park_url = $1, park_target_id = $2`,
        [url ?? null, targetId],
      );
    } catch (err) {
      log({ evt: 'indeed_park_record_failed', run_id: runId, ...errFields(err) });
    }
    pushIndeedWaitingWarning();
    log({ evt: 'indeed_parked', run_id: runId, url: url ?? null, target_id: targetId });
    if (!indeedPingedThisRun) {
      indeedPingedThisRun = true;
      const ping = await pingIndeedWaiting({ configDir: config.configDir, signal, run: deps.indeedPingRun });
      if (!ping.ok) log({ evt: 'indeed_ping_failed', run_id: runId, reason: ping.reason });
    }
  }

  /** True when an earlier run parked Indeed and nobody has re-enabled it. */
  async function indeedIsParked() {
    const r = await client.query("SELECT parked_at FROM ic_source_state WHERE source = 'indeed'");
    return r.rowCount > 0 && r.rows[0].parked_at !== null;
  }

  /** @param {string} source @param {string} reason */
  function countBlocked(source, reason) {
    const by = (stats.detail_blocked_by_source[source] ??= {});
    by[reason] = (by[reason] ?? 0) + 1;
  }

  /**
   * A detail fetch came back blocked:*. Interactive runs get one verification pop per source (S6); on
   * 'cleared' the fetch is retried once. Whatever remains blocked stops this source's detail fetches for
   * the run and records ONE wall under the separate '<source>:detail' key (S5). Never touches the
   * source's own wall state.
   * @param {{ name: string }} s
   * @param {any} r the blocked result
   * @param {() => Promise<any>} refetch
   * @param {string|null|undefined} url
   */
  async function handleDetailBlock(s, r, refetch, url) {
    let cur = r;
    countBlocked(s.name, String(cur.outcome).slice('blocked:'.length));
    const verdict = await verify.onBlocked(s.name, { url: url ?? null, reason: String(cur.outcome) });
    if (verdict === 'cleared') {
      const again = await refetch();
      if (!again.abandonRest && !again.cutByCap && isBlockedClass(again.outcome)) {
        countBlocked(s.name, String(again.outcome).slice('blocked:'.length));
        verify.markDeferred(s.name);
        cur = again;
      } else {
        return again;
      }
    }
    if (s.name === 'indeed' && cur.outcome === 'blocked:indeed_verification' && parkApplies()) {
      await parkIndeed(url);
      return cur;
    }
    if (!blockedDetailSources.has(s.name)) {
      blockedDetailSources.add(s.name);
      if (!dryRun) {
        const w = await recordWall(client, detailWallKey(s.name), null, { kind: 'detail_blocked', detail: String(cur.outcome).slice(0, 120), runId });
        log({ evt: 'detail_blocked', run_id: runId, source: s.name, reason: cur.outcome, consecutive: w.consecutiveWalls });
      }
    }
    return cur;
  }

  /**
   * Persist one classified listing (insert/update, stats, response row, log). Shared by the immediate path
   * (a row not eligible for a detail fetch) and the sorted detail pass below (spec R4).
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @param {import('../adapters/base.js').ListingEvent} ev
   * @param {import('./normalize.js').NormalizedListing} rec
   * @param {import('./dedup.js').Decision} decision
   * @param {number} ps
   * @param {number} psRaw
   * @param {string} noiseClass
   * @param {string} detailOutcome one of DETAIL_OUTCOMES (spec R4 item 2's total classification); asserted below
   * @param {import('./apply-target-persist.js').ApplyDetail|null} [applyDetail] auto-apply PR B: set only
   *   when this row went through a detail fetch AND the adapter returned an apply-target hint
   * @param {{ text: string|null, cls: string }|null} [rejected] detail-block fix: fetched text that classified non-ok; never stored, audited by upsert.js once the row id is known
   */
  async function finalizeListing(s, ev, rec, decision, ps, psRaw, noiseClass, detailOutcome, applyDetail = null, rejected = null) {
    // Total classification, enforced (spec R4 item 2): every item reaching this function carries one of
    // DETAIL_OUTCOMES, never undefined -- a caller passing anything else is a bug in THIS file, not a
    // runtime data problem, so this throws unconditionally rather than only under NODE_ENV=test.
    assert.ok(DETAIL_OUTCOME_SET.has(detailOutcome), `finalizeListing: detailOutcome must be one of ${DETAIL_OUTCOMES.join('|')}, got ${JSON.stringify(detailOutcome)}`);
    /** @type {any} */ (stats)[detailStatKey(detailOutcome)]++;
    if (detailOutcome !== 'not_queued') {
      const bucket = ensureDetailsBucket(s.name);
      /** @type {any} */ (bucket)[detailBucketKey(detailOutcome)]++;
    }
    const detailSkipped = detailOutcome === 'skipped_budget';
    /** @type {{ id: number|null, outcome: string, queued: number|null, branch: string, status?: string|null, stickySkipMerged?: boolean }} */
    let applied;
    if (dryRun) {
      // A dry run never reaches applyDecision/findStickySkipRoot (no DB writes at all in dry-run mode),
      // so `status` here is decision.js's own pre-persistence approximation, same as before sticky-skip
      // existed -- it cannot reflect a sticky-skip merge a live run might have made instead.
      applied = {
        id: null, outcome: decision.outcome, queued: decision.queue ? -1 : null, branch: decision.branch,
        status: decision.outcome === 'ambiguous' ? 'review' : decision.inherit?.status ?? null,
      };
    } else {
      let embedding = null;
      if (decision.outcome !== 'update') {
        const e = await embedSafe([embeddingText({ title: rec.title, company: rec.company, notes: null })], { ollamaUrl: env.OLLAMA_URL, model: env.OLLAMA_MODEL, fetch: deps.fetch });
        embedding = e.literals[0];
        if (e.unembedded) {
          stats.unembedded += e.unembedded;
          if (e.warning && !warnings.includes(e.warning)) warnings.push(e.warning);
        }
      }
      applied = await withTransaction(client, (c) => applyDecision(c, rec, decision, {
        runId, pageIndex: ev.pageIndex, searchProfile: profile.name, profileRev: profile.rev,
        // stickyFloor (auto-skip-sticky spec): same config source triage.js reads (config/triage.json's
        // deterministic.floor, default 40), so findStickySkipRoot/findStickySkipRootForSameRow gate an
        // auto-actor STICKY-ELIGIBLE root on this row's own already-computed prescore (`ps` above)
        // against the SAME floor auto-triage itself would use to decide skip_low.
        prescore: ps, prescoreRaw: psRaw, noiseClass, detailSkipped, detailOutcome, rejectedDescription: rejected, embedding, now, stickyFloor: config.triage.deterministic.floor,
        // Relevance gate (dedup scope-gate spec A3, F11): the prescore floor is the same triage floor;
        // the fit floor is scope.js's own SCOPE_FIT_FLOOR constant, never this value.
        scopeProfiles, scopePrescoreFloor: config.triage.deterministic.floor,
      }));
    }
    if (!dryRun && applyDetail && applied.id) await maybeSaveApplyTarget(s.name, applied.id, rec, applyDetail);
    if (applied.outcome === 'update') stats.updated++;
    else if (applied.outcome === 'new') stats.new++;
    else if (applied.outcome === 'cross_source_dup') stats.cross_source_dup++;
    else if (applied.outcome === 'repost') stats.repost++;
    else if (applied.outcome === 'ambiguous') stats.ambiguous++;
    if (applied.stickySkipMerged) stats.dedup_sticky_skip_merged++;
    if (applied.scopeSeparated) {
      stats.dedup_scope_separated++;
      log({ evt: 'dedup_scope_separated', run_id: runId, source: rec.source, id: applied.id, rule: applied.scopeRule ?? null, prescore: ps });
    }
    rows.push({
      id: applied.id,
      title: rec.title,
      company: rec.company,
      location: rec.location,
      remote_mode: rec.remote_mode,
      posted_at: rec.posted_at,
      salary_min: rec.salary_min,
      salary_max: rec.salary_max,
      prescore: ps,
      noise_class: noiseClass,
      status: applied.status ?? null,
      source: rec.source,
      outcome: applied.outcome,
    });
    log({ evt: 'listing', run_id: runId, source: rec.source, outcome: applied.outcome, branch: applied.branch, id: applied.id, prescore: ps, url_normalized: rec.url_normalized });
  }

  /**
   * Attempt one detail fetch and re-derive prescore/noise/classification from the fetched description
   * (spec R4 item 2). Returns a total classification of what happened -- 'fetched' (description length
   * >= DETAIL_MIN_CHARS), 'empty' (fetch ran but the description was falsy or too short), 'error' (a
   * non-budget throw from the adapter), or 'skipped_budget' (BUDGET_EXHAUSTED mid-source) -- alongside
   * the (possibly unchanged) rec/decision/ps/psRaw/noiseClass.
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @param {import('../adapters/base.js').AdapterCtx} ctx
   * @param {import('../adapters/base.js').ListingEvent} ev
   * @param {import('./normalize.js').NormalizedListing} rec
   */
  async function tryFetchDetail(s, ctx, ev, rec) {
    /** @type {any} */
    let d = null;
    try {
      d = await s.adapter.fetchDetail({ url: ev.listing.url, url_normalized: rec.url_normalized, external_id: rec.external_id, source: rec.source }, ctx);
    } catch (err) {
      if (err instanceof JobSearchError && err.code === 'CANCELLED') throw err;
      if (err instanceof JobSearchError && err.code === 'BUDGET_EXHAUSTED') {
        // Budget ran out mid-source (spec R4.2, decision 22): this row (and the rest of the sorted queue
        // behind it) is still persisted, just without a description, rather than aborting the source.
        return { outcome: 'skipped_budget', applyDetail: null };
      }
      warnings.push(`detail fetch failed for ${rec.source} ${rec.external_id ?? ''}: ${errFields(err).err_code}`);
      return { outcome: 'error', applyDetail: null };
    }
    // Auto-apply PR B: capture whatever apply-target hint the adapter returned, REGARDLESS of whether the
    // description fetch itself succeeded -- an adapter whose own listing URL already IS the apply page
    // (greenhouse/workday/dayforce) still has something worth persisting opportunistically even when the
    // description fetch failed. `applyDetail` is null when the adapter returned none of the new optional
    // fields at all (the legacy `{ description }`-only shape), so a caller that never widened its adapter
    // sees no behavior change whatsoever.
    const applyDetail = d && (d.externalApplyUrl !== undefined || d.easyApplyOnly !== undefined || d.applyProbe !== undefined)
      ? { externalApplyUrl: d.externalApplyUrl ?? null, easyApplyOnly: Boolean(d.easyApplyOnly), applyProbe: d.applyProbe ?? null }
      : null;
    // Detail-block fix: classify the fetched text together with the adapter's page signals BEFORE it can
    // become a description (a Cloudflare or Indeed verification page used to be stored as one).
    const cls = d ? classifyFetchedDetail(d, rec.source, ev.listing.url) : 'empty';
    if (d && cls === 'ok') {
      const rec2 = normalizeListing({ ...ev.listing, description: d.description });
      const psRaw2 = prescore(rec2, profile);
      const noiseClass2 = classifyNoise(rec2, { rules: noiseRules, knownSources: noiseKnownSources });
      const ps2 = weightedPrescore(psRaw2, noiseClass2, { rules: noiseRules });
      const decision2 = await classify(rec2, lookups, classifyOpts);
      return { outcome: 'fetched', rec: rec2, decision: decision2, ps: ps2, psRaw: psRaw2, noiseClass: noiseClass2, applyDetail };
    }
    if (d && cls !== 'empty') return { outcome: cls, applyDetail, rejected: d.description ? { text: String(d.description), cls } : null };
    // A reason of 'not_found' (item 6 follow-up fix, linkedin.js's source B: the listing is confirmed
    // gone -- 404/410 or the equivalent goto-throw shape) is classified 'error' rather than 'empty': the
    // resource itself failed to resolve, not merely "fetched but nothing useful came back." Both outcomes
    // increment detail_attempts identically (upsert.js's SQL CASE), so this only changes which report-facing
    // counter it lands in, never the retry-cap behavior.
    if (d && d.reason === 'not_found') return { outcome: 'error', applyDetail };
    return { outcome: 'empty', applyDetail };
  }

  /**
   * Wrap tryFetchDetail in a hard per-item timeout and make it observe the run's own abort signal
   * immediately (spec items A and B/F4). Playwright's cookies()/goto() calls inside an adapter's
   * fetchDetail cannot be cancelled once started -- the incident this exists for was exactly that: a hung
   * LinkedIn detail fetch that never resolved and never rejected, leaving the run's heartbeat ticking
   * forever with nothing downstream re-checking the abort signal mid-fetch. A bare Promise.race would
   * just abandon that hung promise forever (never freeing the wedged page); this instead tears down and
   * drops the source's cached page/capability on either trigger, so the NEXT queued item always gets a
   * fresh page.
   *
   * Three possible shapes come back:
   *   - the normal tryFetchDetail() result (whatever finished first)
   *   - `{ cutByCap: true }` when the run's OWN abort signal fired mid-fetch (the wall-clock cap, or a
   *     genuine external cancel) -- the caller finalizes this item exactly like the next loop iteration's
   *     signal.aborted check would (outcome 'skipped_cancelled')
   *   - `{ abandonRest: true, outcome }` when the source's page/context would not close within 10s of the
   *     timeout/cap firing -- the caller finalizes THIS item with `outcome` and gives up on the rest of
   *     this source's queue, since retrying on a browser that will not even close is not worth the risk of
   *     hanging again.
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @param {import('../adapters/base.js').AdapterCtx} ctx
   * @param {import('../adapters/base.js').ListingEvent} ev
   * @param {import('./normalize.js').NormalizedListing} rec
   */
  async function tryFetchDetailWithTimeout(s, ctx, ev, rec) {
    const timeoutMs = typeof s.cfg.detailFetchTimeoutMs === 'number' ? s.cfg.detailFetchTimeoutMs : runCfg.detailFetchTimeoutMs;
    /** @type {'timeout'|'cap'|null} */
    let cutReason = null;
    let settled = false;
    const cutPromise = new Promise((resolve) => {
      const finish = (/** @type {'timeout'|'cap'} */ reason) => {
        if (settled) return;
        settled = true;
        cutReason = reason;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(undefined);
      };
      const onAbort = () => finish('cap');
      const timer = setTimeout(() => finish('timeout'), timeoutMs);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    const fetchPromise = tryFetchDetail(s, ctx, ev, rec);
    const raced = await Promise.race([
      fetchPromise.then((result) => ({ cut: false, result })),
      cutPromise.then(() => ({ cut: true })),
    ]);
    if (!raced.cut) {
      settled = true;
      return raced.result;
    }
    // Timed out or cut by the run's own abort signal: tryFetchDetail's promise is now abandoned -- there
    // is no way to cancel Playwright's underlying call, so it is never awaited again. A no-op catch keeps
    // an eventual late rejection from the wedged call from surfacing as an unhandled rejection.
    fetchPromise.catch(() => {});
    const torndown = await teardownCapability(s.name);
    if (!torndown) {
      return { abandonRest: true, outcome: /** @type {const} */ (cutReason === 'timeout' ? 'error' : 'skipped_cancelled') };
    }
    if (cutReason === 'cap') return { cutByCap: true };
    warnings.push(`detail fetch timed out for ${rec.source} ${rec.external_id ?? ''} after ${timeoutMs}ms (DETAIL_TIMEOUT)`);
    const bucket = ensureDetailsBucket(s.name);
    bucket.timeout++;
    stats.detail_timeout++;
    return { outcome: 'error', applyDetail: null };
  }

  /**
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @param {import('../adapters/base.js').AdapterCtx} ctx
   * @param {import('../adapters/base.js').ListingEvent} ev
   * @param {Array<{ ev: import('../adapters/base.js').ListingEvent, rec: import('./normalize.js').NormalizedListing, decision: import('./dedup.js').Decision, ps: number, psRaw: number, noiseClass: string, seq: number }>} detailQueue
   * @param {() => number} nextSeq
   */
  async function processListing(s, ctx, ev, detailQueue, nextSeq) {
    const rec = normalizeListing(ev.listing);
    const key = `${rec.source}|${rec.external_id ?? rec.url_normalized ?? rec.dedup_hash}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    stats.fetched++;
    const psRaw = prescore(rec, profile);
    const noiseClass = classifyNoise(rec, { rules: noiseRules, knownSources: noiseKnownSources });
    const ps = weightedPrescore(psRaw, noiseClass, { rules: noiseRules });
    const decision = await classify(rec, lookups, classifyOpts);
    // Detail fetch eligibility (spec R4.1, item 2, decision 20 extended): prescore gate (per-source
    // override) as before, plus a retry gate for outcome 'update' (decision made for this fix: a listing
    // re-seen on a later scan is now ALSO eligible -- as a RETRY -- when its existing stored
    // detail_outcome is not already 'fetched' and its detail_attempts is below detailMaxAttempts;
    // decision.target already carries both columns, since LISTING_COLUMNS was extended to select them,
    // so no extra read is needed here). cross_source_dup and repost never queue, same as before this fix.
    // Eligible rows are queued here (spec R4.1: "collecting list results for the source first") instead
    // of fetched inline; the whole source's queue is sorted by prescore descending once list collection
    // for the source finishes (runDetailPass below) so budget is spent on the highest-value rows first,
    // not in page-arrival order.
    const detailGate = s.cfg.detailFetchMinPrescore ?? runCfg.detailFetchMinPrescore;
    const newOrAmbiguous = decision.outcome === 'new' || decision.outcome === 'ambiguous';
    let retryEligible = true;
    if (decision.outcome === 'update' && decision.target) {
      const maxAttempts = s.cfg.detailMaxAttempts ?? runCfg.detailMaxAttempts;
      const storedOutcome = decision.target.detail_outcome ?? null;
      const storedAttempts = decision.target.detail_attempts ?? 0;
      retryEligible = storedOutcome !== 'fetched' && storedAttempts < maxAttempts;
    }
    const queueableOutcome = newOrAmbiguous || decision.outcome === 'update';
    const eligible = Boolean(s.adapter.fetchDetail) && !rec.description && queueableOutcome && ps >= detailGate && retryEligible;
    if (eligible) {
      detailQueue.push({ ev, rec, decision, ps, psRaw, noiseClass, seq: nextSeq() });
      return;
    }
    // skipped_gate is deliberately scoped to new/ambiguous only (spec R4 item 2's literal wording): an
    // 'update' row that misses the gate, or fails the retry check above, is 'not_queued' instead -- it
    // was never a first-time candidate for this source's report-facing "skipped for budget/gate" count.
    const detailOutcome = Boolean(s.adapter.fetchDetail) && newOrAmbiguous && ps < detailGate ? 'skipped_gate' : 'not_queued';
    await finalizeListing(s, ev, rec, decision, ps, psRaw, noiseClass, detailOutcome);
  }

  /**
   * Phase 2 (spec R4): drain one source's detail queue in descending prescore order (tie-break: posted_at
   * desc nulls last, then arrival sequence asc -- decision 19's "id asc", read as arrival order since a
   * queued 'new' row has no id yet). Ordering is a FIXED snapshot taken once here (decision 21): a row's
   * prescore can change after its own detail fetch, but that never re-sorts the rest of the queue.
   *
   * Runs to completion (or throws CANCELLED) independent of whatever the list pass that fed it did (spec
   * item 1): the caller no longer wraps this in the same try/catch as runSearch, so a source whose list
   * pass failed partway through (BUDGET_EXHAUSTED or any other error) still gets everything it queued
   * before the failure run through here. If the run's own abort signal fires mid-pass, every item from
   * that point on -- including the one about to be attempted -- is finalized as 'skipped_cancelled'
   * (still persisted, still gets an ic_scan_run_items row) rather than silently dropped, and CANCELLED is
   * thrown afterward so the caller's recordClean/expiryPass never run for this source.
   *
   * Per-run detail cap (detail-pacing fix, spec item 3): maxDetailsPerRun (null = unlimited) bounds how
   * many of THIS source's queued rows this pass will actually attempt a network fetch for, independent of
   * and in addition to the daily dailyDetails pool. Once the cap is reached, every remaining row is
   * finalized the same way a real daily-budget exhaustion already was -- outcome 'skipped_budget', via the
   * SAME queuedSkippedFromHere latch below -- so it shares that latch's persistence/reporting path exactly;
   * the only difference is the extra detail_skipped_run_cap counter, which exists purely so a report/dashboard
   * reader can tell "hit the per-run cap" apart from "ran out of the daily pool" without changing what
   * either one does to the row.
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @param {import('../adapters/base.js').AdapterCtx} ctx
   * @param {Array<{ ev: import('../adapters/base.js').ListingEvent, rec: import('./normalize.js').NormalizedListing, decision: import('./dedup.js').Decision, ps: number, psRaw: number, noiseClass: string, seq: number }>} detailQueue
   */
  /**
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @param {import('../adapters/base.js').AdapterCtx} ctx
   * @param {Array<{ ev: import('../adapters/base.js').ListingEvent, rec: import('./normalize.js').NormalizedListing, decision: import('./dedup.js').Decision, ps: number, psRaw: number, noiseClass: string, seq: number }>} detailQueue
   * @param {number|null} [capOverride] fit-sweep share cap (spec S2): when given, REPLACES `s.cfg.maxDetailsPerRun`
   *   as this pass's own per-run cap (the run-queue's share after the sweep's own share -- and any leftover
   *   reallocated back from an under-subscribed sweep -- has already been subtracted by the caller). When
   *   omitted, falls back to `s.cfg.maxDetailsPerRun` exactly as before this fix (every non-scan-run.js
   *   caller, and every test that calls into this path without a fit-sweep source, is unaffected).
   */
  async function runDetailPass(s, ctx, detailQueue, capOverride) {
    const dateNum = (/** @type {string|null} */ d) => (d ? Date.parse(d) || 0 : -Infinity);
    const sorted = [...detailQueue].sort((a, b) => (b.ps - a.ps) || (dateNum(b.rec.posted_at) - dateNum(a.rec.posted_at)) || (a.seq - b.seq));
    const maxDetailsPerRun = capOverride !== undefined ? capOverride : (typeof s.cfg.maxDetailsPerRun === 'number' ? s.cfg.maxDetailsPerRun : null);
    let queuedSkippedFromHere = false;
    let runCapHit = false;
    let blockedStop = false;
    let okCount = 0;
    let attempted = 0;
    if (sorted.length && await detailLatched(s)) {
      queuedSkippedFromHere = true;
      blockedStop = true;
    }
    for (let i = 0; i < sorted.length; i++) {
      if (signal.aborted) {
        for (let j = i; j < sorted.length; j++) {
          const rem = sorted[j];
          await finalizeListing(s, rem.ev, rem.rec, rem.decision, rem.ps, rem.psRaw, rem.noiseClass, 'skipped_cancelled');
        }
        throw new JobSearchError('CANCELLED', 'run aborted');
      }
      const item = sorted[i];
      let { ev, rec, decision, ps, psRaw, noiseClass } = item;
      /** @type {string} */
      let detailOutcome;
      /** @type {import('./apply-target-persist.js').ApplyDetail|null} */
      let applyDetail = null;
      /** @type {{ text: string|null, cls: string }|null} */
      let rejected = null;
      if (queuedSkippedFromHere) {
        // Budget already exhausted earlier in this SAME sorted pass (either the daily pool, via
        // BUDGET_EXHAUSTED below, or the per-run cap above): every remaining item skips the network
        // attempt outright (decision 22: queued minus fetched) rather than re-throwing per item.
        detailOutcome = 'skipped_budget';
        if (blockedStop) stats.detail_skipped_blocked++;
        else if (runCapHit) stats.detail_skipped_run_cap++;
      } else if (maxDetailsPerRun !== null && attempted >= maxDetailsPerRun) {
        detailOutcome = 'skipped_budget';
        queuedSkippedFromHere = true;
        runCapHit = true;
        stats.detail_skipped_run_cap++;
      } else {
        attempted++;
        let r = await tryFetchDetailWithTimeout(s, ctx, ev, rec);
        if (!r.abandonRest && !r.cutByCap && isBlockedClass(r.outcome)) {
          r = await handleDetailBlock(s, r, () => tryFetchDetailWithTimeout(s, ctx, ev, rec), ev.listing.url);
          if (isBlockedClass(r.outcome)) {
            queuedSkippedFromHere = true;
            blockedStop = true;
          }
        }
        if (r.abandonRest) {
          // Item timeout/cap-cut plus a page/context that would not even close within 10s (spec item A):
          // finalize THIS item, finalize everything still queued behind it without another network
          // attempt, and stop draining this source entirely -- never the whole run, the caller (the
          // per-source loop below) simply moves on to the next source.
          await finalizeListing(s, ev, rec, decision, ps, psRaw, noiseClass, r.outcome, null);
          for (let j = i + 1; j < sorted.length; j++) {
            const rem = sorted[j];
            await finalizeListing(s, rem.ev, rem.rec, rem.decision, rem.ps, rem.psRaw, rem.noiseClass, 'error');
          }
          warnings.push(`detail queue abandoned for ${s.name}: page teardown after a timeout did not complete within 10s`);
          return;
        }
        if (r.cutByCap) {
          // The run's own abort signal (wall-clock cap, or a genuine external cancel) fired mid-fetch
          // (spec item B/F4): cut this item immediately, the same outcome the NEXT iteration's
          // signal.aborted check at the top of this loop would give it.
          detailOutcome = 'skipped_cancelled';
        } else {
          detailOutcome = r.outcome;
          if (detailOutcome === 'skipped_budget') queuedSkippedFromHere = true;
          if (r.rec) {
            rec = r.rec;
            decision = r.decision;
            ps = r.ps;
            psRaw = r.psRaw;
            noiseClass = r.noiseClass;
          }
          applyDetail = r.applyDetail ?? null;
          rejected = r.rejected ?? null;
          if (detailOutcome === 'fetched') okCount++;
        }
      }
      await finalizeListing(s, ev, rec, decision, ps, psRaw, noiseClass, detailOutcome, applyDetail, rejected);
    }
    if (okCount && !blockedDetailSources.has(s.name) && !dryRun) await recordClean(client, detailWallKey(s.name));
  }

  /**
   * Fit-sweep analog of tryFetchDetail above (fix/detail-fit-sweep, spec S1), operating on an EXISTING
   * ic_job_listings row (src/core/detail-fit-sweep.js's buildScanFitSweepQuery) instead of a freshly-seen
   * ListingEvent. Deliberately mirrors bin/backfill-detail.js's own fetchDetailNoDedup rather than
   * tryFetchDetail's classify()-calling path: a description that did not exist at list-collection time can
   * retroactively look, via dedup.js's description_hash matching, like a repost/cross-source-dup of some
   * OTHER row already in the database -- a real risk for a row this run never even saw on a list page. So
   * this path recomputes only prescore/noise from the fetched description and is written directly via
   * updateListing() in writeSweepOutcome below, never through applyDecision()'s merge/repost machinery (same
   * DEDUP BYPASS rationale backfill-detail.js's own header comment already documents for the identical
   * situation).
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @param {import('../adapters/base.js').AdapterCtx} ctx
   * @param {any} row a fit-sweep candidate row (src/core/detail-fit-sweep.js's FIT_SWEEP_SELECT_COLUMNS)
   */
  async function tryFetchSweepDetail(s, ctx, row) {
    /** @type {any} */
    let d = null;
    try {
      d = await s.adapter.fetchDetail({ url: row.url, url_normalized: row.url_normalized, external_id: row.external_id, source: row.source }, ctx);
    } catch (err) {
      if (err instanceof JobSearchError && err.code === 'CANCELLED') throw err;
      if (err instanceof JobSearchError && err.code === 'BUDGET_EXHAUSTED') return { outcome: 'skipped_budget', applyDetail: null };
      warnings.push(`fit sweep detail fetch failed for ${row.source} #${row.id}: ${errFields(err).err_code}`);
      return { outcome: 'error', applyDetail: null };
    }
    const applyDetail = d && (d.externalApplyUrl !== undefined || d.easyApplyOnly !== undefined || d.applyProbe !== undefined)
      ? { externalApplyUrl: d.externalApplyUrl ?? null, easyApplyOnly: Boolean(d.easyApplyOnly), applyProbe: d.applyProbe ?? null }
      : null;
    const cls = d ? classifyFetchedDetail(d, row.source, row.url) : 'empty';
    if (d && cls === 'ok') {
      const rec2 = normalizeListing({
        title: row.title, company: row.company, url: row.url, location: row.location,
        remoteMode: row.remote_mode, remoteDeclared: row.remote_declared,
        salaryMin: row.salary_min, salaryMax: row.salary_max, salaryRaw: row.salary_raw,
        postedAt: row.posted_at, source: row.source, description: d.description,
      });
      const psRaw2 = prescore(rec2, profile);
      const noiseClass2 = classifyNoise(rec2, { rules: noiseRules, knownSources: noiseKnownSources });
      const ps2 = weightedPrescore(psRaw2, noiseClass2, { rules: noiseRules });
      return { outcome: 'fetched', rec: rec2, ps: ps2, psRaw: psRaw2, noiseClass: noiseClass2, applyDetail };
    }
    if (d && cls !== 'empty') return { outcome: cls, applyDetail, rejected: d.description ? { text: String(d.description), cls } : null };
    if (d && d.reason === 'not_found') return { outcome: 'error', applyDetail };
    return { outcome: 'empty', applyDetail };
  }

  /**
   * Timeout/abort wrapper for tryFetchSweepDetail, deliberately DUPLICATING tryFetchDetailWithTimeout's own
   * cutoff/teardown logic (scan-hang-timeouts fix, PR #58) rather than sharing it: that logic is exactly
   * the mechanism the 2026-09-07 incident exists to fix, merged into main the day before this fix, so this
   * module accepts the small duplication rather than risk an unintended behavior change to already-tested,
   * hang-prevention-critical code. Same three-shape return contract as tryFetchDetailWithTimeout.
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @param {import('../adapters/base.js').AdapterCtx} ctx
   * @param {any} row
   */
  async function tryFetchSweepDetailWithTimeout(s, ctx, row) {
    const timeoutMs = typeof s.cfg.detailFetchTimeoutMs === 'number' ? s.cfg.detailFetchTimeoutMs : runCfg.detailFetchTimeoutMs;
    /** @type {'timeout'|'cap'|null} */
    let cutReason = null;
    let settled = false;
    const cutPromise = new Promise((resolve) => {
      const finish = (/** @type {'timeout'|'cap'} */ reason) => {
        if (settled) return;
        settled = true;
        cutReason = reason;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(undefined);
      };
      const onAbort = () => finish('cap');
      const timer = setTimeout(() => finish('timeout'), timeoutMs);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    const fetchPromise = tryFetchSweepDetail(s, ctx, row);
    const raced = await Promise.race([
      fetchPromise.then((result) => ({ cut: false, result })),
      cutPromise.then(() => ({ cut: true })),
    ]);
    if (!raced.cut) {
      settled = true;
      return raced.result;
    }
    fetchPromise.catch(() => {});
    const torndown = await teardownCapability(s.name);
    if (!torndown) {
      return { abandonRest: true, outcome: /** @type {const} */ (cutReason === 'timeout' ? 'error' : 'skipped_cancelled') };
    }
    if (cutReason === 'cap') return { cutByCap: true };
    warnings.push(`fit sweep detail fetch timed out for ${row.source} #${row.id} after ${timeoutMs}ms (DETAIL_TIMEOUT)`);
    const bucket = ensureDetailsBucket(s.name);
    bucket.timeout++;
    stats.detail_timeout++;
    return { outcome: 'error', applyDetail: null };
  }

  /**
   * Persist one fit-sweep row's detail-fetch outcome directly (DEDUP BYPASS, see tryFetchSweepDetail's own
   * comment above): a synthetic 'update' decision whose branch is never '1a-repost-same-id'/
   * '1b-repost-same-url', so updateListing() never touches status/expired_at/absent_runs/stale as a side
   * effect (mirrors bin/backfill-detail.js's noDedupDecision()). Deliberately never writes an
   * ic_scan_run_items row (unlike finalizeListing's applyDecision() path) -- a fit-sweep row was NOT seen
   * on this run's own list pages, so recording it as "seen this run" would corrupt expiryPass's own
   * absence/expiry accounting for a row this run never actually crawled.
   * @param {{ name: string }} s
   * @param {any} row
   * @param {string} outcome one of DETAIL_OUTCOMES (fetched/empty/error/skipped_budget/skipped_cancelled)
   * @param {{ rec?: import('./normalize.js').NormalizedListing, ps?: number, psRaw?: number, noiseClass?: string, applyDetail?: any }|null} r
   */
  async function writeSweepOutcome(s, row, outcome, r) {
    if (dryRun) return;
    const rec = r && r.rec;
    const detailRec = rec ?? { salary_min: null, salary_max: null, salary_raw: null, description: null, description_hash: null, posted_at: null, salary_period: null };
    const decision = { outcome: 'update', branch: 'fit-sweep', target: { id: row.id }, inherit: null };
    const writeCtx = {
      now, pageIndex: null, profileRev: null,
      prescore: r?.ps ?? null, prescoreRaw: r?.psRaw ?? null, noiseClass: r?.noiseClass ?? null,
      detailSkipped: outcome === 'skipped_budget', detailOutcome: outcome,
      rejectedDescription: r?.rejected ?? null,
    };
    await updateListing(client, /** @type {any} */ (detailRec), decision, writeCtx, { bumpTimesSeen: false });
    if (r && r.applyDetail) await maybeSaveApplyTarget(s.name, row.id, { url_normalized: row.url_normalized }, r.applyDetail);
  }

  /**
   * Drain one source's fit-sweep candidates (fix/detail-fit-sweep spec S1-S3), sharing the SAME daily
   * details pool and per-item timeout/abort machinery the ordinary detail-queue pass uses, but writing
   * directly via writeSweepOutcome (never through applyDecision/finalizeListing) since every row here is
   * already-persisted rather than freshly discovered. `rows` already arrives capped to this source's share
   * of maxDetailsPerRun (S2) and ordered fit_score DESC / posted_at DESC NULLS LAST / id ASC (S1), so no
   * further sorting or per-item cap bookkeeping is needed here -- only the daily-pool BUDGET_EXHAUSTED latch
   * (same "queuedSkippedFromHere" pattern runDetailPass above uses) and the run's own abort signal.
   * @param {{ name: string, adapter: import('../adapters/base.js').Adapter, cfg: any }} s
   * @param {import('../adapters/base.js').AdapterCtx} ctx
   * @param {any[]} rows
   */
  async function runFitSweep(s, ctx, rows) {
    const bucket = ensureDetailsBucket(s.name);
    bucket.fit_sweep_queued += rows.length;
    stats.detail_fit_sweep_queued += rows.length;
    let queuedSkippedFromHere = false;
    let sweepOk = 0;
    if (rows.length && await detailLatched(s)) queuedSkippedFromHere = true;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (signal.aborted) {
        for (let j = i; j < rows.length; j++) await writeSweepOutcome(s, rows[j], 'skipped_cancelled', null);
        return;
      }
      if (queuedSkippedFromHere) {
        await writeSweepOutcome(s, row, 'skipped_budget', null);
        continue;
      }
      let r = await tryFetchSweepDetailWithTimeout(s, ctx, row);
      if (!r.abandonRest && !r.cutByCap && isBlockedClass(r.outcome)) {
        r = await handleDetailBlock(s, r, () => tryFetchSweepDetailWithTimeout(s, ctx, row), row.url);
        if (isBlockedClass(r.outcome)) queuedSkippedFromHere = true;
      }
      if (r.abandonRest) {
        await writeSweepOutcome(s, row, r.outcome, null);
        if (r.outcome === 'fetched') {
          bucket.fit_sweep_fetched++;
          stats.detail_fit_sweep_fetched++;
        }
        for (let j = i + 1; j < rows.length; j++) await writeSweepOutcome(s, rows[j], 'error', null);
        warnings.push(`fit sweep abandoned for ${s.name}: page teardown after a timeout did not complete within 10s`);
        return;
      }
      if (r.cutByCap) {
        await writeSweepOutcome(s, row, 'skipped_cancelled', null);
        continue;
      }
      const outcome = r.outcome;
      if (outcome === 'skipped_budget') queuedSkippedFromHere = true;
      await writeSweepOutcome(s, row, outcome, r);
      if (outcome === 'fetched') {
        sweepOk++;
        bucket.fit_sweep_fetched++;
        stats.detail_fit_sweep_fetched++;
      }
    }
    if (sweepOk && !blockedDetailSources.has(s.name) && !dryRun) await recordClean(client, detailWallKey(s.name));
  }

  /**
   * Expiry pass (spec 3.2) for one completed source.
   * @param {{ name: string }} s
   * @param {number} deepestPage
   */
  async function expiryPass(s, deepestPage) {
    const src = s.name;
    const where = `(source = $1 OR ($1 = 'exec' AND source LIKE 'exec:%')) AND coalesce(record_kind,'listing') = 'listing' AND duplicate_of IS NULL AND expired_at IS NULL
      AND search_profile = $2 AND profile_rev IS NOT DISTINCT FROM $3 AND posted_at IS NOT NULL AND posted_at >= $4::date
      AND NOT EXISTS (SELECT 1 FROM ic_scan_run_items i WHERE i.run_id = $5 AND i.listing_id = ic_job_listings.id)`;
    const params = [src, profile.name, profile.rev, windowDate, runId, deepestPage];
    const inc = await client.query(`UPDATE ic_job_listings SET absent_runs = absent_runs + 1 WHERE ${where} AND coalesce(last_page_index, 0) < $6 RETURNING id`, params);
    const st = await client.query(`UPDATE ic_job_listings SET stale = true WHERE ${where} AND coalesce(last_page_index, 0) >= $6 RETURNING id`, params);
    const exp = await client.query(
      `UPDATE ic_job_listings SET expired_at = now() WHERE (source = $1 OR ($1 = 'exec' AND source LIKE 'exec:%')) AND search_profile = $2 AND expired_at IS NULL AND absent_runs >= $3 RETURNING id`,
      [src, profile.name, dedupCfg.expireAfterAbsentRuns],
    );
    stats.expired += exp.rowCount ?? 0;
    log({ evt: 'expiry_pass', source: src, absent_incremented: inc.rowCount ?? 0, stale_marked: st.rowCount ?? 0, expired: exp.rowCount ?? 0, deepest_page: deepestPage });
  }

  try {
    // 5. profile-change reset + adoption
    if (!dryRun) {
      const last = await client.query(`SELECT profile_rev FROM ic_scan_runs WHERE profile = $1 AND id < $2 AND dry_run = false ORDER BY id DESC LIMIT 1`, [profile.name, runId]);
      if (last.rowCount && last.rows[0].profile_rev !== profile.rev) {
        const r = await client.query(`UPDATE ic_job_listings SET absent_runs = 0 WHERE search_profile = $1 AND profile_rev IS DISTINCT FROM $2 AND expired_at IS NULL`, [profile.name, profile.rev]);
        log({ evt: 'profile_changed_reset', profile: profile.name, rows: r.rowCount ?? 0 });
      }
      const adopted = await withTransaction(client, (c) => adoptUnclassifiedRows(c, { runId, classifyOpts }));
      stats.adopted = adopted.adopted;
      if (adopted.queued) warnings.push(`adoption queued ${adopted.queued} row(s) for review`);
      log({ evt: 'adoption', run_id: runId, adopted: adopted.adopted, queued: adopted.queued, failed: adopted.failed });
    }

    // 6. plan
    const ignoresQuery = new Set(sources.filter((s) => s.adapter.ignoresQuery).map((s) => s.name));
    const plan = planPages({ keywords: profile.keywords, phrases: profile.phrases, locations: profile.locations, maxPages: profile.max_pages, sources: sources.map((s) => s.name) }, config.adapters, ignoresQuery);
    assertPlanWithinCap(plan, runCfg.maxPlannedPagesPerRun);
    log({ evt: 'plan', run_id: runId, planned: plan.planned, sources: sources.length });

    // Unattended Google re-auth policy (spec A6): only when this run is NOT interactive, gmail is
    // actually among the resolved sources, AND a token file is configured at all (an unconfigured
    // GOOGLE_TOKEN_FILE is gmail's own pre-existing "no GOOGLE_TOKEN_FILE configured" warning -- nothing
    // for this policy to do). gmail is moved to the very end of this run's source order (every other
    // source's relative order is preserved) so it gets the longest possible window for a human to notice
    // and click through the popped consent tab before its own turn comes up.
    const gmailIndex = sources.findIndex((s) => s.name === 'gmail');
    const unattendedGmailPolicyActive = !interactive && gmailIndex !== -1 && Boolean(env.GOOGLE_TOKEN_FILE);
    // Only the unattended policy reorders (spec A6); an interactive run keeps gmail at its configured
    // position -- its own adapter pops the consent tab synchronously at its normal turn, so there is no
    // "give it more time" reason to move it.
    const orderedSources = unattendedGmailPolicyActive ? [...sources.slice(0, gmailIndex), ...sources.slice(gmailIndex + 1), sources[gmailIndex]] : sources;
    let unattendedGmailReauthTriggered = false;
    let unattendedGmailReauthSpawnFailedReason = /** @type {string|null} */ (null);
    if (unattendedGmailPolicyActive) {
      try {
        const doClassify = deps.classifyGoogleTokenState ?? classifyGoogleTokenState;
        const state = await doClassify(env.GOOGLE_TOKEN_FILE, { gmail: true, gmailRead: true });
        if (state.state !== 'ok') {
          unattendedGmailReauthTriggered = true;
          await recordCapabilitySafe(outcomesFromTokenState(state));
          const spawnImpl = deps.spawn ?? defaultSpawn;
          try {
            const child = spawnImpl(
              process.execPath,
              [path.join(packageRoot(), 'bin', 'google-reauth.js'), '--wait-ms', '7200000', '--token-file', env.GOOGLE_TOKEN_FILE],
              { detached: true, windowsHide: true, stdio: 'ignore' },
            );
            child.unref?.();
            log({ evt: 'unattended_google_reauth_spawned', run_id: runId, state: state.state });
          } catch (err) {
            unattendedGmailReauthSpawnFailedReason = String(err instanceof Error ? err.message : err).slice(0, 200);
            log({ evt: 'unattended_google_reauth_spawn_failed', run_id: runId, err_message: unattendedGmailReauthSpawnFailedReason });
          }
        }
      } catch (err) {
        log({ evt: 'unattended_google_reauth_classify_failed', run_id: runId, ...errFields(err) });
      }
    }

    // 7. sources
    for (const s of orderedSources) {
      if (signal.aborted) break;
      if (s.name === 'gmail' && unattendedGmailReauthTriggered) {
        // Re-classify NOW, at gmail's turn (not the earlier pre-loop snapshot): a consent completed
        // moments ago is picked up in this same run rather than waiting for the next scheduled scan.
        let stillBroken = true;
        try {
          const doClassify = deps.classifyGoogleTokenState ?? classifyGoogleTokenState;
          const state = await doClassify(env.GOOGLE_TOKEN_FILE, { gmail: true, gmailRead: true });
          stillBroken = state.state !== 'ok';
        } catch (err) {
          log({ evt: 'gmail_reclassify_failed', run_id: runId, ...errFields(err) });
        }
        if (stillBroken) {
          errors.push(unattendedGmailReauthSpawnFailedReason
            ? { source: 'gmail', code: 'AUTH_REAUTH_FAILED', severity: 'warning', message: `could not start the background Google re-authorization: ${unattendedGmailReauthSpawnFailedReason}` }
            // Spec S7 (2026-10-04): the helper's OS-level tab may never appear, so the report line carries
            // the live consent link itself when one validates, else points at the dashboard control.
            : { source: 'gmail', code: 'AUTH_REAUTH_PENDING', severity: 'warning', message: reauthPendingMessage({ lockFile: deps.reauthLockFile, consentFile: deps.reauthConsentFile, tokenFile: env.GOOGLE_TOKEN_FILE }) });
          log({ evt: 'adapter_warning', source: 'gmail', code: 'AUTH_UNAVAILABLE', message: 'gmail: reauth pending, skipped for this run' });
          continue;
        }
      }
      if (s.name === 'indeed' && await indeedIsParked()) {
        blockedDetailSources.add('indeed');
        pushIndeedWaitingWarning();
        log({ evt: 'indeed_parked_skip', run_id: runId });
        continue;
      }
      const enabled = await sourceEnabled(client, s.name, now);
      if (!enabled.enabled) {
        errors.push({ source: s.name, code: 'SOURCE_DISABLED', message: `${s.name} disabled (${enabled.reason})${enabled.disabledUntil ? ' until ' + enabled.disabledUntil.toISOString() : ''}` });
        partial = true;
        continue;
      }
      const ctx = makeCtx(s);
      let walled = false;
      /** Set once the Gmail alert or intake pass was refused (401/403 or an auth error); a later clean end must not clear it. */
      let gmailReadFailed = false;
      /** @type {import('./scheduler.js').ScheduleResult|null} */
      let result = null;
      /** @type {Array<{ ev: import('../adapters/base.js').ListingEvent, rec: import('./normalize.js').NormalizedListing, decision: import('./dedup.js').Decision, ps: number, psRaw: number, noiseClass: string, seq: number }>} */
      const detailQueue = [];
      let detailSeq = 0;
      // Detail pass survives list-page failure (spec item 1): ONLY the list-collection call (runSearch)
      // is wrapped here. Before this fix, runDetailPass lived inside this same try, so a source whose
      // list pass threw partway through (BUDGET_EXHAUSTED mid-source, or any other error) never ran its
      // detail pass at all -- every listing already queued from earlier pages silently lost its chance at
      // a detail fetch (and, once detail_outcome existed, its stored outcome) even though those rows had
      // nothing to do with why the list pass failed. runDetailPass now sits OUTSIDE this try/catch,
      // unconditionally, so it always drains whatever this source did manage to queue.
      try {
        result = await runSearch(s.adapter, profile, ctx, {
          onListing: (ev) => processListing(s, ctx, ev, detailQueue, () => detailSeq++),
          async onBatch(ev) {
            stats.pages_by_source[s.name] = (stats.pages_by_source[s.name] ?? 0) + 1;
            progress({ run_id: runId, source: s.name, query: ev.query.slice(0, 80), page_index: ev.pageIndex, parsed: ev.parsed, fetched: stats.fetched });
          },
          async onWarning(ev) {
            const msg = `${ev.code}: ${ev.message}`;
            if (!warnings.includes(msg)) warnings.push(msg);
            if (ev.code === 'BROWSER_UNAVAILABLE' || ev.code === 'UNRENDERABLE' || ev.code === 'AUTH_UNAVAILABLE' || ev.code === 'SUSPECTED_THROTTLE') partial = true;
            if (ev.code === 'BAD_RESPONSE' && s.name === 'gmail' && /HTTP (401|403)/.test(ev.message)) {
              // The alert pass got an auth refusal on a list call: Gmail read is broken, with the status as the reason.
              gmailReadFailed = true;
              await recordCapabilitySafe([{ capability: 'read', ok: false, state: `auth_${/HTTP (401|403)/.exec(ev.message)?.[1]}`, missing: [] }]);
            }
            if (ev.code === 'AUTH_UNAVAILABLE' && s.name === 'gmail') {
              // Gmail read is down: record it per capability so the report can say how long (sql/029).
              gmailReadFailed = true;
              const http = /gmail: (40[13]) on/.exec(ev.message)?.[1];
              const slug = /gmail: (broken_[a-z_]+)/.exec(ev.message)?.[1] ?? (http ? `auth_${http}` : 'auth_unavailable');
              // A dead grant (invalid_grant, no refresh token, a refresh error, a missing or malformed token file)
              // breaks send and calendar too, because they share it; a missing scope or an HTTP refusal breaks read only.
              if (/^broken_/.test(slug) && slug !== 'broken_missing_scopes') {
                await recordCapabilitySafe(outcomesFromTokenState(/** @type {any} */ ({ state: slug, code: 'unknown' })));
              } else {
                await recordCapabilitySafe([{ capability: 'read', ok: false, state: slug, missing: slug === 'broken_missing_scopes' ? [SCOPE_GMAIL_READONLY] : [] }]);
              }
            }
            if (ev.code === 'BOARD_NOT_FOUND' || ev.code === 'BAD_RESPONSE') {
              // A configured board that does not answer is a config defect: visible as partial, never silent.
              partial = true;
              errors.push({ source: s.name, code: ev.code, message: ev.message.slice(0, 300) });
            }
            log({ evt: 'adapter_warning', source: s.name, code: ev.code, message: ev.message.slice(0, 300) });
          },
          // Gmail intake addendum: the gmail source's per-sender outcome counters and discovery result,
          // stored at stats.<source> (stats.gmail) for the report's gmail line and PARSER BROKEN headline.
          async onSourceStats(ev) {
            /** @type {any} */ (stats)[s.name] = ev.stats;
            // A Gmail pass that reached its end proves the read grant works.
            // An aborted pass (401 or a thrown exit) also reports its stats, but it did not reach the end.
            if (s.name === 'gmail' && !ev.stats?.aborted) {
              // ...unless the intake pass itself hit an auth refusal (401/403): that is Gmail read BROKEN, with the reason.
              const intakeOutcome = String(ev.stats?.mail_intake?.outcome ?? 'ok');
              const authFailed = /^auth_\d+$/.test(intakeOutcome) || /^list_http_(401|403)$/.test(intakeOutcome);
              if (authFailed) {
                gmailReadFailed = true;
                await recordCapabilitySafe([{ capability: 'read', ok: false, state: intakeOutcome, missing: [] }]);
              } else if (!gmailReadFailed) {
                await recordCapabilitySafe([{ capability: 'read', ok: true, state: 'ok', missing: [] }]);
              }
            }
          },
          // Personal mail intake (sql/029): persist the classified rows. Never fails the scan.
          async onMailIntake(ev) {
            if (dryRun || s.name !== 'gmail') return;
            try {
              const n = await persistMailIntake(client, ev.rows, ev.rulesVersion);
              log({ evt: 'mail_intake_persisted', run_id: runId, rows: n, rules_version: ev.rulesVersion });
            } catch (err) {
              log({ evt: 'mail_intake_persist_failed', run_id: runId, ...errFields(err) });
            }
          },
          async onWall(ev) {
            const verdict = classifyPage(ev.signals);
            log({ evt: 'page_classified', source: s.name, kind: verdict.kind, reason: verdict.reason, status: ev.signals.status ?? null });
            if (!verdict.stopSource) return { stopSource: false };
            if (isVerificationWall(verdict.reason) && !dryRun) {
              // Same mechanism as detail pages: pop the page, notify, wait for the owner to clear it.
              const waited = await listWallVerify(verify, s.name, { url: ev.signals.url ?? null, reason: `blocked:${verdict.reason}` }, !!ev.retried);
              if (waited === 'cleared' && !ev.retried) {
                // Same item continues: the scheduler re-fetches this query once with the clearance cookie.
                log({ evt: 'list_verify_cleared', run_id: runId, source: s.name });
                return { stopSource: false, retry: true };
              }
              log({ evt: 'list_verify_fallback', run_id: runId, source: s.name, reason: verdict.reason });
            }
            if (s.name === 'indeed' && verdict.reason === 'indeed_verification' && parkApplies()) {
              await parkIndeed(ev.signals.url ?? null);
              return { stopSource: true };
            }
            walled = true;
            partial = true;
            // A dry run still reports the wall (errors[], walled) but never writes ic_source_state.
            if (dryRun) {
              errors.push({ source: s.name, code: verdict.code, message: `${verdict.reason}; dry run, source state not changed` });
              return { stopSource: true };
            }
            const w = await recordWall(client, s.name, null, {
              kind: ev.wallKind ?? verdict.kind, detail: ev.detail ?? verdict.reason, url: ev.signals.url ?? null, snapshot: ev.snapshot ?? null, runId,
            });
            errors.push({ source: s.name, code: verdict.code, message: `${verdict.reason}; source disabled ${w.manual ? 'until manual re-enable' : w.hours + ' h'}` });
            return { stopSource: true };
          },
        }, { maxPages: ctx.maxPages, windowStart, staleLimit: s.adapter.dateOrdered ? undefined : Number.POSITIVE_INFINITY });
      } catch (err) {
        if (err instanceof JobSearchError && err.code === 'CANCELLED') throw err;
        if (signal.aborted) throw new JobSearchError('CANCELLED', 'run aborted');
        result = null;
        partial = true;
        errors.push(errRecord(err, s.name));
        log({ evt: 'source_failed', run_id: runId, source: s.name, ...errFields(err) });
      }
      // Fit sweep (fix/detail-fit-sweep, spec S1-S3): computed BEFORE the ordinary detail-queue pass so
      // the share-cap split (S2) and its reciprocal "leftover reuse" can be resolved from a single query
      // against the real candidate counts on both sides, rather than a second round trip after the queue
      // pass finishes. Only for a source whose adapter exports fetchDetail (spec S1); `queueCap` stays the
      // plain per-source maxDetailsPerRun, unmodified, for every other source -- byte-for-byte the same
      // value runDetailPass computed internally before this fix, so a source with no fetchDetail (or no
      // maxDetailsPerRun override) sees NO behavior change at all.
      let sweepRows = /** @type {any[]} */ ([]);
      let queueCap = typeof s.cfg.maxDetailsPerRun === 'number' ? s.cfg.maxDetailsPerRun : null;
      if (Boolean(s.adapter.fetchDetail)) {
        const maxDetailsPerRun = queueCap;
        // Base split (S2): sweep gets floor(cap/2), minimum 1 once cap >= 2; 0 at cap 0 or 1 (judgment
        // call: "minimum 1 when the cap is >= 2" is read literally -- a cap of exactly 1 gives that single
        // slot to the run's own fresher list-page queue rather than guaranteeing the sweep a slot it was
        // never promised at that cap). A null (unlimited) maxDetailsPerRun leaves the sweep uncapped at
        // the run level too, same as the ordinary queue -- both still gated by the shared daily details
        // pool via ctx.reserveDetail() regardless of this split.
        const sweepBaseShare = maxDetailsPerRun === null ? null : (maxDetailsPerRun >= 2 ? Math.floor(maxDetailsPerRun / 2) : 0);
        const queueBaseShare = maxDetailsPerRun === null ? null : maxDetailsPerRun - sweepBaseShare;
        // Never re-select a row THIS run's own list-page queue already resolved to an existing id (an
        // 'update' decision) -- a row cannot be detail-fetched twice in the same run through two different
        // paths.
        const excludeIds = detailQueue.map((item) => item.decision?.target?.id).filter((id) => typeof id === 'number');
        const maxAttemptsForSource = s.cfg.detailMaxAttempts ?? runCfg.detailMaxAttempts;
        const { sql, params } = buildScanFitSweepQuery({
          source: s.name, fitFloor: config.autoApply.fitFloor, detailMaxAttempts: maxAttemptsForSource,
          excludeIds, limit: maxDetailsPerRun,
        });
        const sweepCandidates = (await client.query(sql, params)).rows;
        const sweepNeed = sweepBaseShare === null ? sweepCandidates.length : Math.min(sweepCandidates.length, sweepBaseShare);
        const queueNeed = queueBaseShare === null ? detailQueue.length : Math.min(detailQueue.length, queueBaseShare);
        // Reciprocal leftover reuse (S2): whichever side needs fewer than its own base share gives the
        // difference to the other side, so an under-subscribed sweep never starves the ordinary queue (or
        // vice versa) of budget the other side has no use for this run.
        const leftoverFromQueue = queueBaseShare === null ? 0 : Math.max(0, queueBaseShare - queueNeed);
        const leftoverFromSweep = sweepBaseShare === null ? 0 : Math.max(0, sweepBaseShare - sweepNeed);
        queueCap = queueBaseShare === null ? null : queueNeed + leftoverFromSweep;
        const sweepCap = sweepBaseShare === null ? null : sweepNeed + leftoverFromQueue;
        sweepRows = sweepCap === null ? sweepCandidates : sweepCandidates.slice(0, sweepCap);
      }
      // Phase 2 (spec R4): sorted detail-fetch pass over everything list-collection queued for this
      // source, run whenever anything was queued -- REGARDLESS of whether the list pass above threw --
      // and BEFORE expiryPass below so every queued row is persisted (and so has an ic_scan_run_items
      // row) before absence accounting looks for it. Not wrapped in its own try/catch: a CANCELLED thrown
      // from inside runDetailPass (the run's abort signal firing mid-pass) is meant to propagate all the
      // way to this function's own outer catch, exactly like a CANCELLED from runSearch above -- skipping
      // the result-dependent block below (recordClean/expiryPass never run for a cancelled source) and
      // setting `cancelled` there, same as before this fix.
      if (detailQueue.length) {
        detailPhaseSources.add(s.name);
        try {
          await runDetailPass(s, ctx, detailQueue, queueCap);
        } finally {
          detailPhaseSources.delete(s.name);
        }
      }
      // Fit sweep drain (spec S1-S3): runs whenever this source's adapter exports fetchDetail at all --
      // even with zero candidates -- so its details_by_source bucket (and the two new stats counters)
      // are ALWAYS present, per spec S3, never gated on "something was queued" the way the six pre-existing
      // counters historically were. Not wrapped in the CANCELLED-propagating try/catch runDetailPass above
      // uses: runFitSweep never throws CANCELLED itself (it returns early on an aborted signal instead, see
      // its own comment), so there is nothing here that needs to interrupt this function's normal flow.
      if (Boolean(s.adapter.fetchDetail)) {
        detailPhaseSources.add(s.name);
        try {
          await runFitSweep(s, ctx, sweepRows);
        } finally {
          detailPhaseSources.delete(s.name);
        }
      }
      if (result) {
        stats.stale_dropped += result.stale;
        if (result.completed && !walled) {
          if (!dryRun) await recordClean(client, s.name);
          // Pagination boundary (spec 3.2): rows on the deepest page get `stale`, not an absence, but only when some
          // query was actually cut off by maxPages. A source that listed everything (Greenhouse board, Lever tail,
          // Workday total reached) has no boundary, so every unseen row counts as absent.
          const truncated = Object.values(result.queries).some((q) => q.stoppedBy === 'maxPages');
          const boundary = truncated ? result.deepestPage : 2147483647;
          if (!dryRun && result.listings >= 1) await expiryPass(s, boundary);
        }
        log({ evt: 'source_done', run_id: runId, source: s.name, pages: result.pages, listings: result.listings, stale: result.stale, completed: result.completed, stopped_by: result.stoppedBy });
      }
    }
    if (signal.aborted) throw new JobSearchError('CANCELLED', 'run aborted');
  } catch (err) {
    if (err instanceof JobSearchError && err.code === 'CANCELLED') {
      if (wallclockExceeded && !cancelled) {
        // The wall-clock cap fired, not a genuine external cancel (spec item B): every remaining
        // source/detail item was already skipped via the `signal.aborted` checks throughout this file,
        // and the RUN_WALLCLOCK_EXCEEDED warning above already explains why. Never force this run to
        // 'failed' for hitting its own cap -- it proceeds normally to finalize/triage/report below.
      } else {
        cancelled = true;
        if (!errors.some((e) => e.code === 'CANCELLED')) errors.push({ source: null, code: 'CANCELLED', message: 'run cancelled' });
      }
    } else {
      errors.push(errRecord(err));
      cancelled = true;
      log({ evt: 'run_failed', run_id: runId, ...errFields(err) });
    }
  } finally {
    clearTimeout(timeout);
    clearInterval(heartbeat);
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
    // Browser session teardown is deliberately NOT awaited here (independent review Finding 1). The
    // 2026-09-07 incident's own failure mode -- a wedged Playwright/CDP call that never resolves and
    // never rejects -- applies just as much to session.closeAll()'s own page.close() calls (no timeout
    // option of their own) as it does to the detail-fetch cookies()/goto() calls item A above already
    // bounds. Awaiting it unbounded HERE, before the run row is finalized and the advisory lock/DB client
    // are released below, would let a wedged close() hold the real Postgres advisory lock open forever --
    // reproducing the identical blocking mechanism at a different call site, even after ic_scan_runs
    // already says 'failed' via heartbeat staleness. closeSession is started here (so teardown begins
    // immediately) but only raced/awaited further down, AFTER the lock and DB client are already gone.
  }
  const closeSession = session ? session.closeAll().then(() => true).catch(() => true) : Promise.resolve(true);

  // Warnings (severity:'warning' -- config-lock mismatch, unlocked rubric, Chrome self-heal) never count
  // toward stats.errors or the status computation: a run carrying only warnings stays 'ok'. `partial` is
  // still set independently by real run-level conditions elsewhere in this file (SOURCE_DISABLED, a wall,
  // BROWSER_UNAVAILABLE, etc.), unaffected by this filter.
  const blockingErrors = errors.filter((e) => e.severity !== 'warning');
  stats.errors = blockingErrors.length;
  const status = cancelled ? 'failed' : partial || blockingErrors.length > 0 ? 'partial' : 'ok';
  try {
    await client.query(
      `UPDATE ic_scan_runs SET status = CASE WHEN status = 'running' THEN $2 ELSE status END, finished_at = now(), heartbeat_at = now(),
         stats = $3::jsonb, pages_by_source = $4::jsonb, errors = errors || $5::jsonb WHERE id = $1`,
      [runId, status, JSON.stringify(stats), JSON.stringify(stats.pages_by_source), JSON.stringify(errors)],
    );
  } catch (err) {
    log({ evt: 'run_finalize_failed', run_id: runId, ...errFields(err) });
  }
  try {
    await client.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK_KEY]);
  } catch {
    /* connection gone: the lock dies with it */
  }
  try {
    await client.end();
  } catch {
    /* ignore */
  }

  // Browser session teardown, bounded (independent review Finding 1): the run row is finalized and the
  // advisory lock/DB client are ALREADY released above, so a wedged page.close() can no longer hold
  // either one hostage -- everything from here on is best-effort housekeeping. A session that has not
  // closed within CLOSE_ALL_TIMEOUT_MS is abandoned (with a logged warning) rather than awaited forever;
  // if it does eventually resolve on its own later, that is harmless -- nothing here is still waiting on it.
  const browserTeardownOk = await Promise.race([closeSession, new Promise((resolve) => setTimeout(() => resolve(false), CLOSE_ALL_TIMEOUT_MS))]);
  if (!browserTeardownOk) log({ evt: 'session_close_timeout', run_id: runId, timeout_ms: CLOSE_ALL_TIMEOUT_MS });

  // Slice 3 auto-triage (docs/slice3-auto-triage-spec.md section 5): runs AFTER the advisory lock
  // releases and this run's own client closes, on a fresh dedicated connection, so a model step that can
  // run for minutes (up to maxBatchesPerRun * cfg.model.timeoutMs) never blocks a second scan trigger
  // that only needs the lock for the network fetch/dedupe/store loop above. Gated on !dryRun (always
  // true at this point, since a run row was just finalized -- a defensive restatement, not a new check,
  // per the spec). The whole call is wrapped in one try/catch so a total triage failure (e.g. the
  // dedicated connection itself throwing, or runDeterministicTriage's first query failing before any row
  // is processed) never changes this run's own status/exit code -- only stats.triage describes the
  // failure, and the scan's own rows/response are written normally either way.
  // Gmail intake addendum G3: the description phase for gmail-sourced rows, after every source's detail
  // pass and BEFORE triage, so this run's triage scores (or A2-rescores) what it fetched. Same isolation as
  // triage: a dedicated connection after the lock released; a total failure only shows in stats.gmail_detail.
  if (!dryRun && sources.some((s) => s.name === 'gmail') && config.adapters.adapters.gmail?.detailRouting?.enabled) {
    try {
      const gdClient = await (deps.connectDedicated ?? defaultConnectDedicated)();
      try {
        const registry = buildRegistry(config);
        const fetchImpl = deps.fetch ?? fetch;
        /** @type {import('./gmail-detail.js').FetchOnce} */
        const fetchOnce = async (url) => {
          const g = await guardUrl(url, registry, { source: 'gmail-detail', lookup: deps.lookup });
          const res = await fetchImpl(g.url.toString(), { method: 'GET', headers: { 'user-agent': USER_AGENT }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
          return { status: res.status, location: res.headers.get('location'), text: res.status === 200 ? await res.text() : '' };
        };
        const gd = await runGmailDetail(gdClient, { config, now, log, fetchOnce });
        /** @type {any} */ (stats).gmail_detail = gd;
        await gdClient.query('UPDATE ic_scan_runs SET stats = stats || $2::jsonb WHERE id = $1', [runId, JSON.stringify({ gmail_detail: gd })]);
      } finally {
        await gdClient.end().catch(() => {});
      }
    } catch (err) {
      const f = errFields(err);
      log({ evt: 'gmail_detail_failed', run_id: runId, ...f });
      /** @type {any} */ (stats).gmail_detail = { enabled: true, error: f.err_code ?? 'error' };
    }
  }

  if (!dryRun) {
    /** @type {any} */
    let triageStats = { configured: Boolean(config.triage && config.triage.present) };
    // Scoring-done marker (auto-apply wait gate): stats.scoring = { done: true, outcome } is written right after
    // fit scoring ('ok' on the open triage client, 'error' / 'skipped' on a fresh bounded connection). Best
    // effort: a failed write is logged and never fails the run. finished_at is not touched.
    /** @type {'ok'|'error'|'skipped'} */
    let scoringOutcome = 'ok';
    let scoringMarkerWritten = false;
    try {
      const connectTriage = deps.connectDedicated ?? defaultConnectDedicated;
      const triageClient = await connectTriage();
      try {
        triageStats = await runTriage(triageClient, runId, config, profile, { execFile: deps.execFile, now });
        try {
          await triageClient.query('UPDATE ic_scan_runs SET stats = stats || $2::jsonb WHERE id = $1', [runId, JSON.stringify({ triage: triageStats })]);
        } catch (err) {
          log({ evt: 'triage_stats_write_failed', run_id: runId, ...errFields(err) });
        }
        if (!triageStats.configured) {
          scoringOutcome = 'skipped';
        } else {
          try {
            await triageClient.query(SCORING_MARKER_SQL, [runId, 'ok']);
            scoringMarkerWritten = true;
          } catch (err) {
            log({ evt: 'scoring_marker_write_failed', run_id: runId, ...errFields(err) });
          }
        }
      } finally {
        try {
          await triageClient.end();
        } catch {
          /* ignore */
        }
      }
    } catch (err) {
      const f = errFields(err);
      log({ evt: 'triage_failed', run_id: runId, ...f });
      triageStats = { configured: Boolean(config.triage && config.triage.present), error: f.err_code };
      scoringOutcome = 'error';
    }
    if (!scoringMarkerWritten) {
      try {
        const openMarker = () => (deps.connectDedicated ?? defaultConnectDedicated)({ connectTimeoutMs: A8_CONNECT_TIMEOUT_MS, statementTimeoutMs: A8_STATEMENT_TIMEOUT_MS });
        const markerClient = await connectBounded(openMarker, A8_CONNECT_TIMEOUT_MS);
        try {
          await markerClient.query(SCORING_MARKER_SQL, [runId, scoringOutcome]);
        } finally {
          await markerClient.end().catch(() => {});
        }
      } catch (err) {
        log({ evt: 'scoring_marker_write_failed', run_id: runId, ...errFields(err) });
      }
    }
    // Merged into the same in-memory stats object `response` is built from below (spec section 5, item
    // 6), not only written to the database above, so result.stats.triage is available synchronously to
    // whichever caller is waiting (bin/scan.js's JSON summary, or search_jobs.js's tool result) without a
    // second DB round trip.
    stats.triage = triageStats;

    // Recruiter-mail scoring (sql/030): one headless tool-less model call per pending recruiter_like or
    // thread_reply item, with its own budget (mailIntake.scoreMaxPerRun / scoreMaxPerDay), on its own dedicated
    // connection after triage. It never changes this run's status or exit code; stats.mail_score describes it.
    if (sources.some((src) => src.name === 'gmail')) {
      try {
        const msClient = await (deps.connectDedicated ?? defaultConnectDedicated)();
        try {
          const ms = await runMailScoreStage(msClient, { runId, config, now, execFile: deps.mailScoreExecFile ?? deps.execFile, log });
          /** @type {any} */ (stats).mail_score = ms;
          try {
            await msClient.query('UPDATE ic_scan_runs SET stats = stats || $2::jsonb WHERE id = $1', [runId, JSON.stringify({ mail_score: ms })]);
          } catch (err) {
            log({ evt: 'mail_score_stats_write_failed', run_id: runId, ...errFields(err) });
          }
        } finally {
          await msClient.end().catch(() => {});
        }
      } catch (err) {
        log({ evt: 'mail_score_failed', run_id: runId, ...errFields(err) });
        /** @type {any} */ (stats).mail_score = { enabled: true, error: errFields(err).err_code ?? 'error' };
      }
    }

    // Target finder stage (plan 17.3). After triage, on its own dedicated connection, weekdays only, with its
    // own deadline: the smaller of 8 minutes and (this run's wall-clock cap minus a 5-minute report reserve),
    // computed from runStartMs and runTimeoutMs. It never throws and never changes this run's status or exit
    // code; stats.targets carries ran:false plus a closed code for a skip, a throw, a hang or a timeout. The
    // daily report is built separately from the database, so it is built and sent regardless.
    try {
      const stage = deps.runTargetsStage ?? runTargetsStage;
      /** @type {any} */ (stats).targets = await stage({
        connect: () => (deps.connectDedicated ?? defaultConnectDedicated)(),
        now,
        runId,
        scanStartMs: runStartMs,
        scanTimeoutMs: runTimeoutMs,
        configDir: env.JOBSEARCH_CONFIG_DIR,
        fetch: deps.targetsFetch,
        tokenFile: env.GOOGLE_TOKEN_FILE || null,
        log,
      });
    } catch (err) {
      log({ evt: 'targets_stage_failed', run_id: runId, ...errFields(err) });
      /** @type {any} */ (stats).targets = { ran: false, error: 'stage_failed' };
    }
    // Target draft stage (plan 19.2). Right after the targets stage, on its own connection, weekdays only,
    // with its own 6-minute deadline inside the scan's. Warn and proceed: it never throws and never changes
    // this run's status. Its closed-code result rides along in stats.target_drafts (digest: drafts: n awaiting,
    // m parked) and is persisted by the write below.
    try {
      const draftStage = deps.runTargetDraftStage ?? runDraftStage;
      const drafts = await draftStage({
        connect: () => (deps.connectDedicated ?? defaultConnectDedicated)(),
        now,
        scanStartMs: runStartMs,
        scanTimeoutMs: runTimeoutMs,
        configDir: env.JOBSEARCH_CONFIG_DIR,
        callModel: deps.targetCallModel,
        log,
      });
      /** @type {any} */ (stats).target_drafts = drafts;
    } catch (err) {
      log({ evt: 'target_draft_stage_failed', run_id: runId, ...errFields(err) });
    }
    // Plan 18.7 (A8): the run row was finalized (and this run's own connection closed) before the stage ran,
    // so whatever the stage returned is persisted here on a short-lived dedicated connection, including an
    // early return that had nothing to write with (test_guard, a connect failure). Same value the stage may
    // already have written; best effort, never changes the scan. PR5 (F13): the connect and the statement
    // carry explicit timeouts, so a wedged database can never hold the finished scan open.
    try {
      const writer = await connectBounded(() => (deps.connectDedicated ?? defaultConnectDedicated)({ connectTimeoutMs: A8_CONNECT_TIMEOUT_MS, statementTimeoutMs: A8_STATEMENT_TIMEOUT_MS }), A8_CONNECT_TIMEOUT_MS);
      try {
        await writer.query('UPDATE ic_scan_runs SET stats = stats || $2::jsonb WHERE id = $1', [runId, JSON.stringify({ targets: /** @type {any} */ (stats).targets, ...(/** @type {any} */ (stats).target_drafts ? { target_drafts: /** @type {any} */ (stats).target_drafts } : {}) })]);
      } finally {
        await writer.end().catch(() => {});
      }
    } catch (err) {
      log({ evt: 'targets_stats_write_failed', run_id: runId, ...errFields(err) });
    }
  }

  log({ evt: 'run_finished', run_id: runId, status, fetched: stats.fetched, new: stats.new, updated: stats.updated, errors: errors.length });

  // Independent review Finding 1, item (c): a wedged browser/CDP connection is a live handle that can
  // keep this WHOLE PROCESS alive even after every DB write above has already completed and this function
  // is ready to return. For a one-shot CLI/dashboard-triggered process (bin/scan.js, always run to
  // completion and never shared with anything else -- see src/dashboard/scan-runner.js, which spawns
  // bin/scan.js for a 'dashboard' trigger exactly like a human running it from the CLI) there is nothing
  // left to wait for at this point, so the process exits explicitly rather than trusting Node to notice
  // the lingering handle is no longer needed. Never done for an 'mcp' trigger: that runs inside the
  // long-lived MCP/dashboard server process, which must keep serving other tool calls regardless of one
  // scan's browser teardown timing out.
  if (!browserTeardownOk && opts.trigger !== 'mcp') {
    const exitCode = status === 'ok' ? 0 : status === 'partial' ? 2 : 1;
    log({ evt: 'process_exit_after_browser_teardown_timeout', run_id: runId, exit_code: exitCode });
    (deps.exit ?? process.exit)(exitCode);
  }

  // Response
  const minPs = args.minPrescore ?? 0;
  const ordered = rows.filter((r) => (r.prescore ?? 0) >= minPs).sort((a, b) => (b.prescore ?? 0) - (a.prescore ?? 0) || String(b.posted_at ?? '').localeCompare(String(a.posted_at ?? '')));
  const compact = compactRows(ordered, { limit: args.limit ?? MAX_ROWS, dry: dryRun });
  const blind = [...new Set(sources.flatMap((s) => s.adapter.blindSpots))];
  const response = {
    ok: status !== 'failed',
    run_id: runId,
    status,
    stats,
    errors: errors.slice(0, 10),
    rows: compact.rows,
    truncated: compact.truncated,
    warnings: [...compact.warnings, ...warnings.slice(0, 10)],
    blind_spots: blind.slice(0, 6),
    hint: dryRun ? 'dry run: nothing persisted; rerun with dryRun:false to store rows' : `query_jobs({runId:${runId}, offset:${compact.rows.length}}) for the rest`,
  };
  const capped = capResponse(response, { hint: `query_jobs({runId:${runId}, offset:25}) for the rest`, maxChars: MAX_RESPONSE_CHARS - ROWS_WRAP_OVERHEAD_CHARS });
  capped.rows = untrustedRows(capped.rows);
  return capped;
}

/**
 * Detail fetch for get_job({fetchIfMissing:true}) on fetch-backed sources:
 * goes through the adapter's fetchDetail with a minimal ctx (URL guard, rate
 * limiter, details budget). Browser sources are refused by get_job itself.
 * @param {{ id: number, source: string|null, url: string|null, url_normalized: string|null, external_id: string|null }} row
 * @param {RunDeps & { withClient: <T>(fn: (c: import('pg').PoolClient) => Promise<T>) => Promise<T> }} deps
 * @returns {Promise<{ description: string|null }>}
 */
export async function fetchDetailForRow(row, deps) {
  const config = deps.config ?? loadConfig();
  const src = String(row.source ?? '');
  const name = src.startsWith('exec:') ? 'exec' : src;
  const adapter = ADAPTERS[name];
  const cfg = config.adapters.adapters[name];
  if (!adapter || !adapter.fetchDetail || !cfg) throw new JobSearchError('VALIDATION', `no detail fetch for source ${src || 'unknown'}`);
  if (adapter.needsBrowser) throw new JobSearchError('VALIDATION', `detail fetch refused for ${name}: logged-in source`);
  const registry = buildRegistry(config);
  const limiter = makeRateLimiter({ delayMs: cfg.delayMs, backoff: config.adapters.run.backoff, sleep: deps.sleep, random: deps.random });
  const controller = new AbortController();
  const signal = controller.signal;
  /** @type {import('../adapters/base.js').AdapterCtx['fetchText']} */
  const fetchText = async (url, o = {}) => {
    const host = new URL(url).hostname.toLowerCase();
    const r = await limiter.withRetry(host, () => guardedFetch(url, registry, {
      method: o.method ?? 'GET', headers: { 'user-agent': USER_AGENT, ...(o.headers ?? {}) }, body: o.body, source: o.source ?? name, fetch: deps.fetch, lookup: deps.lookup, signal, timeoutMs: 30000,
    }), { signal });
    return { status: r.status, url: r.url, text: r.text, contentType: r.contentType };
  };
  /** @type {import('../adapters/base.js').AdapterCtx} */
  const ctx = {
    signal,
    now: new Date(),
    windowStart: null,
    maxPages: 1,
    fetchText,
    async fetchJson(url, o = {}) {
      const r = await fetchText(url, { ...o, headers: { accept: 'application/json', ...(o.headers ?? {}) } });
      let json = null;
      try {
        json = JSON.parse(r.text);
      } catch {
        json = null;
      }
      return { status: r.status, url: r.url, json };
    },
    async reservePage() {
      throw new JobSearchError('VALIDATION', 'list pages are not fetched outside a scan');
    },
    async reserveDetail() {
      const r = await deps.withClient((c) => reserveBudget(c, name, { details: 1 }, { dailyPages: cfg.dailyPages, dailyDetails: cfg.dailyDetails }));
      if (!r.ok) throw new JobSearchError('BUDGET_EXHAUSTED', `daily detail budget exhausted for ${name}`);
    },
    capFor: async () => null,
    config,
    log: (f) => defaultLog.info({ source: name, ...f }),
  };
  return adapter.fetchDetail({ url: row.url, url_normalized: row.url_normalized, external_id: row.external_id, source: src }, ctx);
}
