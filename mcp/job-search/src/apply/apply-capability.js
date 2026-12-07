// @ts-check
/**
 * Frozen apply capability (apply pipeline slice 5, plan section 3 / amended spec). The second frozen
 * capability object (alongside src/browser/capability.js's read-only scan capability): adapters get
 * exactly `{fill, select, click, upload, screenshot, waitFor}` plus `signal` -- there is no way to
 * navigate, read raw HTML, or reach the page/context/browser objects directly through this object. The
 * unattended submit gate (src/apply/unattended-submit.js) additionally uses `pageState` (a read-only,
 * structured snapshot, never raw HTML) and `clickSingle` (clicks only when exactly one visible, enabled
 * element matches).
 *
 * Constructed ONLY by src/apply/worker.js: test/apply-capability-lint.test.js asserts exactly one
 * constructor callsite for makeApplyCapability across src/ (the amended spec's own lint requirement), and
 * a second lint test asserts nothing under src/adapters/ (the SCAN side) ever imports this module.
 *
 * `upload()` resolves its relPath argument through src/core/documents.js's resolveOutputPath -- the exact
 * same safe-path machinery the dashboard's document-linking routes already use -- so an upload source can
 * only ever be a real, existing file under output/. `screenshot()` never accepts or returns a caller-
 * controlled path: it captures the page's own bytes and hands them to src/apply/screenshot.js's write-side
 * confinement helper, which builds the destination path itself.
 */
import crypto from 'node:crypto';
import { JobSearchError } from '../core/errors.js';
import { resolveOutputPath } from '../core/documents.js';
import { writeApplicationScreenshot } from './screenshot.js';
import { makeRenderControls } from '../browser/verify-render.js';
import { dismissConsentOverlays } from './consent-dismiss.js';
import { readFrameGeometry } from '../browser/capability.js';
import { frameGeometry } from '../browser/extractors.js';

/** The in-page frame geometry reader lives in browser/extractors.js (the only home for page evaluate bodies). */
export const FRAME_GEOMETRY_FN = frameGeometry;

/**
 * @typedef {Object} ElementInfo
 * @property {string} tagName lowercase
 * @property {string|null} [type] input[type] when present
 * @property {string|null} [name]
 * @property {string|null} [id]
 * @property {string} text innerText/textContent, trimmed, capped
 * @property {string|null} value current value, when the element has one
 * @property {boolean} [required]
 * @property {string[]|null} options option label texts, for a <select>; null otherwise
 */

/**
 * @typedef {Object} ApplyCapability
 * @property {(selector: string, value: string) => Promise<void>} fill
 * @property {(selector: string, value: string) => Promise<void>} select
 * @property {(selector: string) => Promise<void>} click
 * @property {(selector: string, key: string) => Promise<void>} press press one key in the matched element
 *   (the Workday sign-in Enter fallback)
 * @property {(selector: string, relPath: string) => Promise<string|null>} upload resolves relPath under
 *   output/ and sets it as the file input's value; returns the filename the browser's own file input now
 *   reports (read back from the DOM), or null if the browser did not register a file -- the adapter's own
 *   confirmation that at least the LOCAL half of the upload took, independent of whether the network
 *   request the browser then fires is allowed through by the route policy (see the module doc comment on
 *   the residual blind spot this cannot close).
 * @property {() => Promise<{ relPath: string, absPath: string }>} screenshot
 * @property {(selector: string, opts?: { timeoutMs?: number, state?: 'visible'|'attached', optional?: boolean, all?: boolean, visibleOnly?: boolean }) => Promise<ElementInfo|ElementInfo[]|null>} waitFor
 *   single-match mode (default) waits for and returns one element's shape, or throws UNRECOGNIZED_PAGE on
 *   timeout unless `optional` (then null); `all: true` waits for at least one match then returns every
 *   matching element's shape as an array, or `[]` on timeout -- adapters use this to enumerate an unknown/
 *   variable set of screening-question fields without a separate "list" verb.
 * @property {(req?: PageStateRequest) => Promise<any>} pageState READ-ONLY structured snapshot for the
 *   unattended submit gate (src/apply/submit-gate.js): url, main-frame text, the scope's text and headings,
 *   every input/select/textarea (label, required signals, value, checked, selected option text, file name,
 *   visibility), every button (accessible name sources, data-* attributes, visible, enabled), visible
 *   error/validation elements, one probe per requested selector (the first match's value and its index in
 *   `fields`), the requested extra selectors' visible counts and texts, and each child frame's url and text
 *   (kept separate from the main-frame text so an iframe-only confirmation never counts). Never returns raw
 *   HTML and never changes the page.
 * @property {() => Promise<{ formCount: number, hasFileInput: boolean, forms: any[] }>} accountFormState READ-ONLY snapshot
 *   for classifyAccountForm (src/apply/account-form.js): one entry per visible form, with its visible non-password
 *   fields' markers, visible controls and headings. Password inputs are only COUNTED; their value is never read.
 * @property {(selector: string, opts?: { names?: readonly string[]|null, fileChooserMs?: number, fileChooserRelPath?: string|null }) => Promise<{ clicked: boolean, count: number, fileChooser?: boolean, fileSet?: boolean }>} clickSingle
 *   clicks ONLY when exactly one visible, enabled element matches `selector` (and, when `names` is given,
 *   has a normalized accessible name in that set); otherwise clicks nothing and reports the count.
 * @property {() => Promise<{ nonce: string, controls: Array<{ idx: number, role: string, name: string, host: string, labels: string[] }> }>} listControls
 *   READ-ONLY list of the visible, enabled links and buttons (at most 80), each tagged in the page with
 *   `data-jobsearch-ctl="<nonce>:<idx>"` so a later clickSingle by that selector cannot drift to another element.
 *   `labels` are the raw name sources (text, aria-label, labelledby text, value, title) for the caller's refuse rule.
 * @property {(ms?: number) => Promise<void>} settle wait for networkidle, at most `ms` (default 5000); never throws
 * @property {(o?: { budgetMs?: number, waitMs?: number }) => Promise<{ found: boolean, clicked: string|null, ms: number, error: string|null }>} dismissConsent
 *   click a cookie or consent banner's accept button (src/apply/consent-dismiss.js); never throws, at most 3 clicks per capability
 * @property {(urlIncludes: readonly string[]) => ApplyCapability} scopedTo the same fill/select/click/press/upload/waitFor,
 *   each resolving its frame FRESH by URL fragment on every call (see resolveApplyFrame); other operations stay page-level
 * @property {AbortSignal} signal
 * @property {() => Promise<{ reloaded: boolean, reason?: string }>} reload reload once (GET-reached pages without a styled widget only)
 * @property {() => Promise<void>} bringToFront
 * @property {number} applicationId
 */

/**
 * @typedef {Object} PageStateRequest
 * @property {string} [scopeSelector] the form (or Workday applyFlowPage) the audit is scoped to
 * @property {string} [footerSelector] Workday's page footer (its data-* marks count as in scope)
 * @property {string} [submitSelector] the adapter's submit selector, reported as `submitMatches`
 * @property {{ source: string, flags?: string }} [dataDeny] data-* deny pattern for `dataMarked`
 * @property {Array<{ key: string, selector: string }>} [probes]
 * @property {Array<{ key: string, selector: string, nameSelector?: string }>} [extras]
 */

/**
 * In-page snapshot function for pageState(). Self-contained (Playwright serializes its source): no closed-
 * over Node values, never string-built code. Reads only; never dispatches events or changes values.
 * Run through page.$eval('html', ...) like waitFor's own reads (test/safety.test.js keeps page.evaluate
 * to the scan capability only), so the first argument is the root element and is unused.
 * @param {Element} _root
 * @param {any} req
 */
const PAGE_STATE_FN = (_root, req) => {
  const clip = (/** @type {unknown} */ s, /** @type {number} */ n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const isVisible = (/** @type {Element} */ el) => {
    if (!el || !(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
    return !el.closest('[hidden], [aria-hidden="true"]');
  };
  const textOf = (/** @type {Element|null} */ el) => (el ? clip(/** @type {HTMLElement} */ (el).innerText || el.textContent, 400) : '');
  const labelOf = (/** @type {any} */ el) => {
    const parts = [];
    if (el.labels && el.labels.length) for (const l of Array.from(el.labels)) parts.push(textOf(/** @type {Element} */ (l)));
    const al = el.getAttribute('aria-label');
    if (al) parts.push(clip(al, 400));
    const lb = el.getAttribute('aria-labelledby');
    if (lb) for (const id of lb.split(/\s+/)) { const t = document.getElementById(id); if (t) parts.push(textOf(t)); }
    if (parts.length === 0) {
      const wrap = el.closest('label, fieldset, [data-automation-id^="formField"], .field, .form-group, .application-question, .application--field, [data-field-id], .question-field, [data-testid="question-field"], [data-automation="questionField"]');
      if (wrap) {
        const lg = wrap.querySelector('legend, label, .label, [class*="label" i]');
        parts.push(textOf(lg || wrap));
      }
    }
    if (parts.length === 0 && el.getAttribute('placeholder')) parts.push(clip(el.getAttribute('placeholder'), 200));
    return clip(parts.join(' '), 400);
  };
  const scope = req && typeof req.scopeSelector === 'string' && req.scopeSelector ? document.querySelector(req.scopeSelector) : null;
  const root = scope || document.body || document.documentElement;
  const footer = req && typeof req.footerSelector === 'string' && req.footerSelector ? document.querySelector(req.footerSelector) : null;
  const all = Array.from(root.querySelectorAll('input, select, textarea'));
  const fields = all.filter((el) => {
    const t = (/** @type {any} */ (el).type || '').toLowerCase();
    return !['hidden', 'submit', 'button', 'reset', 'image', 'password'].includes(t);
  }).map((el, idx) => {
    const anyEl = /** @type {any} */ (el);
    const tag = el.tagName.toLowerCase();
    const label = labelOf(anyEl);
    const wrapText = textOf(el.closest('label, fieldset, [data-automation-id^="formField"], .field, .form-group, .application-question, .application--field, [data-field-id], .question-field'));
    const asterisk = /\*/.test(label) || /\*/.test(wrapText.slice(0, 200)) || Boolean(el.closest('[data-automation-id^="formField"], .field, .form-group, label')?.querySelector('abbr[title*="required" i], .required, [class*="required" i]'));
    const sel = tag === 'select' ? anyEl.options[anyEl.selectedIndex] : null;
    return {
      idx, tag, type: tag === 'select' ? 'select' : tag === 'textarea' ? 'textarea' : (anyEl.type || 'text').toLowerCase(),
      id: anyEl.id || '', name: anyEl.getAttribute('name') || '', label,
      required: Boolean(anyEl.required), ariaRequired: el.getAttribute('aria-required'), asterisk,
      optionalMarker: /\boptional\b/i.test(label), ariaInvalid: el.getAttribute('aria-invalid') === 'true',
      value: tag === 'select' || tag === 'textarea' || anyEl.type !== 'file' ? String(anyEl.value ?? '').slice(0, 4000) : '',
      checked: Boolean(anyEl.checked), selectedText: sel ? clip(sel.textContent, 400) : '',
      fileName: anyEl.type === 'file' && anyEl.files && anyEl.files.length ? String(anyEl.files[0].name) : '',
      visible: isVisible(el) || Boolean(anyEl.labels && Array.from(anyEl.labels).some((l) => isVisible(/** @type {Element} */ (l)))),
      disabled: Boolean(anyEl.disabled) || el.getAttribute('aria-disabled') === 'true',
      automationId: el.getAttribute('data-automation-id') || '',
      inForm: Boolean(el.closest('form, dialog, [role="dialog"], [aria-modal="true"]')),
      el,
    };
  });
  // Presence only: the count of visible password inputs. Nothing else is read from them (never value, label, or attribute).
  const passwordFields = Array.from(root.querySelectorAll('input[type="password"]')).filter((el) => isVisible(el)).length;
  const dataAttrsOf = (/** @type {Element} */ el) => Array.from(el.attributes).filter((a) => a.name.startsWith('data-')).map((a) => [a.name, clip(a.value, 200)]);
  const buttons = Array.from(document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')).map((el) => {
    const anyEl = /** @type {any} */ (el);
    const lb = el.getAttribute('aria-labelledby');
    const labelledByText = lb ? lb.split(/\s+/).map((id) => textOf(document.getElementById(id))).join(' ') : '';
    const visibleText = clip(anyEl.innerText, 300);
    const ariaLabel = clip(el.getAttribute('aria-label'), 300);
    return {
      tag: el.tagName.toLowerCase(), type: (el.getAttribute('type') || '').toLowerCase(), id: anyEl.id || '',
      automationId: el.getAttribute('data-automation-id') || '',
      name: labelledByText || ariaLabel || visibleText || clip(anyEl.value, 300) || clip(el.getAttribute('title'), 300),
      ariaLabel, labelledByText, visibleText, textContent: clip(el.textContent, 300), title: clip(el.getAttribute('title'), 300), value: clip(anyEl.value, 300),
      dataAttrs: dataAttrsOf(el), visible: isVisible(el), enabled: !anyEl.disabled && el.getAttribute('aria-disabled') !== 'true',
      inScope: Boolean(scope && (scope.contains(el) || (footer && footer.contains(el)))),
    };
  });
  const errorSel = '[role="alert"], [aria-live="assertive"], .error, .errors, .field-error, .error-message, .invalid-feedback, [data-automation-id="errorMessage"], [data-automation-id*="errorBanner" i], [data-testid*="error" i], .application--error, .has-error .help-block';
  const errors = [];
  for (const el of Array.from(document.querySelectorAll(errorSel))) {
    const t = textOf(el);
    if (t && isVisible(el)) errors.push(t.slice(0, 200));
  }
  for (const f of fields) if (f.ariaInvalid && f.visible) errors.push(`invalid field: ${f.label || f.name}`.slice(0, 200));
  const submitMatches = req && typeof req.submitSelector === 'string' && req.submitSelector
    ? Array.from(document.querySelectorAll(req.submitSelector)).map((el) => ({ visible: isVisible(el), enabled: !(/** @type {any} */ (el).disabled) && el.getAttribute('aria-disabled') !== 'true', name: clip(/** @type {any} */ (el).innerText || /** @type {any} */ (el).value || el.getAttribute('aria-label'), 200) }))
    : [];
  /** @type {Record<string, any>} */
  const probes = {};
  for (const p of (req && Array.isArray(req.probes) ? req.probes : [])) {
    let el = null;
    try {
      el = document.querySelector(p.selector);
    } catch {
      el = null;
    }
    if (!el) { probes[p.key] = { found: false }; continue; }
    const hit = fields.find((f) => f.el === el);
    const anyEl = /** @type {any} */ (el);
    const sel = el.tagName === 'SELECT' ? anyEl.options[anyEl.selectedIndex] : null;
    probes[p.key] = {
      found: true, fieldIdx: hit ? hit.idx : -1, value: anyEl.type === 'file' ? '' : String(anyEl.value ?? '').slice(0, 4000), checked: Boolean(anyEl.checked),
      selectedText: sel ? clip(sel.textContent, 400) : '', fileName: anyEl.type === 'file' && anyEl.files && anyEl.files.length ? String(anyEl.files[0].name) : '',
    };
  }
  /** @type {Record<string, any>} */
  const extras = {};
  for (const x of (req && Array.isArray(req.extras) ? req.extras : [])) {
    let els = [];
    try {
      els = Array.from(document.querySelectorAll(x.selector)).filter((e) => isVisible(e));
    } catch {
      els = [];
    }
    extras[x.key] = { count: els.length, texts: els.slice(0, 20).map((e) => textOf(x.nameSelector ? (e.querySelector(x.nameSelector) || e) : e)) };
  }
  let dataMarked = false;
  if (req && req.dataDeny && typeof req.dataDeny.source === 'string' && scope) {
    let rx = null;
    try {
      rx = new RegExp(req.dataDeny.source, typeof req.dataDeny.flags === 'string' ? req.dataDeny.flags : '');
    } catch {
      rx = null;
    }
    const scopeEls = [...Array.from(scope.querySelectorAll('*')), ...(footer ? Array.from(footer.querySelectorAll('*')) : [])];
    dataMarked = rx === null || scopeEls.some((e) => isVisible(e) && Array.from(e.attributes).some((a) => a.name.startsWith('data-') && (rx.test(a.name) || rx.test(a.value))));
  }
  return {
    url: location.href,
    title: clip(document.title, 300),
    text: clip(document.body ? document.body.innerText : '', 50000),
    scopeFound: Boolean(scope),
    scopeText: scope ? clip(`${/** @type {HTMLElement} */ (scope).innerText}${footer && !scope.contains(footer) ? ` ${/** @type {HTMLElement} */ (footer).innerText}` : ''}`, 50000) : '',
    scopeHeadings: scope ? Array.from(scope.querySelectorAll('h1, h2, h3')).filter((h) => isVisible(h)).map((h) => clip(h.textContent, 200)) : [],
    headings: Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"]')).filter((h) => isVisible(h)).map((h) => clip(h.textContent, 200)),
    fields: fields.map((f) => { const { el, ...rest } = f; return rest; }),
    passwordFields,
    buttons, errors, submitMatches, probes, extras, dataMarked,
  };
};

/**
 * Fold the account-mode LIST_CONTROLS_FN read into an accountFormState snapshot. Only a single-form snapshot is
 * touched (more than one form stays unclear). A custom checkbox becomes a `checkbox` field; any other listed control
 * whose text the native read did not already report becomes a control. Each added item carries `sel`, a selector
 * for the tag the in-page read set, which Playwright resolves through open shadow roots. Pure.
 * @param {{ formCount: number, forms: any[], hasFileInput: boolean }} state
 * @param {any[]} listed LIST_CONTROLS_FN result
 * @param {string} nonce the nonce the read tagged with
 */
export function mergeAccountControls(state, listed, nonce) {
  if (state.forms.length !== 1) return state;
  const f = state.forms[0];
  const have = new Set((Array.isArray(f.controls) ? f.controls : []).map((/** @type {any} */ c) => String(c?.text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()));
  const controls = [...(Array.isArray(f.controls) ? f.controls : [])];
  const fields = [...(Array.isArray(f.fields) ? f.fields : [])];
  for (const c of listed) {
    if (!c || typeof c !== 'object') continue;
    const sel = `[data-jobsearch-ctl="${nonce}:${Number(c.idx)}"]`;
    const name = String(c.name ?? '').replace(/\s+/g, ' ').trim();
    if (c.role === 'checkbox') {
      fields.push({ type: 'checkbox', custom: true, sel, autocomplete: '', name: '', id: '', label: name, placeholder: '', maxlength: null, inputmode: '', required: c.required === true, checked: c.checked === true });
      continue;
    }
    if (!name || name.length > 80 || have.has(name.toLowerCase())) continue;
    have.add(name.toLowerCase());
    controls.push({ text: name, sel, disabled: c.disabled === true });
  }
  return { ...state, forms: [{ ...f, controls: controls.slice(0, 24), fields }] };
}

const LIST_CONTROLS_STABLE_MS = 5000;
const LIST_CONTROLS_POLL_MS = 600;

/**
 * In-page half of listControls(): enumerate the visible, enabled links and buttons and tag each with the
 * caller's nonce plus its index. Reads and tags only. Self-contained.
 * @param {Element} _root unused (run through page.$eval('html', ...))
 * @param {{ nonce: string, max: number, account?: boolean }} req
 */
export const LIST_CONTROLS_FN = (_root, req) => {
  const clip = (/** @type {unknown} */ s, /** @type {number} */ n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const isVisible = (/** @type {Element} */ el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
    return !el.closest('[hidden], [aria-hidden="true"]');
  };
  for (const el of Array.from(document.querySelectorAll('[data-jobsearch-ctl]'))) el.removeAttribute('data-jobsearch-ctl');
  const STD_SEL = 'a[href], button, [role="button"], [role="link"], input[type="button"], input[type="submit"], input[type="image"]';
  // Account-form mode (accountFormState): also list custom checkboxes (role=checkbox, aria-checked, or a native box
  // inside a shadow root) and keep disabled or aria-disabled controls (a Create account that enables after the box).
  const acct = req.account === true;
  const CB_SEL = '[role="checkbox"], [aria-checked], input[type="checkbox"]';
  /** @type {Set<Element>} */
  const cbSet = new Set();
  /** @type {Element[]} */
  const cbCands = [];
  /** @type {Element[]} */
  const nameInputs = [];
  // Beyond the standard controls: a custom element (hyphenated tag) with a short label, or any element that
  // advertises itself as clickable (onclick attribute, tabindex >= 0, a click-like role). Web-component
  // buttons (<some-button>Apply now</some-button>) carry none of the standard markers. Walks open shadow roots.
  const isExtra = (/** @type {any} */ el) => {
    const ln = el.localName;
    const label = clip(el.innerText || el.textContent, 200);
    if (!label) return false;
    if (typeof ln === 'string' && ln.includes('-') && label.length <= 80) return true;
    if (el.getAttribute('onclick') != null && label.length <= 80) return true;
    const ti = el.getAttribute('tabindex');
    if (ti != null && Number(ti) >= 0 && label.length <= 80) return true;
    return /^(menuitem|tab|option)$/i.test(el.getAttribute('role') || '') && label.length <= 80;
  };
  /** @type {Set<Element>} */
  const stdSet = new Set();
  /** @type {Set<Element>} */
  const extraSet = new Set();
  const collect = (/** @type {any} */ root, /** @type {number} */ depth) => {
    for (const el of Array.from(root.querySelectorAll(STD_SEL))) stdSet.add(/** @type {Element} */ (el));
    if (acct) {
      for (const el of Array.from(root.querySelectorAll(CB_SEL))) {
        const a = /** @type {any} */ (el);
        if (a.localName === 'input' && a.type !== 'checkbox') continue;
        // A native light-DOM box is already a field of the form snapshot; only custom or shadow ones are added here.
        if (a.localName === 'input' && a.getRootNode() === document) continue;
        // A visually hidden native box inside a shadow root: the visible, clickable thing is its host.
        const target = a.localName === 'input' && !isVisible(a) && a.getRootNode().host ? a.getRootNode().host : a;
        cbCands.push(target);
      }
      for (const el of Array.from(root.querySelectorAll('input'))) {
        const a = /** @type {any} */ (el);
        if (a.type && !/^(?:text|search)$/i.test(a.type)) continue;
        if (/name/i.test(`${a.name} ${a.id} ${el.getAttribute('autocomplete')} ${el.getAttribute('aria-label')} ${a.placeholder}`) && isVisible(el)) nameInputs.push(el);
      }
    }
    for (const el of Array.from(root.querySelectorAll('*'))) {
      const a = /** @type {any} */ (el);
      if (!stdSet.has(a) && !cbSet.has(a) && isExtra(a)) extraSet.add(a);
      if (a.shadowRoot && depth < 6) collect(a.shadowRoot, depth + 1);
    }
  };
  collect(document, 0);
  // Account mode: a custom checkbox counts only when it sits in the same form or container (form, role=form, main) as a
  // name field. A cookie banner or footer toggle elsewhere on the page is never listed; no name field means none listed.
  const scopeOf = (/** @type {any} */ el) => {
    for (let n = el; n; n = n.parentNode || n.host) if (n.nodeType === 1 && n.matches('form, [role="form"], main, [role="main"]')) return n;
    return null;
  };
  const scopes = new Set(nameInputs.map(scopeOf).filter(Boolean));
  const inScope = (/** @type {any} */ el) => { for (let n = el; n; n = n.parentNode || n.host) if (scopes.has(n)) return true; return false; };
  for (const cb of cbCands) if (inScope(cb)) cbSet.add(cb);
  // A wrapper that contains a more specific candidate is dropped (the bridge around the button, not the button).
  // Only an inner candidate that is itself visible and enabled (so it will be listed) makes its container a wrapper.
  const usable = (/** @type {Element} */ el) => isVisible(el) && (acct || (!(/** @type {any} */ (el).disabled) && el.getAttribute('aria-disabled') !== 'true'));
  const extras = Array.from(extraSet).filter((e) => !stdSet.has(e) && !cbSet.has(e)
    && !Array.from(stdSet).some((o) => o !== e && e.contains(o) && usable(o))
    && !Array.from(cbSet).some((o) => o !== e && e.contains(o) && usable(o))
    && !Array.from(extraSet).some((o) => o !== e && e.contains(o) && usable(o)));
  const els = [...Array.from(stdSet).filter((e) => !cbSet.has(e)), ...Array.from(cbSet), ...extras]
    .filter((el) => usable(el))
    .slice(0, req.max)
    .filter((el) => {
      // Keep a control only if, scrolled to the center, the topmost element at its center is the control, a
      // descendant, or (shadow DOM) a shadow host that contains it. A chatbot or banner covering it drops it.
      try {
        /** @type {any} */ (el).scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!top) return false;
        if (top === el || el.contains(top)) return true;
        /** @type {any} */
        let n = el;
        while (n) {
          if (n === top) return true;
          n = n.parentNode || n.host;
        }
        return false;
      } catch {
        return false;
      }
    });
  return els.map((el, idx) => {
    const anyEl = /** @type {any} */ (el);
    el.setAttribute('data-jobsearch-ctl', `${req.nonce}:${idx}`);
    const tag = el.tagName.toLowerCase();
    const lb = el.getAttribute('aria-labelledby');
    const lbText = lb ? lb.split(/\s+/).map((id) => { const t = document.getElementById(id); return t ? t.textContent : ''; }).join(' ') : '';
    const labels = [clip(anyEl.innerText || el.textContent, 200), clip(el.getAttribute('aria-label'), 200), clip(lbText, 200), clip(anyEl.value, 200), clip(el.getAttribute('title'), 200)].filter((s) => s);
    let host = '';
    if (tag === 'a') {
      try { host = new URL(anyEl.href).hostname.toLowerCase(); } catch { host = ''; }
    }
    if (cbSet.has(el)) {
      // A checkbox's label is its own text, else the label or parent block around it. Its state is read, never set.
      const wrap = el.closest('label') || el.parentElement;
      const name = labels[0] || clip(wrap && /** @type {any} */ (wrap).innerText, 300);
      const inner = /** @type {any} */ (anyEl.shadowRoot && anyEl.shadowRoot.querySelector('input[type="checkbox"]'));
      const ac = el.getAttribute('aria-checked');
      const checked = ac !== null ? ac === 'true' : (typeof anyEl.checked === 'boolean' ? anyEl.checked : Boolean(inner && inner.checked));
      const required = anyEl.required === true || el.getAttribute('aria-required') === 'true' || el.getAttribute('required') !== null || /\*\s*$/.test(name);
      return { idx, role: 'checkbox', name, host, labels: [name], checked, required, disabled: Boolean(anyEl.disabled) || el.getAttribute('aria-disabled') === 'true' };
    }
    return { idx, role: el.getAttribute('role') || (tag === 'a' ? 'link' : 'button'), name: labels[0] || '', host, labels, disabled: Boolean(anyEl.disabled) || el.getAttribute('aria-disabled') === 'true' };
  });
};

/**
 * A child frame's visible text, kept apart from the main frame's (an iframe-only confirmation never
 * counts). Self-contained.
 * @param {Element} body
 */
const FRAME_TEXT_FN = (body) => String(/** @type {HTMLElement} */ (body).innerText || '').replace(/\s+/g, ' ').trim().slice(0, 20000);

/**
 * In-page snapshot for accountFormState() (PR C1). READ-ONLY and self-contained. It groups the visible
 * inputs by their form (inputs outside any form form one pseudo-form) and reports, per group, the visible
 * non-password fields' markers, the visible controls' text and the headings. Password inputs are only
 * COUNTED (and counted again when autocomplete=new-password): their value, label, name and id are never read.
 * @param {Element} _root
 */
const ACCOUNT_FORM_STATE_FN = (_root) => {
  const clip = (/** @type {unknown} */ s, /** @type {number} */ n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const isVisible = (/** @type {Element} */ el) => {
    if (!el || !(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    return !el.closest('[hidden], [aria-hidden="true"]');
  };
  const textOf = (/** @type {Element|null} */ el) => (el ? clip(/** @type {HTMLElement} */ (el).innerText || el.textContent, 300) : '');
  // The ONLY value read: an <input type=submit|button>'s value attribute is its visible label. The type is
  // checked first; every other input (password, email, text...) is never read for its value.
  const buttonValue = (/** @type {any} */ el) => {
    const t = el && el.tagName === 'INPUT' ? String(el.type || '').toLowerCase() : '';
    return t === 'submit' || t === 'button' ? el.getAttribute('value') : '';
  };
  const labelOf = (/** @type {any} */ el) => {
    const parts = [];
    if (el.labels && el.labels.length) for (const l of Array.from(el.labels)) parts.push(textOf(/** @type {Element} */ (l)));
    const al = el.getAttribute('aria-label');
    if (al) parts.push(clip(al, 200));
    const lb = el.getAttribute('aria-labelledby');
    if (lb) for (const id of lb.split(/\s+/)) { const t = document.getElementById(id); if (t) parts.push(textOf(t)); }
    return clip(parts.join(' '), 300);
  };
  const labelVisible = (/** @type {any} */ el) => Boolean(el.labels && Array.from(el.labels).some((l) => isVisible(/** @type {Element} */ (l))));
  const inputs = Array.from(document.querySelectorAll('input, select, textarea'));
  let hasFileInput = false;
  /** @type {Map<Element|null, { fields: any[], passwordCount: number, newPasswordCount: number }>} */
  const groups = new Map();
  for (const el of inputs) {
    const anyEl = /** @type {any} */ (el);
    const type = el.tagName === 'INPUT' ? String(anyEl.type || 'text').toLowerCase() : '';
    if (['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) continue;
    if (!isVisible(el) && !labelVisible(el)) continue;
    if (type === 'file') { hasFileInput = true; continue; }
    if (type === 'password' && !isVisible(el)) continue;
    const key = el.closest('form');
    let g = groups.get(key);
    if (!g) { g = { fields: [], passwordCount: 0, newPasswordCount: 0 }; groups.set(key, g); }
    if (type === 'password') {
      g.passwordCount += 1;
      if ((el.getAttribute('autocomplete') || '').toLowerCase() === 'new-password') g.newPasswordCount += 1;
      continue;
    }
    g.fields.push({
      type: el.tagName === 'SELECT' ? 'select' : el.tagName === 'TEXTAREA' ? 'textarea' : type,
      autocomplete: clip(el.getAttribute('autocomplete'), 60), name: clip(el.getAttribute('name'), 80), id: clip(anyEl.id, 80),
      label: labelOf(el), placeholder: clip(el.getAttribute('placeholder'), 120),
      maxlength: typeof anyEl.maxLength === 'number' && anyEl.maxLength >= 0 ? anyEl.maxLength : null,
      inputmode: clip(el.getAttribute('inputmode'), 20).toLowerCase(),
      required: anyEl.required === true || el.getAttribute('required') !== null || el.getAttribute('aria-required') === 'true',
    });
  }
  const headings = Array.from(document.querySelectorAll('h1, h2, h3, legend')).filter((h) => isVisible(h)).map((h) => textOf(h)).filter(Boolean).slice(0, 8);
  const controlSel = 'button, [role="button"], a[role="button"], input[type="submit"], input[type="button"]';
  const forms = [];
  for (const [key, g] of groups) {
    const scope = key || document.body;
    const controls = Array.from(scope.querySelectorAll(controlSel)).filter((c) => isVisible(c))
      .map((c) => ({ text: clip(/** @type {HTMLElement} */ (c).innerText || buttonValue(c) || c.getAttribute('aria-label') || c.getAttribute('title'), 80) })).slice(0, 12);
    forms.push({
      action: key ? clip(key.getAttribute('action'), 200) : '', text: textOf(scope).slice(0, 300), headings,
      controls, fields: g.fields, passwordCount: g.passwordCount, newPasswordCount: g.newPasswordCount,
    });
  }
  return { formCount: forms.length, forms, hasFileInput };
};

/**
 * In-page half of clickSingle(): find the candidates, and only when there is exactly one, tag it with the
 * caller's nonce so the Node side clicks that one element through Playwright. Self-contained.
 * @param {Element} _root unused (run through page.$eval('html', ...))
 * @param {{ selector: string, names: string[]|null, nonce: string }} req
 */
const CLICK_SINGLE_FN = (_root, req) => {
  const norm = (/** @type {unknown} */ s) => String(s ?? '').normalize('NFKC').replace(/[​-‍⁠﻿]/g, '').replace(/\s+/g, ' ').toLowerCase().trim().replace(/[\s.,;:!?…>›→»]+$/g, '').trim();
  const isVisible = (/** @type {Element} */ el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
    return !el.closest('[hidden], [aria-hidden="true"]');
  };
  let els = [];
  try {
    els = Array.from(document.querySelectorAll(req.selector));
  } catch {
    return { count: -1 };
  }
  const candidates = els.filter((el) => {
    const anyEl = /** @type {any} */ (el);
    if (!isVisible(el) || anyEl.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    if (!req.names) return true;
    const lb = el.getAttribute('aria-labelledby');
    const lbText = lb ? lb.split(/\s+/).map((id) => { const t = document.getElementById(id); return t ? t.textContent : ''; }).join(' ') : '';
    const name = lbText.trim() || el.getAttribute('aria-label') || anyEl.innerText || anyEl.value || el.getAttribute('title') || '';
    return req.names.includes(norm(name));
  });
  for (const el of Array.from(document.querySelectorAll('[data-jobsearch-click]'))) el.removeAttribute('data-jobsearch-click');
  if (candidates.length !== 1) return { count: candidates.length };
  candidates[0].setAttribute('data-jobsearch-click', req.nonce);
  return { count: 1 };
};

/**
 * waitFor's body, run against any Playwright Page or Frame (the frame-scoped capability reuses it).
 * @param {any} t Page or Frame
 * @param {() => void} checkAbort
 * @param {string} selector
 * @param {{ timeoutMs?: number, state?: 'visible'|'attached', optional?: boolean, all?: boolean, visibleOnly?: boolean }} o
 * @returns {Promise<any>}
 */
async function waitForOn(t, checkAbort, selector, o) {
  checkAbort();
  const timeoutMs = o.timeoutMs ?? 15000;
  const state = o.state ?? 'visible';
  // visibleOnly: Playwright's `>> visible=true` filter, so a hidden earlier match cannot blind the first-match wait or the list.
  const sel = o.visibleOnly ? `${selector} >> visible=true` : selector;
  // Self-contained, no closed-over Node values: Playwright serializes this function's own source and
  // re-runs it inside the page, so it is written out in full at each call site below rather than
  // shared via a Node-side reference (a reference would not cross the page boundary) and NEVER via
  // string concatenation into `new Function`/`eval` (which would be a code-injection footgun the
  // moment any interpolated value came from page content).
  if (o.all) {
    try {
      await t.waitForSelector(sel, { timeout: timeoutMs, state });
    } catch {
      return [];
    }
    return t.$$eval(sel, (els) => els.map((/** @type {any} */ el) => ({
      tagName: el.tagName.toLowerCase(),
      type: el.getAttribute ? el.getAttribute('type') : null,
      name: el.getAttribute ? el.getAttribute('name') : null,
      id: el.id || null,
      text: (el.innerText || el.textContent || '').trim().slice(0, 2000),
      value: 'value' in el ? el.value : null,
      required: Boolean(el.hasAttribute && (el.hasAttribute('required') || el.getAttribute('aria-required') === 'true')),
      options: el.tagName === 'SELECT' ? Array.from(el.options).map((/** @type {any} */ opt) => String(opt.textContent).trim()) : null,
    })));
  }
  try {
    await t.waitForSelector(sel, { timeout: timeoutMs, state });
  } catch (err) {
    if (o.optional) return null;
    throw new JobSearchError('UNRECOGNIZED_PAGE', `waitFor timed out: ${String(selector).slice(0, 200)}`, { details: { selector: String(selector).slice(0, 200) } });
  }
  return t.$eval(sel, (el) => ({
    tagName: el.tagName.toLowerCase(),
    type: el.getAttribute ? el.getAttribute('type') : null,
    name: el.getAttribute ? el.getAttribute('name') : null,
    id: el.id || null,
    text: (el.innerText || el.textContent || '').trim().slice(0, 2000),
    value: 'value' in el ? el.value : null,
    required: Boolean(el.hasAttribute && (el.hasAttribute('required') || el.getAttribute('aria-required') === 'true')),
    options: el.tagName === 'SELECT' ? Array.from(/** @type {any} */ (el).options).map((/** @type {any} */ opt) => String(opt.textContent).trim()) : null,
  }));
}

/** Frame URL fragments for the iCIMS apply flow, in priority order: the later form step swaps the form
 * from the in_iframe=1 frame into a /forms?module=Forms frame. */
export const ICIMS_FRAME_URLS = Object.freeze(['/forms?module=Forms', 'in_iframe=1']);

/** A frame-scoped upload that cannot be trusted: an ambiguous target frame, or an input that did not register
 * the file. The upload step turns it into an upload_failed park with this message as the reason. */
export class UploadFrameError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'UploadFrameError';
  }
}

/** Playwright's setInputFiles timeout for a frame-scoped upload (iCIMS parses the resume on upload). */
const FRAME_UPLOAD_TIMEOUT_MS = 60000;
/** How long a frame-scoped upload waits for the page to show the uploaded file name. */
const FRAME_UPLOAD_CONFIRM_MS = 10000;

/**
 * Resolve the frame to act in, FRESH on every call (never cached: a multi-step form can replace its frame
 * between steps). Candidates are the page's frames whose URL contains one of `urlIncludes`, earlier
 * fragments first. When `selector` is given, the first candidate that currently holds it wins, and none
 * holding it means the page itself; with no selector, the first candidate. No candidate means the page
 * itself (a main-frame form).
 * @param {any} page
 * @param {readonly string[]} urlIncludes
 * @param {string} [selector]
 * @returns {Promise<any>}
 */
export async function resolveApplyFrame(page, urlIncludes, selector) {
  const frames = typeof page.frames === 'function' ? page.frames() : [];
  /** @type {any[]} */
  const candidates = [];
  for (const needle of urlIncludes) {
    for (const fr of frames) {
      if (!candidates.includes(fr) && String(fr.url()).includes(needle)) candidates.push(fr);
    }
  }
  if (candidates.length === 0) return page;
  if (selector) {
    for (const fr of candidates) {
      try {
        if (await fr.$(selector)) return fr;
      } catch {
        /* a detached or navigating frame: try the next candidate */
      }
    }
  }
  // A selector none of the candidates holds may be on the page itself (or a frame still loading): the page.
  return selector ? page : candidates[0];
}

/**
 * The ONE frame an upload goes to. Among the URL-matching frames that hold the selector, only a LIVE one
 * counts: the main frame, or a frame whose own element is visible and attached (a hidden leftover frame from
 * an earlier step is skipped). No frame holding the selector means the page itself. Exactly one live frame is
 * the target; none, or more than one, is ambiguous and fails closed with an UploadFrameError.
 * @param {any} page
 * @param {readonly string[]} urlIncludes
 * @param {string} selector
 * @returns {Promise<any>}
 */
export async function resolveUploadFrame(page, urlIncludes, selector) {
  const frames = typeof page.frames === 'function' ? page.frames() : [];
  const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : null;
  /** @type {any[]} */
  const holders = [];
  for (const fr of frames) {
    if (!urlIncludes.some((needle) => String(fr.url()).includes(needle))) continue;
    try {
      if (await fr.$(selector)) holders.push(fr);
    } catch {
      /* a detached or navigating frame holds nothing */
    }
  }
  if (holders.length === 0) return page;
  /** @type {any[]} */
  const live = [];
  for (const fr of holders) {
    if (mainFrame && fr === mainFrame) { live.push(fr); continue; }
    try {
      const el = await fr.frameElement();
      if (await el.isVisible()) live.push(fr);
    } catch {
      /* detached or not visible: a stale frame */
    }
  }
  if (live.length === 1) return live[0];
  throw new UploadFrameError(live.length === 0
    ? `No live frame holds the file input (${holders.length} hidden or detached)`
    : `More than one live frame holds the file input (${live.length}); not guessing which`);
}

/**
 * @param {import('playwright-core').Page} page attached by session.attachPage({mode:'apply', ...})
 * @param {{ signal: AbortSignal, applicationId: number, outputRoot: string, policyFor?: (page: any) => any, uploadConfirmMs?: number }} opts
 *   uploadConfirmMs: test seam for the frame-scoped upload's confirmation wait
 * @returns {ApplyCapability}
 */
export function makeApplyCapability(page, opts) {
  const { signal, applicationId, outputRoot } = opts;
  const render = makeRenderControls(page, opts.policyFor ?? (() => undefined));
  const checkAbort = () => {
    if (signal.aborted) throw new JobSearchError('INTERNAL', 'run aborted', { details: { application_id: applicationId } });
  };

  /** Per-capability consent click counter: at most MAX_CONSENT_CLICKS per apply run. */
  const consentCounter = { n: 0 };

  /** @type {ApplyCapability} */
  const cap = {
    signal,
    applicationId,
    reload: () => render.reload(),
    bringToFront: () => render.bringToFront(),
    async fill(selector, value) {
      checkAbort();
      await page.fill(selector, String(value ?? ''));
    },
    async select(selector, value) {
      checkAbort();
      await page.selectOption(selector, value);
    },
    async click(selector) {
      checkAbort();
      await page.click(selector);
    },
    async press(selector, key) {
      checkAbort();
      await page.press(selector, key);
    },
    async upload(selector, relPath) {
      checkAbort();
      const resolved = resolveOutputPath(outputRoot, relPath);
      if (!resolved.ok) throw new JobSearchError('VALIDATION', `cannot upload: ${resolved.reason}`, { details: { reason: resolved.reason } });
      await page.setInputFiles(selector, resolved.absPath);
      return page.$eval(selector, (/** @type {any} */ el) => (el.files && el.files.length ? el.files[0].name : null));
    },
    async screenshot() {
      checkAbort();
      const buffer = await page.screenshot({ type: 'png' });
      return writeApplicationScreenshot(outputRoot, applicationId, buffer);
    },
    async waitFor(selector, o = {}) {
      return waitForOn(page, checkAbort, selector, o);
    },
    scopedTo(urlIncludes) {
      const where = async (/** @type {string} */ selector) => resolveApplyFrame(page, urlIncludes, selector);
      return Object.freeze({
        ...cap,
        async fill(selector, value) {
          checkAbort();
          await (await where(selector)).fill(selector, String(value ?? ''));
        },
        async select(selector, value) {
          checkAbort();
          await (await where(selector)).selectOption(selector, value);
        },
        async click(selector) {
          checkAbort();
          await (await where(selector)).click(selector);
        },
        async press(selector, key) {
          checkAbort();
          await (await where(selector)).press(selector, key);
        },
        async upload(selector, relPath) {
          checkAbort();
          const resolved = resolveOutputPath(outputRoot, relPath);
          if (!resolved.ok) throw new JobSearchError('VALIDATION', `cannot upload: ${resolved.reason}`, { details: { reason: resolved.reason } });
          // One target frame, chosen once: a hidden leftover frame is skipped, an ambiguous page fails closed.
          const target = await resolveUploadFrame(page, urlIncludes, selector);
          await target.setInputFiles(selector, resolved.absPath, { timeout: FRAME_UPLOAD_TIMEOUT_MS });
          // Success is the target input itself reporting the file: files[0].name equals the file's base name,
          // read in the SAME frame setInputFiles ran in. Never the page text (a resume of the same name already on
          // file would confirm an upload that never happened).
          const base = String(resolved.absPath).split(/[\\/]/).pop() ?? '';
          const deadline = Date.now() + (opts.uploadConfirmMs ?? FRAME_UPLOAD_CONFIRM_MS);
          for (;;) {
            checkAbort();
            const name = await target.$eval(selector, (/** @type {any} */ el) => (el.files && el.files.length ? el.files[0].name : null)).catch(() => null);
            if (name === base) return name;
            if (Date.now() >= deadline) throw new UploadFrameError('The upload input did not register the file');
            await page.waitForTimeout(500);
          }
        },
        // The click-time audit snapshot and the submit click read and act in the CURRENT frame, resolved fresh
        // on every call exactly like the field steps (the submit control's frame, else the scope's).
        async pageState(req = {}) {
          const t = await where(String(req.submitSelector || req.scopeSelector || ''));
          return cap.pageState(req, t);
        },
        async clickSingle(selector, o = {}) {
          const t = await where(selector);
          return cap.clickSingle(selector, o, t);
        },
        async waitFor(selector, o = {}) {
          checkAbort();
          const timeoutMs = o.timeoutMs ?? 15000;
          const deadline = Date.now() + timeoutMs;
          for (;;) {
            checkAbort();
            const fr = await where(selector);
            const left = Math.max(300, Math.min(1000, deadline - Date.now()));
            const hit = await waitForOn(fr, checkAbort, selector, { ...o, timeoutMs: left, optional: true });
            if (o.all ? (Array.isArray(hit) && hit.length > 0) : hit) return hit;
            if (Date.now() >= deadline) {
              if (o.all) return [];
              if (o.optional) return null;
              throw new JobSearchError('UNRECOGNIZED_PAGE', `waitFor timed out: ${String(selector).slice(0, 200)}`, { details: { selector: String(selector).slice(0, 200) } });
            }
            await page.waitForTimeout(100);
          }
        },
      });
    },
    async pageState(req = {}, target = page) {
      checkAbort();
      const main = await target.$eval('html', PAGE_STATE_FN, req);
      /** @type {Array<{ url: string, text: string, width?: number, height?: number, visible?: boolean }>} */
      const frames = [];
      const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : null;
      for (const f of (typeof page.frames === 'function' ? page.frames() : [])) {
        if (f === mainFrame) continue;
        let text = '';
        try {
          text = await f.$eval('body', FRAME_TEXT_FN);
        } catch {
          text = '';
        }
        /** @type {{ width?: number, height?: number, visible?: boolean }} */
        let geometry = {};
        try {
          const handle = await f.frameElement();
          geometry = await readFrameGeometry(handle);
        } catch {
          geometry = {}; // a detached or cross-process frame: geometry stays unreported
        }
        frames.push({ url: f.url(), text, ...geometry });
      }
      return { ...main, url: page.url(), frames };
    },
    async accountFormState() {
      checkAbort();
      const s = await page.$eval('html', ACCOUNT_FORM_STATE_FN);
      if (!s || typeof s !== 'object' || !Array.isArray(s.forms)) return { formCount: 0, forms: [], hasFileInput: false };
      const state = { formCount: Number(s.formCount) || 0, forms: s.forms, hasFileInput: Boolean(s.hasFileInput) };
      // Custom-element buttons and custom checkboxes (UKG builds both as web components) come from the same reader
      // as listControls(), in account mode. A failed read leaves the plain snapshot as it was.
      const nonce = crypto.randomBytes(12).toString('hex');
      try {
        const extra = await page.$eval('html', LIST_CONTROLS_FN, { nonce, max: 80, account: true });
        return mergeAccountControls(state, Array.isArray(extra) ? extra : [], nonce);
      } catch {
        return state;
      }
    },
    async listControls() {
      checkAbort();
      // Controls can render late (a hydrating web component is 0x0 for a couple of seconds). Re-read until two
      // consecutive reads agree, for at most LIST_CONTROLS_STABLE_MS, then return the last read.
      const read = async () => {
        const nonce = crypto.randomBytes(12).toString('hex');
        const controls = await page.$eval('html', LIST_CONTROLS_FN, { nonce, max: 80 });
        return { nonce, controls: Array.isArray(controls) ? controls : [] };
      };
      const sig = (/** @type {{ controls: Array<{ name: string, role: string }> }} */ r) => r.controls.map((c) => `${c.role}:${c.name}`).join('|');
      const deadline = Date.now() + LIST_CONTROLS_STABLE_MS;
      let cur = await read();
      while (Date.now() < deadline) {
        checkAbort();
        await page.waitForTimeout(LIST_CONTROLS_POLL_MS);
        const next = await read();
        const same = sig(next) === sig(cur);
        cur = next;
        if (same) break;
      }
      return cur;
    },
    async settle(ms = 5000) {
      checkAbort();
      try {
        await page.waitForLoadState('networkidle', { timeout: ms });
      } catch {
        /* a page that never goes idle is read as it stands */
      }
    },
    async dismissConsent(o = {}) {
      return dismissConsentOverlays(page, { budgetMs: o.budgetMs, waitMs: o.waitMs, signal, counter: consentCounter, settle: (ms) => cap.settle(ms) });
    },
    async clickSingle(selector, o = {}, target = page) {
      checkAbort();
      const names = Array.isArray(o.names) ? [...o.names] : null;
      const nonce = crypto.randomBytes(12).toString('hex');
      const r = await target.$eval('html', CLICK_SINGLE_FN, { selector, names, nonce });
      if (!r || r.count !== 1) return { clicked: false, count: r && Number.isInteger(r.count) ? r.count : -1 };
      checkAbort();
      // A file chooser the click opens is caught by the listener (never throws); without it the click is unchanged.
      const chooser = typeof o.fileChooserMs === 'number' && o.fileChooserMs > 0
        ? page.waitForEvent('filechooser', { timeout: o.fileChooserMs }).then((fc) => fc, () => null)
        : null;
      await target.click(`[data-jobsearch-click="${nonce}"]`);
      const fc = chooser ? await chooser : null;
      if (fc) {
        // fileChooserRelPath: satisfy the chooser with that output file (resolved like upload()); a bad path leaves it unset.
        let fileSet = false;
        if (typeof o.fileChooserRelPath === 'string' && o.fileChooserRelPath) {
          const resolved = resolveOutputPath(outputRoot, o.fileChooserRelPath);
          if (resolved.ok) { await fc.setFiles(resolved.absPath); fileSet = true; }
        }
        return { clicked: true, count: 1, fileChooser: true, ...(fileSet ? { fileSet } : {}) };
      }
      return { clicked: true, count: 1 };
    },
  };
  return Object.freeze(cap);
}
