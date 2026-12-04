// @ts-check
/**
 * Browser session (spec section 4): CDP connect/disconnect against the
 * dedicated scan Chrome, page accounting, and the single page factory.
 *
 * Rules enforced here:
 *   - connectOverCDP(SCAN_CDP_URL) only; never launch, never the 9222 daily driver.
 *   - contexts()[0] of that profile is used as-is. Never context.close(),
 *     never browser.close(), never context.route(): the profile belongs to
 *     the operator, this process only borrows it.
 *   - attachPage() is the only page factory. It installs page.route that
 *     denies every non-GET request except the path-scoped POST exceptions,
 *     blocks images/fonts/media, hooks popups so they are tracked, and
 *     records the page for closing in `finally`.
 *   - Page-count reconciliation at the start of the next run closes
 *     leftovers a killed process left behind (pages whose URL carries our
 *     marker fragment).
 *   - An AbortSignal is threaded through; the run timeout aborts it.
 *
 * Apply pipeline slice 5 (amended spec, per-page route policy): `pages` is a
 * Map<Page, PagePolicy>, not a Set. `attachPage({mode:'scan'})` (the default,
 * unchanged) keeps the abort-all-non-GET policy above; `attachPage({mode:
 * 'apply', tenantHost, atsHosts, uploadHosts})` allows POST/PUT/PATCH only to
 * the tenant host, the ATS's own registered domain set (src/apply/ats-
 * detect.js's hostsForAts), the adapter's declared upload targets (S3/CDN
 * presigned upload hosts -- the amended spec's "upload allow-class"), and the
 * reCAPTCHA verification host (allowlisted so a live challenge's own POST
 * back to Google is never itself the thing that silently breaks a
 * legitimate apply flow; detection/never-solve stays in wall.js). A
 * popup/new page opened from a tracked page INHERITS the opener's policy --
 * a scan-opened popup stays locked down, an apply-opened popup keeps the
 * apply scope -- resolved via the real Playwright `page.opener()` async
 * method (this file's own `pages` Map is the lookup table); an untracked or
 * unresolvable opener defaults to the safe 'scan' policy, never 'apply'.
 * Every apply-mode denial is logged (`apply_route_denied`) and counted on
 * the page's own policy object (`blockedCount`), so a worker/adapter can
 * report how many requests its own run blocked.
 *
 * KNOWN LIMITATION (documented per the amended spec, not fixed by this
 * slice): `page.route` operates on HTTP(S) request/response traffic only --
 * it cannot intercept WebSocket (`wss://`) connections. A page that opens a
 * WebSocket for, e.g., a live-chat widget or a telemetry channel is
 * completely outside this policy's reach in EITHER mode, apply included.
 * This is a real gap for the apply-mode allowlist specifically (a scan page
 * has nothing sensitive to leak over a socket it should not have opened in
 * the first place; an apply page's WebSocket traffic is simply unpoliced).
 * See the PR body's "WebSocket route-policy gap" section for the full
 * write-up; the ship/no-ship call on this gap is the operator's, not this
 * code's.
 *
 * Assisted LinkedIn Easy Apply (operator decision 2026-10-04, spec B5): a tab parked at LinkedIn's Review
 * screen (application needs_human, pending_question.kind 'awaiting_submit') belongs to Damian until he
 * submits. Every session therefore loads that exempt target-id set (`awaitingTabs`, DB-backed by default
 * via src/core/easy-apply-tabs.js -- a core module, so the scan side still never imports src/apply/) and:
 * reconcile()/reconcileTargets() never close an exempt id, and close NOTHING when the set cannot be read;
 * every new page not created through attachPage is still armed with the scan policy (or its tracked
 * opener's policy) and closed by closeAll() -- EXCEPT a page whose CDP target id is in the awaiting_submit
 * set, which is never armed and never closed; when that set cannot be read the page is armed (fail
 * closed); and on connect, awaiting
 * rows whose tab no longer exists (the scan Chrome restarted or self-healed) are demoted to needs_human
 * kind 'abandoned_tab' against the live Target.getTargets list -- an unreadable list demotes nothing.
 * detachLeaveOpen() unroutes and forgets every tracked page without closing any of them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getEnv } from '../core/config.js';
import { JobSearchError } from '../core/errors.js';
import { assertRealBrowserAllowed } from '../core/test-guard.js';
import { log } from '../core/logger.js';
import { POST_ALLOWED, hostMatches, hostNameProblem } from '../core/urlguard.js';
import { connectDedicated } from '../core/db.js';
import { listAwaitingTargets, demoteAbandonedTabs } from '../core/easy-apply-tabs.js';

const BLOCKED_RESOURCE_TYPES = new Set(['image', 'font', 'media', 'stylesheet']);

/**
 * reCAPTCHA verification hosts allowlisted for apply-mode POST (amended spec: "Allowlist recaptcha hosts
 * (www.google.com/recaptcha, www.gstatic.com, recaptcha.net) in apply mode"). Path-scoped for
 * www.google.com/recaptcha.net (only the `/recaptcha/` verification endpoint, never the whole host --
 * google.com serves far more than recaptcha); gstatic is asset-only (script/style GET, already allowed by
 * the universal GET rule below) and is listed here only so a future non-GET gstatic call is not silently
 * refused without a deliberate code review of this list.
 * @param {string} host lowercase
 * @param {string} pathname
 */
function isRecaptchaAllowed(host, pathname) {
  if ((host === 'www.google.com' || host.endsWith('.google.com')) && pathname.startsWith('/recaptcha/')) return true;
  if (host === 'recaptcha.net' || host.endsWith('.recaptcha.net')) return true;
  if (host === 'www.gstatic.com' || host.endsWith('.gstatic.com')) return true;
  return false;
}

/**
 * @typedef {Object} PagePolicy
 * @property {'scan'|'apply'} mode
 * @property {string} [tenantHost] lowercase; required for mode 'apply'
 * @property {string[]} [atsHosts] additional hosts (the ATS's own registered domain set) allowed for
 *   non-GET, mode 'apply' only
 * @property {string[]} [uploadHosts] adapter-declared upload target hosts (S3/CDN presigned upload
 *   hosts), mode 'apply' only -- the amended spec's "upload allow-class"
 * @property {boolean} [anyHost] apply mode only (company_site): no host scoping; POST/PUT/PATCH go to any public host. Localhost, IP-literal and forbidden-suffix hosts stay denied on every method.
 * @property {boolean} [allowResources] scan mode only: true while the owner-facing verify flow has lifted resource-type blocking (read live by the route handler)
 * @property {number} blockedCount mutated in place by the route handler; apply mode only (scan mode's
 *   denials are the normal, expected, high-volume case and are not separately counted here)
 */

/**
 * Build and validate a PagePolicy from attachPage's options. Total over `mode`: anything other than the
 * literal string 'apply' is 'scan' (the safe default), never a thrown error for an unrecognized mode --
 * but 'apply' with a missing/blank tenantHost DOES throw, since an apply page with no scope at all would
 * silently deny every non-GET request it makes, which looks identical to "working" until the adapter's
 * own submit step fails for a reason nothing surfaces clearly.
 * @param {{ mode?: string, tenantHost?: string, atsHosts?: string[], uploadHosts?: string[], anyHost?: boolean }} o
 * @returns {PagePolicy}
 */
function buildPolicy(o) {
  if (o.mode !== 'apply') return { mode: 'scan', blockedCount: 0, allowResources: false };
  const tenantHost = typeof o.tenantHost === 'string' ? o.tenantHost.trim().toLowerCase() : '';
  if (!tenantHost) throw new JobSearchError('VALIDATION', 'attachPage({mode:"apply"}) requires a non-empty tenantHost');
  const atsHosts = Array.isArray(o.atsHosts) ? o.atsHosts.filter((h) => typeof h === 'string' && h).map((h) => h.toLowerCase()) : [];
  const uploadHosts = Array.isArray(o.uploadHosts) ? o.uploadHosts.filter((h) => typeof h === 'string' && h).map((h) => h.toLowerCase()) : [];
  return { mode: 'apply', tenantHost, atsHosts, uploadHosts, blockedCount: 0, ...(o.anyHost === true ? { anyHost: true } : {}) };
}

/**
 * Decide whether a request may proceed. Pure, exported for tests: total
 * classification over (method, resourceType, url, policy).
 * @param {{ method: string, resourceType: string, url: string }} req
 * @param {PagePolicy} [policy] defaults to the scan policy (backward compatible with slice-4 callers)
 * @returns {{ allow: boolean, reason: string }}
 */
export function routeDecision(req, policy = { mode: 'scan', blockedCount: 0 }) {
  const method = String(req.method || 'GET').toUpperCase();
  // Apply pages are read and acted on by the owner and the form filler: never resource-blocked. Scan pages
  // are blocked unless the owner-facing verify flow lifted it (policy.allowResources, read live).
  if (policy.mode !== 'apply' && !policy.allowResources && BLOCKED_RESOURCE_TYPES.has(String(req.resourceType))) return { allow: false, reason: 'resource_blocked' };
  if (policy.mode === 'apply' && policy.anyHost) {
    // company_site: no host scoping. Only non-public host classes stay refused, on every method.
    /** @type {URL|null} */
    let au = null;
    try { au = new URL(req.url); } catch { au = null; }
    if (au && (au.protocol === 'https:' || au.protocol === 'http:')) {
      // Total classification, deny by default: strip every trailing dot, then any hostNameProblem is a denial.
      if (hostNameProblem(au.hostname.toLowerCase().replace(/\.+$/, ''))) return { allow: false, reason: 'non_public_host' };
    }
  }
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return { allow: true, reason: 'read' };

  if (policy.mode === 'apply') {
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') return { allow: false, reason: 'method_denied' };
    let u;
    try {
      u = new URL(req.url);
    } catch {
      return { allow: false, reason: 'bad_url' };
    }
    const host = u.hostname.toLowerCase();
    if (policy.anyHost) return { allow: true, reason: 'any_public_host' };
    if (isRecaptchaAllowed(host, u.pathname)) return { allow: true, reason: 'recaptcha_allowed' };
    const scoped = [policy.tenantHost, ...(policy.atsHosts ?? []), ...(policy.uploadHosts ?? [])].filter(Boolean);
    if (scoped.some((h) => hostMatches(host, /** @type {string} */ (h)))) return { allow: true, reason: 'apply_scope' };
    return { allow: false, reason: 'apply_scope_denied' };
  }

  // scan mode (unchanged from pre-slice-5 behavior)
  if (method !== 'POST') return { allow: false, reason: 'method_denied' };
  let u;
  try {
    u = new URL(req.url);
  } catch {
    return { allow: false, reason: 'bad_url' };
  }
  const host = u.hostname.toLowerCase();
  for (const p of POST_ALLOWED) {
    const hostOk = (p.source === 'linkedin' && (host === 'linkedin.com' || host.endsWith('.linkedin.com')))
      || (p.source === 'workday' && host.endsWith('.myworkdayjobs.com'));
    if (hostOk && p.pattern.test(u.pathname)) return { allow: true, reason: 'post_exception' };
  }
  return { allow: false, reason: 'post_denied' };
}

/**
 * @typedef {Object} Session
 * @property {(opts?: { mode?: string, tenantHost?: string, atsHosts?: string[], uploadHosts?: string[], anyHost?: boolean, signal?: AbortSignal }) => Promise<import('playwright-core').Page>} attachPage
 * @property {() => Promise<number>} reconcile close leftover pages from a prior run (URL-fragment marker); returns count closed
 * @property {(markerFile: string) => Promise<void>} writeTargetMarker overwrite markerFile with this run's tracked pages' CDP target ids
 * @property {(markerFile: string) => Promise<{ attempted: number, closed: number }>} reconcileTargets close every target id recorded in markerFile from a prior run, by CDP target id (apply pipeline slice 5: SPA-navigation-safe, unlike the URL-fragment reconcile above)
 * @property {(targetId: string) => void} keepOpen closeAll() will not close the tracked page with this CDP target id (a parked verification tab)
 * @property {() => Promise<void>} closeAll close every page this session created, then disconnect
 * @property {() => Promise<{ ok: boolean, failed: number }>} detachLeaveOpen unroute and forget every tracked page WITHOUT closing it, then disconnect; when any unroute fails, nothing is forgotten (ok false) so closeAll() can still close them
 * @property {(page: import('playwright-core').Page) => Promise<string|null>} targetIdOf the CDP target id of a page (cached from arming, else looked up), or null
 * @property {() => number} openPages
 * @property {(page: import('playwright-core').Page) => Array<import('playwright-core').Page>} otherPages every other tracked page (a click's popup)
 * @property {(page: import('playwright-core').Page) => PagePolicy|undefined} policyFor test/worker seam: read back a tracked page's policy (e.g. blockedCount)
 */

/**
 * @typedef {Object} AwaitingTabs
 * @property {() => Promise<Set<string>|null>} exemptTargetIds awaiting_submit target ids (null = unknown)
 * @property {(alive: Set<string>, reason: string) => Promise<number[]>} demoteMissing demote awaiting rows whose tab is not in `alive`
 */

/**
 * Default, database-backed awaiting_submit tab set. Uses a short-lived dedicated connection per call so a
 * session never leaves a pool open behind it.
 * @returns {AwaitingTabs}
 */
export function dbAwaitingTabs() {
  return {
    async exemptTargetIds() {
      const c = await connectDedicated();
      try {
        return new Set((await listAwaitingTargets(c)).map((r) => r.targetId).filter((x) => typeof x === 'string'));
      } finally {
        await c.end().catch(() => {});
      }
    },
    async demoteMissing(alive, reason) {
      const c = await connectDedicated();
      try {
        return await demoteAbandonedTabs(c, { aliveTargetIds: alive, reason });
      } finally {
        await c.end().catch(() => {});
      }
    },
  };
}

/** Marker appended to navigations so a later run can recognize our leftovers without reading page content. */
export const PAGE_MARKER = 'ic-job-search';

/**
 * Stable, well-known marker file path for the CDP target-id mechanism (apply pipeline slice 5,
 * orchestrator review fix): the SAME path across every apply run (so a crashed run's leftover page is
 * found by the next one) AND read by the scan session startup path too -- a crashed apply page sits in
 * the SAME shared scan Chrome a scan run is about to attach new pages to, so the scan side must reconcile
 * it as well, not only the next apply run. Centralized here (not duplicated as a literal in both
 * src/apply/worker.js and src/core/scan-run.js) so the two call sites can never disagree on the path.
 * @param {string} logDir
 */
export function applyTargetMarkerPath(logDir) {
  return path.join(logDir, 'apply-page-targets.json');
}

/**
 * Connect to the scan Chrome. Throws BROWSER_UNAVAILABLE when the CDP
 * endpoint is down so the run degrades to `partial`.
 * @param {{ cdpUrl?: string, timeoutMs?: number, chromium?: { connectOverCDP: (url: string, opts?: any) => Promise<any> }, awaitingTabs?: AwaitingTabs }} [opts]
 *   `chromium` is a test seam (apply pipeline slice 5): a fake object shaped like playwright-core's own
 *   `chromium` export, so session.js's internal arm/policy/popup-inheritance logic can be unit tested with
 *   in-memory fakes instead of a real CDP connection. Production callers never pass it; the default lazily
 *   imports the real playwright-core module exactly as before.
 * @returns {Promise<Session>}
 */
export async function connectSession(opts = {}) {
  const cdpUrl = opts.cdpUrl ?? getEnv().SCAN_CDP_URL;
  let chromium = opts.chromium;
  if (!chromium) {
    assertRealBrowserAllowed('connect playwright to a real Chrome over CDP');
    let playwright;
    try {
      playwright = await import('playwright-core');
    } catch {
      throw new JobSearchError('BROWSER_UNAVAILABLE', 'playwright-core is not installed');
    }
    chromium = playwright.chromium;
  }
  let browser;
  try {
    browser = await chromium.connectOverCDP(cdpUrl, { timeout: opts.timeoutMs ?? 10000 });
  } catch (err) {
    throw new JobSearchError('BROWSER_UNAVAILABLE', `cannot connect to scan Chrome at the configured SCAN_CDP_URL`, {
      hint: 'start the dedicated scan Chrome (bin/scan.js --launch-chrome) or check SCAN_CDP_URL',
    });
  }
  const contexts = browser.contexts();
  if (contexts.length === 0) {
    await browser.disconnect();
    throw new JobSearchError('BROWSER_UNAVAILABLE', 'scan Chrome has no browser context');
  }
  const context = contexts[0];
  /** @type {Map<import('playwright-core').Page, PagePolicy>} */
  const pages = new Map();
  /** @type {Map<import('playwright-core').Page, string>} CDP targetId per tracked page, best-effort. */
  const targetIds = new Map();
  let disconnected = false;
  /** @type {Set<string>} target ids closeAll() leaves open (a parked verification tab) */
  const keptOpen = new Set();
  const awaitingTabs = opts.awaitingTabs ?? dbAwaitingTabs();
  /** @type {Set<string>|null} null = unknown (lookup failed): close nothing */
  let exempt = null;
  async function refreshExempt() {
    try {
      exempt = await awaitingTabs.exemptTargetIds();
    } catch (err) {
      exempt = null;
      log.warn({ evt: 'awaiting_tabs_lookup_failed', ...(err instanceof Error ? { err_message: err.message.slice(0, 300) } : {}) });
    }
    return exempt;
  }
  /** Live page target ids, or null when the list cannot be read. @returns {Promise<Set<string>|null>} */
  async function liveTargetIds() {
    let cdp;
    try {
      cdp = await browser.newBrowserCDPSession();
      const r = await cdp.send('Target.getTargets');
      if (!r || !Array.isArray(r.targetInfos)) return null;
      return new Set(r.targetInfos.filter((t) => t && t.type === 'page' && typeof t.targetId === 'string').map((t) => t.targetId));
    } catch {
      return null;
    } finally {
      try {
        await cdp?.detach();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * CDP target id for a page (apply pipeline slice 5's marker-file mechanism, below). Best-effort: any
   * failure (an older CDP surface, a page that closed mid-lookup) returns null rather than throwing --
   * losing target-id tracking for one page degrades reconcileTargets() to "one fewer stale target closed
   * next run," never a hard failure of the run currently in progress.
   * @param {import('playwright-core').Page} page
   * @returns {Promise<string|null>}
   */
  async function lookupTargetId(page) {
    try {
      const cdp = await context.newCDPSession(page);
      const info = await cdp.send('Target.getTargetInfo');
      try {
        await cdp.detach();
      } catch {
        /* ignore */
      }
      return info && info.targetInfo && typeof info.targetInfo.targetId === 'string' ? info.targetInfo.targetId : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {import('playwright-core').Page} page
   * @param {PagePolicy} policy
   */
  /** Pages whose 'close' listener is already installed (arm() may run twice for one page). */
  const closeHooked = new WeakSet();

  /**
   * Arm a page with `policy`. Race-safe (PR #74 approver fix): real Playwright fires the context 'page'
   * event for pages attachPage itself creates, so the event handler below and attachPage can both reach
   * here for the same page. Rules:
   *   - without opts.override, a page that is already tracked is left alone (whoever claimed it first wins);
   *   - with opts.override (attachPage only), this policy replaces any earlier one: the old route is
   *     removed before the new one is registered, so exactly one route handler remains;
   *   - after every await, a call whose policy is no longer the page's current policy stops without
   *     registering anything, so a superseded scan arm can never land after an apply arm.
   * @param {import('playwright-core').Page} page
   * @param {PagePolicy} policy
   * @param {{ override?: boolean }} [opts]
   */
  async function arm(page, policy, opts = {}) {
    const already = pages.has(page);
    if (already && !opts.override) return;
    pages.set(page, policy);
    const id = await lookupTargetId(page);
    if (pages.get(page) !== policy) return;
    if (id) targetIds.set(page, id);
    if (!closeHooked.has(page)) {
      closeHooked.add(page);
      page.on('close', () => {
        pages.delete(page);
        targetIds.delete(page);
      });
    }
    try {
      await page.unroute('**/*');
    } catch {
      /* nothing registered yet, or the page is gone */
    }
    if (pages.get(page) !== policy) return;
    await page.route('**/*', (route) => {
      const r = route.request();
      const d = routeDecision({ method: r.method(), resourceType: r.resourceType(), url: r.url() }, policy);
      if (d.allow) return route.continue();
      if (policy.mode === 'apply') {
        policy.blockedCount = (policy.blockedCount ?? 0) + 1;
        log.warn({ evt: 'apply_route_denied', reason: d.reason, method: r.method(), url: String(r.url()).slice(0, 200), tenant_host: policy.tenantHost ?? null, blocked_count: policy.blockedCount });
      }
      return route.abort('blockedbyclient');
    });
  }

  // Popups opened by any of our tracked pages inherit the OPENER'S OWN policy (scan stays scan, apply
  // keeps its tenant scope). Playwright's real Page.opener() is an async method; a fake test page may also
  // supply a plain property for the same purpose, so both shapes are tolerated. An opener that cannot be
  // resolved, or is not itself a tracked page, falls back to the 'scan' policy -- the safe default, never
  // 'apply' by inference.
  //
  // Assisted Easy Apply (spec B5, approver fix): every new page keeps the default above -- armed with the
  // tracked opener's policy, or the scan policy, and tracked for closeAll() -- EXCEPT a page whose CDP
  // target id is in the awaiting_submit exempt set, which is left untouched (no route, never closed). If
  // the exempt set cannot be read (null, a DB error, a timeout) or the target id cannot be resolved, the
  // page is armed: fail closed.
  context.on('page', (p) => {
    if (pages.has(p)) return;
    (async () => {
      let opener = null;
      try {
        opener = typeof p.opener === 'function' ? await p.opener() : (p.opener ?? null);
      } catch {
        opener = null;
      }
      const inherited = opener && pages.has(opener) ? /** @type {PagePolicy} */ (pages.get(opener)) : { mode: /** @type {'scan'} */ ('scan'), blockedCount: 0 };
      const id = await lookupTargetId(p);
      /** @type {Set<string>|null} */
      let ex = null;
      try {
        ex = await Promise.race([
          awaitingTabs.exemptTargetIds(),
          new Promise((resolve) => { setTimeout(() => resolve(null), 5000).unref?.(); }),
        ]);
      } catch {
        ex = null;
      }
      if (id && ex && ex.has(id)) return;
      // Re-check AFTER every await above: attachPage may have claimed this page (with its own policy) while
      // this handler was waiting on opener(), the target id, or the exempt set. arm() re-checks again.
      if (pages.has(p)) return;
      await arm(p, inherited);
    })().catch(() => {});
  });

  // Chrome restart / self-heal detection (spec B5): any awaiting_submit row whose tab is not in the live
  // target list is demoted to abandoned_tab. An unreadable list demotes nothing.
  const initialExempt = await refreshExempt();
  if (initialExempt && initialExempt.size > 0) {
    const alive = await liveTargetIds();
    if (alive) {
      try {
        const demoted = await awaitingTabs.demoteMissing(alive, 'tab_missing_on_session_connect');
        if (demoted.length > 0) {
          log.warn({ evt: 'awaiting_tabs_demoted', count: demoted.length });
          await refreshExempt();
        }
      } catch (err) {
        log.warn({ evt: 'awaiting_tabs_demote_failed', ...(err instanceof Error ? { err_message: err.message.slice(0, 300) } : {}) });
      }
    }
  }

  /** @type {Session} */
  const session = {
    async attachPage(o = {}) {
      if (disconnected) throw new JobSearchError('BROWSER_UNAVAILABLE', 'session already closed');
      if (o.signal && o.signal.aborted) throw new JobSearchError('INTERNAL', 'run aborted');
      const policy = buildPolicy(o);
      const page = await context.newPage();
      // override: the context 'page' handler may already have armed this page with the scan policy.
      await arm(page, policy, { override: true });
      if (o.signal) o.signal.addEventListener('abort', () => { page.close().catch(() => {}); }, { once: true });
      log.info({ evt: 'page_attached', mode: policy.mode, open_pages: pages.size });
      return page;
    },
    async reconcile() {
      let closed = 0;
      const ex = await refreshExempt();
      if (!ex) {
        log.warn({ evt: 'pages_reconcile_skipped', reason: 'awaiting_tabs_unknown' });
        return 0;
      }
      for (const p of context.pages()) {
        let u = '';
        try {
          u = p.url();
        } catch {
          continue;
        }
        if (u.includes('#' + PAGE_MARKER)) {
          const id = await lookupTargetId(p);
          if (!id || ex.has(id)) continue;
          try {
            await p.close();
            closed++;
          } catch {
            /* already gone */
          }
        }
      }
      if (closed > 0) log.warn({ evt: 'pages_reconciled', closed });
      return closed;
    },
    /**
     * CDP target-id marker file (apply pipeline slice 5, amended spec: "no URL-hash markers -- ATS SPAs
     * rewrite URLs"). Overwrites `markerFile` with the CURRENT set of tracked pages' CDP target ids. A
     * page whose target-id lookup never resolved (lookupTargetId's own best-effort failure) is simply
     * absent from the written list -- not tracked, not reconciled next run, never a thrown error here.
     * @param {string} markerFile
     */
    async writeTargetMarker(markerFile) {
      try {
        fs.mkdirSync(path.dirname(markerFile), { recursive: true });
        fs.writeFileSync(markerFile, JSON.stringify({ target_ids: [...targetIds.values()] }));
      } catch (err) {
        log.warn({ evt: 'target_marker_write_failed', ...(err instanceof Error ? { err_message: err.message.slice(0, 300) } : {}) });
      }
    },
    /**
     * Close every target id recorded in `markerFile` from a PRIOR run (a killed process's own leftovers),
     * via a browser-level CDP session (Browser.newBrowserCDPSession()) so a target with no live Page
     * wrapper in THIS session can still be closed directly by id. Missing marker file, unparsable content,
     * an empty list, or any CDP failure are all treated as "nothing to reconcile" (0 closed) rather than
     * thrown -- this runs at the START of a scan or apply run, before any real work, and must never itself
     * block that work. Clears the marker file's own list to empty afterward so a target this call could
     * not find (already closed independently) is never retried on the next run.
     * @param {string} markerFile
     * @returns {Promise<{ attempted: number, closed: number }>}
     */
    async reconcileTargets(markerFile) {
      /** @type {string[]} */
      let ids = [];
      try {
        const raw = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
        if (raw && Array.isArray(raw.target_ids)) ids = raw.target_ids.filter((x) => typeof x === 'string');
      } catch {
        return { attempted: 0, closed: 0 };
      }
      if (ids.length === 0) return { attempted: 0, closed: 0 };
      const ex = await refreshExempt();
      if (!ex) {
        log.warn({ evt: 'target_reconcile_skipped', reason: 'awaiting_tabs_unknown' });
        return { attempted: ids.length, closed: 0 };
      }
      ids = ids.filter((id) => !ex.has(id));
      let cdpSession;
      try {
        cdpSession = await browser.newBrowserCDPSession();
      } catch (err) {
        log.warn({ evt: 'target_reconcile_cdp_session_failed', ...(err instanceof Error ? { err_message: err.message.slice(0, 300) } : {}) });
        return { attempted: ids.length, closed: 0 };
      }
      let closed = 0;
      for (const targetId of ids) {
        try {
          await cdpSession.send('Target.closeTarget', { targetId });
          closed++;
        } catch {
          /* already closed, or never existed -- both are the desired end state */
        }
      }
      try {
        await cdpSession.detach();
      } catch {
        /* ignore */
      }
      try {
        fs.writeFileSync(markerFile, JSON.stringify({ target_ids: [] }));
      } catch {
        /* best effort */
      }
      if (closed > 0) log.warn({ evt: 'targets_reconciled', attempted: ids.length, closed });
      return { attempted: ids.length, closed };
    },
    keepOpen(targetId) {
      keptOpen.add(targetId);
    },
    async closeAll() {
      for (const p of [...pages.keys()]) {
        // A parked tab (keepOpen) belongs to the owner until they click; leave it open.
        const id = targetIds.get(p);
        if (id && keptOpen.has(id)) continue;
        try {
          await p.close();
        } catch {
          /* ignore */
        }
      }
      pages.clear();
      targetIds.clear();
      if (!disconnected) {
        disconnected = true;
        try {
          await browser.disconnect();
        } catch {
          /* ignore */
        }
      }
      log.info({ evt: 'session_closed' });
    },
    async detachLeaveOpen() {
      // Assisted Workday (spec v2 A9): the caller reports awaiting_submit only when EVERY tracked page was
      // unrouted. On any failure nothing is forgotten or disconnected, so closeAll() can still close them.
      let failed = 0;
      for (const p of [...pages.keys()]) {
        try {
          await p.unroute('**/*');
        } catch {
          failed++;
        }
      }
      if (failed > 0) {
        log.warn({ evt: 'session_unroute_failed', failed });
        return { ok: false, failed };
      }
      pages.clear();
      targetIds.clear();
      if (!disconnected) {
        disconnected = true;
        try {
          // Playwright exposes no "disconnect without closing" on a CDP-connected Browser in this version;
          // the connection ends with this process. Never browser.close() here: the tabs must stay open.
          if (typeof browser.disconnect === 'function') await browser.disconnect();
        } catch {
          /* ignore */
        }
      }
      log.info({ evt: 'session_detached_leave_open' });
      return { ok: true, failed: 0 };
    },
    async targetIdOf(page) {
      const known = targetIds.get(page);
      if (known) return known;
      const id = await lookupTargetId(page);
      if (id && pages.has(page)) targetIds.set(page, id);
      return id;
    },
    openPages() {
      return pages.size;
    },
    otherPages(page) {
      return [...pages.keys()].filter((p) => p !== page);
    },
    policyFor(page) {
      return pages.get(page);
    },
  };
  return session;
}
