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
  if (typeof cap.pageState === 'function') {
    const state = await cap.pageState();
    const frames = Array.isArray(state?.frames) ? state.frames : [];
    for (const f of frames) {
      const kind = classifyCaptchaHost(f?.url);
      if (kind) {
        capFrames.push(f);
        if (!hit) hit = { kind, via: 'frame' };
      }
    }
  }
  if (!hit) {
    const sel = await cap.waitFor(opts.selector ?? CAPTCHA_SELECTOR, { optional: true, timeoutMs: 2000 });
    if (sel) hit = { kind: 'unknown', via: 'selector' };
  }
  if (!hit) return { hit: null, solved: false };
  let token = false;
  try {
    const els = await cap.waitFor(TOKEN_SELECTOR, { all: true, optional: true, state: 'attached', timeoutMs: 300 });
    token = Array.isArray(els) && els.some((e) => typeof e?.value === 'string' && e.value.trim() !== '');
  } catch { token = false; }
  const framesOk = capFrames.length > 0 && capFrames.every((f) => SUCCESS_TEXT_RE.test(String(f?.text ?? '').trim()));
  return { hit, solved: token || framesOk };
}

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
