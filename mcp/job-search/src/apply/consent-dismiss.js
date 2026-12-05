// @ts-check
/**
 * Consent overlays never decide an apply outcome. One general mechanism, no per-site code and no host
 * allow-lists: a cookie or consent banner that covers a careers page is dismissed by its accept button
 * before the page is read, so the classifier sees the real controls.
 *
 * Split of work: CONSENT_FIND_FN runs inside each frame and returns RAW FACTS only (it decides nothing);
 * pickConsentClick() runs in Node and makes every decision, comparing only normalizeName() output
 * (src/apply/assisted/guard.js), the one normalizer. The default is no click.
 *
 * Decision F1: accept, not reject, because some sites load the application embed only after consent.
 * Blind spot: the text tier is the only tier, so a banner whose accept button carries a phrase outside
 * CONSENT_PHRASES (or a non-English label) is left alone.
 */
import crypto from 'node:crypto';
import { normalizeName } from './assisted/guard.js';
import { refuseControl, APPLY_LIKE_RE } from './company-site-page.js';

/** Stored already normalized (a test asserts normalizeName(p) === p); equality is strict ===. */
export const CONSENT_PHRASES = Object.freeze([
  'accept', 'accept all', 'accept all cookies', 'accept cookies', 'allow all', 'allow all cookies',
  'i accept', 'i agree', 'ok', 'got it', 'close', 'dismiss',
]);
const PHRASE_SET = new Set(CONSENT_PHRASES);

/** Substring matches on the normalized name (any of the four name sources). */
export const CONSENT_DENY_WORDS = Object.freeze(['manage', 'settings', 'preferences', 'customize', 'policy', 'options', 'choices', 'vendors']);

/** At most this many consent clicks per apply run (the per-capability counter). */
export const MAX_CONSENT_CLICKS = 3;

const STAMP_ATTR = 'data-jobsearch-consent';

/** @param {unknown} s @param {number} n */
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * In-page half: enumerate the visible, enabled candidate controls that sit inside an overlay and report raw
 * facts about each. Stamps every reported candidate with `data-jobsearch-consent="<nonce>:<idx>"` so the
 * click goes to that element and no other. Modes: `req.only` re-reports just the elements carrying that
 * stamp (the pre-click re-check, no re-stamping); `req.clear` removes every stamp. Walks open shadow roots.
 * Self-contained: Playwright serializes this function's own source.
 * @param {Element} _root unused (run through frame.$eval('html', ...))
 * @param {{ nonce?: string, isChild?: boolean, only?: string|null, clear?: boolean }} req
 */
export const CONSENT_FIND_FN = (_root, req) => {
  const ATTR = 'data-jobsearch-consent';
  const clipIn = (/** @type {unknown} */ s, /** @type {number} */ n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  /** @type {(node: any, out?: any[]) => any[]} */
  const deepAll = (node, out = []) => {
    const list = node && node.querySelectorAll ? Array.from(node.querySelectorAll('*')) : [];
    if (node && node.shadowRoot) deepAll(node.shadowRoot, out);
    for (const el of list) {
      out.push(el);
      if (/** @type {any} */ (el).shadowRoot) deepAll(/** @type {any} */ (el).shadowRoot, out);
    }
    return out;
  };
  const all = deepAll(document);
  if (req.clear) {
    for (const el of all) if (el.getAttribute && el.getAttribute(ATTR) !== null) el.removeAttribute(ATTR);
    return [];
  }
  const isVisible = (/** @type {any} */ el) => {
    const r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const isOverlay = (/** @type {any} */ el) => {
    const role = el.getAttribute('role');
    if (role === 'dialog' || role === 'alertdialog' || el.getAttribute('aria-modal') === 'true') return true;
    const pos = getComputedStyle(el).position;
    return pos === 'fixed' || pos === 'sticky';
  };
  const parentOf = (/** @type {any} */ el) => el.parentElement || (el.parentNode && el.parentNode.host) || null;
  const deepText = (/** @type {any} */ node) => {
    let out = '';
    /** @type {(x: any) => void} */
    const walk = (x) => {
      if (!x || out.length >= 4000) return;
      if (x.nodeType === 3) { out += ` ${x.textContent}`; return; }
      const tag = String(x.tagName || '').toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE') return;
      if (x.shadowRoot) walk(x.shadowRoot);
      for (const c of Array.from(x.childNodes || [])) walk(c);
    };
    walk(node);
    return clipIn(out, 2000);
  };
  const SKIP_INPUT = ['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'hidden'];
  const isField = (/** @type {any} */ el) => {
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'SELECT' || tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') return !SKIP_INPUT.includes(String(el.getAttribute('type') || el.type || 'text').toLowerCase());
    const ce = el.getAttribute('contenteditable');
    return ce !== null && ce !== undefined && String(ce).toLowerCase() !== 'false';
  };
  const textCache = new Map();
  const fieldCache = new Map();
  const nearestText = (/** @type {any} */ ov) => { if (!textCache.has(ov)) textCache.set(ov, deepText(ov)); return textCache.get(ov); };
  const hasFields = (/** @type {any} */ ov) => { if (!fieldCache.has(ov)) fieldCache.set(ov, [ov, ...deepAll(ov)].some(isField)); return fieldCache.get(ov); };

  const isCandidate = (/** @type {any} */ el) => {
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'BUTTON' || tag === 'A') return true;
    if (el.getAttribute('role') === 'button') return true;
    return tag === 'INPUT' && String(el.getAttribute('type') || '').toLowerCase() === 'button';
  };
  /** @type {any[]} */
  let pool;
  if (req.only) {
    pool = all.filter((el) => el.getAttribute && el.getAttribute(ATTR) === req.only);
  } else {
    for (const el of all) if (el.getAttribute && el.getAttribute(ATTR) !== null) el.removeAttribute(ATTR);
    pool = all.filter((el) => isCandidate(el) && isVisible(el) && !el.disabled);
  }
  const body = document.body || null;
  /** @type {any[]} */
  const facts = [];
  for (const el of pool) {
    if (facts.length >= 40) break;
    let nearest = null;
    let outer = null;
    if (req.isChild) {
      nearest = body;
      outer = body;
    } else {
      for (let n = el; n; n = parentOf(n)) {
        if (n.nodeType !== undefined && n.nodeType !== 1) break;
        if (isOverlay(n)) { if (!nearest) nearest = n; outer = n; }
      }
    }
    if (!nearest) continue;
    const idx = req.only ? Number(String(req.only).split(':').pop()) : facts.length;
    if (!req.only) el.setAttribute(ATTR, `${req.nonce}:${idx}`);
    const tag = String(el.tagName || '').toLowerCase();
    facts.push({
      idx,
      tag,
      role: el.getAttribute('role'),
      type: typeof el.type === 'string' ? el.type : null,
      hasForm: Boolean(el.form),
      text: clipIn(el.innerText || el.textContent, 200),
      ariaLabel: clipIn(el.getAttribute('aria-label'), 200),
      value: clipIn(el.value, 200),
      title: clipIn(el.getAttribute('title'), 200),
      href: tag === 'a' ? String(el.getAttribute('href') ?? '') : null,
      nearestText: nearestText(nearest),
      overlayFields: hasFields(outer),
    });
  }
  return facts;
};

/**
 * Why a candidate must not be clicked, or null when every rule passes. Total; the default is refuse.
 * @param {any} f one fact from CONSENT_FIND_FN
 * @returns {string|null}
 */
export function consentRefusal(f) {
  if (!f || typeof f !== 'object') return 'bad_fact';
  const sources = [f.text, f.ariaLabel, f.value, f.title].map((s) => normalizeName(typeof s === 'string' ? s : ''));
  const name = normalizeName(typeof f.text === 'string' ? f.text : '') || normalizeName(typeof f.ariaLabel === 'string' ? f.ariaLabel : '');
  if (!name || !PHRASE_SET.has(name)) return 'not_a_consent_phrase';
  for (const s of sources) {
    if (refuseControl(s)) return 'refused_control';
    if (APPLY_LIKE_RE.test(s)) return 'apply_like';
    if (CONSENT_DENY_WORDS.some((w) => s.includes(w))) return 'deny_word';
  }
  const tag = String(f.tag ?? '').toLowerCase();
  const type = String(f.type ?? '').toLowerCase();
  if (type === 'submit' || type === 'image') {
    if (tag === 'input') return 'submits_form';
  }
  if (f.hasForm === true && type !== 'button') return 'submits_form';
  if (tag === 'a') {
    const href = String(f.href ?? '').trim().toLowerCase();
    if (!(href === '' || href.startsWith('#') || href.startsWith('javascript:'))) return 'navigates_away';
  }
  if (typeof f.nearestText !== 'string') return 'no_overlay';
  if (!normalizeName(f.nearestText).includes('cookie')) return 'no_cookie_text';
  if (f.overlayFields !== false) return 'overlay_has_fields';
  return null;
}

/**
 * The one decision point: the first fact that passes every rule, or null (no click).
 * @param {any[]} facts
 * @returns {{ idx: number, name: string }|null}
 */
export function pickConsentClick(facts) {
  if (!Array.isArray(facts)) return null;
  for (const f of facts) {
    if (consentRefusal(f) !== null) continue;
    const name = normalizeName(f.text) || normalizeName(f.ariaLabel);
    return { idx: Number(f.idx), name };
  }
  return null;
}

/**
 * @template T
 * @param {Promise<T>} p
 * @param {number} ms
 * @returns {Promise<T>}
 */
function withTimeout(p, ms) {
  if (!(ms > 0)) { Promise.resolve(p).catch(() => {}); return Promise.reject(Object.assign(new Error('consent timeout'), { consentTimeout: true })); }
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error('consent timeout'), { consentTimeout: true })), ms);
    Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * Dismiss consent overlays on the page, main frame first and then child frames. Never throws.
 * @param {any} page
 * @param {{ budgetMs?: number, waitMs?: number, signal?: AbortSignal, settle?: (ms: number) => Promise<void>, counter?: { n: number } }} [o]
 *   waitMs: how long to poll for a first candidate when none is found (0: one 250 ms concurrent pass).
 *   counter: the per-capability click counter shared across calls (at most MAX_CONSENT_CLICKS).
 * @returns {Promise<{ found: boolean, clicked: string|null, ms: number, error: string|null }>}
 */
export async function dismissConsentOverlays(page, o = {}) {
  const t0 = Date.now();
  const deadline = t0 + (o.budgetMs ?? 4000);
  const remaining = () => deadline - Date.now();
  const counter = o.counter ?? { n: 0 };
  /** @type {string[]} */
  const names = [];
  let found = false;
  /** @type {string|null} */
  let error = null;
  try {
    let waitMs = Math.max(0, o.waitMs ?? 0);
    while (counter.n < MAX_CONSENT_CLICKS) {
      if (o.signal && o.signal.aborted) { error = 'aborted'; break; }
      if (remaining() <= 0) break;
      const frames = typeof page.frames === 'function' ? page.frames() : [page];
      const main = typeof page.mainFrame === 'function' ? page.mainFrame() : frames[0];
      const ordered = [main, ...frames.filter((/** @type {any} */ f) => f !== main)].filter(Boolean);
      const nonce = crypto.randomBytes(8).toString('hex');
      const pollUntil = Date.now() + waitMs;
      /** @type {{ frame: any, isChild: boolean, pick: { idx: number, name: string } }|null} */
      let hit = null;
      /** @type {any[]} */
      let stamped = [];
      for (;;) {
        const perFrame = waitMs > 0 ? Math.min(1500, remaining()) : Math.min(250, remaining());
        const round = await Promise.all(ordered.map(async (/** @type {any} */ frame, /** @type {number} */ i) => {
          try {
            const facts = await withTimeout(frame.$eval('html', CONSENT_FIND_FN, { nonce, isChild: i > 0 }), perFrame);
            return { frame, isChild: i > 0, facts: Array.isArray(facts) ? facts : [], err: null };
          } catch (err) {
            return { frame, isChild: i > 0, facts: [], err };
          }
        }));
        stamped = round.filter((r) => r.facts.length > 0).map((r) => r.frame);
        for (const r of round) {
          const pick = pickConsentClick(r.facts);
          if (pick) { hit = { frame: r.frame, isChild: r.isChild, pick }; break; }
        }
        if (hit) break;
        const hard = round.filter((r) => r.err && !(/** @type {any} */ (r.err)).consentTimeout);
        if (hard.length === round.length && round.length > 0) { error = clip(/** @type {any} */ (hard[0].err)?.message ?? hard[0].err, 80); break; }
        if (Date.now() >= pollUntil || remaining() <= 0 || (o.signal && o.signal.aborted)) break;
        await sleep(Math.min(150, remaining()));
      }
      waitMs = 0;
      if (!hit) break;
      found = true;
      const stamp = `${nonce}:${hit.pick.idx}`;
      const sel = `[${STAMP_ATTR}="${stamp}"]`;
      let clicked = false;
      try {
        const re = await withTimeout(hit.frame.$eval('html', CONSENT_FIND_FN, { only: stamp, isChild: hit.isChild }), Math.min(1000, remaining()));
        const again = pickConsentClick(Array.isArray(re) ? re : []);
        if (!Array.isArray(re) || re.length !== 1 || !again || again.name !== hit.pick.name) { error = 'recheck_failed'; }
        else {
          if (o.signal && o.signal.aborted) { error = 'aborted'; }
          else {
            await hit.frame.click(sel, { timeout: Math.max(1, remaining()) });
            clicked = true;
            counter.n += 1;
            names.push(hit.pick.name);
            if (typeof hit.frame.waitForSelector === 'function' && remaining() > 0) {
              try { await hit.frame.waitForSelector(sel, { state: 'hidden', timeout: Math.min(500, remaining()) }); } catch { /* still visible or gone: read as it stands */ }
            }
          }
        }
      } catch (err) {
        error = clip(/** @type {any} */ (err)?.message ?? err, 80);
      } finally {
        await Promise.all(stamped.map((/** @type {any} */ f) => withTimeout(f.$eval('html', CONSENT_FIND_FN, { clear: true }), 150).catch(() => {})));
      }
      if (!clicked) break;
      if (typeof o.settle === 'function' && remaining() > 0) {
        try { await withTimeout(o.settle(Math.min(1500, remaining())), remaining()); } catch { /* a page that never settles is read as it stands */ }
      }
    }
  } catch (err) {
    error = clip(/** @type {any} */ (err)?.message ?? err, 80);
  }
  return { found, clicked: names.length ? clip(names.join(', '), 80) : null, ms: Date.now() - t0, error };
}

/**
 * Caller wrapper: run cap.dismissConsent, never throw, always log consent_dismiss. A capability without
 * dismissConsent is logged and skipped.
 * @param {any} cap
 * @param {{ at: string, log?: (f: any) => void, waitMs?: number }} o
 */
export async function runConsentDismiss(cap, o) {
  /** @type {{ found: boolean, clicked: string|null, ms: number, error: string|null }} */
  let r;
  try {
    if (!cap || typeof cap.dismissConsent !== 'function') r = { found: false, clicked: null, ms: 0, error: 'dismissConsent missing' };
    else r = await cap.dismissConsent({ waitMs: o.waitMs ?? 0 });
  } catch (err) {
    r = { found: false, clicked: null, ms: 0, error: clip(/** @type {any} */ (err)?.message ?? err, 80) };
  }
  try {
    if (typeof o.log === 'function') o.log({ evt: 'consent_dismiss', at: o.at, found: Boolean(r.found), clicked: r.clicked == null ? null : clip(r.clicked, 80), ms: r.ms, error: r.error == null ? null : clip(r.error, 80) });
  } catch { /* logging never changes the outcome */ }
  return r;
}
