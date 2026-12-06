// @ts-check
/**
 * Configuration loader.
 *
 * - Resolves the repo root (CLAUDE_PROJECT_DIR, else the directory four levels
 *   above this file, which is where mcp/job-search/src/core lives). The MCP
 *   launch does not run a shell, so this module loads mcp/job-search/.env
 *   itself before anything reads process.env.
 * - Validates config/*.json with zod. Config files fail closed: an invalid
 *   file refuses the run with CONFIG_INVALID.
 * - Computes sha256 over config/*.json for the config lock.
 *
 * All exports are synchronous so normalize.js can pull defaults at import.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { JobSearchError } from './errors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repo root: CLAUDE_PROJECT_DIR wins; otherwise derive from this file's location. */
export function repoRoot() {
  const env = process.env.CLAUDE_PROJECT_DIR;
  if (env && env.trim()) return path.resolve(env.trim());
  return path.resolve(HERE, '..', '..', '..', '..');
}

/** mcp/job-search directory. */
export function packageRoot() {
  return path.join(repoRoot(), 'mcp', 'job-search');
}

/**
 * Minimal .env parser: KEY=VALUE lines, `#` comments, optional single or double quotes.
 * Existing process.env values win (an explicit environment beats the file).
 * @param {string} file
 * @returns {number} count of keys applied
 */
export function loadDotenv(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return 0;
  }
  let applied = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(key)) continue;
    if (process.env[key] === undefined) {
      process.env[key] = val;
      applied++;
    }
  }
  return applied;
}

let dotenvLoaded = false;
/** Load mcp/job-search/.env once. Safe to call repeatedly. */
export function ensureDotenv() {
  if (dotenvLoaded) return;
  dotenvLoaded = true;
  loadDotenv(path.join(packageRoot(), '.env'));
}

/**
 * @typedef {Object} Env
 * @property {string|null} PG_DSN full connection URL from .env, or null to use the local defaults
 * @property {string} SCAN_CDP_URL
 * @property {string} DAILY_CDP_URL the operator's normal daily-driver Chrome (remote debugging), used
 *   only by bin/remind.js --open-dashboard to reload/focus an already-open dashboard tab. Distinct from
 *   SCAN_CDP_URL (the dedicated scan browser profile on a different port): the two must never be
 *   conflated, so this has its own env var and its own default port rather than reusing SCAN_CDP_URL.
 * @property {string} SCAN_PROFILE_DIR
 * @property {string|null} CHROME_EXECUTABLE
 * @property {string} OLLAMA_URL
 * @property {string} OLLAMA_MODEL
 * @property {string} JOBSEARCH_LOG_DIR
 * @property {string} JOBSEARCH_CONFIG_DIR
 * @property {string} GOOGLE_TOKEN_FILE
 * @property {string} GOOGLE_OAUTH_REDIRECT_URIS raw comma-separated string from .env/process.env, or ''
 *   to use src/core/google-reauth.js's five registered http://localhost:8000-8004/oauth2callback
 *   defaults (resolveRedirectUris() does the actual parsing/fallback; getEnv() passes the raw value
 *   through unchanged since '' is itself a meaningful "use the defaults" signal, not an error).
 * @property {number} GOOGLE_REAUTH_TIMEOUT_MS how long an interactive in-run Google re-auth consent
 *   window (src/core/google-reauth.js) stays open before giving up with outcome 'timeout'; default 10
 *   minutes. The unattended (non-interactive) policy in scan-run.js uses its own fixed 2-hour wait for
 *   the detached bin/google-reauth.js CLI, independent of this value.
 * @property {string} REMINDER_TO
 * @property {string} LOG_LEVEL
 * @property {string|undefined} DASHBOARD_PORT raw string from .env/process.env; bin/dashboard.js
 *   validates and falls back to its own default (7311) -- getEnv() does not itself validate or default
 *   this one, since resolvePort()'s fallback-with-warning behavior needs the raw, possibly-invalid value.
 * @property {string} JOBSEARCH_CLAUDE_BIN one-click apply (PR A): absolute path to the headless claude
 *   CLI binary src/dashboard/resume-runner.js and review-runner.js spawn.
 * @property {string} JOBSEARCH_RESUME_MODEL
 * @property {number} JOBSEARCH_RESUME_MAX_TURNS
 * @property {number} JOBSEARCH_RESUME_BUDGET_USD
 * @property {number} JOBSEARCH_RESUME_TIMEOUT_MS
 * @property {string} JOBSEARCH_REVIEW_MODEL
 */

/**
 * Resolve a path against the repo root when relative.
 * @param {string} p
 */
export function resolveFromRoot(p) {
  return path.isAbsolute(p) ? p : path.resolve(repoRoot(), p);
}

/** @returns {Env} */
export function getEnv() {
  ensureDotenv();
  const e = process.env;
  return {
    PG_DSN: e.PG_DSN || null,
    SCAN_CDP_URL: e.SCAN_CDP_URL || 'http://127.0.0.1:9333',
    DAILY_CDP_URL: e.DAILY_CDP_URL || 'http://127.0.0.1:9222',
    SCAN_PROFILE_DIR: e.SCAN_PROFILE_DIR || path.join(os.homedir(), 'chrome-scan-profile'),
    CHROME_EXECUTABLE: e.CHROME_EXECUTABLE || null,
    OLLAMA_URL: (e.OLLAMA_URL || 'http://localhost:11434').replace(/\/+$/, ''),
    OLLAMA_MODEL: e.OLLAMA_MODEL || 'mxbai-embed-large',
    JOBSEARCH_LOG_DIR: resolveFromRoot(e.JOBSEARCH_LOG_DIR || path.join('mcp', 'job-search', 'logs')),
    JOBSEARCH_CONFIG_DIR: resolveFromRoot(e.JOBSEARCH_CONFIG_DIR || path.join('mcp', 'job-search', 'config')),
    GOOGLE_TOKEN_FILE: e.GOOGLE_TOKEN_FILE || '',
    GOOGLE_OAUTH_REDIRECT_URIS: e.GOOGLE_OAUTH_REDIRECT_URIS || '',
    GOOGLE_REAUTH_TIMEOUT_MS: Number(e.GOOGLE_REAUTH_TIMEOUT_MS) > 0 ? Number(e.GOOGLE_REAUTH_TIMEOUT_MS) : 600000,
    REMINDER_TO: e.REMINDER_TO || '',
    LOG_LEVEL: e.LOG_LEVEL || 'info',
    DASHBOARD_PORT: e.DASHBOARD_PORT || undefined,
    // One-click apply PR A (spec items 5/6/11): headless resume/review runner defaults. Budget/timeout
    // defaults were tuned down from an initial live measurement (a real headless write-resume run against
    // a well-populated listing cost $0.28 / 38 s / 14 turns) -- 5 dollars and 15 minutes are a generous
    // multiple of that, not the observed figure itself.
    JOBSEARCH_CLAUDE_BIN: e.JOBSEARCH_CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
    JOBSEARCH_RESUME_MODEL: e.JOBSEARCH_RESUME_MODEL || 'sonnet',
    JOBSEARCH_RESUME_MAX_TURNS: Number(e.JOBSEARCH_RESUME_MAX_TURNS) > 0 ? Number(e.JOBSEARCH_RESUME_MAX_TURNS) : 80,
    JOBSEARCH_RESUME_BUDGET_USD: Number(e.JOBSEARCH_RESUME_BUDGET_USD) > 0 ? Number(e.JOBSEARCH_RESUME_BUDGET_USD) : 5,
    JOBSEARCH_RESUME_TIMEOUT_MS: Number(e.JOBSEARCH_RESUME_TIMEOUT_MS) > 0 ? Number(e.JOBSEARCH_RESUME_TIMEOUT_MS) : 15 * 60 * 1000,
    JOBSEARCH_REVIEW_MODEL: e.JOBSEARCH_REVIEW_MODEL || 'sonnet',
  };
}

/**
 * Best-effort database name extraction from a connection string, for assertTestDbGuard() only -- an
 * unparseable string just fails that guard's "_test" check, which is the safe direction.
 * @param {string} connectionString
 * @returns {string|null}
 */
function dbNameFromConnectionString(connectionString) {
  try {
    return decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ''));
  } catch {
    return null;
  }
}

/**
 * Structural guard against running a test file directly (`node --test test/x.test.js`) instead of
 * through `npm test` / bin/run-tests.js: PG_DSN then resolves to whatever .env already points at -- the
 * real, configured database, not the isolated "_test" database bin/run-tests.js bootstraps and points
 * PG_DSN at for its spawned child. That exact mistake corrupted a real, shared singleton row
 * (ic_report_state) in this project's own database once; it was caught and repaired by hand, which is
 * not a defense, just luck. This guard makes the same mistake fail loudly and immediately, before any
 * connection is opened, instead of silently succeeding against production.
 *
 * Called from pgConnectionConfig() itself (not only from src/core/db.js's getPool()/connectDedicated()):
 * several test files construct `new pg.Client(pgConnectionConfig())` directly rather than going through
 * db.js, which is exactly the pathway the real incident went through -- a guard placed only in db.js
 * would not have caught it. pgConnectionConfig() is the one function every one of those paths actually
 * calls, so the check lives here; db.js additionally calls this same guard on its own two entry points
 * as a second, redundant layer.
 *
 * "Running under the test runner" is detected three ways -- any one trips the guard, this is a total
 * classification of the ways this project's tests get invoked, not a best-effort heuristic:
 *   - process.env.NODE_TEST_CONTEXT is set (Node's own `node --test` marker; present on every worker
 *     under this project's supported Node versions)
 *   - any process.argv entry contains "--test" (belt and braces for an invocation shape where Node
 *     surfaces the flag in argv instead of consuming it before argv is built)
 *   - process.env.JOBSEARCH_TEST_GUARD === '1' (bin/run-tests.js sets this explicitly on its spawned
 *     child alongside the test PG_DSN, so the guard still trips even on a future Node version that stops
 *     setting NODE_TEST_CONTEXT)
 *
 * When running under the test runner, the resolved database name MUST end in "_test" -- this mirrors
 * bin/bootstrap-test-db.js's own hard safety gate. bootstrap-test-db.js itself calls pgConnectionConfig()
 * from bin/run-tests.js's PARENT process (before the `node --test` child is even spawned), which is
 * never itself running under the test runner, so its legitimate need to resolve the REAL source
 * database's DSN (to pg_dump the schema FROM it) is unaffected by this guard.
 * @param {import('pg').ClientConfig} cfg
 */
export function assertTestDbGuard(cfg) {
  const underTestRunner = Boolean(process.env.NODE_TEST_CONTEXT)
    || process.argv.some((a) => typeof a === 'string' && a.includes('--test'))
    || process.env.JOBSEARCH_TEST_GUARD === '1';
  if (!underTestRunner) return;
  const dbName = 'connectionString' in cfg && typeof cfg.connectionString === 'string'
    ? dbNameFromConnectionString(cfg.connectionString)
    : /** @type {{ database?: string }} */ (cfg).database ?? null;
  if (typeof dbName === 'string' && dbName.endsWith('_test')) return;
  throw new Error(
    `refusing to connect to database "${dbName ?? '(unknown)'}" while running under the Node test runner: its name does not end in "_test". `
    + `Run tests through "npm test" (bin/run-tests.js), which bootstraps an isolated "_test" database and points PG_DSN at it for you. `
    + `Never run a test file directly with "node --test <file>" -- that connects to whatever PG_DSN/.env already points at, which is the real database most of the time.`,
  );
}

/**
 * pg connection options. With PG_DSN set, the URL is used verbatim; otherwise
 * the local trust-auth defaults (host localhost, port 5432, db ic_context,
 * user postgres, no password) are given as discrete fields. Kept as fields on
 * purpose: no connection URL literal lives in tracked source.
 * @param {string|null} [dsn] override (CLI --dsn)
 * @returns {import('pg').ClientConfig}
 */
export function pgConnectionConfig(dsn) {
  const env = getEnv();
  const url = dsn ?? env.PG_DSN;
  /** @type {import('pg').ClientConfig} */
  const cfg = url ? { connectionString: url } : { host: 'localhost', port: 5432, database: 'ic_context', user: 'postgres' };
  assertTestDbGuard(cfg);
  return cfg;
}

// ---------------------------------------------------------------------------
// zod schemas
// ---------------------------------------------------------------------------

const FORBIDDEN_SELECTOR = /(text=|:has-text|>>|xpath=)/i;
const selector = z.string().min(1).max(300).refine((s) => !FORBIDDEN_SELECTOR.test(s), {
  message: 'selector may not contain text=, :has-text, >>, or xpath=',
});

const domain = z.string().regex(/^[a-z0-9.-]+$/i, 'domain must be a bare hostname');
const pathPattern = z.string().min(1).max(300).refine((p) => {
  try {
    new RegExp(p);
    return true;
  } catch {
    return false;
  }
}, { message: 'pathPattern must be a valid regex' });

const adapterSchema = z.object({
  transport: z.enum(['browser', 'fetch', 'html']),
  domains: z.array(domain),
  pathPatterns: z.array(pathPattern),
  delayMs: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).refine(([a, b]) => a <= b, 'delayMs min must be <= max'),
  /** Per-source override of the jittered gap between DETAIL fetches specifically (detail-pacing fix); falls back to delayMs when absent, so an existing config with no detailDelayMs paces detail fetches exactly as before this option existed. */
  detailDelayMs: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).refine(([a, b]) => a <= b, 'detailDelayMs min must be <= max').optional(),
  dailyPages: z.number().int().positive(),
  dailyDetails: z.number().int().nonnegative(),
  maxPagesPerQuery: z.number().int().min(1).max(5),
  /** Per-source override of run.detailFetchMinPrescore (spec R4.1); falls back to the run-level default when absent. */
  detailFetchMinPrescore: z.number().int().min(0).max(100).optional(),
  /** Per-source override of run.detailMaxAttempts (spec R4 item 2's detail_outcome retry cap); falls back to the run-level default when absent. */
  detailMaxAttempts: z.number().int().positive().optional(),
  /** Per-source override of run.detailFetchTimeoutMs (scan-hang-timeouts fix, spec item A); falls back to the run-level default when absent. */
  detailFetchTimeoutMs: z.number().int().positive().optional(),
  /** Hard cap on pages fetched for this source across the WHOLE run, regardless of how many queries the profile plans (spec R5.1); undefined means no extra cap beyond the daily/per-query ones. */
  maxPagesPerRun: z.number().int().positive().optional(),
  /** Hard cap on DETAIL fetches queued+attempted for this source within a single scan run (detail-pacing fix), independent of the daily dailyDetails pool; null (the default) means no per-run cap. Ignored by bin/backfill-detail.js (bounded by --limit and the daily pool instead). */
  maxDetailsPerRun: z.number().int().positive().nullable().default(null),
  /** Gmail intake addendum G3 (gmail only): description routing for gmail-sourced rows. Per-run and
   * per-day caps per branch (per-day counted on ic_scan_budget pseudo-sources gmail-route:<branch>), the
   * tracker unwrap hop limit, and the unwrap hop daily cap (B10, gmail-route:unwrap). */
  detailRouting: z.object({
    enabled: z.boolean().default(true),
    detailMaxAttempts: z.number().int().positive().default(3),
    maxHops: z.number().int().min(1).max(10).default(5),
    unwrapPerDay: z.number().int().min(0).default(300),
    linkedin: z.object({ perDay: z.number().int().min(0).default(40), perRun: z.number().int().min(0).default(20) }).default({}),
    indeed: z.object({ perDay: z.number().int().min(0).default(20), perRun: z.number().int().min(0).default(10) }).default({}),
    ats: z.object({ perDay: z.number().int().min(0).default(20), perRun: z.number().int().min(0).default(10) }).default({}),
    generic: z.object({ perDay: z.number().int().min(0).default(60), perRun: z.number().int().min(0).default(30) }).default({}),
  }).optional(),
});

/**
 * Single source of truth for the "Houston / Texas" report section's prescore floor (spec item 5;
 * threading fix: report.js's buildScanReport() imports this directly instead of hardcoding its own copy
 * of the number 40, so there is exactly one place this default lives -- the zod schema below and every
 * caller's own fallback, when config is unavailable, both reference it).
 */
export const DEFAULT_REPORT_HOME_MIN_PRESCORE = 40;

export const adaptersSchema = z.object({
  dedup: z.object({
    repostGapDays: z.number().int().positive(),
    reviewAutoSeparateDays: z.number().int().positive(),
    titleSimilarity: z.number().min(0).max(1),
    companySimilarity: z.number().min(0).max(1),
    postedAtCorroborationDays: z.number().int().nonnegative(),
    expireAfterAbsentRuns: z.number().int().positive(),
  }),
  trackingParams: z.array(z.string().min(1)),
  /** Trailing source-UI fragments to strip from a title (spec R3.1 defense: LinkedIn's verified-badge
   * text, "<title> with verification"). Total classification in normalize.js's stripTrailingUiFragments:
   * a fragment not on this list is left in place, never guessed at. */
  titleTrailingFragments: z.array(z.string().min(1)).default(['with verification']),
  httpAllowedHosts: z.array(domain),
  adapters: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), adapterSchema),
  run: z.object({
    maxPlannedPagesPerRun: z.number().int().positive(),
    /** Wall-clock cap for a whole scan run (scan-hang-timeouts fix, spec item B): supersedes the old
     * "abort and hope" timer -- when this fires, remaining sources/detail items are skipped, a
     * RUN_WALLCLOCK_EXCEEDED warning is recorded, and the run still proceeds to triage/report/run_finished
     * rather than being marked failed. Defaulted to 40 minutes (bumped from 20; independent review
     * Finding 2 corrected an initial 50-minute default): observed Task Scheduler jitter has pushed the
     * scan run to start 38 minutes late (07:08 against a 06:30 trigger), which against the 09:00 trigger is
     * 09:38; 09:38 + 50min = 10:28 is already past the 10:25 auto-apply HARD deadline; 09:38 + 40min = 10:18
     * still clears it with margin. config/adapters.json may still
     * override it explicitly. */
    runTimeoutMinutes: z.number().int().positive().default(40),
    heartbeatStaleMinutes: z.number().int().positive(),
    detailFetchMinPrescore: z.number().int().min(0).max(100),
    /** Hard per-item timeout for a single detail fetch (scan-hang-timeouts fix, spec item A): the incident
     * this exists for was a Playwright cookies()/goto() call inside an adapter's fetchDetail that never
     * resolved and never rejected, with nothing downstream re-checking the abort signal mid-fetch. On
     * timeout the item is recorded as a failed detail fetch (err_code DETAIL_TIMEOUT) and the source's
     * cached page/capability is closed and rebuilt before the next queued item runs, since neither
     * cookies() nor goto() honor cancellation any other way. */
    detailFetchTimeoutMs: z.number().int().positive().default(45000),
    /** Retry cap for a re-queued detail fetch on a listing an earlier scan already saw (spec R4 item 2:
     * a row is eligible for a detail-fetch retry only while detail_attempts stays below this and its
     * stored detail_outcome is not already 'fetched'). Defaulted rather than required in config/adapters.json
     * so existing deployed configs keep validating unchanged. */
    detailMaxAttempts: z.number().int().positive().default(3),
    backoff: z.object({ maxDelayMs: z.number().int().positive(), retries: z.number().int().nonnegative() }),
    throttleRatio: z.number().min(0).max(1),
    /** IANA zone for report day-bucketing (spec R1, decision 25). */
    timezone: z.string().min(1).default('America/Chicago'),
    /** Default row count for the report's "Look at these" section (spec R1.2b). */
    reportTopN: z.number().int().positive().default(10),
    /** Minimum prescore for the report's "Houston / Texas" section (independent review round 2 fix: an unfiltered "any prescore" list surfaced very low-relevance rows like an RN Clinical Director posting). */
    reportHomeMinPrescore: z.number().int().min(0).max(100).default(DEFAULT_REPORT_HOME_MIN_PRESCORE),
  }),
});

export const atsBoardsSchema = z.object({
  greenhouse: z.array(z.object({
    board: z.string().regex(/^[a-z0-9-]+$/),
    company: z.string().min(1),
    hosts: z.array(domain).default([]),
    enabled: z.boolean().default(true),
  })),
  lever: z.array(z.object({
    company: z.string().regex(/^[a-z0-9-]+$/),
    displayName: z.string().min(1),
    enabled: z.boolean().default(true),
  })),
  workday: z.array(z.object({
    tenant: z.string().regex(/^[a-z0-9_-]+$/),
    site: z.string().min(1),
    wd: z.string().regex(/^wd\d+$/),
    displayName: z.string().min(1),
    enabled: z.boolean().default(true),
  })),
  dayforce: z.array(z.object({
    host: domain,
    client: z.string().regex(/^[a-z0-9_-]+$/i),
    lang: z.string().regex(/^[a-z]{2}-[A-Z]{2}$/),
    displayName: z.string().min(1),
    enabled: z.boolean().default(true),
  })),
});

const httpsUrl = z.string().url().refine((u) => /^https:\/\//i.test(u), { message: 'listUrl must be https' });

export const execBoardsSchema = z.object({
  boards: z.array(z.object({
    slug: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().min(1),
    listUrl: httpsUrl,
    domains: z.array(domain).min(1),
    pathPatterns: z.array(pathPattern).min(1),
    mode: z.enum(['fetch', 'browser']),
    enabled: z.boolean().default(true),
    selectors: z.object({
      item: selector.optional(),
      title: selector.optional(),
      link: selector.optional(),
      location: selector.optional(),
    }).optional(),
  }).refine((b) => {
    try {
      const host = new URL(b.listUrl).hostname.toLowerCase();
      return b.domains.some((d) => host === d.toLowerCase() || host.endsWith('.' + d.toLowerCase()));
    } catch {
      return false;
    }
  }, { message: 'listUrl host must be one of the board domains' })),
});

/**
 * config/ats-apply.json (apply pipeline slice 2, spec-adversary amendment S11): the ATS host registry
 * consumed by src/apply/ats-detect.js's classifyApplyUrl(). List-based host matching only -- Workday's
 * tenant.wdN.myworkdayjobs.com hostname shape and Dayforce's CandidatePortal path shape are structural
 * parsing rules pinned directly in ats-detect.js (amendment S4), not config-driven, so this schema only
 * validates the two ATSs' bare host suffix and never grows a pattern field for either. `hosts` reuses the
 * `domain` schema already defined above (bare hostname, no scheme/path) so every entry validates the same
 * way config/ats-boards.json's own host lists do.
 */
export const atsApplySchema = z.object({
  _comment: z.string().optional(),
  greenhouse: z.object({ hosts: z.array(domain).min(1) }),
  lever: z.object({ hosts: z.array(domain).min(1) }),
  smartrecruiters: z.object({ hosts: z.array(domain).min(1) }),
  icims: z.object({ hostSuffix: domain }),
  dayforce: z.object({ hostSuffix: domain }),
  linkedin: z.object({ hostSuffix: domain }),
  indeed: z.object({ hostSuffix: domain }),
});

/**
 * Ready to apply list (A10): the hard ceiling on listing-mode resume generations per America/Chicago day,
 * across every trigger (the morning run and the dashboard button share one budget source). Config can
 * lower it, never raise it; no request parameter overrides it.
 */
export const READY_RESUME_HARD_CEILING = 10;

/**
 * One-click apply / auto-apply gate config (PR A spec item 2, config/auto-apply.json). `floors` feeds
 * src/core/salary-floor.js's resolveFloor() directly -- every value here is a whole US dollar annual
 * figure, never a config-file magic number duplicated in code.
 */
export const autoApplySchema = z.object({
  _comment: z.string().optional(),
  fitFloor: z.number().int().min(0).max(100).default(70),
  dailyCap: z.number().int().positive().default(5),
  atsAllow: z.array(z.enum(['greenhouse', 'lever', 'workday', 'dayforce', 'indeed_easy', 'linkedin_easy', 'icims', 'smartrecruiters', 'company_site', 'unknown']))
    .default(['greenhouse', 'lever', 'smartrecruiters', 'workday', 'icims', 'dayforce']),
  floors: z.object({
    texas_or_remote: z.number().positive().default(225000),
    relocation: z.number().positive().default(275000),
  }).default({}),
  // Auto-apply PR B additions (docs/auto-apply-spec.md). probeCapPerSource/probeRowCap bound how much of
  // the apply-target probe registry's redirect-chasing bin/auto-apply.js's prepare phase spends per run;
  // reprobeAfterHours is the cooldown before a listing whose apply target is still unresolved is tried
  // again; lockMinutes/pollSeconds size bin/auto-apply.js's own advisory-lock contention poll (mirrors
  // src/core/scan-run.js's LOCK_KEY, but polls instead of failing on the first try since a scan can hold
  // the lock for a while).
  probeCapPerSource: z.number().int().positive().default(10),
  probeRowCap: z.number().int().positive().default(3),
  reprobeAfterHours: z.number().int().positive().default(48),
  lockMinutes: z.number().int().positive().default(40),
  pollSeconds: z.number().int().positive().default(30),
  // Scan-wait fix (2026-09-04 race between the 06:55 auto-apply task and a late-starting scan): one
  // deadline-aware wait loop, two America/Chicago local-time deadlines. waitDeadlineLocal (soft) bounds how
  // long auto-apply waits on a scan that has not even started, or has already failed/is unreadable
  // (never_started/failed/unknown) before self-healing Chrome and proceeding anyway. waitHardDeadlineLocal
  // (hard) bounds how long it waits on a scan that IS actively running/stalled -- past that, prepare/apply
  // are skipped entirely (Chrome and the advisory lock belong to the scan) and select runs read-only for
  // the report. waitStaleHeartbeatMinutes mirrors adapters.json's own run.heartbeatStaleMinutes (default
  // 10) but is a SEPARATE key here since auto-apply's wait loop is a distinct consumer that should not
  // silently start tracking scan.js's own reaper threshold if that one is ever retuned independently.
  waitForScan: z.boolean().default(true),
  waitDeadlineLocal: z.string().regex(/^\d{1,2}:\d{2}$/, 'waitDeadlineLocal must be "HH:MM"').default('10:10'),
  waitHardDeadlineLocal: z.string().regex(/^\d{1,2}:\d{2}$/, 'waitHardDeadlineLocal must be "HH:MM"').default('10:25'),
  waitPollSeconds: z.number().int().positive().default(60),
  waitStaleHeartbeatMinutes: z.number().int().positive().default(10),
  // Probe throughput fix: probeFitFloor/probeRowCapWithBrowser widen the prepare-phase query beyond the
  // old single probeRowCap (3) for rows that never need a browser (everything but LinkedIn); LinkedIn rows
  // still cap at probeRowCap regardless of browser availability (spec amendment A1). probeTimeBudgetMs
  // bounds the whole prepare phase by wall-clock time, checked between rows only, never mid-row.
  probeFitFloor: z.number().int().min(0).max(100).default(70),
  probeRowCapWithBrowser: z.number().int().positive().default(40),
  probeTimeBudgetMs: z.number().int().positive().default(600000),
  // Assisted LinkedIn Easy Apply (operator decision 2026-10-04; src/apply/easy-apply-policy.js mirrors these
  // defaults as EASY_APPLY_DEFAULTS). easyApplyDaily is consumed at attempt start via reserveBudget (and
  // also charged against LinkedIn's own daily budget); morning runs only inside windowStartLocal-
  // windowEndLocal America/Chicago with a 20-40 minute jittered gap; dashboard clicks need a 5 minute gap.
  linkedin: z.object({
    easyApplyDaily: z.number().int().min(0).max(25).default(5),
    windowStartLocal: z.string().regex(/^\d{2}:\d{2}$/).default('09:00'),
    windowEndLocal: z.string().regex(/^\d{2}:\d{2}$/).default('19:00'),
    morningSpacingMinMinutes: z.number().int().positive().default(20),
    morningSpacingMaxMinutes: z.number().int().positive().default(40),
    dashboardSpacingMinutes: z.number().int().positive().default(5),
    breakerHours: z.number().positive().default(24),
    runTimeoutMinutes: z.number().int().positive().default(15),
    staleAwaitingHours: z.number().positive().default(24),
  }).default({}),
  // Assisted Workday (spec v1 clause 8): the model fills the wizard and stops before Submit. submitMode
  // 'assisted' leaves the verified Review page open for Damian to submit; 'unattended' (unattended submit
  // spec item 2) lets a scripted worker step (never the model, never a tool verb) click the single Submit
  // control after a verified finish, behind src/apply/submit-gate.js classifyPreSubmit. There is no Workday daily
  // cap; breakerHours sizes the Workday breaker trip.
  workday: z.object({
    submitMode: z.enum(['assisted', 'unattended']).default('assisted'),
    breakerHours: z.number().positive().default(24),
    runTimeoutMinutes: z.number().int().min(8).max(30).default(15),
  }).default({}),
  // Unblock-auto-apply Item 1: the morning driver for approved rows (src/apply/approved-driver.js). Off by
  // default so a config without the block never drives anything; maxPerRun bounds worker runs per morning.
  approvedDriver: z.object({
    enabled: z.boolean().default(false),
    maxPerRun: z.number().int().min(0).max(25).default(5),
  }).default({}),
  // Ready to apply list (spec-ready-to-apply-v1; src/core/ready-to-apply.js READY_DEFAULTS mirrors these).
  // fitFloor null inherits autoApply.fitFloor. resume.dailyCap is bounded by READY_RESUME_HARD_CEILING
  // (A10): a larger value fails config load, and no request can raise it.
  readyToApply: z.object({
    enabled: z.boolean().default(true),
    fitFloor: z.number().int().min(0).max(100).nullable().default(null),
    includeEasyApply: z.boolean().default(true),
    noControlRepeatToList: z.number().int().min(1).max(10).default(2),
    noControlHoldMaxDays: z.number().int().min(0).max(30).default(3),
    staleDays: z.number().int().min(1).max(365).default(21),
    autoStallRuns: z.number().int().min(1).max(10).default(2),
    staleNeedsHumanHours: z.number().int().min(1).max(720).default(24),
    driftThreshold: z.number().min(0).max(1).default(0.4),
    driftMinRows: z.number().int().min(1).max(1000).default(5),
    reportMaxRows: z.number().int().min(1).max(500).default(40),
    heldReportMaxRows: z.number().int().min(1).max(500).default(20),
    resume: z.object({
      enabled: z.boolean().default(true),
      dailyCap: z.number().int().min(0).max(READY_RESUME_HARD_CEILING).default(READY_RESUME_HARD_CEILING),
      maxAttempts: z.number().int().min(1).max(2).default(2),
      maxRunMinutes: z.number().int().min(1).max(600).default(180),
      spawnLockWaitSeconds: z.number().int().min(0).max(3600).default(600),
      autoApplyWaitMinutes: z.number().int().min(0).max(600).default(240),
    }).default({}),
  }).default({}),
  // Unblock-auto-apply Item 2: reroute LinkedIn listings that apply on the company site to that ATS.
  // maxPerRun bounds LinkedIn probe page loads for rerouting per run (two details reserved per probe).
  reroute: z.object({
    enabled: z.boolean().default(true),
    maxPerRun: z.number().int().min(0).max(25).default(5),
  }).default({}),
  // Unattended submit (spec item 6, v2 C1): read FRESH from disk at click time by
  // src/apply/submit-gate.js. `enabled: false` is the kill switch for every ATS at once; `ats` turns each
  // ATS on individually (a missing key is off); dailySubmitCap counts submit markers (clicks), not
  // approvals. Indeed is never listed; LinkedIn Easy Apply is listed for the morning run's scripted Submit only. The default is OFF, so
  // a config file without this block never submits unattended.
  unattendedSubmit: z.object({
    enabled: z.boolean().default(false),
    ats: z.object({
      greenhouse: z.boolean().default(false),
      lever: z.boolean().default(false),
      smartrecruiters: z.boolean().default(false),
      icims: z.boolean().default(false),
      dayforce: z.boolean().default(false),
      workday: z.boolean().default(false),
      linkedin: z.boolean().default(false),
      company_site: z.boolean().default(false),
    }).strict().default({}),
    dailySubmitCap: z.number().int().min(1).max(25).default(5),
  }).strict().default({}),
});

export const companyAliasesSchema = z.object({
  _comment: z.string().optional(),
  aliases: z.record(z.string().min(1), z.string().min(1)),
});

/**
 * Total classification of a listing's noise_class (spec R2.1, decisions 1-8): every row maps to exactly
 * one of these. 'ok' and 'ok_manual' are terminal outcomes of the source check, never a config rule's
 * `class`; 'unknown_source' is likewise terminal, never a config rule. The four remaining values are the
 * classes a config/noise-rules.json rule may declare.
 */
export const NOISE_CLASSES = Object.freeze(['ok', 'ok_manual', 'aggregator_repost', 'fractional_or_founder', 'staffing_generic', 'unknown_source', 'suspect']);
/** Classes a config/noise-rules.json rule is allowed to declare (excludes the terminal source-check outcomes). */
export const NOISE_RULE_CLASSES = Object.freeze(['aggregator_repost', 'fractional_or_founder', 'staffing_generic', 'suspect']);

const noiseRuleSchema = z.discriminatedUnion('class', [
  z.object({
    class: z.literal('aggregator_repost'),
    priority: z.number().int(),
    aggregatorHosts: z.array(domain).default([]),
    aggregatorGmailParsers: z.array(z.string().min(1)).default([]),
  }),
  z.object({ class: z.literal('fractional_or_founder'), priority: z.number().int() }),
  z.object({
    class: z.literal('staffing_generic'),
    priority: z.number().int(),
    staffingFirms: z.array(z.string().min(1)).default([]),
  }),
  z.object({ class: z.literal('suspect'), priority: z.number().int() }),
]);

/**
 * config/noise-rules.json (spec R2.1, decision 5/8): rules are evaluated in ascending `priority` order,
 * first match wins -- never file position (no positional/contiguity assumption on a human-edited file).
 * Two rules sharing a priority, or a rule missing one, fails validation outright (decision 5/8).
 */
export const noiseRulesSchema = z.object({
  rules: z.array(noiseRuleSchema).refine((rules) => {
    const seen = new Set();
    for (const r of rules) {
      if (seen.has(r.priority)) return false;
      seen.add(r.priority);
    }
    return true;
  }, { message: 'noise-rules.json: every rule must have a distinct priority' }),
  multipliers: z.record(z.enum(/** @type {[string, ...string[]]} */ (NOISE_CLASSES)), z.number().min(0).max(2)).refine(
    (m) => NOISE_CLASSES.every((c) => typeof m[c] === 'number'),
    { message: `noise-rules.json: multipliers must define every noise class: ${NOISE_CLASSES.join(', ')}` },
  ),
});

/** Closed enum: every alert-senders.json entry must map to a parser that exists (src/adapters/gmail-parsers.js). */
export const GMAIL_PARSER_NAMES = Object.freeze(['linkedin', 'indeed-alert', 'indeed-match', 'lensa', 'ladders', 'dice', 'efinancialcareers', 'remotehunter', 'jobs2web']);

const emailAddress = z.string().min(3).max(200).regex(/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/, 'address must be a lowercase email address');

/**
 * The ONE keyword list unhandled-sender discovery uses for both its Gmail `subject:(...)` query and its
 * subject classification (Gmail intake addendum B8), so the two can never drift apart.
 */
export const DISCOVERY_DEFAULT_KEYWORDS = Object.freeze([
  'job', 'jobs', 'hiring', 'opening', 'openings', 'opportunity', 'opportunities', 'position', 'positions', 'role', 'roles', 'career', 'careers',
]);

/**
 * Word-boundary, case-insensitive subject matcher built from the discovery keyword list (B8).
 * @param {readonly string[]} keywords
 */
export function discoverySubjectRegex(keywords) {
  const words = keywords.map((k) => String(k).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
  return new RegExp(`\\b(?:${words.join('|') || '(?!)'})\\b`, 'i');
}

// Personal recruiter-mail intake (sql/029): config/mail-intake.json is OPTIONAL and deliberately NOT in
// CONFIG_FILES (an edit must not trip the config lock). Its content hash feeds the classifier's rules_version,
// so any edit reprocesses unsorted and bulk mail on the next scan. Absent file means these defaults.
const intakeDomain = z.string().min(3).max(120).regex(/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/, 'domain must be lowercase, like example.com');
export const DEFAULT_SEARCH_FIRM_DOMAINS = Object.freeze([
  'forsythbarnes.com', 'heidrick.com', 'spencerstuart.com', 'kornferry.com', 'russellreynolds.com', 'egonzehnder.com',
  'kingsleygate.com', 'diversifiedsearch.com', 'stantonchase.com',
]);
export const DEFAULT_LINKEDIN_INMAIL_SENDERS = Object.freeze(['inmail-hit-reply@linkedin.com', 'messages-noreply@linkedin.com']);
export const mailIntakeSchema = z.object({
  enabled: z.boolean().default(true),
  /** Extra addresses that count as Damian (the Gmail profile address is learned from the sent folder). Reply-To and Sender never grant self. */
  selfAddresses: z.array(emailAddress).default([]),
  /** The current employer's domains: mail from them is counted as internal, never surfaced. */
  employerDomains: z.array(intakeDomain).default(['advisicon.com']),
  searchFirmDomains: z.array(intakeDomain).default([...DEFAULT_SEARCH_FIRM_DOMAINS]),
  linkedinInmailSenders: z.array(emailAddress).default([...DEFAULT_LINKEDIN_INMAIL_SENDERS]),
  /** Full bodies fetched per run (candidates only). The overflow is reported as "N not read beyond the cap". */
  maxBodies: z.number().int().min(0).max(500).default(150),
  /** Metadata reads per run; the remainder is reported, never silently dropped. */
  maxMetadata: z.number().int().min(0).max(2000).default(400),
  /** Review items surfaced per run; the rest are a count. */
  reviewCap: z.number().int().min(1).max(200).default(25),
  snippetMax: z.number().int().min(50).max(500).default(500),
  topSenders: z.number().int().min(1).max(50).default(10),
  /** Recruiter-mail scoring (sql/030): its own reserve, separate from triage's maxBatchesPerRun. */
  scoreEnabled: z.boolean().default(true),
  scoreMaxPerRun: z.number().int().min(0).max(200).default(20),
  scoreMaxPerDay: z.number().int().min(0).max(1000).default(40),
  scoreTimeoutMs: z.number().int().min(1000).max(600000).default(120000),
  /** Model for the scoring call; absent means triage's model. */
  scoreModel: z.string().min(1).optional(),
}).default({});

export const alertSendersSchema = z.object({
  senders: z.array(z.object({
    address: emailAddress,
    parser: z.enum(/** @type {[string, ...string[]]} */ (GMAIL_PARSER_NAMES)),
    enabled: z.boolean().default(true),
    comment: z.string().optional(),
    // Gmail intake addendum G2: a jobs2web job agent names no company in its cards, so the entry carries it.
    company: z.string().min(1).optional(),
  }).superRefine((s, ctx) => {
    if (s.parser === 'jobs2web' && !s.company) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a jobs2web sender needs "company"' });
    if (s.parser !== 'jobs2web' && s.company !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: '"company" is only for jobs2web senders' });
  })),
  // Unhandled-sender discovery (G2, B8): metadata-only, nothing parsed or stored. maxMessages bounds the
  // metadata reads per run; perSenderMax caps how many messages one unregistered address may use, so one
  // noisy sender never hides the rest (the address is then excluded from the next list query).
  discovery: z.object({
    enabled: z.boolean().default(true),
    maxMessages: z.number().int().min(0).max(200).default(40),
    perSenderMax: z.number().int().min(1).max(20).default(3),
    keywords: z.array(z.string().min(2)).min(1).default([...DISCOVERY_DEFAULT_KEYWORDS]),
    ignoredSenders: z.array(emailAddress).default([]),
  }).default({}),
  // G4/B7: a registered sender with at least this many emails in a run is checked for PARSER BROKEN.
  health: z.object({ parserBrokenMinEmails: z.number().int().min(1).default(1) }).default({}),
});

/**
 * Slice 3 auto-triage config (docs/slice3-auto-triage-spec.md section 3). `deterministic` and `model`
 * are independent toggles, both defaulting to `false`: model scoring ships off "until verified" (locked
 * decision); deterministic auto-skip/auto-new ships off by default too so a fresh clone or fork never
 * auto-marks rows until an operator deliberately opts in. `floor === ceiling` is a legal, accepted
 * degenerate case (the `.refine` only requires `<=`, not `<`): every row lands in skip_low or auto_new,
 * model_band is permanently empty, and the model step never has anything to batch.
 */
export const triageSchema = z.object({
  deterministic: z.object({
    enabled: z.boolean().default(false),
    floor: z.number().int().min(0).max(100).default(40),
    ceiling: z.number().int().min(0).max(100).default(70),
  }).refine((d) => d.floor <= d.ceiling, { message: 'triage.json: deterministic.floor must be <= ceiling' }).default({}),
  model: z.object({
    enabled: z.boolean().default(false), // off until verified, per the locked decision
    modelName: z.string().min(1).default('claude-sonnet-5'),
    batchSize: z.number().int().min(10).max(20).default(15),
    skipMaxFit: z.number().int().min(0).max(100).default(30),
    timeoutMs: z.number().int().positive().default(60000),
    maxListingsPerRun: z.number().int().positive().default(200),
    maxBatchesPerRun: z.number().int().positive().default(15),
    descriptionTruncateChars: z.number().int().positive().default(1200),
    // Unblock-auto-apply Item 4: scoreFloor opens a model_low band, prescore in [scoreFloor,
    // deterministic.floor), sent to the model with a full status decision instead of auto-skipped. Absent
    // means deterministic.floor (no model_low band at all, unchanged behavior). Sticky-skip and the scope
    // gate keep deterministic.floor regardless. backlogPerRun bounds the backlog sweep (untriaged rows from
    // earlier runs, newest first); 0 turns it off. Score-everything (2026-10-07): scoreFloor 0 sends every
    // noise-ok row to the model (prescore is clamped to [0, 100], so skip_low cannot fire); the backlog
    // max is 5000 so one run can drain an accumulated unscored backlog, while staying bounded.
    scoreFloor: z.number().int().min(0).max(100).optional(),
    backlogPerRun: z.number().int().min(0).max(5000).default(0),
    // Rolling window (days) for the backlog sweep and the automatic-skip_low reskip sweep: only rows whose
    // first_seen is on or after current_date - N are swept. null (the default) means no age limit. This
    // run's own rows are triaged regardless of age.
    backlogMaxAgeDays: z.number().int().positive().nullable().default(null),
  }).default({}),
});

export const CONFIG_FILES = Object.freeze([
  'adapters.json', 'ats-boards.json', 'exec-boards.json', 'company-aliases.json', 'alert-senders.json', 'noise-rules.json',
  // Apply pipeline slice 2 (spec-adversary amendment S11): config/ats-apply.json is the ATS host
  // registry classifyApplyUrl() (src/apply/ats-detect.js) reads at runtime, so it is hashed here like
  // every other config file -- a change to it is config drift and must be deliberate. NOTE for the apply
  // runner (slice 5): it must hard-refuse a config-lock mismatch the same way bin/scan.js does
  // (CONFIG_LOCK_MISMATCH, exit non-zero), never soft-banner it the way the dashboard server does -- an
  // apply run submitting a real application under a silently-drifted ATS host list is a materially worse
  // failure mode than a stale dashboard banner.
  'ats-apply.json',
  // One-click apply (PR A spec item 2): config/auto-apply.json holds fitFloor/dailyCap/atsAllow and the
  // salary floors src/core/salary-floor.js reads -- hashed here for the same reason as ats-apply.json
  // above, a change to any of these is config drift and must be deliberate.
  'auto-apply.json',
  // Slice 3 auto-triage (spec section 3): three of the original four hashed for "config drift must be
  // deliberate", even though triage.json is loaded tolerantly (readOptionalValidated, below) --
  // computeConfigHash() hashes a "<missing>" placeholder for an absent file without throwing, so this
  // list growing never blocks loadConfig() on its own; it only changes the config-lock hash, which is why
  // the real triage.json + a fresh config.lock.json must ship in the same deploy as this code (spec
  // section 3, "Production rollout"). NOTE (scan-never-skip fix): 'triage-candidate.md' is deliberately
  // NOT in this list any more. It never appears in `git diff` (gitignored, personal data) and its absence
  // from a fresh worktree was exactly the incident that caused an unattended scan to refuse with
  // CONFIG_LOCK_MISMATCH and no run row (PRs #35/#36/#38). The tracked config.lock.json must never depend
  // on a file that legitimately does not exist in every checkout; the rubric's own integrity is tracked
  // separately by its own gitignored sidecar (see triageCandidateLockPath() below), which an unattended
  // scan warns about (RUBRIC_UNLOCKED) instead of refusing to run.
  'triage.json', 'triage-output-schema.json', 'triage-mcp-empty.json',
  // Target finder (PR1): the classifier rules are config-locked like noise-rules.json. The fixtures file
  // and blocked-affiliates.json are deliberately NOT members (same treatment as noise-fixtures.json and
  // apply-exclusions.json).
  'target-rules.json',
  // Target finder (PR2): the EDGAR full-text query declarations and the Google Alerts routing patterns are
  // routing declarations the source adapters read at runtime, so a change to either is config drift and must
  // be deliberate. config/target-sec-contact.json is deliberately NOT a member: it holds a personal contact
  // address, is gitignored, and is checked at run time by src/targets/edgar-client.js (missing means the
  // EDGAR adapters skip with a warning and the run proceeds).
  'target-fts-queries.json', 'target-alert-patterns.json',
]);

/** Bare filename of the rubric (never in CONFIG_FILES; see the note above). */
const TRIAGE_CANDIDATE_FILE = 'triage-candidate.md';
/** Bare filename of the rubric's own gitignored integrity sidecar, written by `config-lock.js --write`. */
const TRIAGE_CANDIDATE_LOCK_FILE = 'triage-candidate.lock';

/**
 * @typedef {Object} LoadedConfig
 * @property {z.infer<typeof adaptersSchema>} adapters
 * @property {z.infer<typeof atsBoardsSchema>} atsBoards
 * @property {z.infer<typeof atsApplySchema>} atsApply
 * @property {z.infer<typeof autoApplySchema>} autoApply
 * @property {z.infer<typeof execBoardsSchema>} execBoards
 * @property {Record<string, string>} companyAliases
 * @property {z.infer<typeof alertSendersSchema>['senders']} alertSenders
 * @property {{ discovery: z.infer<typeof alertSendersSchema>['discovery'], health: z.infer<typeof alertSendersSchema>['health'] }} [alertIntake]
 *   Gmail intake addendum: unhandled-sender discovery and the PARSER BROKEN threshold (alert-senders.json)
 * @property {import('./mail-intake-config.js').MailIntakeConfig} [mailIntake] config/mail-intake.json (optional, NOT config-locked; defaults when absent)
 * @property {z.infer<typeof noiseRulesSchema>} noiseRules
 * @property {z.infer<typeof triageSchema> & { present: boolean }} triage present=false means no
 *   config/triage.json was found at all (schema defaults applied silently); present=true with both
 *   steps disabled means an operator deliberately configured triage and turned it off (spec section 3/6).
 * @property {string} configDir
 * @property {string} hash sha256 over the raw config files
 */

/**
 * @param {string} dir
 * @param {string} name
 * @param {z.ZodTypeAny} schema
 */
function readValidated(dir, name, schema) {
  const file = path.join(dir, name);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new JobSearchError('CONFIG_INVALID', `config file missing: ${name}`, { details: { file: name } });
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new JobSearchError('CONFIG_INVALID', `config file is not valid JSON: ${name}`, { details: { file: name } });
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first ? first.path.join('.') : '';
    throw new JobSearchError('CONFIG_INVALID', `config validation failed: ${name} at ${where}: ${first ? first.message : 'unknown'}`, {
      details: { file: name, path: where },
    });
  }
  return parsed.data;
}

/**
 * Tolerant loader for triage.json (spec section 3): every field of `schema` carries a zod default, so
 * `schema.parse({})` always succeeds, meaning a missing file yields `{ data: schema.parse({}), present:
 * false }` instead of throwing CONFIG_INVALID the way readValidated() does for every other config file.
 * A missing config/triage.json must never fail the scan (adding 'triage.json' to CONFIG_FILES and
 * wiring it through readValidated() the same way as the other six would mean the entire scan pipeline
 * fails closed the moment this code ships, until the real file exists on disk -- this is not
 * hypothetical: it would break the operator's own unattended `job-search scan` Task Scheduler job at the
 * next run after merge). A file that DOES exist but fails to parse or validate still throws
 * CONFIG_INVALID exactly like readValidated() does for every other file: a present, malformed file is a
 * real, deliberate config error, not tolerated.
 * @param {string} dir
 * @param {string} name
 * @param {z.ZodTypeAny} schema
 */
function readOptionalValidated(dir, name, schema) {
  const file = path.join(dir, name);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { data: schema.parse({}), present: false };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new JobSearchError('CONFIG_INVALID', `config file is not valid JSON: ${name}`, { details: { file: name } });
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first ? first.path.join('.') : '';
    throw new JobSearchError('CONFIG_INVALID', `config validation failed: ${name} at ${where}: ${first ? first.message : 'unknown'}`, {
      details: { file: name, path: where },
    });
  }
  return { data: parsed.data, present: true };
}

/**
 * Read config/triage-candidate.md (spec section 3): a plain-text candidate summary for the auto-triage
 * model prompt, never zod-validated, never touched by loadConfig() itself. Intended to be called once
 * per triage invocation (src/core/triage.js's runTriage()) and the same in-memory string reused verbatim
 * for every batch that run sends, never re-read mid-run (finding 17): a file edited partway through a
 * long, multi-batch run must not produce a self-inconsistent run.
 *
 * Missing, or blank after trimming, returns null -- the caller disables model scoring for that run with
 * reason 'candidate_summary_missing', never a silent default description. Not committed to the repo
 * (personal data): gitignored (mcp/job-search/.gitignore via the repo root .gitignore), present only on
 * an operator's own machine. Not a CONFIG_FILES member (see the note there): its own integrity is tracked
 * by triageCandidateLockPath()'s sidecar, not by config.lock.json.
 * @param {string} dir configDir
 * @returns {string|null}
 */
export function loadTriageCandidateSummary(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, 'triage-candidate.md'), 'utf8');
  } catch {
    return null;
  }
  return text.trim() ? text : null;
}

/**
 * Strip a leading UTF-8 BOM and normalize CRLF/bare-CR to LF, so a git autocrlf checkout, an LF
 * worktree, and a file saved with old-Mac line endings all hash identically.
 * @param {string} text
 */
function normalizeConfigText(text) {
  const noBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return noBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * List of CONFIG_FILES entries absent from `dir`.
 * @param {string} dir
 */
export function missingConfigFiles(dir = getEnv().JOBSEARCH_CONFIG_DIR) {
  return CONFIG_FILES.filter((name) => !fs.existsSync(path.join(dir, name)));
}

/** Remedy text shared by writeConfigLock()'s refusal and checkConfigLock()'s detail string. */
export const MISSING_CONFIG_REMEDY = "copy the gitignored file from the main checkout into this worktree's config/ then rerun";

/**
 * sha256 over the raw bytes of every config file, in CONFIG_FILES order, with the filename mixed in so
 * renames change the hash. A missing file is hashed as a presence byte (0x00) followed by a
 * '<missing:NAME>' marker; a present file is hashed as a distinct presence byte (0x01) followed by its
 * normalized content -- the two channels never collide, even if a real file's content happens to equal
 * the literal missing-marker text for some other file name.
 * @param {string} [dir]
 */
export function computeConfigHash(dir = getEnv().JOBSEARCH_CONFIG_DIR) {
  const h = crypto.createHash('sha256');
  for (const name of CONFIG_FILES) {
    h.update(name + '\n');
    try {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      h.update(Buffer.from([1]));
      h.update(normalizeConfigText(text));
    } catch {
      h.update(Buffer.from([0]));
      h.update(`<missing:${name}>`);
    }
    h.update('\n');
  }
  return h.digest('hex');
}

/** @type {LoadedConfig | null} */
let cached = null;

/**
 * Load and validate all config files. Cached after first call unless `fresh`.
 * @param {{ fresh?: boolean, dir?: string }} [opts]
 * @returns {LoadedConfig}
 */
export function loadConfig(opts = {}) {
  if (cached && !opts.fresh && !opts.dir) return cached;
  const dir = opts.dir ?? getEnv().JOBSEARCH_CONFIG_DIR;
  const adapters = readValidated(dir, 'adapters.json', adaptersSchema);
  const atsBoards = readValidated(dir, 'ats-boards.json', atsBoardsSchema);
  const atsApply = readValidated(dir, 'ats-apply.json', atsApplySchema);
  const autoApply = readValidated(dir, 'auto-apply.json', autoApplySchema);
  const execBoards = readValidated(dir, 'exec-boards.json', execBoardsSchema);
  const aliasesFile = readValidated(dir, 'company-aliases.json', companyAliasesSchema);
  const alertSendersFile = readValidated(dir, 'alert-senders.json', alertSendersSchema);
  const noiseRules = readValidated(dir, 'noise-rules.json', noiseRulesSchema);
  const triageFile = readOptionalValidated(dir, 'triage.json', triageSchema);
  const mailIntakeFile = readOptionalValidated(dir, 'mail-intake.json', mailIntakeSchema);
  /** @type {LoadedConfig} */
  const cfg = {
    adapters,
    atsBoards,
    atsApply,
    autoApply,
    execBoards,
    companyAliases: aliasesFile.aliases,
    alertSenders: alertSendersFile.senders,
    alertIntake: { discovery: alertSendersFile.discovery, health: alertSendersFile.health },
    noiseRules,
    mailIntake: mailIntakeFile.data,
    triage: { ...triageFile.data, present: triageFile.present },
    configDir: dir,
    hash: computeConfigHash(dir),
  };
  if (!opts.dir) cached = cfg;
  return cfg;
}

/** Path of the committed lock file (JOBSEARCH_CONFIG_LOCK overrides it for tests that use a fixture config dir). */
export function configLockPath() {
  ensureDotenv();
  const override = process.env.JOBSEARCH_CONFIG_LOCK;
  if (override && override.trim()) return resolveFromRoot(override.trim());
  return path.join(packageRoot(), 'config.lock.json');
}

/**
 * Compare the live config hash with config.lock.json. `missing` names any CONFIG_FILES entry absent
 * from the config dir (a worktree that never got the gitignored rubric copied into it, most often);
 * `detail` is a human string for CLI/dashboard surfaces -- naming the missing files and the copy remedy
 * when any are missing, otherwise the stale-hash remedy.
 * @returns {{ ok: boolean, expected: string|null, actual: string, missing: string[], detail: string }}
 */
export function checkConfigLock() {
  const dir = getEnv().JOBSEARCH_CONFIG_DIR;
  const actual = computeConfigHash(dir);
  const missing = missingConfigFiles(dir);
  let expected = null;
  try {
    const lock = JSON.parse(fs.readFileSync(configLockPath(), 'utf8'));
    expected = typeof lock.sha256 === 'string' ? lock.sha256 : null;
  } catch {
    expected = null;
  }
  const ok = expected === actual;
  const detail = missing.length
    ? `missing config file(s): ${missing.join(', ')} -- ${MISSING_CONFIG_REMEDY}`
    : ok
      ? 'config.lock.json matches the live config files'
      : `config.lock.json is stale: expected=${expected ?? 'none'} actual=${actual} -- run node bin/config-lock.js --write`;
  return { ok, expected, actual, missing, detail };
}

/**
 * Write config.lock.json for the current config files. Refuses (throws CONFIG_INVALID) when any
 * CONFIG_FILES entry is missing from the config dir, naming every missing file and the copy remedy --
 * writing a lock hashed with a missing file's placeholder is exactly the incident this guards against
 * (a worktree --write with the gitignored rubric absent produced a lock that mismatched the real one on
 * main, so the next unattended run refused with CONFIG_LOCK_MISMATCH and no run row).
 * @returns {string} the hash written
 */
export function writeConfigLock() {
  const dir = getEnv().JOBSEARCH_CONFIG_DIR;
  const missing = missingConfigFiles(dir);
  if (missing.length) {
    throw new JobSearchError('CONFIG_INVALID', `cannot write config.lock.json: missing config file(s): ${missing.join(', ')} -- ${MISSING_CONFIG_REMEDY}`, {
      details: { missing: missing.join(',') },
    });
  }
  const hash = computeConfigHash(dir);
  const body = { sha256: hash, files: [...CONFIG_FILES], updated_at: new Date().toISOString() };
  fs.writeFileSync(configLockPath(), JSON.stringify(body, null, 2) + '\n');
  return hash;
}

/**
 * Whether config/triage-candidate.md (the rubric) exists on disk in `dir`. Presence only -- a
 * whitespace-only file still counts as present here (loadTriageCandidateSummary()'s blank-means-null
 * treatment is a separate, triage-specific concern; this is a plain integrity check on whatever bytes are
 * actually on disk).
 * @param {string} [dir]
 */
export function triageCandidatePresent(dir = getEnv().JOBSEARCH_CONFIG_DIR) {
  return fs.existsSync(path.join(dir, TRIAGE_CANDIDATE_FILE));
}

/**
 * sha256 over the rubric's normalized content. Throws if the file is absent -- callers must check
 * triageCandidatePresent() first (mirrors computeConfigHash()'s own per-file convention, just not folded
 * into that function since the rubric is no longer a CONFIG_FILES member).
 * @param {string} [dir]
 */
export function computeTriageCandidateHash(dir = getEnv().JOBSEARCH_CONFIG_DIR) {
  const text = fs.readFileSync(path.join(dir, TRIAGE_CANDIDATE_FILE), 'utf8');
  return crypto.createHash('sha256').update(normalizeConfigText(text)).digest('hex');
}

/**
 * Path of the rubric's own gitignored integrity sidecar (spec section 5, "rubric out of the tracked
 * lock"): kept alongside the rubric itself in the config dir, never committed (add to .gitignore), never
 * part of config.lock.json or CONFIG_FILES.
 * @param {string} [dir]
 */
export function triageCandidateLockPath(dir = getEnv().JOBSEARCH_CONFIG_DIR) {
  return path.join(dir, TRIAGE_CANDIDATE_LOCK_FILE);
}

/**
 * Rubric integrity check, total classification of the three possible states: rubric absent -> {present:
 * false, ok: true} (nothing to check; a missing rubric already degrades triage with
 * candidate_summary_missing, so this is never itself a warning); rubric present with a missing or stale
 * sidecar -> {present: true, ok: false}; rubric present and sidecar hash matches -> {present: true, ok:
 * true}.
 * @param {string} [dir]
 * @returns {{ present: boolean, ok: boolean, expected: string|null, actual: string|null }}
 */
export function checkTriageCandidateLock(dir = getEnv().JOBSEARCH_CONFIG_DIR) {
  if (!triageCandidatePresent(dir)) return { present: false, ok: true, expected: null, actual: null };
  const actual = computeTriageCandidateHash(dir);
  let expected = null;
  try {
    const lock = JSON.parse(fs.readFileSync(triageCandidateLockPath(dir), 'utf8'));
    expected = typeof lock.sha256 === 'string' ? lock.sha256 : null;
  } catch {
    expected = null;
  }
  return { present: true, ok: expected === actual, expected, actual };
}

/**
 * Write the rubric's integrity sidecar. Silently skipped (returns null, no throw) when the rubric itself
 * is absent -- there is nothing to lock; the caller (bin/config-lock.js) prints a note in that case. Never
 * written to config.lock.json or CONFIG_FILES: this sidecar is the rubric's own, separate hash record.
 * @param {string} [dir]
 * @returns {string|null} the hash written, or null when skipped
 */
export function writeTriageCandidateLock(dir = getEnv().JOBSEARCH_CONFIG_DIR) {
  if (!triageCandidatePresent(dir)) return null;
  const hash = computeTriageCandidateHash(dir);
  const body = { sha256: hash, updated_at: new Date().toISOString() };
  fs.writeFileSync(triageCandidateLockPath(dir), JSON.stringify(body, null, 2) + '\n');
  return hash;
}
