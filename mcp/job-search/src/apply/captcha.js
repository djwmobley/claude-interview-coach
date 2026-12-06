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
 * @param {{ settleMs?: number, selector?: string, sleep?: (ms: number) => Promise<void> }} [opts]
 * @returns {Promise<{ kind: 'recaptcha'|'hcaptcha'|'turnstile'|'unknown', via: 'frame'|'selector' } | null>}
 */
export async function detectCaptcha(cap, opts = {}) {
  const settleMs = opts.settleMs ?? 0;
  if (settleMs > 0) {
    const sleep = opts.sleep ?? ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
    await sleep(settleMs);
  }
  if (typeof cap.pageState === 'function') {
    const state = await cap.pageState();
    const frames = Array.isArray(state?.frames) ? state.frames : [];
    for (const f of frames) {
      const kind = classifyCaptchaHost(f?.url);
      if (kind) return { kind, via: 'frame' };
    }
  }
  const hit = await cap.waitFor(opts.selector ?? CAPTCHA_SELECTOR, { optional: true, timeoutMs: 2000 });
  if (hit) return { kind: 'unknown', via: 'selector' };
  return null;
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
