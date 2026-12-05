// @ts-check
/**
 * Scripted rules around the company_site page classifier (src/apply/page-classifier.js). Pure and total:
 * the model picks a class and a control, these rules decide whether the click is allowed and whether a
 * "closed" verdict is believed. The model never gets a way past them.
 */

/** At most this many clicks while looking for the application form; the next no-form read parks no_form. */
export const MAX_PAGE_STEPS = 3;

const normText = (/** @type {unknown} */ s) => String(s ?? '').normalize('NFC').toLowerCase();

const REFUSE_RE = /(?<![\p{L}\p{N}_])(?:submit|send|finish|confirm)(?![\p{L}\p{N}_])/u;

/**
 * A control whose name, aria-label, value, or title is a submit-like word is never clicked here (NFC,
 * case-insensitive, whole word). `labels` is every name source of the control.
 * @param {unknown} labels
 * @returns {boolean} true = refuse the click
 */
export function refuseControl(labels) {
  const list = Array.isArray(labels) ? labels : [labels];
  return list.some((l) => REFUSE_RE.test(normText(l)));
}

const CLOSED_TEXT_RE = /(?<![\p{L}\p{N}_])(?:no longer|closed|expired|filled|not accepting)(?![\p{L}\p{N}_])/u;
export const APPLY_LIKE_RE =/(?<![\p{L}\p{N}_])apply(?![\p{L}\p{N}_])|start (?:an? )?application/u;

/** @param {unknown} text */
export function closedTextMatches(text) {
  return CLOSED_TEXT_RE.test(normText(text));
}

/**
 * The scripted half of the dual-signal dead rule: closed wording on the page AND no Apply-like control.
 * (The no-form half is the caller's: it only asks on a page with no application form.)
 * @param {{ text?: unknown, controls?: Array<{ labels?: unknown, name?: unknown }> }} p
 */
export function scriptedClosedAgrees(p) {
  if (!closedTextMatches(p.text)) return false;
  for (const c of p.controls ?? []) {
    const parts = [...(Array.isArray(c.labels) ? c.labels : []), c.name];
    if (parts.some((l) => APPLY_LIKE_RE.test(normText(l)))) return false;
  }
  return true;
}
