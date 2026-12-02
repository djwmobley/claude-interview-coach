// @ts-check
/**
 * LinkedIn Jobs adapter (CDP scan profile via the frozen capability object). Hard cap 3 list pages per
 * query (adapters.json maxPagesPerQuery).
 *
 *   list    GET https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=<term>&location=<loc>&f_TPR=r<secs>[&f_WT=<n>]&start=<N>
 *   detail  GET https://www.linkedin.com/jobs/view/<id>
 *
 * The list is the guest search endpoint: a static HTML fragment of `li` job cards (no client rendering, no
 * hydration wait, no scrolling), read with the named `linkedinGuestCards` extractor. `start` is the cumulative
 * raw `li` count of the earlier pages; paging continues while a page has `li`, up to the page cap. The id of a
 * card comes from its link's pathname with the one normalizer rule (normalize.js linkedinViewId); a card with no
 * id, or whose data-entity-urn id differs, is skipped and counted. Zero cards yields a `wall` event (login
 * wall, authwall, challenge, or an empty page 1) for the run loop to classify, EXCEPT a verified end of results
 * (see classifyLinkedInPage mode 'guest' in core/linkedin-listclass.js), which ends the query quietly. Detail
 * fetches appear as job views; they run only under the prescore gate and the details budget.
 */
import { defineAdapter, rawListing, searchTerms, searchLocations, isoDate } from './base.js';
import { DETAIL_MIN_CHARS, linkedinViewId } from '../core/normalize.js';
import { JobSearchError, errFields } from '../core/errors.js';
import { classifyLinkedInPage, pageStopThreshold } from '../core/linkedin-listclass.js';

export { classifyLinkedInPage, pageStopThreshold };

const BASE = 'https://www.linkedin.com';

/**
 * Total classifier over every URL form fetchDetail is expected to see (LinkedIn extractor widening item
 * 6c): /jobs/view/<digits>, /jobs/view/<slug>-<digits>, a bare ?currentJobId=<digits> on any path,
 * trailing slash on any of those, and www/mobile/bare linkedin.com hosts. Returns the numeric id as a
 * string, or null for anything else -- an unparseable URL, a non-linkedin.com host, or a recognized host
 * whose path/query carries no extractable id -- which fetchDetail maps to {description:null,
 * reason:'unrecognized_url'} without ever spending a network call or the details budget.
 * @param {string} rawUrl
 * @returns {string|null}
 */
export function extractLinkedInJobId(rawUrl) {
  /** @type {URL} */
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return null;
  const q = u.searchParams.get('currentJobId');
  if (q && /^\d+$/.test(q)) return q;
  // Greedy optional "<slug>-" prefix backtracks to the correct split: LinkedIn's own convention is that
  // the id is always the final contiguous digit run in this path segment.
  const m = /^\/jobs\/view\/(?:[a-z0-9-]+-)?(\d+)\/?$/i.exec(u.pathname);
  return m ? m[1] : null;
}

/**
 * Total match check for the voyager response's own id against the id requested (LinkedIn extractor
 * widening item 6c): `jobPostingId` compared as an exact string, or the trailing digit run of
 * `entityUrn` (e.g. "urn:li:fsd_jobPosting:4461489435") compared as an exact string. Neither field
 * present, or neither matching, is a mismatch -- never assumed to match.
 * @param {any} data
 * @param {string} jobId
 */
function voyagerIdMatches(data, jobId) {
  if (data && data.jobPostingId != null && String(data.jobPostingId) === jobId) return true;
  if (data && typeof data.entityUrn === 'string') {
    const m = /(\d+)$/.exec(data.entityUrn);
    if (m && m[1] === jobId) return true;
  }
  return false;
}

/**
 * Guest search endpoint URL. No sortBy (the endpoint ignores it).
 * @param {string} term
 * @param {string} location
 * @param {number} days
 * @param {number} start offset: the cumulative raw `li` count of the earlier pages (0 for page 1)
 * @param {string} remote profile remote setting
 */
export function listUrl(term, location, days, start, remote = 'any') {
  const u = new URL(`${BASE}/jobs-guest/jobs/api/seeMoreJobPostings/search`);
  u.searchParams.set('keywords', term);
  if (location) u.searchParams.set('location', location);
  u.searchParams.set('f_TPR', `r${Math.max(1, Math.min(30, days)) * 86400}`);
  if (remote === 'remote') u.searchParams.set('f_WT', '2');
  else if (remote === 'hybrid') u.searchParams.set('f_WT', '3');
  else if (remote === 'onsite') u.searchParams.set('f_WT', '1');
  u.searchParams.set('start', String(Math.max(0, Math.floor(start))));
  return u.toString();
}

/**
 * Turn the raw guest cards into mapCard input: id from the link's pathname (the normalizer rule), and a
 * card whose data-entity-urn carries a different id, or whose link has no id, is skipped and counted.
 * @param {any[]} raw
 * @returns {{ cards: any[], skipped: number }}
 */
export function guestCardsToCards(raw) {
  const cards = [];
  let skipped = 0;
  for (const c of raw) {
    let id = null;
    try {
      id = linkedinViewId(new URL(String(c && c.href)).pathname);
    } catch {
      id = null;
    }
    const urnId = c && typeof c.urn === 'string' ? (/(\d+)$/.exec(c.urn) ?? [])[1] ?? null : null;
    if (!id || (c.urn && urnId !== id)) {
      skipped++;
      continue;
    }
    cards.push({ id, title: c.title, company: c.company, location: c.location, datetime: c.datetime });
  }
  return { cards, skipped };
}

/**
 * LinkedIn appends its verified-badge text to the title element's accessible text ("<title> with
 * verification"); the linkedinJobCards extractor reads that text.content wholesale, so it arrives here
 * still attached. Stripped at the point the card is parsed (structural fix; normalize.js's
 * cleanTitleText also strips known trailing UI fragments as a config-driven defense in depth for any
 * source, in case this or another adapter ever misses one).
 */
const TITLE_BADGE_RE = /\s+with verification\s*$/i;

/**
 * Map one card from the `linkedinJobCards` extractor. Exported for tests.
 * @param {any} card
 */
export function mapCard(card) {
  const id = card && typeof card.id === 'string' && /^\d{6,}$/.test(card.id) ? card.id : null;
  const title = String(card && card.title ? card.title : '').replace(TITLE_BADGE_RE, '').trim();
  if (!id || !title) return null;
  const location = card.location ? String(card.location).replace(/\s+/g, ' ').trim() : null;
  const remote = /\bremote\b/i.test(location ?? '') ? 'remote' : /\bhybrid\b/i.test(location ?? '') ? 'hybrid' : null;
  return rawListing({
    source: 'linkedin',
    externalId: id,
    url: `${BASE}/jobs/view/${id}`,
    title,
    company: String(card.company ?? '').replace(/\s+/g, ' ').trim(),
    location: location ? location.replace(/\s*\((remote|hybrid|on-site)\)\s*$/i, '').trim() || null : null,
    remoteMode: remote,
    remoteDeclared: remote !== null,
    postedAt: card.datetime ? isoDate(card.datetime) : null,
    description: null,
  });
}

/**
 * Save a sanitized snapshot of the current page when the host provided a saver. Never throws: a snapshot
 * failure must not change the scan's outcome.
 * @param {import('./base.js').AdapterCtx} ctx
 * @param {import('../browser/capability.js').Capability} cap
 * @param {{ query: string, pageIndex: number, classification: string }} meta
 */
async function saveSnapshot(ctx, cap, meta) {
  if (typeof ctx.saveSnapshot !== 'function') return null;
  try {
    const html = await cap.readHtml();
    const saved = await ctx.saveSnapshot(html, meta);
    // Only the file NAME travels on (into the wall event and ic_source_state); the directory is the host's.
    return typeof saved === 'string' && saved ? saved.split(/[\\/]/).pop() ?? null : null;
  } catch (err) {
    ctx.log({ evt: 'linkedin_snapshot_failed', err_message: errFields(err).err_message });
    return null;
  }
}

/**
 * Navigate to one guest list page and read it, with at most one reload. A guest page is a static fragment:
 * goto, read the markers and cards, classify (core/linkedin-listclass.js, mode 'guest'); never a hydration
 * wait or a scroll. A page that classifies `unknown` is reloaded ONCE (when ctx.reserveReload grants it: a
 * per-run cap) and read again; the reload does not reserve page budget.
 * @param {import('../browser/capability.js').Capability} cap
 * @param {import('./base.js').AdapterCtx} ctx
 * @param {string} url
 * @param {{ pageIndex: number, page1Parsed: number, requested: { keywords: string, location: string } }} o
 */
async function fetchListPage(cap, ctx, url, o) {
  let nav = await cap.goto(url);
  let retried = false;
  let reloadRefused = false;
  let pg = await readGuestPage(cap, nav, o, false);
  if (pg.verdict.classification === 'unknown' && typeof cap.reload === 'function') {
    const granted = typeof ctx.reserveReload === 'function' ? await ctx.reserveReload() : false;
    if (granted) {
      ctx.log({ evt: 'linkedin_reload', page_index: o.pageIndex, first: pg.verdict.reason });
      nav = await cap.reload();
      retried = true;
      pg = await readGuestPage(cap, nav, o, true);
    } else {
      reloadRefused = true;
    }
  }
  return { nav, retried, reloadRefused, ...pg };
}

/**
 * Read one guest page (the normal and the reload path): wall markers, the raw cards and `li` count, the
 * id rule, then the guest classification.
 * @param {import('../browser/capability.js').Capability} cap
 * @param {{ status: number|null, url: string, cfMitigated: string|null }} nav
 * @param {{ pageIndex: number, page1Parsed: number, requested: { keywords: string, location: string } }} o
 * @param {boolean} retried
 */
async function readGuestPage(cap, nav, o, retried) {
  let finalPath = '';
  try {
    finalPath = new URL(String(nav.url)).pathname;
  } catch {
    finalPath = '';
  }
  const markers = /** @type {any} */ ((await cap.readJson('wallMarkers')) ?? {});
  const guest = /** @type {any} */ (await cap.readJson('linkedinGuestCards'));
  const rawGuest = guest && Array.isArray(guest.cards) ? guest.cards : [];
  const liCount = guest && Number.isFinite(guest.liCount) ? Number(guest.liCount) : rawGuest.length;
  const { cards, skipped } = guestCardsToCards(rawGuest);
  const validIds = new Set();
  const uniqueIds = new Set();
  for (const c of cards) {
    uniqueIds.add(c.id);
    if (mapCard(c)) validIds.add(c.id);
  }
  const verdict = classifyLinkedInPage({ mode: 'guest', pageIndex: o.pageIndex, page1Parsed: o.page1Parsed, deduped: validIds.size, liCount, status: nav.status, finalPath, cfMitigated: nav.cfMitigated, requested: o.requested, retried, markers });
  const rawCards = uniqueIds.size + skipped;
  return { verdict, cards, markers, liCount, idSkipped: skipped, rawCards, rejectedCards: skipped + (uniqueIds.size - validIds.size) };
}

export const linkedin = defineAdapter({
  name: 'linkedin',
  needsBrowser: true,
  dateOrdered: false,
  domains: ['linkedin.com', 'www.linkedin.com'],
  pathPatterns: [
    '^/jobs-guest/jobs/api/seeMoreJobPostings/search/?(\\?|$)', '^/jobs/view/\\d+/?(\\?|$)',
    // Detail-fetch sources A and B (LinkedIn extractor widening item 6b): the logged-in voyager API and
    // the logged-out jobs-guest HTML page, each path-anchored at both ends, digits-only, no query.
    '^/voyager/api/jobs/jobPostings/\\d+/?$', '^/jobs-guest/jobs/api/jobPosting/\\d+/?$',
  ],
  blindSpots: [
    'guest card selectors (li, a.base-card__full-link, .base-search-card__title/__subtitle, .job-search-card__location, time[datetime]) are from one live capture of the guest endpoint; a markup change yields zero cards and the wall classifier reports an unknown result rather than a login wall',
    'END_OF_RESULTS on the guest endpoint is "the second or later list returned zero li with HTTP 200 and no wall marker, after a non-empty first list": a soft block that serves an empty 200 fragment reads as a quiet end of results, which the 3-of-3 SUSPECTED_THROTTLE headline is the backstop for',
    'the guest endpoint takes no sort order (sortBy has no effect) and the cards carry a date only (no time of day), so a listing posted today can sit on the edge of the date window and a date-only card can be dropped by it; the adapter is therefore not date ordered',
    'the guest endpoint honors keywords and location but is a different listing set than the logged-in search: a job shown only to signed-in members never appears',
    'a guest request that LinkedIn redirects to /login or /authwall classifies as a login wall; the source is then disabled for 24 h by the cross-run backoff',
    'list cards carry no description or salary; detail fetches count as job views on the account',
    'the hard cap of 3 pages per query bounds recall for broad terms; start advances by the raw li count served, so an under-filled list shifts later offsets (the repeat guard catches a fully repeated list)',
    // LinkedIn extractor widening (item 6): the logged-in jobs/view/<id> page now renders with hashed
    // per-build classes and no h1/JSON-LD (confirmed live against job 4461489435), so fetchDetail no
    // longer reads that page's DOM at all. Source A is the logged-in voyager API
    // (/voyager/api/jobs/jobPostings/<id>), read via cap.fetchAuthedJson so the real browser cookie jar
    // supplies the session; source B is the logged-OUT jobs-guest HTML page, read via cap.goto + DOM.
    'source A (voyager) is a private API with no published contract: field names/shape (data.description.text, data.jobPostingId vs data.entityUrn, data.applyMethod) are from a single observed response and could change without notice; a shape drift silently falls through to B rather than throwing',
    'source A requires a JSESSIONID cookie already granted by a real logged-in session; this adapter never signs in and never refreshes an expiring session -- a stale/expired cookie reads as cookieState "valid" (it is present and well-formed) but the API call itself will fail, which this code treats the same as any other non-200/malformed A result: fall back to B',
    'source B (jobs-guest) selectors (.description__text, .show-more-less-html__markup, h2.top-card-layout__title) and the authwall/captcha markers are confirmed against one live document; LinkedIn varying that document by geography, A/B test, or a later markup change is not covered here',
    'the guest apply-link selector was never verified live in this brief (only the description/title selectors were); a markup change there silently yields no externalApplyUrl rather than a crash',
    'neither source is exercised end to end against live LinkedIn by the test suite; tests mock both response shapes from the verified facts, not a real network capture',
  ],
  async *search(profile, ctx) {
    const cap = await ctx.capFor('linkedin');
    if (!cap) {
      yield { kind: 'warning', code: 'BROWSER_UNAVAILABLE', message: 'linkedin: scan Chrome unreachable; source skipped' };
      return;
    }
    const terms = searchTerms(profile);
    const locations = searchLocations(profile);
    const days = Math.max(1, Number(profile.posted_within_days || 7));
    const maxPages = Math.min(3, ctx.maxPages);
    let eorOnPage2 = 0;
    let page1NonEmpty = 0;
    let pageRepeats = 0;
    for (const term of terms) {
      for (const location of locations) {
        const query = `${term}|${location}`;
        let page1Parsed = 0;
        const seenIds = new Set();
        // `start` is the cumulative raw li count of the earlier pages.
        let start = 0;
        for (let pageIndex = 1; pageIndex <= maxPages; pageIndex++) {
          await ctx.reservePage();
          const fetched = await fetchListPage(cap, ctx, listUrl(term, location, days, start, profile.remote), { pageIndex, page1Parsed, requested: { keywords: term, location } });
          const { nav, cards, verdict, markers, retried, reloadRefused } = fetched;
          start += fetched.liCount;
          // Duplicate job ids inflate the raw li count; every count below is over unique ids.
          const uniqueIds = new Set(cards.map((c) => (c && typeof c.id === 'string' ? c.id : '')).filter(Boolean));
          if (verdict.classification !== 'results') {
            ctx.log({ evt: 'linkedin_page', query, page_index: pageIndex, deduped_cards: fetched.rawCards, parsed: 0, mapcard_rejects: fetched.rejectedCards, id_skipped: fetched.idSkipped, classification: verdict.classification, reason: verdict.reason, retried });
            let snapshot = null;
            if (verdict.classification !== 'explicit_empty') {
              snapshot = await saveSnapshot(ctx, cap, { query, pageIndex, classification: verdict.classification });
            }
            if (verdict.classification === 'end_of_results') {
              if (pageIndex === 2) eorOnPage2++;
              yield { kind: 'batch', query, pageIndex, parsed: 0, status: nav.status, url: nav.url };
              break;
            }
            // Cards were on the page but none survived mapCard: still a wall (visible friction beats silent loss), with its own reason.
            const unparseable = fetched.rawCards > 0 && fetched.rejectedCards === fetched.rawCards && verdict.classification === 'unknown';
            const detail = `${unparseable ? `cards present but unparseable (${fetched.rejectedCards} rejected by mapCard)` : verdict.reason}${retried ? ' after one reload' : ''}${reloadRefused ? '; reload cap reached' : ''}`;
            yield { kind: 'wall', query, pageIndex, wallKind: verdict.classification, detail, snapshot, signals: { parsed: 0, status: nav.status, cfMitigated: nav.cfMitigated, url: nav.url, challengeCloudflare: !!markers.challengeCloudflare, challengeForm: !!markers.challengeForm, recaptcha: !!markers.recaptcha, guestInterstitial: !!markers.guestInterstitial, loginForm: !!markers.loginForm, emptyState: false } };
            yield { kind: 'batch', query, pageIndex, parsed: 0, status: nav.status, url: nav.url };
            break;
          }
          let parsed = 0;
          let stop = false;
          const seen = new Set();
          for (const card of cards) {
            const l = mapCard(card);
            if (!l || seen.has(card.id)) continue;
            seen.add(card.id);
            parsed++;
            const d = yield { kind: 'listing', query, pageIndex, listing: l };
            if (d && d.stopQuery) {
              stop = true;
              break;
            }
          }
          if (pageIndex === 1) {
            page1Parsed = parsed;
            if (parsed > 0) page1NonEmpty++;
          }
          ctx.log({ evt: 'linkedin_page', query, page_index: pageIndex, deduped_cards: uniqueIds.size, parsed, id_skipped: fetched.idSkipped, classification: 'results', reason: 'parsed' });
          // Page-repeat guard: a page past the first whose every parsed id was already seen for this query is
          // the same result set served again (not a wall or throttle): yield it, count it, stop paging.
          const repeated = pageIndex > 1 && parsed > 0 && [...seen].every((id) => seenIds.has(id));
          for (const id of seen) seenIds.add(id);
          const d = yield { kind: 'batch', query, pageIndex, parsed, status: nav.status, url: nav.url };
          if (repeated) {
            pageRepeats++;
            ctx.log({ evt: 'linkedin_page_repeat', query, page_index: pageIndex, parsed });
            break;
          }
          // Guest paging continues while the page had li (the next page ends the query when it has none);
          // maxPages is the hard stop. The 0.8 x page-1 threshold of the shell list is not read here.
          if (stop || (d && d.stopQuery)) break;
        }
      }
    }
    const throttled = eorOnPage2 >= 3 && eorOnPage2 === page1NonEmpty;
    // Per-run throttle signal: every query that got a non-empty page 1 ended on page 2, and there were at
    // least 3 of them. A real end of results at page 2 for every query is implausible; a soft throttle is not.
    if (throttled) {
      yield { kind: 'warning', code: 'SUSPECTED_THROTTLE', message: `linkedin: ${eorOnPage2} of ${page1NonEmpty} queries ended after the second result set (suspected throttle)` };
    }
    // One stats event per run (scan-run replaces stats per event), so it carries every field.
    if (throttled || pageRepeats > 0) {
      yield { kind: 'source_stats', stats: { eor_page2: eorOnPage2, page1_nonempty: page1NonEmpty, suspected_throttle: throttled, linkedin_page_repeat: pageRepeats } };
    }
  },
  /**
   * Total two-source strategy (LinkedIn extractor widening item 6c): the id is extracted from the URL by
   * a closed classifier (extractLinkedInJobId, exported above); an unrecognized URL form never spends a
   * network call or the details budget. Otherwise exactly one detail-budget slot is reserved up front,
   * covering whichever of A/B (or both) this call ends up attempting. Source A (the logged-in voyager
   * API) is attempted only when the session's own JSESSIONID cookie classifies 'valid'; any other cookie
   * state, or an A response that fails ANY of (status 200, JSON parses, its own id equals the requested
   * id, description.text is a string >= DETAIL_MIN_CHARS), falls back to source B (the logged-out
   * jobs-guest HTML page) rather than failing outright.
   * @param {{ url: string|null, url_normalized: string|null }} listing
   * @param {import('./base.js').AdapterCtx} ctx
   */
  async fetchDetail(listing, ctx) {
    const url = listing.url_normalized ?? listing.url ?? null;
    const jobId = url ? extractLinkedInJobId(url) : null;
    if (!jobId) return { description: null, reason: 'unrecognized_url' };
    const cap = await ctx.capFor('linkedin');
    if (!cap) return { description: null };
    await ctx.reserveDetail();

    // Source A: logged-in voyager API, fetched inside the page's own context (cap.fetchAuthedJson) so
    // the real browser cookie jar supplies the session; capability.js classifies the JSESSIONID cookie
    // state itself (this adapter never reads a raw cookie value).
    const voyagerUrl = `${BASE}/voyager/api/jobs/jobPostings/${jobId}`;
    const a = await cap.fetchAuthedJson(voyagerUrl, {
      headers: { accept: 'application/vnd.linkedin.normalized+json+2.1', 'x-restli-protocol-version': '2.0.0' },
    });
    if (a.cookieState === 'valid' && a.ok && a.status === 200 && a.json) {
      const data = /** @type {any} */ (a.json.data ?? a.json);
      const descText = data && data.description && typeof data.description.text === 'string' ? data.description.text : null;
      if (voyagerIdMatches(data, jobId) && typeof descText === 'string' && descText.length >= DETAIL_MIN_CHARS) {
        const applyMethod = data.applyMethod ?? {};
        const companyApplyUrl = typeof applyMethod.companyApplyUrl === 'string' ? applyMethod.companyApplyUrl : null;
        const easyApplyUrl = typeof applyMethod.easyApplyUrl === 'string' ? applyMethod.easyApplyUrl : null;
        return {
          description: descText,
          externalApplyUrl: companyApplyUrl,
          easyApplyOnly: Boolean(easyApplyUrl && !companyApplyUrl),
        };
      }
    }

    // Source B: logged-out jobs-guest HTML page, read via a normal navigation + DOM extractor. Total
    // classification of every way this can resolve (item 6 follow-up fix: the adapter must never throw
    // for a fetchable URL -- cap.goto/cap.readJson are not guaranteed-safe the way cap.fetchAuthedJson is):
    //   2xx, selectors matched                          -> description (existing happy/thin-data path)
    //   2xx, zero selectors matched, or authwall/captcha -> reason 'guest_blocked'
    //   404/410, or a goto error mentioning              -> reason 'not_found' (job genuinely gone; a
    //     ERR_HTTP_RESPONSE_CODE_FAILURE                     malformed-body error status can throw instead
    //                                                        of returning a normal Response, observed live)
    //   any other goto/readJson error                    -> reason 'guest_error' with the message
    const guestUrl = `${BASE}/jobs-guest/jobs/api/jobPosting/${jobId}`;
    /** @type {{ status: number|null }|null} */
    let nav = null;
    try {
      nav = await cap.goto(guestUrl);
    } catch (err) {
      if (err instanceof JobSearchError && err.code === 'CANCELLED') throw err;
      const msg = errFields(err).err_message;
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE/.test(msg)) return { description: null, reason: 'not_found' };
      return { description: null, reason: `guest_error: ${msg}` };
    }
    if (nav && (nav.status === 404 || nav.status === 410)) {
      return { description: null, reason: 'not_found' };
    }
    const detailSignals = { httpStatus: nav ? nav.status : null, cfMitigated: nav ? nav.cfMitigated : null, url: nav ? nav.url : null };
    /** @type {any} */
    let g = null;
    try {
      g = await cap.readJson('linkedinGuestJobDetail');
    } catch (err) {
      if (err instanceof JobSearchError && err.code === 'CANCELLED') throw err;
      return { description: null, reason: `guest_error: ${errFields(err).err_message}` };
    }
    if (!g || g.blocked || !g.matched) {
      return { description: null, reason: 'guest_blocked' };
    }
    const externalApplyUrl = typeof g.applyHref === 'string' ? g.applyHref : null;
    return { description: g.description ?? null, externalApplyUrl, easyApplyOnly: false, detailSignals };
  },
});
