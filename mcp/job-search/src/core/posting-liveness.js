// @ts-check
/**
 * Closed-posting check before drafting. classifyPosting() returns open | closed | unknown; the default is
 * unknown, and unknown never blocks (an unattended job warns and proceeds, it never fails closed on
 * uncertainty). Only a positive closed signal skips a draft.
 *
 * Targets:
 *   1. the first of apply_url, then (url_normalized ?? url) whose normalizeUrl() is canonical and whose
 *      source is greenhouse or workday: fetched through fetchDetailForRow (rate limiter, detail budget) with
 *      a SYNTHETIC row built from normalizeUrl(target), never the DB row's own external_id or source (L2).
 *      Closed: HTTP 404/410 (a Workday 404 only when the target equals the stored url_normalized, L3), or,
 *      on HTTP 200 only, closed-posting text near the top of a short page. Open: HTTP 200 and classifyDetail
 *      says ok.
 *   2. otherwise an https apply_url whose host is not linkedin.com or indeed.com: one guardedFetchOpen GET
 *      (SSRF checks on every hop, no host allow-list). Closed on 410, or on 404 with no redirect when the
 *      apply_url host is the listing's own url host. A 404 close does NOT write expired_at (L1).
 *   3. anything else: unknown:no_checkable_target.
 *
 * Every thrown error is unknown:<code>; the whole function is wrapped (unknown:error). A batch shares one
 * limiter and at most MAX_LIVENESS_CHECKS checks (past it, unknown:cap). Each closed or unknown check writes
 * an event note `liveness:<class>:<signal>:<YYYY-MM-DD>`; a closed check also sets expired_at when the
 * signal is trustworthy, the same column worker.js sets and both drafting pools filter on.
 */
import { normalizeUrl } from './normalize.js';
import { normalizeDetailText, classifyDetail } from '../browser/detail-classify.js';
import { fetchDetailForRow } from './scan-run.js';
import { guardedFetchOpen, hostMatches } from './urlguard.js';
import { makeRateLimiter } from './ratelimit.js';
import { recordEvent } from './events.js';
import { errFields } from './errors.js';

export const MAX_LIVENESS_CHECKS = 30;
export const LIVENESS_NOTE_PREFIX = 'liveness:';

const CLOSED_TEXT = Object.freeze([
  /the page you are looking for doesn't exist/,
  /no longer accepting applications/,
  /this job posting (?:has|is) (?:been )?(?:closed|expired)/,
]);

/**
 * Closed-posting text on a fetched 200 page. Normalized (tags, entities), lowercased, curly apostrophes
 * mapped; counts only on a short page (< 800 chars) or a match starting in the first 300.
 * @param {unknown} raw
 * @returns {boolean}
 */
export function hasClosedText(raw) {
  const t = normalizeDetailText(raw).toLowerCase().replace(/[‘’ʼ]/g, '\'');
  if (!t) return false;
  for (const re of CLOSED_TEXT) {
    const m = re.exec(t);
    if (m && (t.length < 800 || m.index < 300)) return true;
  }
  return false;
}

/** @param {string} host */
function isSocialHost(host) {
  return hostMatches(host, 'linkedin.com') || hostMatches(host, 'indeed.com');
}

/**
 * @typedef {{ id?: number, source?: string|null, url: string|null, url_normalized: string|null, apply_url: string|null, external_id?: string|null }} LivenessRow
 * @typedef {{ cls: 'open'|'closed'|'unknown', signal: string, expire: boolean }} Verdict
 */

/**
 * Pick what to check. Pure.
 * @param {LivenessRow} row
 * @returns {{ kind: 'adapter', url: string, n: ReturnType<typeof normalizeUrl> } | { kind: 'open', url: string } | null}
 */
export function pickTarget(row) {
  for (const u of [row.apply_url, row.url_normalized ?? row.url]) {
    if (!u) continue;
    const n = normalizeUrl(u);
    if (n.kind === 'canonical' && (n.source === 'greenhouse' || n.source === 'workday')) return { kind: 'adapter', url: u, n };
  }
  if (row.apply_url) {
    try {
      const u = new URL(row.apply_url);
      if (u.protocol === 'https:' && !isSocialHost(u.hostname.toLowerCase())) return { kind: 'open', url: row.apply_url };
    } catch {
      /* not a URL */
    }
  }
  return null;
}

/** @param {number} status */
const closedStatus = (status) => status === 404 || status === 410;

/**
 * Classify one posting. Total: never throws.
 * @param {LivenessRow} row
 * @param {{ fetchDetail: (r: any) => Promise<any>, fetchOpen: (url: string) => Promise<{ status: number, hops: number }> }} io
 * @returns {Promise<Verdict>}
 */
export async function classifyPosting(row, io) {
  try {
    const target = pickTarget(row);
    if (!target) return { cls: 'unknown', signal: 'no_checkable_target', expire: false };
    if (target.kind === 'open') {
      const r = await io.fetchOpen(target.url);
      if (r.status === 410) return { cls: 'closed', signal: 'http_410', expire: true };
      if (r.status === 404 && r.hops === 0) {
        const own = row.url ? new URL(row.url).hostname.toLowerCase() : null;
        if (own && own === new URL(target.url).hostname.toLowerCase()) return { cls: 'closed', signal: 'http_404', expire: false };
      }
      return { cls: 'unknown', signal: `http_${r.status}`, expire: false };
    }
    const { n } = target;
    const res = await io.fetchDetail({ source: n.source, url: target.url, url_normalized: n.url_normalized, external_id: n.external_id });
    const status = res?.detailSignals?.httpStatus;
    if (!Number.isInteger(status)) return { cls: 'unknown', signal: 'no_status', expire: false };
    if (closedStatus(status)) {
      if (status === 404 && n.source === 'workday' && target.url !== row.url_normalized) return { cls: 'unknown', signal: 'http_404_unconfirmed', expire: false };
      return { cls: 'closed', signal: `http_${status}`, expire: true };
    }
    if (status !== 200) return { cls: 'unknown', signal: `http_${status}`, expire: false };
    if (hasClosedText(res.description)) return { cls: 'closed', signal: 'text', expire: true };
    const c = classifyDetail({ text: res.description ?? null, httpStatus: 200, source: n.source });
    return c === 'ok' ? { cls: 'open', signal: 'ok', expire: false } : { cls: 'unknown', signal: c.replace(/[^a-z0-9_]/gi, '_'), expire: false };
  } catch (err) {
    const code = String(errFields(err).err_code ?? 'error');
    if (code === 'BUDGET_EXHAUSTED') return { cls: 'unknown', signal: 'budget', expire: false };
    return { cls: 'unknown', signal: code ? code.toLowerCase() : 'error', expire: false };
  }
}

/**
 * One checker per batch: one shared limiter, a cap on checks. classify(listingId) loads the row, classifies,
 * records the event note and (closed with a trustworthy signal) expired_at, and reports whether to skip.
 * Never throws.
 * @param {{
 *   withClient: <T>(fn: (c: any) => Promise<T>) => Promise<T>,
 *   config: any,
 *   env?: any,
 *   fetch?: typeof fetch,
 *   lookup?: any,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   random?: () => number,
 *   now?: () => Date,
 *   log?: (f: Record<string, unknown>) => void,
 *   maxChecks?: number,
 *   fetchDetail?: (r: any) => Promise<any>,
 *   fetchOpen?: (url: string) => Promise<{ status: number, hops: number }>,
 * }} deps
 */
export function createLivenessChecker(deps) {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const max = deps.maxChecks ?? MAX_LIVENESS_CHECKS;
  const cfg = deps.config?.adapters;
  const limiter = makeRateLimiter({
    delayMs: cfg?.adapters?.greenhouse?.delayMs ?? [1000, 2000],
    backoff: cfg?.run?.backoff ?? { maxDelayMs: 30000, retries: 2 },
    sleep: deps.sleep, random: deps.random,
  });
  let used = 0;
  /** @type {Record<string, unknown>} */
  const detailDeps = { withClient: deps.withClient, config: deps.config, env: deps.env, fetch: deps.fetch, lookup: deps.lookup, sleep: deps.sleep, random: deps.random };
  const fetchDetail = deps.fetchDetail ?? ((/** @type {any} */ r) => fetchDetailForRow(r, /** @type {any} */ (detailDeps)));
  const fetchOpen = deps.fetchOpen ?? ((/** @type {string} */ url) => guardedFetchOpen(url, {
    fetch: deps.fetch, lookup: deps.lookup, timeoutMs: 20000, headers: { 'user-agent': 'Mozilla/5.0 (compatible; job-search-liveness)' },
    denyHost: (h) => isSocialHost(h),
  }));

  /** @param {Verdict} v @param {number} listingId */
  async function record(v, listingId) {
    if (v.cls === 'open') return;
    const note = `${LIVENESS_NOTE_PREFIX}${v.cls}:${v.signal}:${now().toISOString().slice(0, 10)}`;
    await deps.withClient(async (c) => {
      if (v.cls === 'closed' && v.expire) await c.query('UPDATE ic_job_listings SET expired_at = coalesce(expired_at, now()) WHERE id = $1', [listingId]);
      await recordEvent(c, { listingId, kind: 'note', note, actor: 'auto' });
    });
  }

  return {
    used: () => used,
    /**
     * @param {number} listingId
     * @returns {Promise<{ cls: string, signal: string, skip: boolean }>}
     */
    async classify(listingId) {
      /** @type {Verdict} */
      let v = { cls: 'unknown', signal: 'error', expire: false };
      try {
        if (used >= max) v = { cls: 'unknown', signal: 'cap', expire: false };
        else {
          used++;
          const row = (await deps.withClient((c) => c.query('SELECT id, source, url, url_normalized, apply_url, external_id FROM ic_job_listings WHERE id = $1', [listingId]))).rows[0];
          if (!row) v = { cls: 'unknown', signal: 'no_row', expire: false };
          else {
            const t = pickTarget(row);
            if (t) {
              let host = '';
              try { host = new URL(t.url).hostname.toLowerCase(); } catch { host = ''; }
              await limiter.wait(host);
            }
            v = await classifyPosting(row, { fetchDetail, fetchOpen });
          }
        }
        if (v.signal !== 'no_row') await record(v, listingId);
      } catch (err) {
        log({ evt: 'posting_liveness_error', listing_id: listingId, ...errFields(err) });
        v = { cls: 'unknown', signal: 'error', expire: false };
      }
      log({ evt: 'posting_liveness', listing_id: listingId, cls: v.cls, signal: v.signal });
      return { cls: v.cls, signal: v.signal, skip: v.cls === 'closed' };
    },
  };
}
