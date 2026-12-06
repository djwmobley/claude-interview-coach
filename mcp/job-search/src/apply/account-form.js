// @ts-check
/**
 * Employer-site account form classifier (PR C1). Pure: it reads the snapshot cap.accountFormState() returns
 * (that read counts password inputs and never reads a password value) and names the form.
 *
 *   'code' | 'create' | 'sign_in' | 'identifier' | 'unclear'
 *
 * 'unclear' is the default and means the caller parks account_form_unclear. Precedence: code, then create,
 * then sign_in, then identifier. More than one visible form is unclear. Only the call sites that already
 * park (login_wall, revealed_no_form, account_wall) may call this, never a page that shows an application
 * form; from revealed_no_form an identifier form is unclear (spec B5).
 *
 * Snapshot shape (see ACCOUNT_FORM_STATE_FN in apply-capability.js):
 *   { formCount, hasFileInput, forms: [{ action, text, headings[], controls: [{ text }], passwordCount,
 *     newPasswordCount, fields: [{ type, autocomplete, name, id, label, placeholder, maxlength, inputmode, required }] }] }
 * `fields` excludes password and file inputs.
 */

/** @typedef {'identifier'|'sign_in'|'create'|'code'|'unclear'} AccountFormClass */

const CODE_MARKER_RE = /one-time|(?<![a-z])otp(?![a-z])|verification|security code|passcode/i;
const CREATE_TEXT_RE = /create|register|sign up|join/i;
const CHANGE_PASSWORD_RE = /change\s+password/i;
const NEXT_RE = /^(?:next|continue)\b[^a-z0-9]*$/i;
const NOT_IDENTIFIER_RE = /alert|newsletter|subscribe|talent|community|notify/i;
const EMAIL_RE = /e-?mail/i;
const IDENTIFIER_SOURCES = new Set(['login_wall', 'account_wall', 'apply_form_no_file']);

/** @param {any} f */
const fieldText = (f) => [f.label, f.name, f.id, f.placeholder].map((s) => String(s ?? '')).join(' ');
/** @param {any} f */
export const isEmail = (f) => String(f.type ?? '').toLowerCase() === 'email' || String(f.autocomplete ?? '').toLowerCase() === 'email' || EMAIL_RE.test(fieldText(f));

/**
 * A code field: an explicit one-time marker (autocomplete=one-time-code, or one-time, otp, verification,
 * security code or passcode in its name, id or label), AND maxlength 1 to 8 or inputmode=numeric. A bare
 * "code" (Zip code, Promo code) never qualifies.
 * @param {any} f
 */
export function isCodeField(f) {
  if (String(f.type ?? '').toLowerCase() === 'email') return false;
  const marker = String(f.autocomplete ?? '').toLowerCase() === 'one-time-code' || CODE_MARKER_RE.test(fieldText(f));
  if (!marker) return false;
  const ml = Number(f.maxlength);
  const short = f.maxlength !== null && f.maxlength !== undefined && Number.isFinite(ml) && ml >= 1 && ml <= 8;
  return short || String(f.inputmode ?? '').toLowerCase() === 'numeric';
}

/**
 * @param {unknown} snap the cap.accountFormState() result
 * @param {{ source?: 'login_wall'|'revealed_no_form'|'account_wall'|'apply_form_no_file', formId?: string, path?: string, gated?: boolean }} [opts] the park point that called; formId and path (the picked form's id and the page URL path) also feed the not-identifier check
 * @returns {AccountFormClass}
 */
export function classifyAccountForm(snap, opts = {}) {
  try {
    const s = /** @type {any} */ (snap);
    if (!s || typeof s !== 'object' || !Array.isArray(s.forms)) return 'unclear';
    if (s.formCount !== 1 || s.forms.length !== 1) return 'unclear';
    const f = s.forms[0];
    if (!f || typeof f !== 'object' || !Array.isArray(f.fields)) return 'unclear';
    const fields = f.fields;
    const passwords = Number(f.passwordCount) || 0;
    const newPasswords = Number(f.newPasswordCount) || 0;
    const emails = fields.filter(isEmail).length;
    const controls = Array.isArray(f.controls) ? f.controls.map((c) => String(c?.text ?? '')) : [];
    const headings = Array.isArray(f.headings) ? f.headings.map((h) => String(h ?? '')) : [];

    if (fields.some(isCodeField)) return 'code';

    // D2: sign_in and create each need exactly one visible email input.
    const createShaped = (emails === 1 && passwords === 2) || newPasswords >= 1;
    if (createShaped) {
      if (emails !== 1) return 'unclear';
      const marks = [...headings, ...controls];
      const named = marks.some((t) => CREATE_TEXT_RE.test(t));
      const changing = [...marks, String(f.text ?? '')].some((t) => CHANGE_PASSWORD_RE.test(t));
      return named && !changing ? 'create' : 'unclear';
    }

    if (emails === 1 && passwords === 1 && newPasswords === 0) return 'sign_in';

    if (emails === 1 && passwords === 0 && fields.length === 1 && (IDENTIFIER_SOURCES.has(String(opts.source)) || (opts.source === 'revealed_no_form' && opts.gated === true))) {
      if (s.hasFileInput) return 'unclear';
      if (controls.filter((t) => NEXT_RE.test(t.trim())).length !== 1) return 'unclear';
      if (NOT_IDENTIFIER_RE.test(String(f.action ?? '')) || NOT_IDENTIFIER_RE.test(String(opts.formId ?? '')) || NOT_IDENTIFIER_RE.test(String(opts.path ?? '')) ||fields.some((x) => NOT_IDENTIFIER_RE.test(fieldText(x)))) return 'unclear';
      return 'identifier';
    }
    return 'unclear';
  } catch {
    return 'unclear';
  }
}
