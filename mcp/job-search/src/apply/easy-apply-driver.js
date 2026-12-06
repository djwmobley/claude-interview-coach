// @ts-check
/**
 * Assisted apply driver (ATS-agnostic; LinkedIn Easy Apply is the only profile today): the ONLY module that
 * clicks, types, selects, uploads, or navigates on the page for this flow (test/easy-apply-lint.test.js
 * enforces that structurally, which is also why the implementation stays at this path;
 * src/apply/assisted/driver.js re-exports it under the assisted name).
 *
 * The ATS profile (src/apply/assisted/profiles/) supplies the page rules as plain data: every page call
 * carries them as req.rules, and the one page function evaluates the injected guard functions
 * (src/apply/assisted/guard.js) against them, so a single page function serves every profile (spec v1
 * clause 1). createEasyApplyDriver is the LinkedIn-bound entry point existing callers use.
 *
 * It speaks raw CDP to exactly one tab (src/browser/cdp-target.js): no Playwright, no CDP domain enables,
 * no page listeners, no request interception (spec G4: nothing may survive a detach that could block
 * Damian's own Submit click). Every page operation is ONE Runtime.callFunctionOn of PAGE_FUNCTION, a
 * self-contained function built from src/apply/easy-apply-guard.js's source text plus pageMain below, so
 * for advance() the ref is resolved, its node identity re-verified, the G1/G2/G3 rules evaluated, and the
 * click performed inside the same call (spec G1). No key events are ever dispatched: text goes in through
 * the native value setter one character at a time (60-160 ms apart) and CR/LF are stripped (spec G4).
 * Server-side pacing (1.5-4 s before every action) lives here too (spec G10).
 *
 * Refs are `e<index>-<fingerprint>`: the element's index in the Easy Apply dialog's
 * `button, input, select, textarea` list plus a hash of (tag, type, id, name, label/name text). A ref whose
 * fingerprint no longer matches is refused as stale, never re-resolved by position alone.
 */
import { PAGE_GUARD_FUNCTIONS, normalizeName } from './assisted/guard.js';
import { actionDelayMs, charDelayMs } from './easy-apply-policy.js';
import { sanitizeValue } from './assisted/answers.js';
import { LINKEDIN_PROFILE } from './assisted/profiles/linkedin.js';

/**
 * In-page main. Runs inside the tab; `G` carries the injected guard functions and req.rules the profile's
 * rules (plain data). Must stay self-contained (no references to anything outside its own body except
 * `G`, `req`, and DOM globals). Unusable rules find no form scope and refuse every guard verdict.
 * @param {{ op: string, ref?: string, value?: unknown, optionText?: string, checked?: boolean, nonce?: string, rules?: any }} req
 * @param {any} G
 * @returns {any}
 */
function pageMain(req, G) {
  const ELEMENT_SELECTOR = 'button, input, select, textarea';
  const R = req.rules && typeof req.rules === 'object' ? req.rules : null;
  const toRe = (/** @type {any} */ spec) => {
    if (!spec || typeof spec !== 'object' || typeof spec.source !== 'string' || !spec.source) return null;
    try {
      return new RegExp(spec.source, typeof spec.flags === 'string' ? spec.flags : '');
    } catch {
      return null;
    }
  };
  // Native accessors, read through the prototypes so a page-defined instance property cannot answer for
  // them (amended A4: the label that is checked is the label that is clicked).
  const innerTextOf = (/** @type {Element} */ el) => {
    const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
    return d && d.get ? String(d.get.call(el) ?? '') : String(/** @type {any} */ (el).innerText ?? '');
  };
  const textContentOf = (/** @type {Element} */ el) => {
    const d = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
    return d && d.get ? String(d.get.call(el) ?? '') : String(el.textContent ?? '');
  };
  const dataAttrsOf = (/** @type {Element} */ el) => Array.from(el.attributes).filter((a) => /^data-/i.test(a.name)).map((a) => [a.name, a.value]);
  const clip = (/** @type {unknown} */ s, /** @type {number} */ n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const isVisible = (/** @type {Element} */ el) => {
    if (!(el instanceof HTMLElement)) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  };
  function fieldVisible(/** @type {Element} */ el) {
    if (isVisible(el)) return true;
    const anyEl = /** @type {any} */ (el);
    const label = anyEl.id ? document.querySelector(`label[for="${CSS.escape(anyEl.id)}"]`) : el.closest('label');
    if (label && isVisible(label)) return true;
    return Boolean(el.parentElement && isVisible(el.parentElement));
  }
  function findDialog() {
    const sc = R && R.scope && typeof R.scope === 'object' ? R.scope : null;
    if (!sc || typeof sc.containerSelector !== 'string' || !sc.containerSelector) return null;
    const all = Array.from(document.querySelectorAll(sc.containerSelector)).filter(isVisible);
    // anyContainer (Workday): the selector itself identifies the scope; anything but exactly one visible
    // match is no scope at all (no fields, no clicks).
    if (sc.anyContainer === true) return all.length === 1 ? all[0] : null;
    // bodyFallback (company_site): one visible match is the scope, anything else is the page body.
    const fb = G.pickBodyFallbackScope(sc, all.length);
    if (fb === 'single') return all[0];
    if (fb === 'body') return document.body;
    const classRe = toRe(sc.classPattern);
    const headerRe = toRe(sc.headerPattern);
    if (!classRe || !headerRe) return null;
    const easy = all.filter((d) => classRe.test(d.className) || headerRe.test(headerOf(d)));
    return easy.length === 1 ? easy[0] : (easy.length === 0 ? null : easy[0]);
  }
  /** The profile's footer (Workday's Next/Back bar lives outside the flow container), or null. */
  function findFooter(/** @type {Element|null} */ dialog) {
    const sc = R && R.scope && typeof R.scope === 'object' ? R.scope : null;
    if (!dialog || !sc || typeof sc.footerSelector !== 'string' || !sc.footerSelector) return null;
    const all = Array.from(document.querySelectorAll(sc.footerSelector)).filter((f) => isVisible(f) && !dialog.contains(f));
    return all.length === 1 ? all[0] : null;
  }
  function inScope(/** @type {Element} */ el, /** @type {Element|null} */ dialog) {
    if (!dialog) return false;
    if (dialog.contains(el)) return true;
    const footer = findFooter(dialog);
    return Boolean(footer && footer.contains(el));
  }
  function isListbox(/** @type {Element} */ el) {
    const L = R && R.listbox && typeof R.listbox === 'object' ? R.listbox : null;
    return Boolean(L && typeof L.triggerSelector === 'string' && L.triggerSelector && el.matches(L.triggerSelector));
  }
  /** A7: password-like inputs are never listed, read, or written. */
  function isPasswordLike(/** @type {Element} */ el) {
    if (!(el instanceof HTMLInputElement)) return false;
    if ((el.type || '').toLowerCase() === 'password') return true;
    const names = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('autocomplete'), el.getAttribute('data-automation-id')].map((x) => String(x || '')).join(' ');
    return /pass(?:word|code|phrase)|\bpwd\b/i.test(names);
  }
  function stepBar(/** @type {string[]} */ headerTexts) {
    const P = R && R.progress && typeof R.progress === 'object' ? R.progress : null;
    const out = { labels: /** @type {string[]} */ ([]), active: /** @type {number|null} */ (null), headerTexts };
    if (!P || typeof P.containerSelector !== 'string' || typeof P.stepSelector !== 'string' || typeof P.activeSelector !== 'string') return out;
    const bars = Array.from(document.querySelectorAll(P.containerSelector)).filter(isVisible);
    if (bars.length !== 1) return out;
    const steps = Array.from(bars[0].querySelectorAll(P.stepSelector)).filter(isVisible);
    // Live Workday (2026-10-05 read-only probe): each step holds a screen-reader label ("current step 1
    // of 6") and the visible step name in separate <label>s; the step name is what the header matches.
    const stepName = (/** @type {Element} */ s) => {
      const names = Array.from(s.querySelectorAll('label')).map((l) => clip(l.textContent, 200)).filter((t) => t && !/^(?:(?:current|completed)\s+)?step\s+\d+\s+of\s+\d+$/i.test(t));
      return names.length > 0 ? names.join(' ') : clip(s.textContent, 200);
    };
    out.labels = steps.map(stepName);
    const act = steps.map((s, i) => (s.matches(P.activeSelector) ? i : -1)).filter((i) => i >= 0);
    out.active = act.length === 1 ? act[0] : null;
    return out;
  }
  function popupItems() {
    const L = R && R.listbox && typeof R.listbox === 'object' ? R.listbox : null;
    if (!L || typeof L.popupSelector !== 'string' || typeof L.optionSelector !== 'string') return { ok: false, reason: 'no_listbox_rules', items: [] };
    const pops = Array.from(document.querySelectorAll(L.popupSelector)).filter(isVisible);
    if (pops.length !== 1) return { ok: false, reason: pops.length === 0 ? 'no_popup' : 'multiple_popups', items: [] };
    return { ok: true, reason: null, items: Array.from(pops[0].querySelectorAll(L.optionSelector)).filter(isVisible) };
  }
  // Popup association spec v2 (P1-P5). Used only when the profile sets listbox.strictAssociation (Workday);
  // every other profile keeps popupItems above, unchanged. Each function below classifies totally: any
  // conflict or unknown returns a park reason, never a guess.
  const POPUP_STATE = '__assistedPopupState';
  const lbRules = () => /** @type {any} */ (R && R.listbox && typeof R.listbox === 'object' ? R.listbox : null);
  function strictPopups() {
    const L = lbRules();
    return Boolean(L && L.strictAssociation === true && typeof L.popupSelector === 'string' && typeof L.optionSelector === 'string' && typeof L.triggerSelector === 'string');
  }
  const idList = (/** @type {Element} */ el, /** @type {string} */ attr) => String(el.getAttribute(attr) || '').split(/\s+/).filter(Boolean);
  const visiblePopups = () => Array.from(document.querySelectorAll(lbRules().popupSelector)).filter(isVisible);
  const outermost = (/** @type {Element[]} */ nodes) => nodes.filter((n) => !nodes.some((m) => m !== n && m.contains(n)));
  /** Every aria-labelledby id resolves to the trigger or the trigger's own label element. */
  function labelledTo(/** @type {Element} */ el, /** @type {Element} */ trigger) {
    const ids = idList(el, 'aria-labelledby');
    return ids.length > 0 && ids.every((id) => {
      const t = document.getElementById(id);
      return Boolean(t && (t === trigger || (trigger.id && t.tagName === 'LABEL' && t.getAttribute('for') === trigger.id)));
    });
  }
  /**
   * P1(a) back-reference: aria-labelledby absent or pointing at the trigger; aria-activedescendant absent,
   * the trigger, or an element inside the popup (live Workday points it at its own Select One option).
   */
  function backRefOk(/** @type {Element} */ popup, /** @type {Element} */ trigger) {
    if (idList(popup, 'aria-labelledby').length > 0 && !labelledTo(popup, trigger)) return false;
    return idList(popup, 'aria-activedescendant').every((id) => {
      const t = document.getElementById(id);
      return Boolean(t && (t === trigger || popup.contains(t)));
    });
  }
  /** P1(b) geometric anchor: same offset parent and within anchorPx of the trigger. */
  function anchored(/** @type {Element} */ trigger, /** @type {Element} */ pop) {
    const px = Number(lbRules().anchorPx) > 0 ? Number(lbRules().anchorPx) : 24;
    if (!(trigger instanceof HTMLElement) || !(pop instanceof HTMLElement) || !trigger.offsetParent || trigger.offsetParent !== pop.offsetParent) return false;
    const a = trigger.getBoundingClientRect();
    const b = pop.getBoundingClientRect();
    const dy = b.top >= a.bottom ? b.top - a.bottom : a.top >= b.bottom ? a.top - b.bottom : 0;
    return dy <= px && Math.abs(b.left - a.left) <= px;
  }
  function popupState() {
    const st = /** @type {any} */ (window)[POPUP_STATE];
    return st && typeof st === 'object' && st.nonce === req.nonce ? st : null;
  }
  /**
   * P1: the popup tied to `trigger`, and the listbox its options are read from.
   * @param {Element} trigger
   * @returns {{ ok: true, root: Element, list: Element } | { ok: false, reason: string }}
   */
  function associate(trigger) {
    const L = lbRules();
    const st = popupState();
    if (!st || st.trigger !== trigger) return { ok: false, reason: 'popup_unlinked' };
    if (Array.from(document.querySelectorAll(L.triggerSelector)).some((t) => t !== trigger && t.getAttribute('aria-expanded') === 'true')) return { ok: false, reason: 'popup_unlinked' };
    const fresh = outermost(visiblePopups().filter((p) => !st.baseline.has(p)));
    const linkIds = Array.from(new Set([...idList(trigger, 'aria-controls'), ...idList(trigger, 'aria-owns')]));
    /** @type {Element} */
    let root;
    if (linkIds.length > 0) {
      // (a) linked
      if (trigger.getAttribute('aria-expanded') !== 'true') return { ok: false, reason: 'popup_unlinked' };
      const els = linkIds.map((id) => document.getElementById(id));
      if (els.some((e) => !e)) return { ok: false, reason: 'no_popup' };
      const uniq = Array.from(new Set(els));
      if (uniq.length !== 1) return { ok: false, reason: 'multiple_popups' };
      root = /** @type {Element} */ (uniq[0]);
      if (!isVisible(root)) return { ok: false, reason: 'no_popup' };
      if (!backRefOk(root, trigger)) return { ok: false, reason: 'popup_unlinked' };
      if (fresh.some((p) => p !== root && !root.contains(p) && !p.contains(root))) return { ok: false, reason: 'multiple_popups' };
    } else {
      // (b) diff fallback against the baseline tagged at open time
      if (fresh.length === 0) return { ok: false, reason: 'no_popup' };
      if (fresh.length > 1) return { ok: false, reason: 'multiple_popups' };
      root = fresh[0];
      const hasLabel = idList(root, 'aria-labelledby').length > 0;
      if (hasLabel && !labelledTo(root, trigger)) return { ok: false, reason: 'popup_unlinked' };
      if (!hasLabel && !anchored(trigger, root)) return { ok: false, reason: 'popup_unlinked' };
    }
    // (c) nesting: one listbox, or a strict chain whose innermost is owned by or labelled for the trigger
    const lists = [...(root.matches(L.popupSelector) ? [root] : []), ...Array.from(root.querySelectorAll(L.popupSelector)).filter(isVisible)];
    if (lists.length === 0) return { ok: false, reason: 'no_popup' };
    if (lists.length === 1) return { ok: true, root, list: lists[0] };
    for (let i = 0; i + 1 < lists.length; i++) if (!lists[i].contains(lists[i + 1])) return { ok: false, reason: 'nesting_ambiguous' };
    const inner = lists[lists.length - 1];
    if (!(inner.id && idList(trigger, 'aria-owns').includes(inner.id)) && !labelledTo(inner, trigger)) return { ok: false, reason: 'nesting_ambiguous' };
    return { ok: true, root, list: inner };
  }
  /** A row's own text, without any nested option or group rows. */
  function rowText(/** @type {Element} */ o) {
    const sel = `${lbRules().optionSelector}, [role="group"]`;
    if (!o.querySelector(sel)) return clip(innerTextOf(o), 300);
    const c = /** @type {Element} */ (o.cloneNode(true));
    for (const x of Array.from(c.querySelectorAll(sel))) x.remove();
    return clip(textContentOf(c), 300);
  }
  /** P2: every row is disabled, category, leaf, or unknown (conflicting signals). */
  function rowInfo(/** @type {Element} */ o) {
    const L = lbRules();
    const hp = o.getAttribute('aria-haspopup');
    const neg = hp !== null && hp.trim().toLowerCase() === 'false';
    const chev = typeof L.categorySignalSelector === 'string' && L.categorySignalSelector ? Boolean(o.querySelector(L.categorySignalSelector)) : false;
    const exp = o.hasAttribute('aria-expanded');
    const kind = o.getAttribute('aria-disabled') === 'true' ? 'disabled'
      : neg && (exp || chev) ? 'unknown'
        : (hp !== null && !neg) || exp || chev ? 'category' : 'leaf';
    return { el: o, key: o.id || o.getAttribute('data-value') || o.getAttribute('aria-posinset') || '', text: rowText(o), kind, expanded: o.getAttribute('aria-expanded') === 'true' };
  }
  /** The group a category expands into, or null. */
  function groupOf(/** @type {Element} */ cat) {
    const ids = [...idList(cat, 'aria-controls'), ...idList(cat, 'aria-owns')];
    const byId = ids.map((id) => document.getElementById(id)).filter(Boolean);
    if (byId.length === 1) return byId[0];
    if (byId.length > 1) return null;
    const inner = cat.querySelectorAll('[role="group"]');
    if (inner.length === 1) return inner[0];
    const sib = cat.nextElementSibling;
    return sib && sib.getAttribute('role') === 'group' ? sib : null;
  }
  /** The scrolling element of a popup: the list, else its root, else the list. */
  function scrollerOf(/** @type {Element} */ list, /** @type {Element} */ root) {
    return [list, root].find((e) => e.scrollHeight > e.clientHeight + 1) || list;
  }
  /** Resolve req.ref as a listbox trigger, associate its popup, classify its rows. */
  function strictContext() {
    const r = resolveRef(dialog, req.ref);
    if (!r.el) return { ok: false, reason: r.reason };
    if (!isListbox(r.el)) return { ok: false, reason: 'not_listbox' };
    const a = associate(r.el);
    if (!a.ok) return { ok: false, reason: a.reason };
    const rows = Array.from(a.list.querySelectorAll(lbRules().optionSelector)).filter(isVisible).map(rowInfo);
    if (rows.some((x) => x.kind === 'unknown')) return { ok: false, reason: 'category_unclassified' };
    return { ok: true, trigger: r.el, root: a.root, list: a.list, rows };
  }
  function headerOf(/** @type {Element} */ d) {
    const id = d.getAttribute('aria-labelledby');
    const byId = id ? document.getElementById(id) : null;
    if (byId) return clip(byId.textContent, 200);
    const h = d.querySelector('h1, h2, h3');
    return h ? clip(h.textContent, 200) : '';
  }
  function hash(/** @type {string} */ s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  function labelledBy(/** @type {Element} */ el) {
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    return ids.map((id) => { const t = document.getElementById(id); return t ? t.textContent || '' : ''; }).join(' ');
  }
  function fieldLabel(/** @type {Element} */ el) {
    const anyEl = /** @type {any} */ (el);
    if (el instanceof HTMLInputElement && (el.type === 'radio')) {
      const fs = el.closest('fieldset');
      const legend = fs ? fs.querySelector('legend') : null;
      if (legend) return clip(legend.textContent, 500);
    }
    if (anyEl.id) {
      const l = document.querySelector(`label[for="${CSS.escape(anyEl.id)}"]`);
      if (l) return clip(l.textContent, 500);
    }
    const wrap = el.closest('label');
    if (wrap) return clip(wrap.textContent, 500);
    const lb = labelledBy(el);
    if (lb.trim()) return clip(lb, 500);
    const aria = clip(el.getAttribute('aria-label') || '', 500);
    // Live Workday listbox buttons carry "<question> <current value> Required" as their aria-label; the
    // question is what is left once the button's own text and the trailing Required are removed.
    if (aria && isListbox(el)) {
      const shown = clip(innerTextOf(el), 300);
      let q = aria.replace(/\s+required\s*$/i, '');
      if (shown && q.endsWith(shown)) q = q.slice(0, q.length - shown.length);
      return clip(q, 500);
    }
    return aria;
  }
  function optionLabel(/** @type {HTMLInputElement} */ radio) {
    if (radio.id) {
      const l = document.querySelector(`label[for="${CSS.escape(radio.id)}"]`);
      if (l) return clip(l.textContent, 300);
    }
    const wrap = radio.closest('label');
    return wrap ? clip(wrap.textContent, 300) : clip(radio.value, 300);
  }
  function buttonDesc(/** @type {Element} */ el, /** @type {Element|null} */ dialog) {
    // A3: data-* on the button, every descendant, and every ancestor up to (not including) the dialog.
    /** @type {Array<string[]>} */
    const dataAttrs = [...dataAttrsOf(el)];
    for (const d of Array.from(el.querySelectorAll('*'))) dataAttrs.push(...dataAttrsOf(d));
    const footer = dialog ? findFooter(dialog) : null;
    for (let a = el.parentElement; a && a !== dialog && a !== footer; a = a.parentElement) dataAttrs.push(...dataAttrsOf(a));
    return {
      tag: el.tagName.toLowerCase(),
      inDialog: inScope(el, dialog),
      id: el.getAttribute('id') || '',
      disabled: Boolean(/** @type {any} */ (el).disabled) || el.getAttribute('aria-disabled') === 'true',
      ariaLabel: el.getAttribute('aria-label') || '',
      labelledByText: labelledBy(el),
      visibleText: innerTextOf(el),
      textContent: textContentOf(el),
      title: el.getAttribute('title') || '',
      value: el.getAttribute('value') || '',
      dataAttrs,
    };
  }
  function buttonName(/** @type {Element} */ el) {
    const d = buttonDesc(el, null);
    return G.normalizeName(d.labelledByText || d.ariaLabel || d.visibleText || d.textContent);
  }
  function fingerprint(/** @type {Element} */ el) {
    const anyEl = /** @type {any} */ (el);
    // A listbox prompt's button text IS its value, so its fingerprint uses the field label instead.
    const text = el.tagName === 'BUTTON' && !isListbox(el) ? buttonName(el) : fieldLabel(el);
    return hash([el.tagName, anyEl.type || '', anyEl.id || '', anyEl.name || '', text].join('|'));
  }
  function elements(/** @type {Element|null} */ dialog) {
    if (!dialog) return [];
    const footer = findFooter(dialog);
    return [...Array.from(dialog.querySelectorAll(ELEMENT_SELECTOR)), ...(footer ? Array.from(footer.querySelectorAll(ELEMENT_SELECTOR)) : [])];
  }
  function resolveRef(/** @type {Element|null} */ dialog, /** @type {unknown} */ ref) {
    const m = /^e(\d+)-([0-9a-z]+)$/.exec(String(ref || ''));
    if (!m) return { el: null, reason: 'bad_ref' };
    const el = elements(dialog)[Number(m[1])];
    if (!el) return { el: null, reason: 'stale_ref' };
    if (fingerprint(el) !== m[2]) return { el: null, reason: 'stale_ref' };
    return { el, reason: null };
  }
  // Value-setting ops only (fill_text, select, radio, checkbox): when the element at the ref's index lacks
  // the ref's fingerprint, fall back to the unique (else unique visible) element with that fingerprint.
  // advance, every click op, and every navigation op keep the strict resolveRef above.
  function resolveFieldRef(/** @type {Element|null} */ dialog, /** @type {unknown} */ ref, /** @type {(el: Element) => boolean} */ visible) {
    const strict = resolveRef(dialog, ref);
    if (strict.el || strict.reason !== 'stale_ref') return strict;
    const m = /^e(\d+)-([0-9a-z]+)$/.exec(String(ref || ''));
    if (!m) return { el: null, reason: 'bad_ref' };
    const els = elements(dialog);
    const at = G.pickFingerprintMatch(els.map((x) => ({ fp: fingerprint(x), visible: visible(x) })), m[2]);
    return at >= 0 ? { el: els[at], reason: null } : { el: null, reason: 'stale_ref' };
  }
  function refOf(/** @type {Element} */ el, /** @type {number} */ i) {
    return `e${i}-${fingerprint(el)}`;
  }
  function progressValues(/** @type {Element|null} */ dialog, /** @type {string[]} */ headerTexts) {
    if (!dialog) return [];
    if (R && R.progress && typeof R.progress === 'object' && R.progress.mode === 'stepBar') return G.stepBarProgress(stepBar(headerTexts));
    // stepText (company_site): only a textual "step N of M" counts; a bare progress bar never does.
    if (R && R.progress && typeof R.progress === 'object' && R.progress.mode === 'stepText') {
      const texts = [clip(document.body ? document.body.innerText : '', 20000)];
      // PR-S: a profile that opts in also reads an aria-current="step" bar; a bar value >= 100 vetoes.
      if (R.progress.ariaStepBar === true) return G.companyStepProgress({ texts, bar: G.gatherAriaStepBar(document, isVisible) });
      return G.stepTextProgress(texts);
    }
    /** @type {number[]} */
    const out = [];
    for (const p of Array.from(dialog.querySelectorAll('progress'))) {
      const pe = /** @type {HTMLProgressElement} */ (p);
      out.push(pe.max > 0 ? Math.round((pe.value / pe.max) * 100) : Number.NaN);
    }
    for (const p of Array.from(dialog.querySelectorAll('[role="progressbar"]'))) {
      const now = Number(p.getAttribute('aria-valuenow'));
      const max = Number(p.getAttribute('aria-valuemax') || '100');
      out.push(max > 0 ? Math.round((now / max) * 100) : Number.NaN);
    }
    return out;
  }
  /** Workday multiselect prompt container of a field, or null (its value is the selected-item chips). */
  function multiselectOf(/** @type {Element} */ el) {
    const M = R && R.multiselect && typeof R.multiselect === 'object' ? R.multiselect : null;
    return M && typeof M.containerSelector === 'string' && M.containerSelector ? el.closest(M.containerSelector) : null;
  }
  function fieldKind(/** @type {Element} */ el) {
    if (isListbox(el)) return 'listbox';
    if (isPasswordLike(el)) return 'password';
    if (multiselectOf(el)) return 'multiselect';
    if (el instanceof HTMLSelectElement) return 'select';
    if (el instanceof HTMLTextAreaElement) return 'textarea';
    if (el instanceof HTMLInputElement) {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'radio') return 'radio';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'file') return 'file';
      if (['text', 'email', 'tel', 'number', 'url', 'search'].includes(t)) return 'text';
      return 'unsupported';
    }
    return 'unsupported';
  }
  function isRequired(/** @type {Element} */ el) {
    const anyEl = /** @type {any} */ (el);
    if (anyEl.required || el.getAttribute('aria-required') === 'true') return true;
    if (isListbox(el) && /\brequired\s*$/i.test(el.getAttribute('aria-label') || '')) return true;
    if (el instanceof HTMLInputElement && el.type === 'radio') {
      const fs = el.closest('fieldset');
      if (fs && (fs.getAttribute('aria-required') === 'true' || fs.querySelector('input[required]'))) return true;
    }
    const lbl = fieldLabel(el);
    return G.hasLeadingRequiredStar(lbl) || /\*\s*$|\brequired\b/i.test(lbl);
  }
  function chooseOptions(/** @type {HTMLSelectElement} */ s) {
    return Array.from(s.options).filter((o) => o.value !== '' && !/^select an option$/i.test(o.text.trim())).map((o) => o.text.trim());
  }
  function radioGroup(/** @type {HTMLInputElement} */ r, /** @type {Element} */ dialog) {
    const fs = r.closest('fieldset');
    const scope = fs || dialog;
    return Array.from(scope.querySelectorAll('input[type="radio"]')).filter((x) => /** @type {HTMLInputElement} */ (x).name === r.name);
  }
  function currentValue(/** @type {Element} */ el, /** @type {Element} */ dialog) {
    if (isPasswordLike(el)) return '';
    const ms = multiselectOf(el);
    if (ms) {
      const sel = R.multiselect.selectedSelector;
      return typeof sel === 'string' && sel ? Array.from(ms.querySelectorAll(sel)).filter(isVisible).map((x) => clip(x.textContent, 200)).filter(Boolean).join('; ') : '';
    }
    if (isListbox(el)) {
      const t = clip(innerTextOf(el), 300);
      const ph = toRe(R && R.listbox ? R.listbox.placeholder : null);
      return ph && ph.test(t) ? '' : t;
    }
    if (el instanceof HTMLSelectElement) {
      const o = el.selectedOptions[0];
      return o && o.value !== '' && !/^select an option$/i.test(o.text.trim()) ? o.text.trim() : '';
    }
    if (el instanceof HTMLInputElement && el.type === 'radio') {
      const on = radioGroup(el, dialog).find((x) => /** @type {HTMLInputElement} */ (x).checked);
      return on ? optionLabel(/** @type {HTMLInputElement} */ (on)) : '';
    }
    if (el instanceof HTMLInputElement && el.type === 'checkbox') return el.checked ? 'checked' : '';
    if (el instanceof HTMLInputElement && el.type === 'file') return el.files && el.files[0] ? el.files[0].name : '';
    return String(/** @type {any} */ (el).value ?? '');
  }
  function alerts(/** @type {Element|null} */ dialog) {
    if (!dialog) return [];
    return Array.from(dialog.querySelectorAll('[role="alert"], .artdeco-inline-feedback--error, [aria-invalid="true"]'))
      .filter((a) => isVisible(a) || a.getAttribute('aria-invalid') === 'true')
      .map((a) => clip(a.getAttribute('aria-invalid') === 'true' && !a.textContent?.trim() ? 'invalid field' : a.textContent, 200))
      .filter((t) => t.length > 0);
  }
  function resumeCards(/** @type {Element|null} */ dialog) {
    if (!dialog) return [];
    return Array.from(dialog.querySelectorAll('[data-resume-card], .jobs-document-upload-redesign-card__container, .jobs-resume-picker__resume')).map((c) => {
      const nameEl = c.querySelector('[data-resume-name], .jobs-document-upload-redesign-card__file-name, h3');
      const radio = /** @type {HTMLInputElement|null} */ (c.querySelector('input[type="radio"]'));
      const selected = /--selected\b/.test(c.className) || c.getAttribute('aria-checked') === 'true' || c.getAttribute('aria-selected') === 'true' || Boolean(radio && radio.checked);
      return { name: clip(nameEl ? nameEl.textContent : '', 300), selected };
    });
  }
  function describe() {
    const dialog = findDialog();
    const els = elements(dialog);
    const buttons = [];
    const fields = [];
    const seenRadioNames = new Set();
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (el.tagName === 'BUTTON' && !isListbox(el)) {
        if (!isVisible(el)) continue;
        const desc = buttonDesc(el, dialog);
        const verdict = G.classifyAdvanceButton(desc, R);
        buttons.push({ ref: refOf(el, i), name: buttonName(el), allowed: verdict.ok, kind: verdict.kind, submitMarked: G.isSubmitMarked(desc, R) });
        continue;
      }
      const kind = fieldKind(el);
      // A7: a password-like input is never listed (its value never leaves the page); passwordPresent
      // below stops the session instead.
      if (kind === 'password') continue;
      if (!fieldVisible(el)) continue;
      // Workday renders unlabeled, invisible helper inputs inside its prompt widgets (2026-10-05 probe);
      // they are not questions, so a profile can drop them.
      if (R && R.skipUnlabeledHidden === true && !isVisible(el) && !fieldLabel(el).trim()) continue;
      if (el instanceof HTMLInputElement && el.type === 'hidden') continue;
      if (kind === 'radio') {
        const name = /** @type {HTMLInputElement} */ (el).name;
        if (seenRadioNames.has(name)) continue;
        seenRadioNames.add(name);
      }
      const options = kind === 'select' ? chooseOptions(/** @type {HTMLSelectElement} */ (el))
        : kind === 'radio' ? radioGroup(/** @type {HTMLInputElement} */ (el), /** @type {Element} */ (dialog)).map((r) => optionLabel(/** @type {HTMLInputElement} */ (r))) : [];
      const value = currentValue(el, /** @type {Element} */ (dialog));
      fields.push({ ref: refOf(el, i), kind, question: fieldLabel(el), required: isRequired(el), options, value, filled: value !== '' });
    }
    const buttonNames = buttons.map((b) => b.name);
    // A3b: a Submit control is visible when any visible dialog button is submit-marked (A2 + A3), or any
    // visible dialog element carries a submit-marked data-* attribute.
    const footer = findFooter(dialog);
    const scopeAll = dialog ? [...Array.from(dialog.querySelectorAll('*')), ...(footer ? Array.from(footer.querySelectorAll('*')) : [])] : [];
    const markedElement = scopeAll.some((x) => G.isSubmitMarked({ dataAttrs: dataAttrsOf(x) }, R) && isVisible(x));
    const submitVisible = buttons.some((b) => b.submitMarked) || markedElement;
    const dialogText = dialog ? clip(`${/** @type {HTMLElement} */ (dialog).innerText}${footer ? ` ${/** @type {HTMLElement} */ (footer).innerText}` : ''}`, 20000) : '';
    const pageText = clip(document.body ? document.body.innerText : '', 5000);
    const headerTexts = dialog ? Array.from(dialog.querySelectorAll('h1, h2, h3')).filter(isVisible).map((h) => clip(h.textContent, 200)) : [];
    const authSel = R && R.authLost && typeof R.authLost === 'object' && typeof R.authLost.selector === 'string' ? R.authLost.selector : '';
    const authGatePresent = authSel ? Array.from(document.querySelectorAll(authSel)).some(isVisible) : false;
    const passwordPresent = Array.from(document.querySelectorAll('input')).some((x) => isPasswordLike(x) && fieldVisible(x));
    const step = G.classifyStep({ dialogPresent: Boolean(dialog), headerTexts, submitVisible, dialogText, pageText, url: location.href, authGatePresent, passwordPresent }, R);
    const U = R && R.upload && typeof R.upload === 'object' ? R.upload : null;
    const uploadedFiles = U && typeof U.itemSelector === 'string'
      ? Array.from(document.querySelectorAll(U.itemSelector)).filter((x) => isVisible(x) && inScope(x, dialog)).map((x) => {
        const n = typeof U.nameSelector === 'string' ? x.querySelector(U.nameSelector) : null;
        return clip(n ? n.textContent : x.textContent, 300);
      })
      : [];
    return {
      url: location.href, dialogPresent: Boolean(dialog), header: dialog ? headerOf(dialog) : '', headerTexts, step, submitVisible,
      progressValues: progressValues(dialog, headerTexts), buttons, fields, alerts: alerts(dialog), resumeCards: resumeCards(dialog), uploadedFiles, dialogText,
      stepKey: hash([headerTexts.join('|'), fields.map((f) => f.question).join('|'), buttonNames.join('|')].join('#')),
      // PR-F: the page identity. No field text, no query string, no fragment: a field that appears or a label
      // that changes never changes it.
      pageKey: hash([headerTexts.join('|'), buttonNames.join('|'), `${location.origin}${location.pathname}`].join('#')),
    };
  }
  function setNativeValue(/** @type {HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement} */ el, /** @type {string} */ v) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, v); else el.value = v;
  }

  const dialog = findDialog();
  switch (req.op) {
    case 'snapshot':
      return describe();
    case 'open_dialog': {
      if (dialog) return { clicked: false, reason: 'dialog_already_open' };
      const cands = Array.from(document.querySelectorAll('button')).filter((b) => isVisible(b) && !b.closest('[role="dialog"], dialog'))
        .filter((b) => G.normalizeName(/** @type {HTMLElement} */ (b).innerText) === 'easy apply');
      if (cands.length !== 1) return { clicked: false, reason: cands.length === 0 ? 'no_easy_apply_button' : 'ambiguous_easy_apply_button' };
      const b = /** @type {HTMLButtonElement} */ (cands[0]);
      const aria = G.normalizeName(b.getAttribute('aria-label') || '');
      if (aria && !/^easy apply to /.test(aria)) return { clicked: false, reason: 'unexpected_easy_apply_label' };
      if (/submit|send|done/i.test(`${aria} ${b.textContent || ''}`)) return { clicked: false, reason: 'denied_term' };
      if (b.disabled) return { clicked: false, reason: 'disabled' };
      b.click();
      return { clicked: true, reason: null };
    }
    case 'advance': {
      const r = resolveRef(dialog, req.ref);
      if (!r.el) return { clicked: false, reason: r.reason };
      if (!isVisible(r.el)) return { clicked: false, reason: 'not_visible' };
      const firstDesc = JSON.stringify(buttonDesc(r.el, dialog));
      const verdict = G.classifyAdvanceButton(JSON.parse(firstDesc), R);
      if (!verdict.ok) return { clicked: false, reason: verdict.reason, name: verdict.name };
      const snap = describe();
      if (snap.step.kind !== 'form') return { clicked: false, reason: `step_${snap.step.kind}` };
      const terminal = G.checkNotLastStep({ buttonKind: verdict.kind, progressValues: snap.progressValues, submitVisible: snap.submitVisible });
      if (!terminal.ok) return { clicked: false, reason: terminal.reason, name: verdict.name };
      if (snap.alerts.length > 0) return { clicked: false, reason: 'validation_alert', alerts: snap.alerts };
      const missing = snap.fields.filter((f) => f.required && !f.filled && f.kind !== 'file').map((f) => f.question);
      if (missing.length > 0) return { clicked: false, reason: 'required_empty', missing };
      // A4: re-verify immediately before the click, still inside this one call: same node, same
      // fingerprint, identical descriptor (labels, text, data-* scan), still connected and visible.
      const again = resolveRef(findDialog(), req.ref);
      if (again.el !== r.el || !r.el.isConnected || !isVisible(r.el) || JSON.stringify(buttonDesc(r.el, findDialog())) !== firstDesc) {
        return { clicked: false, reason: 'changed_before_click' };
      }
      HTMLElement.prototype.click.call(r.el);
      return { clicked: true, reason: null, name: verdict.name, kind: verdict.kind };
    }
    case 'fill_text': {
      const r = resolveFieldRef(dialog, req.ref, isVisible);
      if (!r.el) return { ok: false, reason: r.reason };
      if (!isVisible(r.el)) return { ok: false, reason: 'not_visible' };
      if (!(r.el instanceof HTMLInputElement || r.el instanceof HTMLTextAreaElement) || fieldKind(r.el) !== (r.el instanceof HTMLTextAreaElement ? 'textarea' : 'text')) return { ok: false, reason: 'not_text_field' };
      const v = String(req.value ?? '').replace(/\r\n|\r|\n/g, ' ');
      setNativeValue(r.el, v);
      r.el.dispatchEvent(new Event('input', { bubbles: true }));
      if (req.checked === true) r.el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, readBack: r.el.value };
    }
    case 'select': {
      const r = resolveFieldRef(dialog, req.ref, isVisible);
      if (!r.el) return { ok: false, reason: r.reason };
      if (!(r.el instanceof HTMLSelectElement)) return { ok: false, reason: 'not_select' };
      if (!isVisible(r.el)) return { ok: false, reason: 'not_visible' };
      const opt = Array.from(r.el.options).find((o) => o.text.trim() === String(req.optionText ?? ''));
      if (!opt) return { ok: false, reason: 'option_not_found' };
      setNativeValue(r.el, opt.value);
      r.el.dispatchEvent(new Event('input', { bubbles: true }));
      r.el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, readBack: currentValue(r.el, /** @type {Element} */ (dialog)) };
    }
    case 'radio': {
      const r = resolveFieldRef(dialog, req.ref, fieldVisible);
      if (!r.el) return { ok: false, reason: r.reason };
      if (!(r.el instanceof HTMLInputElement) || r.el.type !== 'radio') return { ok: false, reason: 'not_radio' };
      if (!fieldVisible(r.el)) return { ok: false, reason: 'not_visible' };
      const target = radioGroup(r.el, /** @type {Element} */ (dialog)).find((x) => optionLabel(/** @type {HTMLInputElement} */ (x)) === String(req.optionText ?? ''));
      if (!target) return { ok: false, reason: 'option_not_found' };
      const t = /** @type {HTMLInputElement} */ (target);
      if (!t.checked) t.click();
      return { ok: true, readBack: currentValue(r.el, /** @type {Element} */ (dialog)) };
    }
    case 'checkbox': {
      const r = resolveFieldRef(dialog, req.ref, fieldVisible);
      if (!r.el) return { ok: false, reason: r.reason };
      if (!(r.el instanceof HTMLInputElement) || r.el.type !== 'checkbox') return { ok: false, reason: 'not_checkbox' };
      if (!fieldVisible(r.el)) return { ok: false, reason: 'not_visible' };
      if (/^follow\b/i.test(fieldLabel(r.el).trim())) return { ok: false, reason: 'follow_company' };
      if (r.el.checked !== Boolean(req.checked)) r.el.click();
      return { ok: true, readBack: r.el.checked ? 'checked' : '' };
    }
    case 'submit_review': {
      // The scripted final Submit (owner decision 2026-12-06), reachable only from the flow's post-finish
      // step; the easy_apply tool the model uses has no such action. Every check and the click happen in
      // this one call: the ref must be the dialog's single "Submit application" button, the step must be
      // LinkedIn's Review screen, no alert, no required field empty, the node unchanged just before the click.
      const r = resolveRef(dialog, req.ref);
      if (!r.el) return { clicked: false, reason: r.reason };
      if (r.el.tagName !== 'BUTTON' || !isVisible(r.el)) return { clicked: false, reason: 'not_visible' };
      if (G.normalizeName(buttonName(r.el)) !== 'submit application') return { clicked: false, reason: 'not_submit_button' };
      if (/** @type {HTMLButtonElement} */ (r.el).disabled) return { clicked: false, reason: 'disabled' };
      const snap = describe();
      if (snap.step.kind !== 'review') return { clicked: false, reason: `step_${snap.step.kind}` };
      if (snap.alerts.length > 0) return { clicked: false, reason: 'validation_alert' };
      if (snap.fields.some((f) => f.required && !f.filled && f.kind !== 'file')) return { clicked: false, reason: 'required_empty' };
      const submits = snap.buttons.filter((b) => G.normalizeName(b.name) === 'submit application');
      if (submits.length !== 1) return { clicked: false, reason: `submit_controls_${submits.length}` };
      const firstDesc = JSON.stringify(buttonDesc(r.el, dialog));
      const again = resolveRef(findDialog(), req.ref);
      if (again.el !== r.el || !r.el.isConnected || !isVisible(r.el) || JSON.stringify(buttonDesc(r.el, findDialog())) !== firstDesc) {
        return { clicked: false, reason: 'changed_before_click' };
      }
      HTMLElement.prototype.click.call(r.el);
      return { clicked: true, reason: null };
    }
    case 'read_field': {
      const r = resolveRef(dialog, req.ref);
      if (!r.el) return { ok: false, reason: r.reason };
      if (isPasswordLike(r.el)) return { ok: false, reason: 'password_field' };
      return { ok: true, value: currentValue(r.el, /** @type {Element} */ (dialog)), kind: fieldKind(r.el), question: fieldLabel(r.el), required: isRequired(r.el) };
    }
    case 'open_listbox': {
      // Opens a listbox prompt (a button that pops an option list). No timers here: the popup renders
      // after this call returns, and list_options / pick_option are separate calls (spec v1 clause 3).
      const r = resolveRef(dialog, req.ref);
      if (!r.el) return { ok: false, reason: r.reason };
      if (!isListbox(r.el)) return { ok: false, reason: 'not_listbox' };
      if (!isVisible(r.el)) return { ok: false, reason: 'not_visible' };
      if (G.isSubmitMarked(buttonDesc(r.el, dialog), R)) return { ok: false, reason: 'denied_term' };
      if (strictPopups()) {
        // P1(b): tag the popups already visible (a prior field's stale popup, a multiselect's pill list)
        // with a per-open nonce before the click; only nodes outside this baseline count as new.
        const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
        /** @type {any} */ (window)[POPUP_STATE] = { nonce, trigger: r.el, baseline: new WeakSet(visiblePopups()), root: null };
        HTMLElement.prototype.click.call(r.el);
        return { ok: true, nonce };
      }
      HTMLElement.prototype.click.call(r.el);
      return { ok: true };
    }
    case 'list_options': {
      if (strictPopups()) {
        const c = strictContext();
        if (!c.ok) return { ok: false, reason: c.reason };
        const sc = scrollerOf(c.list, c.root);
        const sizes = [c.list, ...c.rows.map((x) => x.el)].map((e) => Number(e.getAttribute('aria-setsize'))).filter((n) => Number.isFinite(n) && n > 0);
        // P4: each row's position in the scroller's CONTENT (independent of the current scroll), so the
        // caller can tell whether the rows it has seen cover the whole scrollable extent.
        const scTop = sc.getBoundingClientRect().top + sc.clientTop;
        return {
          ok: true,
          rows: c.rows.map((x) => {
            const b = x.el.getBoundingClientRect();
            return { key: x.key, text: x.text, kind: x.kind, expanded: x.expanded, off: b.top - scTop + sc.scrollTop, h: b.height };
          }),
          setsize: sizes.length > 0 ? Math.max(...sizes) : 0,
          scroll: { top: sc.scrollTop, height: sc.scrollHeight, client: sc.clientHeight },
        };
      }
      const p = popupItems();
      if (!p.ok) return { ok: false, reason: p.reason };
      return { ok: true, options: p.items.map((o) => clip(innerTextOf(o), 300)) };
    }
    case 'scroll_popup': {
      // P4: move the popup's own scroller (no click, no key event) so a virtualized list renders more rows.
      if (!strictPopups()) return { ok: false, reason: 'unknown_op' };
      const c = strictContext();
      if (!c.ok) return { ok: false, reason: c.reason };
      const sc = scrollerOf(c.list, c.root);
      sc.scrollTop = Math.max(0, Number(req.value) || 0);
      return { ok: true, top: sc.scrollTop };
    }
    case 'expand_category': {
      // P2: a category is expanded only by an exact, single match, and only while no category is expanded.
      if (!strictPopups()) return { ok: false, reason: 'unknown_op' };
      const c = strictContext();
      if (!c.ok) return { ok: false, reason: c.reason };
      const want = G.normalizeName(String(req.optionText ?? ''));
      const cats = want ? c.rows.filter((x) => x.kind === 'category' && G.normalizeName(x.text) === want) : [];
      if (cats.length !== 1) return { ok: false, reason: cats.length === 0 ? 'no_exact_category' : 'ambiguous_category' };
      if (c.rows.some((x) => x.kind === 'category' && x.expanded)) return { ok: false, reason: 'expansion_ambiguous' };
      HTMLElement.prototype.click.call(cats[0].el);
      return { ok: true, expanded: cats[0].text };
    }
    case 'ms_src_open':
    case 'ms_src_pills':
    case 'ms_src_rows':
    case 'ms_src_scroll':
    case 'ms_src_locate':
    case 'ms_src_remove': {
      // Workday "source" multiselect, browsed (never searched): every op is scoped to the source field's own
      // container (a pill selector unscoped also matches the phone field) and the document-level popup.
      const B = R && R.multiselect && typeof R.multiselect.source === 'object' ? R.multiselect.source : null;
      if (!B) return { ok: false, reason: 'no_source_rule' };
      const r = resolveRef(dialog, req.ref);
      if (!r.el) return { ok: false, reason: r.reason };
      const ms = multiselectOf(r.el);
      const field = ms ? ms.closest(B.fieldSelector) : null;
      if (!field) return { ok: false, reason: 'not_source_field' };
      const pills = Array.from(field.querySelectorAll(B.pillSelector)).filter(isVisible);
      if (req.op === 'ms_src_open') {
        const icon = field.querySelector(B.iconSelector);
        if (!icon || !isVisible(icon)) return { ok: false, reason: 'no_icon' };
        HTMLElement.prototype.click.call(icon);
        return { ok: true };
      }
      if (req.op === 'ms_src_pills') return { ok: true, pills: pills.map((x) => clip(textContentOf(x), 200)) };
      if (req.op === 'ms_src_remove') {
        const rm = pills.length > 0 ? pills[0].querySelector(B.removeSelector) : null;
        if (!rm) return { ok: pills.length === 0, reason: pills.length === 0 ? undefined : 'no_remove', pills: pills.length };
        HTMLElement.prototype.click.call(rm);
        return { ok: true, pills: pills.length };
      }
      const popups = Array.from(document.querySelectorAll(B.popupSelector)).filter(isVisible);
      if (popups.length !== 1) return { ok: false, reason: popups.length === 0 ? 'no_popup' : 'popup_ambiguous' };
      const popup = popups[0];
      const sc = [popup, ...Array.from(popup.querySelectorAll('*'))].find((e) => e.scrollHeight > e.clientHeight + 1) || popup;
      if (req.op === 'ms_src_scroll') {
        sc.scrollTop = Math.max(0, Number(req.value) || 0);
        return { ok: true, top: sc.scrollTop };
      }
      const items = Array.from(popup.querySelectorAll(B.itemSelector)).filter(isVisible).map((el) => {
        const opt = el.querySelector(B.optionSelector);
        const label = clip((opt && opt.getAttribute('data-automation-label')) || textContentOf(el), 300);
        const typed = el.matches(B.typeSelector) ? el : el.querySelector(B.typeSelector);
        const t = typed ? typed.getAttribute(B.typeAttribute) : null;
        const chev = typeof R.multiselect.categorySignalSelector === 'string' && R.multiselect.categorySignalSelector ? Boolean(el.matches(R.multiselect.categorySignalSelector) || el.querySelector(R.multiselect.categorySignalSelector)) : false;
        return { el, text: label, kind: t === B.categoryType || (t === null && chev) ? 'category' : 'leaf' };
      });
      if (req.op === 'ms_src_rows') {
        const backSel = typeof B.backSelector === 'string' ? B.backSelector : '';
        const back = backSel ? Array.from(popup.querySelectorAll(backSel)).concat(Array.from(document.querySelectorAll(backSel))).some(isVisible) : false;
        return {
          ok: true, back, rows: items.map((x) => ({ text: x.text, kind: x.kind })), pills: pills.map((x) => clip(textContentOf(x), 200)),
          scroll: { top: sc.scrollTop, height: sc.scrollHeight, client: sc.clientHeight },
        };
      }
      const want = G.normalizeName(String(req.optionText ?? ''));
      const wantKind = req.rowKind === 'category' ? 'category' : 'leaf';
      const hits = want ? items.filter((x) => x.kind === wantKind && G.normalizeName(x.text) === want) : [];
      if (hits.length !== 1) return { ok: false, reason: hits.length === 0 ? 'no_exact_option' : 'ambiguous_option' };
      // ms_src_locate: the click itself is a trusted CDP mouse event sent by the driver at this point. The
      // popup is virtualized and document-level, so the box is read AFTER scrollIntoView.
      const tgt = hits[0].el;
      tgt.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      const b = tgt.getBoundingClientRect();
      if (!(b.width > 0 && b.height > 0)) return { ok: false, reason: 'not_clickable' };
      const x = b.left + b.width / 2;
      const y = b.top + b.height / 2;
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return { ok: false, reason: 'not_clickable' };
      const topEl = document.elementFromPoint(x, y);
      if (!topEl || !(tgt.contains(topEl) || topEl.contains(tgt))) return { ok: false, reason: 'covered' };
      return { ok: true, clicked: hits[0].text, x, y };
    }
    case 'ms_query': {
      // Multiselect search box (multiselect.js): clear the input, then type the query. Refused when any
      // pill is already present (the caller parks first; this is the in-page backstop).
      const r = resolveRef(dialog, req.ref);
      if (!r.el) return { ok: false, reason: r.reason };
      const ms = multiselectOf(r.el);
      if (!ms || !(r.el instanceof HTMLInputElement)) return { ok: false, reason: 'not_multiselect' };
      if (!isVisible(r.el)) return { ok: false, reason: 'not_visible' };
      const sel = R.multiselect.selectedSelector;
      if (typeof sel === 'string' && sel && Array.from(ms.querySelectorAll(sel)).some(isVisible)) return { ok: false, reason: 'prefilled_pill' };
      r.el.focus();
      setNativeValue(r.el, '');
      r.el.dispatchEvent(new Event('input', { bubbles: true }));
      setNativeValue(r.el, String(req.value ?? '').replace(/\r\n|\r|\n/g, ' '));
      r.el.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true };
    }
    case 'ms_rows': {
      // The visible result rows of one multiselect, classified category or leaf.
      const r = resolveRef(dialog, req.ref);
      if (!r.el) return { ok: false, reason: r.reason };
      const ms = multiselectOf(r.el);
      if (!ms) return { ok: false, reason: 'not_multiselect' };
      const M = R.multiselect;
      if (typeof M.rowSelector !== 'string' || !M.rowSelector) return { ok: false, reason: 'no_row_rule' };
      const sig = typeof M.categorySignalSelector === 'string' ? M.categorySignalSelector : '';
      const fcs = (lbRules() || {}).fieldContainerSelector;
      const scope = (typeof fcs === 'string' && fcs ? ms.closest(fcs) : null) || ms;
      const rows = Array.from(scope.querySelectorAll(M.rowSelector)).filter(isVisible).map((el) => ({
        text: clip(textContentOf(el), 300),
        kind: sig && (el.matches(sig) || el.querySelector(sig)) ? 'category' : 'leaf',
        expanded: el.getAttribute('aria-expanded') === 'true',
      }));
      const selS = M.selectedSelector;
      const pills = typeof selS === 'string' && selS ? Array.from(ms.querySelectorAll(selS)).filter(isVisible).map((x) => clip(textContentOf(x), 200)) : [];
      return { ok: true, rows, pills };
    }
    case 'ms_click': {
      // Click ONE row by exact normalized text and kind (leaf = pick, category = expand or collapse).
      const r = resolveRef(dialog, req.ref);
      if (!r.el) return { ok: false, reason: r.reason };
      const ms = multiselectOf(r.el);
      if (!ms) return { ok: false, reason: 'not_multiselect' };
      const M = R.multiselect;
      if (typeof M.rowSelector !== 'string' || !M.rowSelector) return { ok: false, reason: 'no_row_rule' };
      const sig = typeof M.categorySignalSelector === 'string' ? M.categorySignalSelector : '';
      const fcs = (lbRules() || {}).fieldContainerSelector;
      const scope = (typeof fcs === 'string' && fcs ? ms.closest(fcs) : null) || ms;
      const want = G.normalizeName(String(req.optionText ?? ''));
      const wantKind = req.rowKind === 'category' ? 'category' : 'leaf';
      const hits = want ? Array.from(scope.querySelectorAll(M.rowSelector)).filter(isVisible).filter((el) => {
        const k = sig && (el.matches(sig) || el.querySelector(sig)) ? 'category' : 'leaf';
        return k === wantKind && G.normalizeName(textContentOf(el)) === want;
      }) : [];
      if (hits.length !== 1) return { ok: false, reason: hits.length === 0 ? 'no_exact_option' : 'ambiguous_option' };
      HTMLElement.prototype.click.call(hits[0]);
      return { ok: true, clicked: clip(textContentOf(hits[0]), 300) };
    }
    case 'listbox_commit': {
      // P3, as OBSERVED on the live tenant (2026-10-06, one guest-session pick of "Other"): within one
      // frame the trigger's value attribute AND the field's helper text input both become the chosen
      // option's data-value (visible text and aria-label change too, and are never read); about 150 ms
      // later the trigger DROPS aria-expanded and aria-controls (it never shows aria-expanded="false") and
      // the popup leaves the DOM. So: popup gone, aria-expanded absent or "false", value attribute == the
      // picked option's data-value, and every input in the field wrapper equal to it. A multiselect's pills
      // must be exactly {chosen}.
      if (!strictPopups()) return { ok: false, reason: 'unknown_op' };
      const r = resolveRef(dialog, req.ref);
      if (!r.el) return { ok: false, reason: r.reason };
      const st = popupState();
      if (!st || st.trigger !== r.el) return { ok: false, reason: 'readback_mismatch', detail: 'state_lost' };
      const exp = r.el.getAttribute('aria-expanded');
      if ((st.root && st.root.isConnected && isVisible(st.root)) || (exp !== null && exp !== 'false')) return { ok: false, reason: 'readback_mismatch', detail: 'popup_open' };
      const want = G.normalizeName(String(req.optionText ?? ''));
      if (!want) return { ok: false, reason: 'readback_mismatch', detail: 'no_choice' };
      const ms = multiselectOf(r.el);
      if (ms) {
        const sel = R.multiselect.selectedSelector;
        const pills = typeof sel === 'string' && sel ? Array.from(ms.querySelectorAll(sel)).filter(isVisible).map((x) => G.normalizeName(textContentOf(x))) : [];
        if (pills.length === 1 && pills[0] === want) return { ok: true, committed: pills[0] };
        return { ok: false, reason: pills.length > 1 ? 'multiselect_extra_pill' : 'readback_mismatch', detail: 'pills' };
      }
      const key = typeof req.value === 'string' ? req.value : '';
      if (!key) return { ok: false, reason: 'readback_mismatch', detail: 'option_has_no_data_value' };
      if (!r.el.hasAttribute('value')) return { ok: false, reason: 'readback_mismatch', detail: 'no_committed_value' };
      const committed = String(r.el.getAttribute('value'));
      if (committed !== key) return { ok: false, reason: 'readback_mismatch', detail: 'committed_differs' };
      const fcSel = lbRules().fieldContainerSelector;
      const fc = typeof fcSel === 'string' && fcSel ? r.el.closest(fcSel) : null;
      const helpers = fc ? Array.from(fc.querySelectorAll('input')) : [];
      if (helpers.some((i) => /** @type {HTMLInputElement} */ (i).value !== key)) return { ok: false, reason: 'readback_mismatch', detail: 'helper_input_differs' };
      return { ok: true, committed };
    }
    case 'pick_option': {
      if (strictPopups()) {
        // P1(d): association re-run inside this call, immediately before the click; P2: leaves only.
        const c = strictContext();
        if (!c.ok) return { ok: false, reason: c.reason };
        const want = G.normalizeName(String(req.optionText ?? ''));
        const expanded = c.rows.filter((x) => x.kind === 'category' && x.expanded);
        if (expanded.length > 1) return { ok: false, reason: 'expansion_ambiguous' };
        const hits = want ? c.rows.filter((x) => x.kind === 'leaf' && G.normalizeName(x.text) === want) : [];
        if (hits.length !== 1) return { ok: false, reason: hits.length === 0 ? 'no_exact_option' : 'ambiguous_option' };
        const hit = hits[0];
        if (typeof req.ref === 'string' && typeof req.value === 'string' && req.value && hit.key !== req.value) return { ok: false, reason: 'ambiguous_option' };
        if (expanded.length === 1) {
          const g = groupOf(expanded[0].el);
          if (!g || !g.contains(hit.el)) return { ok: false, reason: 'expansion_ambiguous' };
        }
        const st = popupState();
        st.root = c.root;
        HTMLElement.prototype.click.call(hit.el);
        return { ok: true, picked: hit.text, dataValue: hit.el.getAttribute('data-value') || '' };
      }
      // A4: normalized exact match only; zero or two-plus matches refuse without clicking.
      const p = popupItems();
      if (!p.ok) return { ok: false, reason: p.reason };
      const want = G.normalizeName(String(req.optionText ?? ''));
      const hits = want ? p.items.filter((o) => G.normalizeName(innerTextOf(o)) === want) : [];
      if (hits.length !== 1) return { ok: false, reason: hits.length === 0 ? 'no_exact_option' : 'ambiguous_option' };
      HTMLElement.prototype.click.call(hits[0]);
      return { ok: true, picked: clip(innerTextOf(hits[0]), 300) };
    }
    case 'file_input':
    case 'file_slot': {
      // PR-R: every VISIBLE file input in scope is classified (guard.js pickResumeFileInput); hidden inputs are not candidates.
      const allFiles = dialog ? Array.from(dialog.querySelectorAll('input[type="file"]')) : [];
      const files = allFiles.filter((f) => fieldVisible(f));
      const headings = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]'));
      const cands = files.map((f) => {
        const fa = /** @type {any} */ (f);
        const labels = fa.id ? Array.from(document.querySelectorAll(`label[for="${CSS.escape(fa.id)}"]`)) : [];
        const enclosing = f.closest('label');
        const sources = [labels.map((l) => clip(l.textContent, 200)).filter(Boolean).join(' '), enclosing ? clip(enclosing.textContent, 200) : '', clip(f.getAttribute('aria-label'), 200)];
        const own = sources.find((s) => s.length > 0) || '';
        const par = f.parentElement;
        const parent = par && par.querySelectorAll('input[type="file"]').length === 1 ? clip(par.textContent, 200) : '';
        const before = headings.filter((h) => !h.contains(f) && (f.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_PRECEDING) !== 0);
        const hd = before.length ? before[before.length - 1] : null;
        const heading = hd ? clip(hd.textContent, 200) : '';
        // L-C: no OTHER file input, visible or hidden, between that heading and this one in document order.
        const headingAdjacent = !hd || !allFiles.some((g) => g !== f && (hd.compareDocumentPosition(g) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && (f.compareDocumentPosition(g) & Node.DOCUMENT_POSITION_PRECEDING) !== 0);
        return { own, parent, heading, headingAdjacent };
      });
      const pick = G.pickResumeFileInput(cands, Boolean(R) && R.resumeSlot === 'strict');
      if (req.op === 'file_slot') return { reason: pick.reason || 'no_resume_upload' };
      return pick.index >= 0 ? files[pick.index] : null;
    }
    case 'applied_badge': {
      const ae = R && R.appliedEvidence && typeof R.appliedEvidence === 'object' ? R.appliedEvidence : null;
      const matchRe = ae ? toRe(ae.match) : null;
      const extractRe = ae ? toRe(ae.extract) : null;
      if (!ae || !matchRe || !extractRe || typeof ae.pageSelector !== 'string' || !ae.pageSelector) return { state: 'unknown', evidence: null };
      const text = clip(document.body ? document.body.innerText : '', 20000);
      if (matchRe.test(text)) return { state: 'applied', evidence: (extractRe.exec(text) || [''])[0] };
      if (document.querySelector(ae.pageSelector) || findDialog()) return { state: 'not_applied', evidence: null };
      return { state: 'unknown', evidence: null };
    }
    case 'ready_state':
      return { readyState: document.readyState, url: location.href };
    default:
      return { ok: false, reason: 'unknown_op' };
  }
}

/** Strict popup association polling (spec v2 P1(d), P3, P4): bounded, never a single fixed sleep. */
const POLL_MS = 100;
const POLL_TRIES = 15;
const SCROLL_CAP = 30;
/** Source browse: bounded waits after a trusted click (POLL_MS apart): 5 s for a category to expand. */
const EXPAND_TRIES = 50;
const SCROLL_SETTLE_MS = 150;
/** P4: slack (px) allowed between the rows seen and the scroll extent's edges, and between adjacent rows. */
const COVER_TOL_PX = 4;
/** P4: scroll rounds in a row that add no coverage before the list is declared list_incomplete. */
const SCROLL_STALL_TRIES = 3;

/**
 * P4: how far from the top of the scroll content the rows seen cover it without a gap (px). Rows are
 * intervals [off, off + h]; nested rows overlap their parent, which is fine.
 * @param {Array<{ off: number, h: number }>} rows
 * @returns {number}
 */
function coveredPrefix(rows) {
  const iv = rows.filter((r) => Number.isFinite(r.off) && Number.isFinite(r.h)).map((r) => [r.off, r.off + Math.max(0, r.h)]).sort((a, b) => a[0] - b[0]);
  if (iv.length === 0 || iv[0][0] > COVER_TOL_PX) return 0;
  let end = iv[0][1];
  for (const [s, e] of iv) {
    if (s > end + COVER_TOL_PX) break;
    if (e > end) end = e;
  }
  return end;
}

/** The one function declaration sent with every Runtime.callFunctionOn. */
export const PAGE_FUNCTION = `function (req) {
${PAGE_GUARD_FUNCTIONS.map((f) => f.toString().replace(/^export\s+/, '')).join('\n')}
const G = { ${PAGE_GUARD_FUNCTIONS.map((f) => f.name).join(', ')} };
return (${pageMain.toString()})(req, G);
}`;

/**
 * @typedef {Object} EasyApplyDriverDeps
 * @property {import('../browser/cdp-target.js').CdpClient} cdp
 * @property {string} targetId the one tab this driver may touch
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => number} [rand]
 * @property {boolean} [pacing] false only in tests; production always paces
 * @property {{ rules: any }} [profile] the ATS profile (createEasyApplyDriver defaults to LinkedIn)
 */

/**
 * LinkedIn-bound driver (the pre-refactor entry point): the LinkedIn profile unless one is given.
 * @param {EasyApplyDriverDeps} deps
 */
export function createEasyApplyDriver(deps) {
  return createAssistedDriver({ ...deps, profile: deps.profile ?? LINKEDIN_PROFILE });
}

/**
 * ATS-agnostic assisted driver. A profile is required: there is no default rule set.
 * @param {EasyApplyDriverDeps & { profile: { rules: any } }} deps
 */
export function createAssistedDriver(deps) {
  if (!deps || !deps.profile || typeof deps.profile !== 'object' || !deps.profile.rules || typeof deps.profile.rules !== 'object') {
    throw new Error('assisted driver: a profile with rules is required');
  }
  const rules = JSON.parse(JSON.stringify(deps.profile.rules));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  const rand = deps.rand ?? Math.random;
  const pacing = deps.pacing !== false;
  /** @type {string|null} */
  let sessionId = null;

  async function pace() {
    if (pacing) await sleep(actionDelayMs(rand));
  }

  /**
   * One Runtime.callFunctionOn of PAGE_FUNCTION against the tab's global object.
   * @param {Record<string, unknown>} req
   * @param {{ byValue?: boolean }} [o]
   */
  async function call(req, o = {}) {
    if (!sessionId) throw new Error('easy apply driver is not attached');
    const group = `easyapply-${Date.now()}`;
    const g = await deps.cdp.send('Runtime.evaluate', { expression: 'globalThis', objectGroup: group }, sessionId);
    try {
      const r = await deps.cdp.send('Runtime.callFunctionOn', {
        functionDeclaration: PAGE_FUNCTION, objectId: g.result.objectId, arguments: [{ value: { ...req, rules } }],
        returnByValue: o.byValue !== false, awaitPromise: false, objectGroup: group,
      }, sessionId);
      if (r.exceptionDetails) throw new Error(`page function threw: ${String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 300)}`);
      return o.byValue === false ? { result: r.result, group } : r.result.value;
    } finally {
      if (o.byValue !== false) await deps.cdp.send('Runtime.releaseObjectGroup', { objectGroup: group }, sessionId).catch(() => {});
    }
  }

  // Popup association spec v2 (Workday profile flag). LinkedIn has no listbox rules, so none of this runs.
  const strict = Boolean(rules.listbox && typeof rules.listbox === 'object' && rules.listbox.strictAssociation === true);
  /** @type {{ ref: string, nonce: string } | null} */
  let openPrompt = null;
  /** Reasons a late-rendering popup can show before it settles; re-checked by the bounded poll (P1(d)). */
  const TRANSIENT = ['no_popup', 'popup_unlinked'];

  /**
   * One page op against the open prompt, re-associating its popup each time; transient reasons are
   * re-checked up to POLL_TRIES times, POLL_MS apart.
   * @param {string} op @param {Record<string, unknown>} [extra]
   */
  async function promptCall(op, extra = {}) {
    const o = /** @type {{ ref: string, nonce: string }} */ (openPrompt);
    let r = await call({ op, ref: o.ref, nonce: o.nonce, ...extra });
    for (let i = 1; i < POLL_TRIES && !r.ok && TRANSIENT.includes(r.reason); i++) {
      await sleep(POLL_MS);
      r = await call({ op, ref: o.ref, nonce: o.nonce, ...extra });
    }
    return r;
  }

  /**
   * P4: every row of the open prompt. Completeness is judged by COVERAGE, never by the scroller reaching
   * its end: the rows seen, placed by their offset in the scroll content, must span the whole scroll
   * extent without a gap (and number at least aria-setsize when one is given). A list whose rendered rows
   * already cover it (live Workday State: all 61 rows in the DOM, the ul itself scrolling) is read as is,
   * without scrolling and without merging, so rows sharing an identity key all stay in the set. Otherwise
   * it is enumerated by bounded scrolling to the first uncovered offset, rows merged by their
   * id/data-value/posinset key. The scroller jumping BACK (live Workday resets scrollTop to 0 shortly
   * after opening) only costs a round. list_incomplete: a keyless row while merging; one key twice in a
   * window, or seen again with other text or at another offset (a duplicate key would otherwise hide a
   * row); a scroll that cannot reach its target; SCROLL_STALL_TRIES rounds without new coverage; the
   * SCROLL_CAP bound.
   * @returns {Promise<{ ok: true, rows: Array<{ key: string, text: string, kind: string, expanded: boolean, top: number }>, scrolled: boolean } | { ok: false, reason: string }>}
   */
  async function enumerate() {
    let cur = await promptCall('list_options');
    if (!cur.ok) return { ok: false, reason: cur.reason };
    const covers = (/** @type {any[]} */ rows, /** @type {any} */ c) => coveredPrefix(rows) >= c.scroll.height - COVER_TOL_PX && (c.setsize === 0 || rows.length >= c.setsize);
    if (covers(cur.rows, cur)) return { ok: true, rows: cur.rows.map((/** @type {any} */ x) => ({ ...x, top: cur.scroll.top })), scrolled: false };
    /** @type {Map<string, any>} */
    const seen = new Map();
    let best = -1;
    let stall = 0;
    for (let i = 0; i < SCROLL_CAP; i++) {
      /** @type {Set<string>} */
      const win = new Set();
      for (const row of cur.rows) {
        if (!row.key || win.has(row.key)) return { ok: false, reason: 'list_incomplete' };
        win.add(row.key);
        const prev = seen.get(row.key);
        if (prev && (prev.text !== row.text || Math.abs(prev.off - row.off) > COVER_TOL_PX)) return { ok: false, reason: 'list_incomplete' };
        if (!prev) seen.set(row.key, { ...row, top: cur.scroll.top });
      }
      const all = [...seen.values()];
      if (covers(all, cur)) {
        const back = await promptCall('scroll_popup', { value: 0 });
        if (!back.ok) return { ok: false, reason: back.reason };
        await sleep(SCROLL_SETTLE_MS);
        return { ok: true, rows: all, scrolled: true };
      }
      const prefix = coveredPrefix(all);
      if (prefix > best + COVER_TOL_PX) {
        best = prefix;
        stall = 0;
      } else if (++stall >= SCROLL_STALL_TRIES) return { ok: false, reason: 'list_incomplete' };
      const target = Math.max(0, Math.min(Math.floor(prefix) - COVER_TOL_PX, cur.scroll.height - cur.scroll.client));
      const s = await promptCall('scroll_popup', { value: target });
      if (!s.ok) return { ok: false, reason: s.reason };
      if (Math.abs(s.top - target) > 1) return { ok: false, reason: 'list_incomplete' };
      await sleep(SCROLL_SETTLE_MS);
      cur = await promptCall('list_options');
      if (!cur.ok) return { ok: false, reason: cur.reason };
    }
    return { ok: false, reason: 'list_incomplete' };
  }

  const driver = {
    async attach() {
      sessionId = await deps.cdp.attach(deps.targetId);
    },
    async detach() {
      if (sessionId) await deps.cdp.detach(sessionId);
      sessionId = null;
    },
    /** @returns {Promise<any>} */
    snapshot() {
      return call({ op: 'snapshot' });
    },
    /** @returns {Promise<{ readyState: string, url: string }>} */
    readyState() {
      return call({ op: 'ready_state' });
    },
    /**
     * Navigate the tab (the worker passes only a guardUrl-checked LinkedIn job URL).
     * @param {string} url
     * @param {{ timeoutMs?: number, pollMs?: number }} [o]
     */
    async navigate(url, o = {}) {
      if (!sessionId) throw new Error('easy apply driver is not attached');
      await deps.cdp.send('Page.navigate', { url }, sessionId);
      const deadline = Date.now() + (o.timeoutMs ?? 45000);
      while (Date.now() < deadline) {
        await sleep(o.pollMs ?? 500);
        try {
          const s = await driver.readyState();
          if (s.readyState === 'complete' || s.readyState === 'interactive') return s;
        } catch {
          /* context replaced mid-navigation: poll again */
        }
      }
      throw new Error('navigation did not finish in time');
    },
    async openDialog() {
      await pace();
      return call({ op: 'open_dialog' });
    },
    /** @param {string} ref */
    async advance(ref) {
      await pace();
      return call({ op: 'advance', ref });
    },
    /**
     * The scripted final Submit click on LinkedIn's Review screen (see the page op). Only the flow's
     * post-finish step calls it, and only for the morning trigger.
     * @param {string} ref
     * @returns {Promise<{ clicked: boolean, reason: string|null }>}
     */
    async submitReview(ref) {
      await pace();
      return call({ op: 'submit_review', ref });
    },
    /** @param {string} ref */
    readField(ref) {
      return call({ op: 'read_field', ref });
    },
    /**
     * Type `value` one character at a time through the native value setter (no key events), 60-160 ms
     * apart, re-verifying the ref on every character, then fire one change event.
     * @param {string} ref
     * @param {string} value
     */
    async typeText(ref, value) {
      await pace();
      const v = sanitizeValue(value);
      let r = await call({ op: 'fill_text', ref, value: '' });
      if (!r.ok) return r;
      for (let i = 1; i <= v.length; i++) {
        if (pacing) await sleep(charDelayMs(rand));
        r = await call({ op: 'fill_text', ref, value: v.slice(0, i), checked: i === v.length });
        if (!r.ok) return r;
      }
      if (v.length === 0) r = await call({ op: 'fill_text', ref, value: '', checked: true });
      return r;
    },
    /** @param {string} ref @param {string} optionText */
    async chooseOption(ref, optionText) {
      await pace();
      return call({ op: 'select', ref, optionText });
    },
    /** @param {string} ref @param {string} optionText */
    async chooseRadio(ref, optionText) {
      await pace();
      return call({ op: 'radio', ref, optionText });
    },
    /** @param {string} ref @param {boolean} checked */
    async setCheckbox(ref, checked) {
      await pace();
      return call({ op: 'checkbox', ref, checked });
    },
    /**
     * Set the dialog's single file input to `absPath` via DOM.setFileInputFiles (no click, no OS file
     * dialog), then read back the input's own file name.
     * @param {string} absPath
     */
    async uploadFile(absPath) {
      await pace();
      const h = await call({ op: 'file_input' }, { byValue: false });
      try {
        if (!h.result || h.result.subtype === 'null' || !h.result.objectId) {
          const slot = await call({ op: 'file_slot' });
          return { ok: false, reason: slot && typeof slot.reason === 'string' ? slot.reason : 'file_input_not_found' };
        }
        await deps.cdp.send('DOM.setFileInputFiles', { files: [absPath], objectId: h.result.objectId }, /** @type {string} */ (sessionId));
        const nameRes = await deps.cdp.send('Runtime.callFunctionOn', {
          functionDeclaration: 'function () { return this.files && this.files[0] ? this.files[0].name : ""; }',
          objectId: h.result.objectId, returnByValue: true,
        }, /** @type {string} */ (sessionId));
        return { ok: true, fileName: String(nameRes.result.value ?? '') };
      } finally {
        await deps.cdp.send('Runtime.releaseObjectGroup', { objectGroup: h.group }, /** @type {string} */ (sessionId)).catch(() => {});
      }
    },
    /**
     * Open a listbox prompt (Workday). The popup renders after this returns; listOptions/pickOption are
     * separate calls. Strict association (spec v2 P1) remembers the opened trigger and its baseline nonce
     * and finds the popup by a bounded poll inside those calls; otherwise a short fixed wait follows.
     * @param {string} ref
     */
    async openListbox(ref) {
      await pace();
      const r = await call({ op: 'open_listbox', ref });
      if (strict) {
        openPrompt = r && r.ok && typeof r.nonce === 'string' ? { ref, nonce: r.nonce } : null;
        return r;
      }
      await sleep(400);
      return r;
    },
    /** @returns {Promise<{ ok: boolean, reason?: string, options?: string[], categories?: string[] }>} */
    async listOptions() {
      if (!strict) return call({ op: 'list_options' });
      if (!openPrompt) return { ok: false, reason: 'no_popup' };
      const e = await enumerate();
      if (!e.ok) return { ok: false, reason: e.reason };
      return { ok: true, options: e.rows.filter((x) => x.kind === 'leaf').map((x) => x.text), categories: e.rows.filter((x) => x.kind === 'category').map((x) => x.text) };
    },
    /**
     * Pick one option by normalized exact text. Strict association: the full (scroll-enumerated) list is
     * re-read here, never taken from an earlier listOptions; only a unique leaf is clicked, inside a call
     * that re-associates the popup; then the committed value is verified (P3) by a bounded poll.
     * @param {string} optionText
     */
    async pickOption(optionText) {
      await pace();
      if (!strict) {
        const r = await call({ op: 'pick_option', optionText });
        await sleep(300);
        return r;
      }
      if (!openPrompt) return { ok: false, reason: 'no_popup' };
      const e = await enumerate();
      if (!e.ok) return { ok: false, reason: e.reason };
      const want = normalizeName(String(optionText ?? ''));
      const hits = want ? e.rows.filter((x) => x.kind === 'leaf' && normalizeName(x.text) === want) : [];
      if (hits.length !== 1) return { ok: false, reason: hits.length === 0 ? 'no_exact_option' : 'ambiguous_option' };
      if (e.scrolled) {
        const s = await promptCall('scroll_popup', { value: hits[0].top });
        if (!s.ok) return { ok: false, reason: s.reason };
        await sleep(SCROLL_SETTLE_MS);
      }
      const p = await promptCall('pick_option', { optionText, value: e.scrolled ? hits[0].key : '' });
      if (!p.ok) return { ok: false, reason: p.reason };
      const opened = openPrompt;
      openPrompt = null;
      let c = { ok: false, reason: 'readback_mismatch' };
      for (let i = 0; i < POLL_TRIES; i++) {
        await sleep(POLL_MS);
        c = await call({ op: 'listbox_commit', ref: opened.ref, nonce: opened.nonce, optionText: p.picked, value: p.dataValue });
        if (c.ok) break;
      }
      if (!c.ok) return { ok: false, reason: c.reason, ...(c.detail ? { detail: c.detail } : {}) };
      return { ok: true, picked: p.picked, verified: true };
    },
    /**
     * Expand one category row of the open prompt (P2): exact, single, classified category only, and only
     * while no other category is expanded. Strict association only.
     * @param {string} categoryText
     */
    async expandCategory(categoryText) {
      if (!strict) return { ok: false, reason: 'not_supported' };
      if (!openPrompt) return { ok: false, reason: 'no_popup' };
      await pace();
      return promptCall('expand_category', { optionText: categoryText });
    },
    /**
     * Multiselect search box (multiselect.js): clear the input and type `text`.
     * @param {string} ref @param {string} text
     */
    async msQuery(ref, text) {
      await pace();
      return call({ op: 'ms_query', ref, value: text });
    },
    /**
     * The result rows under a multiselect's input, waiting on the rows themselves (bounded poll until a
     * non-empty list reads the same twice), never a fixed sleep. Zero rows after the bound is a valid
     * answer: { ok: true, rows: [] }.
     * @param {string} ref
     * @returns {Promise<{ ok: boolean, reason?: string, rows?: Array<{ text: string, kind: string, expanded: boolean }>, pills?: string[] }>}
     */
    async msRows(ref) {
      let prev = '';
      let last = { ok: true, rows: [], pills: [] };
      for (let i = 0; i < POLL_TRIES; i++) {
        const r = await call({ op: 'ms_rows', ref });
        if (!r.ok) return { ok: false, reason: r.reason };
        last = r;
        const sig = JSON.stringify(r.rows);
        if (r.rows.length > 0 && sig === prev) return r;
        prev = sig;
        await sleep(POLL_MS);
      }
      return last;
    },
    /**
     * Click one result row (a leaf to pick it, a category to expand or collapse it) by exact text.
     * @param {string} ref @param {string} text @param {'leaf'|'category'} rowKind
     */
    async msClick(ref, text, rowKind) {
      await pace();
      return call({ op: 'ms_click', ref, optionText: text, rowKind });
    },
    /**
     * Workday source multiselect, browse seam (source-browse.js): open the list, read every top-level or
     * expanded row (scrolling the virtualized list), click one row, read the pills, remove a pill.
     * @param {string} ref
     */
    async msSrcOpen(ref) {
      await pace();
      return call({ op: 'ms_src_open', ref });
    },
    /**
     * All rows currently reachable in the popup: polled until a non-empty list reads the same twice, then
     * scrolled in client-height steps (bounded) and merged in order. Pills are the field's own.
     * @param {string} ref
     * @returns {Promise<{ ok: boolean, reason?: string, rows?: Array<{ text: string, kind: string }>, pills?: string[] }>}
     */
    async msSrcRows(ref) {
      let prev = '';
      let cur = /** @type {any} */ ({ ok: true, rows: [], pills: [], scroll: { top: 0, height: 0, client: 0 } });
      for (let i = 0; i < POLL_TRIES; i++) {
        const r = await call({ op: 'ms_src_rows', ref });
        if (!r.ok) {
          if (r.reason === 'no_popup') { await sleep(POLL_MS); continue; }
          return { ok: false, reason: r.reason };
        }
        cur = r;
        const sig = JSON.stringify(r.rows);
        if (r.rows.length > 0 && sig === prev) break;
        prev = sig;
        await sleep(POLL_MS);
      }
      /** @type {Array<{ text: string, kind: string }>} */
      const rows = [];
      const add = (/** @type {any[]} */ rs) => { for (const x of rs) if (!rows.some((y) => y.text === x.text && y.kind === x.kind)) rows.push({ text: x.text, kind: x.kind }); };
      add(cur.rows);
      const step = Math.max(1, cur.scroll.client);
      let top = 0;
      for (let i = 0; i < 30 && top + step < cur.scroll.height; i++) {
        top += step;
        const s = await call({ op: 'ms_src_scroll', ref, value: top });
        if (!s.ok) break;
        await sleep(POLL_MS);
        const r = await call({ op: 'ms_src_rows', ref });
        if (!r.ok) break;
        add(r.rows);
        cur = r;
      }
      if (top > 0) await call({ op: 'ms_src_scroll', ref, value: 0 });
      const last = await call({ op: 'ms_src_rows', ref });
      return { ok: true, rows, pills: last.ok ? last.pills : cur.pills };
    },
    /**
     * Click one row by exact text and kind, scrolling the popup until it renders (bounded).
     * @param {string} ref @param {string} text @param {'leaf'|'category'} rowKind
     */
    async msSrcClick(ref, text, rowKind) {
      await pace();
      const locate = () => call({ op: 'ms_src_locate', ref, optionText: text, rowKind });
      let r = await locate();
      if (!r.ok && r.reason === 'no_exact_option') {
        const base = await call({ op: 'ms_src_rows', ref });
        if (!base.ok) return r;
        const step = Math.max(1, base.scroll.client);
        for (let top = step, i = 0; i < 30 && top - step < base.scroll.height; top += step, i++) {
          const s = await call({ op: 'ms_src_scroll', ref, value: top });
          if (!s.ok) break;
          await sleep(POLL_MS);
          r = await locate();
          if (r.ok || r.reason !== 'no_exact_option') break;
        }
      }
      if (!r.ok) return r;
      // A trusted mouse click (Input.dispatchMouseEvent): Workday ignores a scripted element.click() here.
      const sid = /** @type {string} */ (sessionId);
      const pt = { x: r.x, y: r.y };
      await deps.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt, button: 'none', buttons: 0 }, sid);
      await deps.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pt, button: 'left', buttons: 1, clickCount: 1 }, sid);
      await deps.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pt, button: 'left', buttons: 0, clickCount: 1 }, sid);
      return { ok: true, clicked: r.clicked };
    },
    /**
     * After a category click: poll (bounded, 5 s) until the popup shows the expanded category. Expanded means
     * some visible row is NOT a top-level row, and either a back button is present or it holds a
     * leaf row. A back button alone never counts (it can be left over), nor does an unchanged row set.
     * @param {string} ref @param {Array<{ text: string, kind: string }>} topRows
     * @returns {Promise<{ ok: boolean, reason?: string, rows: Array<{ text: string, kind: string }> }>}
     */
    async msSrcAwaitExpanded(ref, topRows) {
      // One viewport read vs the merged top-level list: "differs" = some visible row is not a top-level row.
      const topKeys = new Set(topRows.map((x) => JSON.stringify([x.text, x.kind])));
      const differs = (/** @type {Array<{ text: string, kind: string }>} */ rs) => rs.some((x) => !topKeys.has(JSON.stringify([x.text, x.kind])));
      let rows = /** @type {Array<{ text: string, kind: string }>} */ ([]);
      for (let i = 0; i < EXPAND_TRIES; i++) {
        const r = await call({ op: 'ms_src_rows', ref });
        if (r.ok) {
          rows = r.rows;
          if (rows.length > 0 && differs(rows) && (r.back || rows.some((x) => x.kind === 'leaf'))) return { ok: true, rows };
        } else if (r.reason !== 'no_popup') return { ok: false, reason: r.reason, rows };
        await sleep(POLL_MS);
      }
      return { ok: false, reason: 'category_not_expanded', rows };
    },
    /**
     * The field's pills, polled briefly (bounded) so a click's pill has time to render; returns whatever
     * is there after the bound (zero pills is a valid answer).
     * @param {string} ref @param {number} [tries]
     */
    async msSrcPills(ref, tries = 5) {
      let last = /** @type {string[]} */ ([]);
      for (let i = 0; i < tries; i++) {
        const x = await call({ op: 'ms_src_pills', ref });
        if (!x.ok) return { ok: false, reason: x.reason };
        last = x.pills;
        if (last.length > 0) break;
        await sleep(POLL_MS);
      }
      return { ok: true, pills: last };
    },
    /**
     * Remove every pill in the source field via its DELETE_charm, then verify zero remain (bounded).
     * @param {string} ref
     */
    async msSrcRemovePills(ref) {
      for (let i = 0; i < 4; i++) {
        const r = await call({ op: 'ms_src_remove', ref });
        if (!r.ok) return { ok: false, reason: r.reason };
        if (r.pills === 0) return { ok: true };
        await sleep(POLL_MS);
      }
      const r = await call({ op: 'ms_src_remove', ref });
      return r.ok && r.pills === 0 ? { ok: true } : { ok: false, reason: 'pill_not_removed' };
    },
    /**
     * The visible selected pills of a multiselect, polled until at least one shows (bounded).
     * @param {string} ref
     * @returns {Promise<{ ok: boolean, reason?: string, pills?: string[] }>}
     */
    async msPills(ref) {
      let r = { ok: true, pills: /** @type {string[]} */ ([]) };
      for (let i = 0; i < POLL_TRIES; i++) {
        const x = await call({ op: 'ms_rows', ref });
        if (!x.ok) return { ok: false, reason: x.reason };
        r = x;
        if (x.pills.length > 0) return x;
        await sleep(POLL_MS);
      }
      return r;
    },
    /**
     * The CDP target id of the tab this driver's session is attached to, read from Chrome (A12), or null.
     * @returns {Promise<string|null>}
     */
    async currentTargetId() {
      if (!sessionId) return null;
      try {
        const r = await deps.cdp.send('Target.getTargetInfo', {}, sessionId);
        return r && r.targetInfo && typeof r.targetInfo.targetId === 'string' ? r.targetInfo.targetId : null;
      } catch {
        return null;
      }
    },
    /** @returns {Promise<{ state: 'applied'|'not_applied'|'unknown', evidence: string|null }>} */
    appliedBadge() {
      return call({ op: 'applied_badge' });
    },
    /** @returns {Promise<Buffer>} */
    async screenshot() {
      if (!sessionId) throw new Error('easy apply driver is not attached');
      const r = await deps.cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      return Buffer.from(String(r.data ?? ''), 'base64');
    },
  };
  return driver;
}
