// @ts-check
/**
 * Assisted apply: pure page-side decision tables, parameterized by an ATS profile's rules (spec v1
 * clause 1: "Rules pass into the page function as req.rules so one page function remains").
 *
 * Nothing in the assisted flow may ever click Submit. These functions hold the rules that make that true.
 * They have no imports and no module-scope references because src/apply/easy-apply-driver.js injects
 * their SOURCE TEXT (PAGE_GUARD_FUNCTIONS, via Function.prototype.toString) into the one
 * Runtime.callFunctionOn that resolves a ref, re-verifies it, and clicks it. The rules object `R` arrives
 * as plain JSON data (regexes as { source, flags } pairs; see src/apply/assisted/profiles/linkedin.js), so
 * each function compiles what it needs locally.
 *
 * Every function is a total classification: any input maps to a branch, and anything unrecognized lands
 * on the refusing branch. Missing or malformed rules are themselves a refusing branch (fail closed): no
 * advance verdict, everything submit-marked, and no step that permits a click or a finish.
 *
 * src/apply/easy-apply-guard.js keeps the LinkedIn-bound, one-argument exports the rest of the codebase
 * and the existing tests use.
 */

/**
 * @typedef {Object} ButtonDescriptor
 * @property {string} tag lowercase tag name
 * @property {boolean} inDialog true when the element is inside the form scope (the Easy Apply dialog)
 * @property {boolean} disabled
 * @property {string} ariaLabel
 * @property {string} labelledByText text of every aria-labelledby target, joined
 * @property {string} visibleText innerText (rendered text only)
 * @property {string} textContent every text node, hidden spans included
 * @property {string} title
 * @property {string} value the element's value attribute
 * @property {Array<[string, string]>} dataAttrs every data-* attribute as [name, value]
 * @property {string} [id] the element's id attribute (checked with the data-* deny pattern, v2 A1)
 */

/**
 * @typedef {{ source: string, flags?: string }} RegexSpec
 * @typedef {Object} AssistedRules
 * @property {Record<string, string[]>} advanceKinds canonical kind -> normalized names
 * @property {RegexSpec} nameDeny
 * @property {RegexSpec} dataDeny
 * @property {RegexSpec} sent
 * @property {RegexSpec} challengeText
 * @property {RegexSpec} challengeUrl
 * @property {RegexSpec} reviewHeader
 */

/**
 * The one pinned normalization for button names: Unicode NFKC, zero-width characters removed, every
 * whitespace run (non-breaking included) collapsed to one space, lowercased, trimmed, and trailing
 * punctuation or arrow glyphs stripped. Exact comparisons only ever happen after this transform.
 * @param {unknown} s
 * @returns {string}
 */
export function normalizeName(s) {
  if (typeof s !== 'string') return '';
  return s.normalize('NFKC')
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim()
    .replace(/[\s.,;:!?…>›→»]+$/g, '')
    .trim();
}

/**
 * A2 + A3: is this element submit-marked under the profile's deny rules? Used both to refuse an advance
 * click and (A3b) to decide whether a Submit control is visible. Total; a non-object is not marked.
 * Unusable rules mark everything (fail closed: a visible Submit means no clicks).
 * @param {{ ariaLabel?: string, labelledByText?: string, visibleText?: string, textContent?: string, title?: string, value?: string, dataAttrs?: Array<[string, string]>, id?: string }|null|undefined} d
 * @param {AssistedRules|null|undefined} R
 * @returns {boolean}
 */
export function isSubmitMarked(d, R) {
  const rx = (/** @type {any} */ spec) => {
    if (!spec || typeof spec !== 'object' || typeof spec.source !== 'string' || !spec.source) return null;
    try {
      return new RegExp(spec.source, typeof spec.flags === 'string' ? spec.flags : '');
    } catch {
      return null;
    }
  };
  const nameDeny = R && typeof R === 'object' ? rx(R.nameDeny) : null;
  const dataDeny = R && typeof R === 'object' ? rx(R.dataDeny) : null;
  if (!nameDeny || !dataDeny) return true;
  const strip = (/** @type {string} */ s) => s.replace(/[​-‍⁠﻿]/g, '').normalize('NFKC');
  if (!d || typeof d !== 'object') return false;
  for (const s of [d.ariaLabel, d.labelledByText, d.visibleText, d.textContent, d.title, d.value]) {
    if (typeof s === 'string' && s && (nameDeny.test(s) || nameDeny.test(strip(s)))) return true;
  }
  if (typeof d.id === 'string' && d.id && (dataDeny.test(d.id) || dataDeny.test(strip(d.id)))) return true;
  const attrs = Array.isArray(d.dataAttrs) ? d.dataAttrs : [];
  for (const pair of attrs) {
    if (!Array.isArray(pair)) continue;
    for (const s of [String(pair[0] ?? ''), String(pair[1] ?? '')]) {
      if (s && (dataDeny.test(s) || dataDeny.test(strip(s)))) return true;
    }
  }
  return false;
}

/**
 * G1 (amended A1-A3): may this element be clicked as an "advance" button? Total; every refusal stops the
 * session. Rules, in order:
 *   0. unusable rules -> 'unknown_button' (fail closed).
 *   1. not a descriptor or tag other than 'button' -> 'not_button'.
 *   2. not inside the form scope -> 'outside_dialog'.
 *   3. disabled -> 'disabled'.
 *   4. submit-marked (R.nameDeny on every name source, R.dataDeny on data-* names/values of the button,
 *      descendants, and ancestors up to the scope) -> 'denied_term'. Deny overrides allow.
 *   5. every non-empty source among aria-labelledby text, aria-label, visible text must map to the SAME
 *      canonical kind (R.advanceKinds, checked in key order); no source, an unmapped source, or a kind
 *      mismatch -> 'unknown_button'.
 * @param {ButtonDescriptor|null|undefined} d
 * @param {AssistedRules|null|undefined} R
 * @returns {{ ok: true, reason: null, name: string, kind: string } | { ok: false, reason: 'not_button'|'outside_dialog'|'disabled'|'denied_term'|'unknown_button', name: string, kind: null }}
 */
export function classifyAdvanceButton(d, R) {
  const rx = (/** @type {any} */ spec) => {
    if (!spec || typeof spec !== 'object' || typeof spec.source !== 'string' || !spec.source) return null;
    try {
      return new RegExp(spec.source, typeof spec.flags === 'string' ? spec.flags : '');
    } catch {
      return null;
    }
  };
  const rulesOk = Boolean(R && typeof R === 'object');
  const nameDeny = rulesOk ? rx(/** @type {any} */ (R).nameDeny) : null;
  const dataDeny = rulesOk ? rx(/** @type {any} */ (R).dataDeny) : null;
  const rawKinds = rulesOk ? /** @type {any} */ (R).advanceKinds : null;
  /** @type {Array<[string, string[]]>} */
  const kinds = rawKinds && typeof rawKinds === 'object' && !Array.isArray(rawKinds)
    ? Object.keys(rawKinds).filter((k) => Array.isArray(rawKinds[k])).map((k) => [k, rawKinds[k].filter((/** @type {unknown} */ n) => typeof n === 'string')])
    : [];
  if (!nameDeny || !dataDeny || kinds.length === 0) return { ok: false, reason: 'unknown_button', name: '', kind: null };
  const strip = (/** @type {string} */ s) => s.replace(/[​-‍⁠﻿]/g, '').normalize('NFKC');
  const norm = (/** @type {unknown} */ s) => (typeof s !== 'string' ? '' : s.normalize('NFKC')
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim()
    .replace(/[\s.,;:!?…>›→»]+$/g, '')
    .trim());
  if (!d || typeof d !== 'object') return { ok: false, reason: 'not_button', name: '', kind: null };
  if (d.tag !== 'button') return { ok: false, reason: 'not_button', name: '', kind: null };
  if (!d.inDialog) return { ok: false, reason: 'outside_dialog', name: '', kind: null };
  if (d.disabled) return { ok: false, reason: 'disabled', name: '', kind: null };
  for (const s of [d.ariaLabel, d.labelledByText, d.visibleText, d.textContent, d.title, d.value]) {
    if (typeof s === 'string' && s && (nameDeny.test(s) || nameDeny.test(strip(s)))) return { ok: false, reason: 'denied_term', name: norm(s), kind: null };
  }
  if (typeof d.id === 'string' && d.id && (dataDeny.test(d.id) || dataDeny.test(strip(d.id)))) return { ok: false, reason: 'denied_term', name: norm(d.id), kind: null };
  for (const pair of Array.isArray(d.dataAttrs) ? d.dataAttrs : []) {
    if (!Array.isArray(pair)) continue;
    for (const s of [String(pair[0] ?? ''), String(pair[1] ?? '')]) {
      if (s && (dataDeny.test(s) || dataDeny.test(strip(s)))) return { ok: false, reason: 'denied_term', name: norm(s), kind: null };
    }
  }
  const sources = [d.labelledByText, d.ariaLabel, d.visibleText].map(norm).filter((s) => s.length > 0);
  if (sources.length === 0) return { ok: false, reason: 'unknown_button', name: '', kind: null };
  /** @type {string|null} */
  let kind = null;
  for (const s of sources) {
    const hit = kinds.find(([, names]) => names.includes(s));
    const k = hit ? hit[0] : null;
    if (!k || (kind && k !== kind)) return { ok: false, reason: 'unknown_button', name: s, kind: null };
    kind = k;
  }
  return { ok: true, reason: null, name: sources[0], kind: /** @type {string} */ (kind) };
}

/**
 * G2 terminal-step rule (consumes the CANONICAL kind from classifyAdvanceButton, amended A1): advance is
 * allowed only with a POSITIVE not-last-step signal. Rule-free (the kinds' meaning is fixed). Total:
 *   - a Submit control visible anywhere in the scope -> terminal (G3 territory, never click);
 *   - kind 'review' -> ok (it leads to a distinct Review screen);
 *   - kind 'next' -> ok ONLY when every progress value read from the scope is a finite number, they all
 *     agree (spread of at most 1 point), and the value is below 100;
 *   - anything else (no progress signal, progress at or above 100, disagreeing or NaN values, no kind) ->
 *     terminal. A terminal verdict never clicks; the caller stops with uncertain_last_step.
 * @param {{ buttonKind: 'next'|'review'|null|string, progressValues: number[], submitVisible: boolean }} input
 * @returns {{ ok: true, reason: 'progress_below_100'|'review_button' } | { ok: false, reason: 'uncertain_last_step' }}
 */
export function checkNotLastStep(input) {
  if (!input || typeof input !== 'object') return { ok: false, reason: 'uncertain_last_step' };
  if (input.submitVisible) return { ok: false, reason: 'uncertain_last_step' };
  if (input.buttonKind === 'review') return { ok: true, reason: 'review_button' };
  if (input.buttonKind !== 'next') return { ok: false, reason: 'uncertain_last_step' };
  const values = Array.isArray(input.progressValues) ? input.progressValues : [];
  if (values.length === 0) return { ok: false, reason: 'uncertain_last_step' };
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, reason: 'uncertain_last_step' };
  }
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  if (hi - lo > 1) return { ok: false, reason: 'uncertain_last_step' };
  if (hi >= 100 || lo < 0) return { ok: false, reason: 'uncertain_last_step' };
  return { ok: true, reason: 'progress_below_100' };
}

/**
 * Classify the page state around the form scope. Total, first match wins:
 *   0. unusable rules -> 'submit_visible' (fail closed: no clicks, no finish). The optional rules
 *      (alreadyApplied, sessionTimeout, authLost.text) are skipped when ABSENT and fail closed the same
 *      way when present but malformed.
 *   1. 'sent'      -- R.sent anywhere (G5: unexpected_submit).
 *   2. 'challenge' -- R.challengeText in page or scope text, or R.challengeUrl on the URL (G11).
 *   3. 'already_applied' -- R.alreadyApplied in page or scope text (v2 A10).
 *   4. 'session_timeout' -- R.sessionTimeout in page or scope text (v2 A11).
 *   5. 'auth_lost' -- a sign-in/create-account panel on the page (s.authGatePresent) or R.authLost.text.
 *   6. 'password_field' -- a password-like input anywhere on the page (v2 A7: the session stops).
 *   7. 'no_dialog' -- no form scope on the page.
 *   8. 'review'    -- an R.reviewHeader header AND a visible Submit control (G3: no clicks).
 *   9. 'submit_visible' -- a visible Submit control without the header (terminal: no clicks).
 *  10. 'form'      -- anything else inside the scope.
 * `submitVisible` is computed by the caller with isSubmitMarked over every visible scope button plus any
 * visible scope element carrying a submit-marked data-* attribute (amended A3b).
 * @param {{ dialogPresent: boolean, headerTexts: string[], submitVisible: boolean, dialogText: string, pageText: string, url: string, authGatePresent?: boolean, passwordPresent?: boolean }} s
 * @param {AssistedRules|null|undefined} R
 * @returns {{ kind: 'sent'|'challenge'|'already_applied'|'session_timeout'|'auth_lost'|'password_field'|'no_dialog'|'review'|'submit_visible'|'form' }}
 */
export function classifyStep(s, R) {
  const rx = (/** @type {any} */ spec) => {
    if (!spec || typeof spec !== 'object' || typeof spec.source !== 'string' || !spec.source) return null;
    try {
      return new RegExp(spec.source, typeof spec.flags === 'string' ? spec.flags : '');
    } catch {
      return null;
    }
  };
  const rulesOk = Boolean(R && typeof R === 'object');
  const sentRe = rulesOk ? rx(/** @type {any} */ (R).sent) : null;
  const challengeTextRe = rulesOk ? rx(/** @type {any} */ (R).challengeText) : null;
  const challengeUrlRe = rulesOk ? rx(/** @type {any} */ (R).challengeUrl) : null;
  const reviewHeaderRe = rulesOk ? rx(/** @type {any} */ (R).reviewHeader) : null;
  if (!sentRe || !challengeTextRe || !challengeUrlRe || !reviewHeaderRe) return { kind: 'submit_visible' };
  const anyR = /** @type {any} */ (R);
  /** Optional rule: undefined when absent, null when present but unusable (fail closed). */
  const opt = (/** @type {any} */ spec) => (spec === undefined ? undefined : rx(spec));
  const alreadyRe = opt(anyR.alreadyApplied);
  const timeoutRe = opt(anyR.sessionTimeout);
  const authText = anyR.authLost === undefined ? undefined : (anyR.authLost && typeof anyR.authLost === 'object' ? rx(anyR.authLost.text) : null);
  if (alreadyRe === null || timeoutRe === null || authText === null) return { kind: 'submit_visible' };
  if (!s || typeof s !== 'object') return { kind: 'no_dialog' };
  const dialogText = typeof s.dialogText === 'string' ? s.dialogText : '';
  const pageText = typeof s.pageText === 'string' ? s.pageText : '';
  const url = typeof s.url === 'string' ? s.url : '';
  if (sentRe.test(dialogText) || sentRe.test(pageText)) return { kind: 'sent' };
  if (challengeUrlRe.test(url) || challengeTextRe.test(pageText) || challengeTextRe.test(dialogText)) return { kind: 'challenge' };
  if (alreadyRe && (alreadyRe.test(pageText) || alreadyRe.test(dialogText))) return { kind: 'already_applied' };
  if (timeoutRe && (timeoutRe.test(pageText) || timeoutRe.test(dialogText))) return { kind: 'session_timeout' };
  if (s.authGatePresent === true || (authText && (authText.test(pageText) || authText.test(dialogText)))) return { kind: 'auth_lost' };
  if (s.passwordPresent === true) return { kind: 'password_field' };
  if (!s.dialogPresent) return { kind: 'no_dialog' };
  const submitVisible = s.submitVisible === true;
  const headers = Array.isArray(s.headerTexts) ? s.headerTexts : [];
  const reviewHeader = headers.some((h) => typeof h === 'string' && reviewHeaderRe.test(h));
  if (reviewHeader && submitVisible) return { kind: 'review' };
  if (submitVisible) return { kind: 'submit_visible' };
  return { kind: 'form' };
}

/**
 * G7: after upload (and again at finish), exactly one resume card is selected and it is the uploaded
 * file, compared by exact name after whitespace collapse only (no fuzzy or prefix matching: LinkedIn's
 * "a (1).docx" rename is a mismatch, never a pass). Rule-free.
 * @param {Array<{ name: string, selected: boolean }>} cards
 * @param {string} expectedName
 * @returns {{ ok: boolean, reason: null|'uploaded_not_found'|'uploaded_not_selected'|'multiple_selected' }}
 */
export function verifyResumeCards(cards, expectedName) {
  const clean = (/** @type {unknown} */ s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
  const list = Array.isArray(cards) ? cards : [];
  const want = clean(expectedName);
  const selected = list.filter((c) => c && c.selected);
  if (selected.length > 1) return { ok: false, reason: 'multiple_selected' };
  const mine = list.filter((c) => c && clean(c.name) === want);
  if (!want || mine.length === 0) return { ok: false, reason: 'uploaded_not_found' };
  if (selected.length === 0 || clean(selected[0].name) !== want) return { ok: false, reason: 'uploaded_not_selected' };
  return { ok: true, reason: null };
}

/**
 * Step-bar progress (Workday, spec v1 clause 3, v2 A2): turn the visible step labels and the active step
 * into the progress value checkNotLastStep consumes. Rule-free and total:
 *   - no labels -> [] (no progress signal: terminal);
 *   - one label -> [100] (the only step is the last one: terminal);
 *   - a readable active index (an integer inside the label list) -> 100 on the last step, otherwise a
 *     value strictly below 100;
 *   - no readable active index (A2 fallback) -> the page header must equal exactly one step label after
 *     the same normalization; that label's position decides as above. No match, or two or more matches,
 *     -> [] (uncertain_last_step). So Next is only ever allowed with a FOLLOWING step label visible.
 * @param {{ labels: string[], active: number|null, headerTexts: string[] }} input
 * @returns {number[]}
 */
export function stepBarProgress(input) {
  const norm = (/** @type {unknown} */ s) => (typeof s !== 'string' ? '' : s.normalize('NFKC')
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim()
    .replace(/^(?:(?:current|completed) )?step \d+ of \d+\s*/g, '')
    .replace(/[\s.,;:!?…>›→»*]+$/g, '')
    .trim());
  if (!input || typeof input !== 'object') return [];
  const labels = Array.isArray(input.labels) ? input.labels.map(norm) : [];
  const n = labels.length;
  if (n === 0) return [];
  if (n === 1) return [100];
  const at = (/** @type {number} */ i) => (i >= n - 1 ? 100 : Math.floor((i * 100) / (n - 1)));
  if (Number.isInteger(input.active) && /** @type {number} */ (input.active) >= 0 && /** @type {number} */ (input.active) < n) return [at(/** @type {number} */ (input.active))];
  const headers = (Array.isArray(input.headerTexts) ? input.headerTexts : []).map(norm).filter((h) => h.length > 0);
  const hits = labels.map((l, i) => (l && headers.includes(l) ? i : -1)).filter((i) => i >= 0);
  if (hits.length !== 1) return [];
  return [at(hits[0])];
}

/**
 * Textual step indicator (company_site): the only positive not-last-step signal for a profile with
 * progress.mode 'stepText'. Reads "step N of M" out of the page text. Total, rule-free:
 *   - no match, or matches that disagree on N or M (a second, unrelated "step 1 of 4"), -> [];
 *   - M below 2, N below 1, or N at or above M (the last step) -> [];
 *   - otherwise one value strictly below 100.
 * A bare progress bar or a percentage never reaches here, so it never qualifies.
 * @param {string[]} texts
 * @returns {number[]}
 */
export function stepTextProgress(texts) {
  const list = Array.isArray(texts) ? texts : [];
  /** @type {string[]} */
  const seen = [];
  for (const t of list) {
    if (typeof t !== 'string') continue;
    const re = /\bstep\s+(\d{1,3})\s+of\s+(\d{1,3})\b/gi;
    let m;
    while ((m = re.exec(t.normalize('NFKC'))) !== null) {
      const k = `${Number(m[1])}/${Number(m[2])}`;
      if (!seen.includes(k)) seen.push(k);
    }
  }
  if (seen.length !== 1) return [];
  const [n, total] = seen[0].split('/').map(Number);
  if (!(total >= 2) || !(n >= 1) || n >= total) return [];
  return [Math.floor((n * 100) / total)];
}

/**
 * PR-S (company_site, profile progress.ariaStepBar): read an ARIA step bar (aria-current="step" inside a
 * list of step items) and turn it into the progress value stepBarProgress yields. A SAFETY GATE; the
 * default is refuse ([]). It uses only DOM reads (no clicks) and must stay self-contained: it is shipped
 * into the page as source text. Rules:
 *   - candidates: visible elements whose aria-current, trimmed and lowercased, is "step", with no
 *     aria-hidden="true" on themselves or any ancestor; EXACTLY ONE is required, else [];
 *   - veto first: a current label that names a submit-like step (review, submit, confirm, complete,
 *     finish, done, summary, sign, attest, certify, acknowledg, authoriz, preview, verif, finaliz, send;
 *     word starts) yields [100] even if the rest of the bar is malformed;
 *   - list: the nearest ul, ol, [role=list] or [role=tablist] ancestor (its own role=presentation is
 *     ignored). It must contain no <p> (not a prose instruction list). Items: its li descendants (plus
 *     [role=tab] for a tablist), minus aria-hidden="true" elements and elements under an aria-hidden
 *     ancestor; the current element is always kept;
 *   - [] when: fewer than 3 items, an empty label, two items with the same folded text (carousel
 *     clones), or the current element is not among the items;
 *   - [100] when the item AFTER the current one names a confirmation or completion step;
 *   - otherwise stepBarProgress({labels, active: <integer index>, headerTexts: []}), which is below 100 for
 *     any non-last item.
 * @param {any} doc  document-like: querySelectorAll
 * @param {(el: any) => boolean} isVisible
 * @returns {number[]}
 */
export function gatherAriaStepBar(doc, isVisible) {
  try {
    if (!doc || typeof doc.querySelectorAll !== 'function' || typeof isVisible !== 'function') return [];
    const fold = (/** @type {unknown} */ s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().toLowerCase();
    const attr = (/** @type {any} */ el, /** @type {string} */ k) => fold(el.getAttribute(k));
    const hiddenUp = (/** @type {any} */ el) => {
      for (let n = el.parentElement; n; n = n.parentElement) if (attr(n, 'aria-hidden') === 'true') return true;
      return false;
    };
    const terminalNow = /\b(?:review|submit|confirm|complete|finish|done|summary|sign|attest|certify|acknowledg|authori[sz]|preview|verif|finali[sz]|send)/i;
    const terminalNext = /\b(?:confirm|complete|thank|done|submitted|finish|finali[sz]|send|attest|certify|acknowledg|authori[sz])/i;
    const cands = Array.from(doc.querySelectorAll('[aria-current]')).filter((/** @type {any} */ el) =>
      attr(el, 'aria-current') === 'step' && attr(el, 'aria-hidden') !== 'true' && !hiddenUp(el) && isVisible(el));
    if (cands.length !== 1) return [];
    const cur = /** @type {any} */ (cands[0]);
    if (terminalNow.test(fold(cur.textContent))) return [100];
    /** @type {any} */
    let list = null;
    for (let n = cur.parentElement; n; n = n.parentElement) {
      const tag = String(n.tagName || '').toLowerCase();
      const role = attr(n, 'role');
      if (tag === 'ul' || tag === 'ol' || role === 'list' || role === 'tablist') { list = n; break; }
    }
    if (!list) return [];
    if (list.querySelectorAll('p').length > 0) return [];
    const tabs = attr(list, 'role') === 'tablist';
    const items = Array.from(list.querySelectorAll(tabs ? 'li,[role="tab"]' : 'li')).filter((/** @type {any} */ el) =>
      el === cur || (attr(el, 'aria-hidden') !== 'true' && !hiddenUp(el)));
    if (items.length < 3) return [];
    const texts = items.map((/** @type {any} */ el) => fold(el.textContent));
    if (texts.some((t) => t === '')) return [];
    if (new Set(texts).size !== texts.length) return [];
    const idx = items.indexOf(cur);
    if (!Number.isInteger(idx) || idx < 0) return [];
    if (idx + 1 < texts.length && terminalNext.test(texts[idx + 1])) return [100];
    return stepBarProgress({ labels: texts, active: idx, headerTexts: [] });
  } catch {
    return [];
  }
}

/**
 * PR-S: combine the textual and the ARIA step signals for company_site. Total; the default is refuse ([]):
 *   - bad input -> [];
 *   - any bar value at or above 100 (or not a finite number) is a VETO -> [100], even when "step N of M"
 *     text gives a lower value;
 *   - "step N of M" text present but stepTextProgress returns [] -> [];
 *   - the text gives a value -> that value (the text wins over the bar);
 *   - the bar is exactly one finite value in [0, 100) -> that value;
 *   - otherwise -> [] (a percentage progress bar alone never counts).
 * @param {{ texts: string[], bar: number[] }} input
 * @returns {number[]}
 */
export function companyStepProgress(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.texts) || !Array.isArray(input.bar)) return [];
  const bar = input.bar;
  if (bar.length > 1) return [];
  if (bar.length === 1) {
    const b = bar[0];
    if (typeof b !== 'number' || !Number.isFinite(b) || b >= 100 || b < 0) return [100];
  }
  const textual = stepTextProgress(input.texts);
  if (textual.length > 0) return textual;
  const hasStepText = input.texts.some((t) => typeof t === 'string' && /\bstep\s+\d{1,3}\s+of\s+\d{1,3}\b/i.test(t.normalize('NFKC')));
  if (hasStepText) return [];
  return bar.length === 1 ? [bar[0]] : [];
}

/**
 * Fingerprint fallback for the value-setting ops ONLY (fill_text, select, radio, checkbox). Called when the
 * element at the ref's index lacks the ref's fingerprint (hidden controls come and go between snapshots and
 * shift positional indexes). `entries` is the scope list in order: { fp, visible }. Exactly one entry with
 * the fingerprint wins; otherwise exactly one VISIBLE one wins; anything else is refused (-1). Total: a
 * malformed input maps to -1. Never used for advance, clicks, or navigation (those stay strict).
 * @param {unknown} entries
 * @param {unknown} fp
 * @returns {number} index into entries, or -1
 */
export function pickFingerprintMatch(entries, fp) {
  if (!Array.isArray(entries) || typeof fp !== 'string' || fp === '') return -1;
  /** @type {number[]} */
  const all = [];
  /** @type {number[]} */
  const vis = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== 'object' || e.fp !== fp) continue;
    all.push(i);
    if (e.visible === true) vis.push(i);
  }
  if (all.length === 1) return all[0];
  if (vis.length === 1) return vis[0];
  return -1;
}

/**
 * Body-fallback scope choice (company_site): with scope.bodyFallback true, exactly one visible container match
 * is the scope and anything else is the whole page body, so a page with visible inputs never has no scope.
 * Null when the profile does not opt in (the caller keeps its own class/header or anyContainer path).
 * @param {any} sc the profile's scope rules
 * @param {number} matchCount visible containers matching sc.containerSelector
 * @returns {'single'|'body'|null}
 */
export function pickBodyFallbackScope(sc, matchCount) {
  if (!sc || typeof sc !== 'object' || sc.bodyFallback !== true) return null;
  return matchCount === 1 ? 'single' : 'body';
}

/**
 * A label that LEADS with a required marker (`*Name`, `  * Name`): required, like a trailing `*`. Only an
 * ASCII `*` after optional whitespace counts (the label key strips the same leading [ *] run). Self-contained
 * (injected into the page by source text).
 * @param {unknown} label
 * @returns {boolean}
 */
export function hasLeadingRequiredStar(label) {
  return typeof label === 'string' && /^\s*\*/.test(label);
}

/**
 * PR-R: which visible file input is the resume slot. A TOTAL classification of every candidate into 'other',
 * 'resume' or 'unknown' (unknown is the default; malformed input is unknown). Self-contained (injected into the
 * page by source text). A candidate is { own, parent, heading }: the page supplies the texts, this decides.
 *   - own: the first non-empty of label[for], the closest enclosing label, aria-label;
 *   - parent: the input's parent element text (capped at 200 by the page), used ONLY when own is empty or
 *     generic (only the words upload, choose, select, browse, attach, file(s), drop, drag, here, or, and, a, your);
 *   - heading: the nearest preceding heading;
 *   - headingAdjacent: false when another file input (visible or hidden) lies between that heading and this input, in which case the
 *     heading may not supply "resume" (it still counts for the other test).
 * other: the effective own text matches additional|attachments?|cover letter|supporting|portfolio|transcript, or the
 * heading matches additional (attachments|documents|files)|cover letter|supporting|portfolio|transcript (a bare
 * "attachments" or "additional" applies to own text only). other beats resume, always (an input labeled "Upload CV" under "Additional Attachments" is other).
 * resume: not other, and the effective own text matches resume|cv|curriculum vitae; the heading may supply it ONLY
 * when the effective own text is empty or generic.
 * `strict` (company_site): upload only when exactly one candidate is resume; otherwise stop (no_resume_upload).
 * Not strict (other profiles): today's single-input rule, but never onto an other input.
 * @param {unknown} candidates
 * @param {boolean} strict
 * @returns {{ index: number, reason: null|'no_resume_upload', classes: Array<'other'|'resume'|'unknown'> }}
 */
export function pickResumeFileInput(candidates, strict) {
  const GENERIC = ['upload', 'choose', 'select', 'browse', 'attach', 'file', 'files', 'drop', 'drag', 'here', 'or', 'and', 'a', 'your'];
  const clean = (/** @type {unknown} */ s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
  const generic = (/** @type {string} */ s) => s.toLowerCase().split(/[\s\p{P}\p{S}]+/u).filter(Boolean).every((t) => GENERIC.includes(t));
  // Unicode lookarounds, not \b (JS \b treats e-acute as a non-word character). The u flag and \p{L} are supported by
  // the in-page Chromium engine.
  const otherOwn = /(?<![\p{L}\p{N}])(additional|attachments?|cover letter|supporting|portfolio|transcript)(?![\p{L}\p{N}])/iu;
  const otherHead = /(?<![\p{L}\p{N}])(additional\s+(attachments?|documents?|files?)|cover letter|supporting|portfolio|transcript)(?![\p{L}\p{N}])/iu;
  const resumeRe = /(?<![\p{L}\p{N}])(r[eé]sum[eé]|cv|curriculum vitae)(?![\p{L}\p{N}])/iu;
  const list = Array.isArray(candidates) ? candidates : [];
  /** @type {Array<'other'|'resume'|'unknown'>} */
  const classes = list.map((cand) => {
    const o = cand && typeof cand === 'object' ? /** @type {any} */ (cand) : {};
    const own = clean(o.own);
    const parent = clean(o.parent);
    const heading = clean(o.heading);
    // L-C: another visible file input between the heading and this candidate means the heading is not about it;
    // only an explicit false counts (an absent flag keeps the old behavior).
    const headingReaches = o.headingAdjacent !== false;
    const eff = generic(own) && parent && !generic(parent) ? parent : own;
    if (otherOwn.test(eff) || otherHead.test(heading)) return 'other';
    if (resumeRe.test(eff) || (headingReaches && generic(eff) && resumeRe.test(heading))) return 'resume';
    return 'unknown';
  });
  if (strict === true) {
    const hits = classes.map((k, i) => (k === 'resume' ? i : -1)).filter((i) => i >= 0);
    return hits.length === 1 ? { index: hits[0], reason: null, classes } : { index: -1, reason: 'no_resume_upload', classes };
  }
  return classes.length === 1 && classes[0] !== 'other' ? { index: 0, reason: null, classes } : { index: -1, reason: 'no_resume_upload', classes };
}

/** The functions the driver injects into the page by source text (see the module doc comment). */
export const PAGE_GUARD_FUNCTIONS = Object.freeze([normalizeName, isSubmitMarked, classifyAdvanceButton, checkNotLastStep, classifyStep, verifyResumeCards, stepBarProgress, stepTextProgress, gatherAriaStepBar, companyStepProgress, pickFingerprintMatch, pickBodyFallbackScope, hasLeadingRequiredStar, pickResumeFileInput]);
