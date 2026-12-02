// @ts-check
/**
 * Indeed "Apply on company site" follow (prepare phase). Owner intent: follow each Indeed company-site apply
 * link ONCE and record the employer application page so auto-apply can use it. Nothing is clicked, filled, or
 * submitted: the viewjob page is read, then the page's own applystart tracking URL is navigated, which
 * redirects (www.indeed.com/applystart -> click2apply.net -> the employer ATS page).
 *
 * followIndeedListing(browser, url, deps) returns a closed outcome:
 *   - { outcome: 'challenge' }            the viewjob page is an Indeed verification page: the caller halts Indeed
 *   - { outcome: 'external', url }        company_site followed to an accepted employer page (query intact), or an
 *                                         external viewjob href accepted as is (no follow)
 *   - { outcome: 'expired' }              the posting is expired on Indeed: the caller marks the listing expired
 *   - { outcome: 'easy_only' }          indeed_apply: Indeed's own hosted apply flow
 *   - { outcome: 'none', reason }         anything else (unknown, refused external href, follow refused/failed); the
 *                                         caller records one attempt and sets nothing easy-only
 * A navigation failure on the viewjob page itself THROWS (the caller records no attempt).
 */
import { classifyIndeedPage } from '../core/indeed-classify.js';
import { hostNameProblem, hostMatches, checkResolvedAddresses } from '../core/urlguard.js';

/** Milliseconds the applystart follow may take end to end. */
export const FOLLOW_TIMEOUT_MS = 15000;

/**
 * Pure: is this the exact Indeed applystart URL shape (https, www.indeed.com, no credentials or port, path
 * exactly /applystart)? Re-checked in Node because the value came out of a page.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isIndeedApplyStartUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.hostname.toLowerCase() === 'www.indeed.com' && u.port === '' && !u.username && !u.password && u.pathname === '/applystart';
  } catch {
    return false;
  }
}

/**
 * Accept a followed final URL as an employer application page, or refuse it. Total, never throws. The URL
 * must be https with no credentials or port, a public host name (the urlguard host rules), resolve only to
 * public addresses, and not be an Indeed host or the click2apply.net redirector (an unfinished follow).
 * There is no host registry: any employer host passes. The query is left exactly as given.
 * @param {unknown} finalUrl
 * @param {{ lookup?: import('../core/urlguard.js').Lookup }} [deps]
 * @returns {Promise<{ ok: true, url: string } | { ok: false, reason: string }>}
 */
export async function acceptFollowedUrl(finalUrl, deps = {}) {
  if (typeof finalUrl !== 'string' || !finalUrl) return { ok: false, reason: 'no_url' };
  /** @type {URL} */
  let u;
  try {
    u = new URL(finalUrl);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (u.protocol !== 'https:') return { ok: false, reason: 'scheme_not_https' };
  if (u.username || u.password) return { ok: false, reason: 'credentials_in_url' };
  if (u.port !== '') return { ok: false, reason: 'nonstandard_port' };
  const host = u.hostname.toLowerCase();
  const problem = hostNameProblem(host);
  if (problem) return { ok: false, reason: `host_${problem}` };
  if (hostMatches(host, 'indeed.com')) return { ok: false, reason: 'still_indeed' };
  if (hostMatches(host, 'click2apply.net')) return { ok: false, reason: 'still_redirector' };
  const r = await checkResolvedAddresses(host, deps.lookup);
  if (!r.ok) return { ok: false, reason: r.reason };
  return { ok: true, url: finalUrl };
}

/**
 * The listing's Indeed job key: the jk query of url, then url_normalized, then external_id (an "indeed:"
 * style prefix stripped). Trimmed; null when none yields one.
 * @param {{ url?: string|null, url_normalized?: string|null, external_id?: string|null }|null|undefined} listing
 * @returns {string|null}
 */
export function indeedListingJk(listing) {
  if (!listing) return null;
  for (const u of [listing.url, listing.url_normalized]) {
    if (typeof u !== 'string' || !u) continue;
    try {
      const jk = (new URL(u).searchParams.get('jk') || '').trim();
      if (jk) return jk;
    } catch {
      // not a URL: try the next source
    }
  }
  if (typeof listing.external_id === 'string') {
    const jk = listing.external_id.slice(listing.external_id.lastIndexOf(':') + 1).trim();
    if (jk) return jk;
  }
  return null;
}

/**
 * @param {{ capFor?: (source: string) => any, probeSession?: any }} browser the prepare-phase scan Chrome page
 * @param {string} url the Indeed viewjob URL
 * @param {{ sleep?: (ms: number) => Promise<void>, lookup?: import('../core/urlguard.js').Lookup, log?: (f: any) => void, listing?: { url?: string|null, url_normalized?: string|null, external_id?: string|null }, onKind?: (kind: string) => void }} [deps]
 * @returns {Promise<{ outcome: 'challenge' } | { outcome: 'expired' } | { outcome: 'external', url: string } | { outcome: 'easy_only' } | { outcome: 'none', reason: string }>}
 */
export async function followIndeedListing(browser, url, deps = {}) {
  if (typeof browser.capFor !== 'function') throw new Error('no indeed capability');
  const cap = browser.capFor('indeed');
  await cap.goto(url);
  const verdict = await classifyIndeedPage({
    stage: 'detail', descriptionExtracted: false, readProbe: async () => /** @type {any} */ (await cap.readJson('indeedChallengeProbe')), sleep: deps.sleep,
  });
  if (verdict.kind === 'challenge') return { outcome: 'challenge' };
  /** @type {any} */
  let state = null;
  try {
    // The page cannot know which job the listing is: hand it the listing's jk (from the row, else the URL).
    state = await cap.readJson('indeedApplyState', indeedListingJk(deps.listing ?? { url }));
  } catch {
    state = null;
  }
  const kind = state && typeof state.kind === 'string' ? state.kind : 'unknown';
  if (deps.onKind) deps.onKind(kind);
  if (kind === 'expired') return { outcome: 'expired' };
  if (kind === 'indeed_apply') return { outcome: 'easy_only' };
  if (kind === 'external') {
    // The viewjob page's own apply link already points off Indeed: no follow, same acceptance checks.
    const direct = await acceptFollowedUrl(state.href, { lookup: deps.lookup });
    return direct.ok ? { outcome: 'external', url: direct.url } : { outcome: 'none', reason: direct.reason };
  }
  if (kind !== 'company_site') return { outcome: 'none', reason: 'unknown_state' };
  if (!isIndeedApplyStartUrl(state.applyStartUrl)) return { outcome: 'none', reason: 'no_applystart_url' };
  const page = browser.probeSession && browser.probeSession.page;
  if (!page || typeof page.gotoRaw !== 'function') return { outcome: 'none', reason: 'no_raw_goto' };
  /** @type {{ finalUrl: string, hops: string[] }} */
  let followed;
  try {
    followed = await page.gotoRaw(state.applyStartUrl, FOLLOW_TIMEOUT_MS);
  } catch {
    return { outcome: 'none', reason: 'follow_failed' };
  }
  const accepted = await acceptFollowedUrl(followed && followed.finalUrl, { lookup: deps.lookup });
  if (!accepted.ok) return { outcome: 'none', reason: accepted.reason };
  return { outcome: 'external', url: accepted.url };
}
