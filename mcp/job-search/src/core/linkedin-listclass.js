// @ts-check
/**
 * Pure LinkedIn list-page classification and pagination-stop rules, kept out of the adapter so the adapter
 * stays free of browser-layer imports (test/safety.test.js).
 */

/**
 * A page must carry at least this share of page 1's unique parsed cards (and never fewer than 10) for
 * pagination to continue; maxPages stays the hard stop.
 * @param {number} page1Parsed
 */
export function pageStopThreshold(page1Parsed) {
  return Math.max(0.8 * (Number.isFinite(page1Parsed) ? page1Parsed : 0), 10);
}

/** The closed set of list-page classifications, in priority order. */
export const LIST_CLASSES = Object.freeze(['login', 'throttle_or_block', 'results', 'explicit_empty', 'end_of_results', 'unhydrated_after_retry', 'unknown']);

/** Classes the run loop counts as a wall (the source stops and the backoff counter advances). */
export const WALL_CLASSES = Object.freeze(['login', 'throttle_or_block', 'unhydrated_after_retry', 'unknown']);

const LOGIN_PATH = /^\/(login|checkpoint|authwall|uas)(\/|$)/i;

/**
 * Guest search fragment (mode 'guest'): a static HTML list with no hydration, shell or empty-state selector.
 * TOTAL, wall checks first, then:
 *   results          1+ mapped cards
 *   end_of_results   page 2+, 0 `li`, HTTP 200, after a non-empty page 1 (a wall marker already returned above)
 *   unknown          everything else, including page 1 with 0 `li` (keeps the wall path and SUSPECTED_THROTTLE) and any
 *                    page with `li` present but nothing parsed
 * @param {any} p
 * @param {any} m wall markers
 */
function classifyGuestPage(p, m) {
  if (typeof p.finalPath === 'string' && LOGIN_PATH.test(p.finalPath)) return { classification: 'login', reason: 'wall_path' };
  if (m.guestInterstitial) return { classification: 'login', reason: 'guest_interstitial' };
  if (m.loginForm) return { classification: 'login', reason: 'login_form' };
  const status = p.status ?? null;
  if (status === 403 || status === 429) return { classification: 'throttle_or_block', reason: `http_${status}` };
  if (p.cfMitigated) return { classification: 'throttle_or_block', reason: 'cf_mitigated' };
  if (m.challengeCloudflare) return { classification: 'throttle_or_block', reason: 'cloudflare_challenge' };
  if (m.challengeForm) return { classification: 'throttle_or_block', reason: 'challenge_form' };
  if (m.recaptcha) return { classification: 'throttle_or_block', reason: 'recaptcha' };
  if (p.deduped > 0) return { classification: 'results', reason: 'parsed' };
  if (p.pageIndex > 1 && p.page1Parsed >= 1 && p.liCount === 0 && status === 200) return { classification: 'end_of_results', reason: 'guest_no_more_cards' };
  return { classification: 'unknown', reason: p.liCount > 0 ? 'guest_cards_unparseable' : 'guest_no_cards' };
}

/**
 * TOTAL classification of one guest list page (the only list path); see the rules above. `unknown` counts
 * as a wall; the caller turns it into a wall event.
 * @param {{ mode?: 'guest', liCount?: number, pageIndex: number, page1Parsed: number, deduped: number, status?: number|null, finalPath?: string, cfMitigated?: string|null, requested?: { keywords: string, location: string }, markers?: any, retried?: boolean }} p
 * @returns {{ classification: 'login'|'throttle_or_block'|'results'|'explicit_empty'|'end_of_results'|'unhydrated_after_retry'|'unknown', reason: string }}
 */
export function classifyLinkedInPage(p) {
  return classifyGuestPage(p, p.markers ?? {});
}
