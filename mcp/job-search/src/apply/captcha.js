// @ts-check
/**
 * Shared captcha detection for every apply adapter. Detect only, never solve.
 *
 * classifyCaptchaHost is pure: it parses the URL with the WHATWG URL class and compares the lowercased
 * hostname EXACTLY or by dot-suffix, so evilhcaptcha.com and hcaptcha.com.evil.net never match.
 *   recaptcha: www.google.com and www.recaptcha.net (path /recaptcha or /recaptcha/...), recaptcha.net
 *   hcaptcha:  hcaptcha.com and any *.hcaptcha.com
 *   turnstile: challenges.cloudflare.com (exact host); the .cf-turnstile widget is in CAPTCHA_SELECTOR. Detection
 *              only: a hit parks, there is no wait helper (PR C2, B10).
 *
 * detectCaptcha waits `settleMs` first (a captcha frame is injected late and can report about:blank until
 * it navigates), then checks the page's child frames (pageState) and the captcha selectors. A capability
 * without pageState (a test fake) simply skips the frame check.
 */

/** Selector probe: the classic widget containers plus each adapter's own extras. */
export const CAPTCHA_SELECTOR = '.g-recaptcha, .h-captcha, iframe[title*="recaptcha" i], iframe[title*="hcaptcha" i], [data-sitekey], .cf-turnstile';

/** @param {string} host @param {string} base */
function hostIs(host, base) {
  return host === base || host.endsWith(`.${base}`);
}

/**
 * @param {unknown} url
 * @returns {'recaptcha'|'hcaptcha'|'turnstile'|null}
 */
export function classifyCaptchaHost(url) {
  if (typeof url !== 'string' || url === '') return null;
  let u;
  try {
    u = new URL(url.startsWith('//') ? `https:${url}` : url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  const recaptchaPath = u.pathname === '/recaptcha' || u.pathname.startsWith('/recaptcha/');
  if (host === 'recaptcha.net') return 'recaptcha';
  if ((host === 'www.google.com' || host === 'www.recaptcha.net') && recaptchaPath) return 'recaptcha';
  if (hostIs(host, 'hcaptcha.com')) return 'hcaptcha';
  if (host === 'challenges.cloudflare.com') return 'turnstile';
  return null;
}

/**
 * @param {import('./apply-capability.js').ApplyCapability} cap
 * @param {{ settleMs?: number, solveWaitMs?: number, selector?: string, sleep?: (ms: number) => Promise<void> }} [opts]
 * @returns {Promise<{ kind: 'recaptcha'|'hcaptcha'|'turnstile'|'unknown', via: 'frame'|'selector' } | null>}
 */
export async function detectCaptcha(cap, opts = {}) {
  const sleep = opts.sleep ?? ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
  const settleMs = opts.settleMs ?? 0;
  if (settleMs > 0) await sleep(settleMs);
  const first = await probe(cap, opts);
  if (!first.hit) return null;
  // A widget that is already solved, or that solves itself (managed or invisible) within a bounded wait, needs no human.
  const waitMs = opts.solveWaitMs ?? SOLVE_WAIT_MS;
  let waited = 0;
  let cur = first;
  while (!cur.solved && waited < waitMs) {
    await sleep(SOLVE_POLL_MS);
    waited += SOLVE_POLL_MS;
    cur = await probe(cap, opts);
    if (!cur.hit) return null;
  }
  return cur.solved ? null : cur.hit;
}

/** A solved widget reads "Success!" inside its frame. */
const SUCCESS_TEXT_RE = /^\W*(?:success|verified|you are verified)\W*$/i;
/** The response-token inputs every supported widget fills when solved. */
const TOKEN_SELECTOR = '[name="cf-turnstile-response"], [name="g-recaptcha-response"], [name="h-captcha-response"], textarea[id^="g-recaptcha-response"]';
/** The corner badge an invisible or score-based reCAPTCHA leaves; it never asks a person anything. */
const BADGE_SELECTOR = '.grecaptcha-badge';
/** Widgets that are interactive whenever present (a Turnstile widget, an hCaptcha box). */
// 2026-12-06 decision: a v3 or invisible reCAPTCHA is score-only and never parks; interactive challenges always park.
const ALWAYS_INTERACTIVE_SELECTOR = '.h-captcha, iframe[title*="hcaptcha" i], .cf-turnstile, .g-recaptcha:not([data-size="invisible"])';
const MIN_VISIBLE_PX = 30;

/** An anchor frame URL marked size=invisible. @param {unknown} url */
function urlSaysInvisible(url) {
  try {
    return new URL(String(url).startsWith('//') ? `https:${url}` : String(url)).searchParams.get('size') === 'invisible';
  } catch { return false; }
}
/**
 * Frame geometry is optional (pageState may not report it): only an explicit hidden flag or a trivial size counts.
 * @param {any} f
 */
function geometryHidden(f) {
  if (f?.visible === false) return true;
  const w = typeof f?.width === 'number' ? f.width : NaN;
  const h = typeof f?.height === 'number' ? f.height : NaN;
  return w < MIN_VISIBLE_PX || h < MIN_VISIBLE_PX;
}
/** @param {any} f */
function geometryVisible(f) {
  if (f?.visible === true || (typeof f?.width === 'number' && typeof f?.height === 'number' && !geometryHidden(f))) return true;
  // A reCAPTCHA challenge frame (bframe) with no geometry at all cannot be judged hidden: when unsure, it counts as visible.
  const noGeometry = typeof f?.visible !== 'boolean' && typeof f?.width !== 'number' && typeof f?.height !== 'number';
  return noGeometry && /\/bframe(?:[/?#]|$)/.test(String(f?.url ?? ''));
}
export const SOLVE_WAIT_MS = 15000;
const SOLVE_POLL_MS = 1000;

/**
 * One look at the page: the first captcha hit (frame, else selector) and whether the widget is solved: a
 * non-empty response token, or every captcha frame reading Success.
 * @param {import('./apply-capability.js').ApplyCapability} cap
 * @param {{ selector?: string }} opts
 * @returns {Promise<{ hit: { kind: 'recaptcha'|'hcaptcha'|'turnstile'|'unknown', via: 'frame'|'selector' } | null, solved: boolean }>}
 */
async function probe(cap, opts) {
  /** @type {any} */
  let hit = null;
  /** @type {Array<{ url: string, text: string }>} */
  const capFrames = [];
  let invisibleSeen = false;
  if (typeof cap.pageState === 'function') {
    const state = await cap.pageState();
    const frames = Array.isArray(state?.frames) ? state.frames : [];
    // An invisible reCAPTCHA anchor means its bframe (preloaded offscreen) is not a visible challenge either,
    // unless the frame reports a real on-screen size.
    const anchorInvisible = frames.some((f) => classifyCaptchaHost(f?.url) === 'recaptcha' && urlSaysInvisible(f?.url));
    for (const f of frames) {
      const kind = classifyCaptchaHost(f?.url);
      if (!kind) continue;
      if (kind === 'recaptcha' && (urlSaysInvisible(f?.url) || geometryHidden(f) || (anchorInvisible && !geometryVisible(f)))) {
        invisibleSeen = true;
        continue;
      }
      if (geometryHidden(f)) { invisibleSeen = true; continue; }
      capFrames.push(f);
      if (!hit) hit = { kind, via: 'frame' };
    }
  }
  if (!hit) {
    const sel = await cap.waitFor(opts.selector ?? CAPTCHA_SELECTOR, { optional: true, timeoutMs: 2000 });
    if (sel) {
      // Only a badge or an invisible frame explains the hit: re-probe for the widgets that are always interactive.
      const badge = invisibleSeen || await cap.waitFor(BADGE_SELECTOR, { optional: true, timeoutMs: 300 });
      if (!badge) hit = { kind: 'unknown', via: 'selector' };
      else if (await cap.waitFor(ALWAYS_INTERACTIVE_SELECTOR, { optional: true, timeoutMs: 2000 })) hit = { kind: 'unknown', via: 'selector' };
    }
  }
  if (!hit) return { hit: null, solved: false };
  /** @type {any[]} */
  let els = [];
  try {
    const found = await cap.waitFor(TOKEN_SELECTOR, { all: true, optional: true, state: 'attached', timeoutMs: 300 });
    els = Array.isArray(found) ? found : [];
  } catch { els = []; }
  const filled = (/** @type {any} */ e) => typeof e?.value === 'string' && e.value.trim() !== '';
  // No captcha frame (selector hit only): the widget kind is unknown, so any filled token counts.
  if (capFrames.length === 0) return { hit, solved: els.some(filled) };
  // Each widget kind is judged on its own: all of its tokens filled, or all of its frames reading Success.
  // The page is solved only when every detected kind is.
  const kinds = new Set(capFrames.map((f) => /** @type {string} */ (classifyCaptchaHost(f.url))));
  let solved = true;
  for (const kind of kinds) {
    const tokens = els.filter((e) => TOKEN_NAME_KIND[String(e?.name ?? '')] === kind);
    const tokenOk = tokens.length > 0 && tokens.every(filled);
    const frameOk = capFrames.filter((f) => classifyCaptchaHost(f.url) === kind).every((f) => SUCCESS_TEXT_RE.test(String(f?.text ?? '').trim()));
    if (!tokenOk && !frameOk) solved = false;
  }
  return { hit, solved };
}

/** Response-token input name to the widget kind it belongs to. */
const TOKEN_NAME_KIND = /** @type {Record<string, string>} */ ({
  'cf-turnstile-response': 'turnstile',
  'g-recaptcha-response': 'recaptcha',
  'h-captcha-response': 'hcaptcha',
});

/**
 * The needs_human outcome every adapter returns on a captcha hit (screenshot attached).
 * @param {import('./apply-capability.js').ApplyCapability} cap
 * @param {any} ctx
 * @param {string} [label]
 */
export async function captchaPark(cap, ctx, label = 'A CAPTCHA challenge is present; this is never solved automatically.') {
  const shot = await cap.screenshot();
  return { outcome: /** @type {const} */ ('needs_human'), pendingQuestion: { kind: 'captcha', label, page_url: ctx.applyUrl, screenshot: shot.relPath } };
}
