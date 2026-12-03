// @ts-check
/**
 * ATS detector (apply pipeline slice 2, plan `let-s-brainstorm-a-bit-humble-umbrella.md` section
 * "3. ATS detection and apply adapters", first paragraph). classifyApplyUrl(url, {html}) is a TOTAL
 * classification: every input, including garbage, non-string values, and a URL this codebase has never
 * seen, maps to a defined {ats, tenant, confidence} result. `unknown` is the default branch, never a
 * throw -- an unrecognized posting lands directly in needs_human ("apply by hand, then mark applied"),
 * which is the safe failure mode for an apply pipeline.
 *
 * Host source of truth (spec-adversary amendment S2): `new URL(input).hostname` ONLY. Nothing in this
 * file ever runs a regex over the raw URL string to decide the host -- that is exactly the userinfo-trick
 * evasion (`https://boards.greenhouse.io@evil.com/x`, where `new URL(...).hostname` is `evil.com`, not
 * `boards.greenhouse.io`) that a naive substring/regex check on the raw string would fall for. Every host
 * comparison below is either an exact array membership check (Greenhouse's five hosts, Lever's two hosts,
 * SmartRecruiters' two hosts -- copied verbatim from the lists src/core/normalize.js already uses in
 * production, or from the spec where normalize.js has no prior art) or the dot-boundary `hostIs()` helper
 * (host === base || host.endsWith('.' + base)), which is the same helper normalize.js uses and is proven
 * safe against a suffix spoof like `greenhouse.io.example.com` or `evil-greenhouse.io`.
 *
 * confidence is a closed, total enum: 'exact' | 'inferred' | 'low'.
 *   - 'exact': the canonical direct apply-URL shape for that ATS. Originally documented as "the tenant is
 *     structurally load-bearing in the URL itself" (Greenhouse boards.greenhouse.io/<tenant>/jobs/<id>,
 *     Lever jobs.lever.co/<tenant>/<uuid>, Workday <tenant>.wd<N>.myworkdayjobs.com); apply pipeline slice
 *     8 widens this for two ATSs whose canonical URL shape is certain about the ATS and the POSTING even
 *     though tenant extraction itself is not shipped: Dayforce's CandidatePortal path (the client segment
 *     is present and structurally load-bearing even though it is not verified against a real tenant list,
 *     see the Dayforce classification below) and iCIMS's `/jobs/<id>...` posting-id path shape (see below).
 *     LinkedIn/Indeed easy-apply classification is also 'exact' even though tenant is always null for them
 *     -- there is nothing ambiguous about identifying the ATS itself from those URL shapes, only the tenant
 *     concept does not apply (they are classify-only; see ATS_TYPES and the spec's slice list, item 8).
 *   - 'inferred': the tenant is asserted by a query parameter or an embedded iframe an unrelated page
 *     (or an agency repost) could set to any value, e.g. Greenhouse's `/embed/job_app?for=<tenant>` or a
 *     single-tenant Greenhouse iframe found via the `html` option. Real, but not structurally guaranteed.
 *   - 'low': the ats is known but the tenant could not be determined at all (tenant is always null),
 *     or the ats is known only from a loose signal (a bare `gh_jid` query param on an arbitrary host).
 *
 * CONTRACT (spec-adversary amendment S6, amended by apply pipeline slice 8): confidence is a DISPLAY HINT
 * for the dashboard's ATS chip (`src/dashboard/public/components/chips.js`'s `atsConfidenceChip`), not a
 * worker gate -- this module, src/apply/worker.js, and the application routes never branch on confidence
 * anywhere. The actual automation gate is the human Approve action on the application card
 * (`POST /api/applications/:id/approve`, src/dashboard/routes/applications.js): nothing runs the browser
 * against a real ATS page until a person has looked at the classification (including a low/inferred one)
 * and approved it. This was originally written as "only 'exact' is eligible for the automated apply path"
 * (S6) with the intent that a low-confidence classification should stay manual, but no code in this
 * package ever enforced that as a gate -- slice 8 corrects the comment to match the actual, and safer,
 * design: a human always decides at Approve time, regardless of confidence tier.
 */
import { loadConfig } from '../core/config.js';
import { ATS_TYPES } from '../core/applications.js';

export { ATS_TYPES };

/** The closed, total confidence enum documented above. */
export const CONFIDENCE_LEVELS = Object.freeze(['exact', 'inferred', 'low']);

// ---------------------------------------------------------------------------
// Pinned structural rules (spec-adversary amendment S4): Workday's
// tenant.wd<N>.myworkdayjobs.com hostname shape and Dayforce's
// /CandidatePortal/<lang>/<client>/Posting/View/<id> path shape are code, not
// config data. Keeping them here (never in config/ats-apply.json) means a
// config edit alone can never loosen either match -- only a reviewed code
// change can. Both are copied verbatim from src/core/normalize.js's own
// production regexes for these ATSs (verified against that file directly;
// the code there is the source of truth this module mirrors).
//
// Apply pipeline slice 8 adds a second pinned rule, same rationale: iCIMS's
// `/jobs/<posting-id>...` path shape. `/jobs2/foo` and `/jobsearch` (a real,
// unrelated iCIMS search page) must never match -- the regex requires the
// literal `/jobs/` segment boundary, never a bare `jobs` prefix.
// ---------------------------------------------------------------------------

const WORKDAY_HOST_RE = /^([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com$/;
// myworkdaysite.com is explicitly NOT Workday: it is a distinct
// candidate/company custom-domain product, structurally unrelated to the
// wd<N>.myworkdayjobs.com tenant-hosted board this regex matches. Do not add
// it here, and do not loosen this regex to a suffix match on
// "myworkday*.com" -- both would silently misclassify it as Workday.
const DAYFORCE_CANDIDATE_PORTAL_RE = /^\/candidateportal\/([a-z]{2}-[a-z]{2})\/([^/]+)\/posting\/view\/(\d+)/i;
// iCIMS exact-confidence path shape (apply pipeline slice 8): the literal `/jobs/` segment boundary
// (never a bare `jobs` prefix -- `/jobsearch` and `/jobs2/foo` must never match) followed immediately by a
// posting-id-shaped numeric segment. Anchored and case-insensitive, same discipline as every other
// structural regex in this file; a substring/includes check would be the exact evasion this guards
// against.
const ICIMS_POSTING_PATH_RE = /^\/jobs\/\d+(?:\/|$)/i;
const GREENHOUSE_JOBS_PATH_RE = /^\/(?:v1\/boards\/)?([a-z0-9-]+)\/jobs\/(\d+)/i;
const GREENHOUSE_EMBED_PATH_RE = /^\/embed\/job_app/i;
const GREENHOUSE_TENANT_TOKEN_RE = /^[a-z0-9-]+$/i;
const LEVER_PATH_RE = /^\/(?:v0\/postings\/)?([a-z0-9-]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/apply)?\/?$/i;
const GH_JID_RE = /^\d+$/;

/**
 * Built-in fallback host registry: identical in content to config/ats-apply.json's default file, so this
 * module is importable (and every host check still works) without a config directory present, e.g. a
 * unit test that never calls loadConfig() itself. Mirrors src/core/normalize.js's own
 * getDefaultNormalizeOptions() fallback pattern and rationale.
 */
const DEFAULT_ATS_OPTIONS = Object.freeze({
  greenhouseHosts: Object.freeze(['boards.greenhouse.io', 'job-boards.greenhouse.io', 'boards.eu.greenhouse.io', 'boards-api.greenhouse.io', 'my.greenhouse.io']),
  leverHosts: Object.freeze(['jobs.lever.co', 'api.lever.co']),
  smartrecruitersHosts: Object.freeze(['jobs.smartrecruiters.com', 'careers.smartrecruiters.com']),
  icimsHostSuffix: 'icims.com',
  dayforceHostSuffix: 'dayforcehcm.com',
  linkedinHostSuffix: 'linkedin.com',
  indeedHostSuffix: 'indeed.com',
});

/** @type {typeof DEFAULT_ATS_OPTIONS | null} */
let cachedOptions = null;

/**
 * Lazily build the host registry from config/ats-apply.json, falling back to the built-ins on any load
 * or validation failure so a missing/broken config directory never breaks classification (it only means
 * a config change that was supposed to widen a host list silently did not take effect -- config.js's own
 * loadConfig() is what enforces CONFIG_INVALID for a malformed file at the point it is actually loaded
 * for real use, e.g. bin/config-lock.js and the scan/apply entry points; this module's own fallback is
 * purely an import-time safety net, mirroring normalize.js's identical rationale for its own defaults).
 * @returns {typeof DEFAULT_ATS_OPTIONS}
 */
function getAtsOptions() {
  if (cachedOptions) return cachedOptions;
  let opts = DEFAULT_ATS_OPTIONS;
  try {
    const cfg = loadConfig();
    if (cfg && cfg.atsApply) {
      opts = {
        greenhouseHosts: cfg.atsApply.greenhouse.hosts.map((h) => h.toLowerCase()),
        leverHosts: cfg.atsApply.lever.hosts.map((h) => h.toLowerCase()),
        smartrecruitersHosts: cfg.atsApply.smartrecruiters.hosts.map((h) => h.toLowerCase()),
        icimsHostSuffix: cfg.atsApply.icims.hostSuffix.toLowerCase(),
        dayforceHostSuffix: cfg.atsApply.dayforce.hostSuffix.toLowerCase(),
        linkedinHostSuffix: cfg.atsApply.linkedin.hostSuffix.toLowerCase(),
        indeedHostSuffix: cfg.atsApply.indeed.hostSuffix.toLowerCase(),
      };
    }
  } catch {
    /* built-ins */
  }
  cachedOptions = opts;
  return opts;
}

/** Test hook: reset the cached host registry (mirrors normalize.js's _resetDefaultNormalizeOptions). */
export function _resetAtsOptionsCache() {
  cachedOptions = null;
}

/**
 * The registered host list for one ATS (apply pipeline slice 5, per-page route policy). Used by
 * src/apply/worker.js to build the `atsHosts` argument to session.js's `attachPage({mode:'apply', ...})`
 * -- the amended spec's "allows POST/PUT/PATCH only to that tenant or its ATS domain": an application
 * form on a tenant-scoped host (e.g. `boards.greenhouse.io/<tenant>/jobs/<id>`) can submit cross-host
 * within the SAME ATS's own registered domain set (e.g. `boards-api.greenhouse.io`), so the tenant host
 * alone is too narrow. Total: an ats with no host-list registry entry (workday's tenant is itself the
 * host and needs no widening; dayforce/icims/smartrecruiters/indeed_easy/linkedin_easy/unknown) returns
 * an empty array rather than throwing -- the caller's own tenantHost is still always allowed regardless.
 * @param {string} ats
 * @returns {string[]}
 */
export function hostsForAts(ats) {
  const o = getAtsOptions();
  switch (ats) {
    case 'greenhouse': return [...o.greenhouseHosts];
    case 'lever': return [...o.leverHosts];
    case 'smartrecruiters': return [...o.smartrecruitersHosts];
    case 'icims': return [o.icimsHostSuffix];
    case 'dayforce': return [o.dayforceHostSuffix];
    case 'linkedin_easy': return [o.linkedinHostSuffix];
    case 'indeed_easy': return [o.indeedHostSuffix];
    default: return [];
  }
}

/**
 * Dot-boundary host suffix match (identical semantics to src/core/normalize.js's private hostIs helper):
 * exact match or a `.`-delimited subdomain -- never a bare substring match, which is what a suffix-spoof
 * host like `evilicims.com` or `notdayforcehcm.com` would otherwise slip through on.
 * @param {string} host lowercase
 * @param {string} base lowercase
 */
function hostIs(host, base) {
  return host === base || host.endsWith('.' + base);
}

/** @typedef {{ ats: string, tenant: string|null, confidence: 'exact'|'inferred'|'low' }} AtsClassification */

/** @type {AtsClassification} */
const UNKNOWN = Object.freeze({ ats: 'unknown', tenant: null, confidence: 'low' });

const IFRAME_SRC_RE = /<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;

/**
 * Collect every DISTINCT Greenhouse tenant named by a Greenhouse-host iframe embed in `html`
 * (spec-adversary amendment S7). Never first-match-wins: the caller decides ats/tenant/confidence from
 * the SIZE of the returned set (one tenant -> inferred, two-or-more -> unknown, an aggregator page must
 * never silently resolve to whichever tenant's iframe happened to appear first in the markup). Total:
 * malformed HTML, a relative/protocol-relative iframe src (cannot resolve a host without guessing, so it
 * is skipped rather than assumed), or no iframes at all all fall out as an empty set, never a throw.
 * @param {string} html
 * @param {readonly string[]} greenhouseHosts lowercase
 * @returns {Set<string>}
 */
function collectGreenhouseIframeTenants(html, greenhouseHosts) {
  /** @type {Set<string>} */
  const tenants = new Set();
  IFRAME_SRC_RE.lastIndex = 0;
  /** @type {RegExpExecArray | null} */
  let m;
  while ((m = IFRAME_SRC_RE.exec(html)) !== null) {
    const src = m[1].replace(/&amp;/gi, '&');
    if (!/^https?:\/\//i.test(src)) continue; // relative/protocol-relative src: no host to resolve, skip
    /** @type {URL} */
    let iu;
    try {
      iu = new URL(src);
    } catch {
      continue;
    }
    const ihost = iu.hostname.toLowerCase();
    if (!greenhouseHosts.includes(ihost)) continue;
    const forParam = iu.searchParams.get('for');
    if (forParam && GREENHOUSE_TENANT_TOKEN_RE.test(forParam)) {
      tenants.add(forParam.toLowerCase());
      continue;
    }
    const pm = GREENHOUSE_JOBS_PATH_RE.exec(iu.pathname);
    if (pm) tenants.add(pm[1].toLowerCase());
  }
  return tenants;
}

/**
 * Classify an apply URL (and, optionally, the fetched page's HTML) by ATS. TOTAL: never throws, for any
 * input of any type. See the module doc comment for the confidence contract.
 * @param {unknown} url
 * @param {{ html?: string }} [opts]
 * @returns {AtsClassification}
 */
export function classifyApplyUrl(url, opts = {}) {
  const html = opts && typeof opts.html === 'string' ? opts.html : null;

  // Total input guard (spec-adversary amendment S1): non-string, empty/whitespace, anything not shaped
  // like http(s)://, or a URL the WHATWG parser itself rejects all fall through to the same 'unknown'
  // branch below rather than throwing. Mirrors normalizeUrl()'s identical guard in normalize.js.
  if (typeof url !== 'string') return { ...UNKNOWN };
  const raw = url.trim();
  if (!raw || !/^https?:\/\//i.test(raw)) return { ...UNKNOWN };
  /** @type {URL} */
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ...UNKNOWN };
  }

  // S2: hostname is the ONLY host source of truth. new URL('https://boards.greenhouse.io@evil.com/x')
  // .hostname is 'evil.com', never 'boards.greenhouse.io' -- the userinfo-before-@ trick is defeated by
  // construction here, not by a special case.
  const host = u.hostname.toLowerCase();
  const o = getAtsOptions();

  if (o.greenhouseHosts.includes(host)) {
    const m = GREENHOUSE_JOBS_PATH_RE.exec(u.pathname);
    if (m) return { ats: 'greenhouse', tenant: m[1].toLowerCase(), confidence: 'exact' };
    if (GREENHOUSE_EMBED_PATH_RE.test(u.pathname)) {
      const forParam = u.searchParams.get('for');
      if (forParam && GREENHOUSE_TENANT_TOKEN_RE.test(forParam)) {
        // A staffing-agency repost can set `for=` to any tenant it wants (plan's own classifier-trap
        // warning), so this is asserted-by-query-param, not structurally guaranteed: 'inferred', never
        // 'exact'.
        return { ats: 'greenhouse', tenant: forParam.toLowerCase(), confidence: 'inferred' };
      }
    }
    // A registered Greenhouse host with no recognized path shape: still definitely Greenhouse, tenant
    // unknown.
    return { ats: 'greenhouse', tenant: null, confidence: 'low' };
  }

  if (o.leverHosts.includes(host)) {
    const m = LEVER_PATH_RE.exec(u.pathname);
    if (m) return { ats: 'lever', tenant: m[1].toLowerCase(), confidence: 'exact' };
    return { ats: 'lever', tenant: null, confidence: 'low' };
  }

  const wd = WORKDAY_HOST_RE.exec(host);
  if (wd) return { ats: 'workday', tenant: wd[1].toLowerCase(), confidence: 'exact' };

  if (hostIs(host, o.dayforceHostSuffix)) {
    const m = DAYFORCE_CANDIDATE_PORTAL_RE.exec(u.pathname);
    // Apply pipeline slice 8: the CandidatePortal path shape is a structural match against the ANCHORED,
    // case-insensitive DAYFORCE_CANDIDATE_PORTAL_RE (never a substring/includes check) -- that is exactly
    // as certain a signal as Greenhouse's or Lever's own canonical path shapes, so it is 'exact', not
    // 'inferred'. The tenant (client segment) is still not verified against a real client list, same
    // caveat SmartRecruiters/iCIMS below carry, but the URL SHAPE ITSELF is unambiguous.
    if (m) return { ats: 'dayforce', tenant: m[2].toLowerCase(), confidence: 'exact' };
    return { ats: 'dayforce', tenant: null, confidence: 'low' };
  }

  if (o.smartrecruitersHosts.includes(host)) {
    // No prior art in this codebase for SmartRecruiters tenant extraction (spec-adversary amendment S5):
    // ats is certain from the host, tenant stays null until verified against real postings.
    return { ats: 'smartrecruiters', tenant: null, confidence: 'low' };
  }

  if (hostIs(host, o.icimsHostSuffix)) {
    // Same rationale as SmartRecruiters (S5): *.icims.com covers the careers-<x>/jobs-<x> prefix shapes
    // too (hostIs is a suffix match), and tenant extraction still ships only after verification (tenant
    // stays null either way). Apply pipeline slice 8: confidence is 'exact' only when the path ALSO
    // carries the canonical `/jobs/<posting-id>...` shape (ICIMS_POSTING_PATH_RE) -- a bare *.icims.com
    // host with no recognizable posting path (e.g. `/jobsearch`, a search/listing page, not a specific
    // posting) stays 'low', same as before this slice.
    if (ICIMS_POSTING_PATH_RE.test(u.pathname)) return { ats: 'icims', tenant: null, confidence: 'exact' };
    return { ats: 'icims', tenant: null, confidence: 'low' };
  }

  if (hostIs(host, o.linkedinHostSuffix)) {
    // Classify-only (spec item 8 / amendment S9): LinkedIn Easy Apply is deliberately never automated,
    // so 'exact' here means "certainly LinkedIn", not "certainly automatable".
    if (/^\/jobs\/view\//i.test(u.pathname) || u.searchParams.has('currentJobId')) {
      return { ats: 'linkedin_easy', tenant: null, confidence: 'exact' };
    }
    return { ...UNKNOWN };
  }

  if (hostIs(host, o.indeedHostSuffix)) {
    // Classify-only, same rationale as LinkedIn above.
    if (host === 'apply.indeed.com' || (/^\/viewjob/i.test(u.pathname) && u.searchParams.has('jk'))) {
      return { ats: 'indeed_easy', tenant: null, confidence: 'exact' };
    }
    return { ...UNKNOWN };
  }

  // Not a registered ATS host directly. Two weaker, URL/page-content signals remain before giving up
  // (S6/S7), checked in this order: a single unambiguous Greenhouse iframe embed on the page, then a
  // bare gh_jid query param on the page's own URL.
  if (html) {
    const tenants = collectGreenhouseIframeTenants(html, o.greenhouseHosts);
    if (tenants.size === 1) return { ats: 'greenhouse', tenant: [...tenants][0], confidence: 'inferred' };
    // Two or more distinct tenants on one page: an aggregator/multi-posting page. Never first-match-wins.
    if (tenants.size >= 2) return { ...UNKNOWN };
  }

  const ghJid = u.searchParams.get('gh_jid');
  if (ghJid && GH_JID_RE.test(ghJid)) {
    // The id alone does not name a tenant, and the current host is not a registered Greenhouse board
    // host, so there is nothing to qualify it against (mirrors normalize.js's identical branch for the
    // same case, which also cannot produce a canonical URL without a known board).
    return { ats: 'greenhouse', tenant: null, confidence: 'low' };
  }

  return { ...UNKNOWN };
}

/**
 * Greenhouse hosted-posting to embed-form URL. Some tenants (company-hosted careers pages) redirect
 * https://job-boards.greenhouse.io/<tenant>/jobs/<id> to their own site, where the form sits inside an
 * iframe the adapter cannot reach; the embed URL renders the same form top-level. Built ONLY from the apply
 * target's own tenant (classifyApplyUrl) and job id (the same path regex), never from a redirect target.
 * Returns null for anything that is not a hosted posting on exactly job-boards.greenhouse.io (an embed URL,
 * another host, a look-alike host, an unparseable URL): the caller then navigates the apply URL as today.
 * @param {unknown} applyUrl
 * @returns {string|null}
 */
export function greenhouseEmbedUrl(applyUrl) {
  if (typeof applyUrl !== 'string') return null;
  const cls = classifyApplyUrl(applyUrl);
  if (cls.ats !== 'greenhouse' || cls.confidence !== 'exact' || !cls.tenant) return null;
  /** @type {URL} */
  let u;
  try {
    u = new URL(applyUrl.trim());
  } catch {
    return null;
  }
  if (u.hostname.toLowerCase() !== 'job-boards.greenhouse.io') return null;
  const m = GREENHOUSE_JOBS_PATH_RE.exec(u.pathname);
  if (!m) return null;
  return `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(cls.tenant)}&token=${encodeURIComponent(m[2])}`;
}
