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

/** @typedef {'identifier'|'sign_in'|'create'|'code'|'profile'|'unclear'} AccountFormClass */

const CODE_MARKER_RE = /one-time|(?<![a-z])otp(?![a-z])|verification|security code|passcode/i;
const CREATE_TEXT_RE = /create|register|sign up|join/i;
const CHANGE_PASSWORD_RE = /change\s+password/i;
const NEXT_RE = /^(?:next|continue)\b[^a-z0-9]*$/i;
const NOT_IDENTIFIER_RE = /alert|newsletter|subscribe|talent|community|notify/i;
const EMAIL_RE = /e-?mail/i;
const IDENTIFIER_SOURCES = new Set(['login_wall', 'account_wall', 'apply_form_no_file']);

/** A third-party sign-in control ("Continue with Google", "Sign in with Microsoft"): never counted, never clicked. */
// Total classification, failure as default: any control whose text contains a provider word as a whole word is third-party, whatever words surround it
// ("Create account via Google", "Google sign-in"). A false exclusion only parks the run, the safe direction.
// Strong names are filtered anywhere as whole words. Weak names (x, workday, sso) are
// ordinary words in employer flows ("Step 1 of X", "Next: Workday details"), so they are
// filtered only in a "with/using/via/through (your) <weak> (account)" phrase or when alone.
const STRONG_PROVIDERS = 'google|gmail|microsoft|outlook|linkedin|apple|facebook|okta|yahoo|github|amazon|indeed|twitter';
const WEAK_PROVIDERS = 'x|workday|sso';
export const THIRD_PARTY_RE = new RegExp(
  `\\b(?:${STRONG_PROVIDERS})\\b|\\b(?:with|using|via|through)\\s+(?:your\\s+)?(?:${WEAK_PROVIDERS})(?:\\s+account)?\\b|^\\s*(?:${WEAK_PROVIDERS})\\s*$`,
  'i',
);
const SIGN_IN_MARK_RE = /sign in|log in|login|reset|forgot|recover/i;
export const FIRST_NAME_RE = /first[\s_-]*name|given[\s_-]*name|fname/i;
export const LAST_NAME_RE = /last[\s_-]*name|family[\s_-]*name|surname|lname/i;
const PROFILE_FIELD_RE = /name|phone|mobile|tel\b|telephone/i;
const CONSENT_RE = /consent|privacy|agree|terms/i;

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
 * @param {{ source?: 'login_wall'|'revealed_no_form'|'account_wall'|'apply_form_no_file', profile?: boolean, formId?: string, path?: string, gated?: boolean }} [opts] the park point that called; formId and path (the picked form's id and the page URL path) also feed the not-identifier check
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
    // A checkbox whose label mentions email ("I agree to receive emails") is not an email input.
    const emails = fields.filter((x) => x.type !== 'checkbox' && isEmail(x)).length;
    const allControls = Array.isArray(f.controls) ? f.controls.map((c) => String(c?.text ?? '')) : [];
    // Third-party sign-in buttons beside the form are not part of it: they never count as a Next, a mark or a second form.
    const controls = allControls.filter((t) => !THIRD_PARTY_RE.test(t));
    const headings = Array.isArray(f.headings) ? f.headings.map((h) => String(h ?? '')) : [];

    if (fields.some(isCodeField)) return 'code';

    // A follow-on profile form: name and phone fields, a consent line, no email and no password. It is an application-style
    // form, not a credential form: the account step hands it back to the page loop (it never fills or submits it).
    // Only a step after an account attempt (or a null source) may be a profile form; an application form never is.
    if (opts.profile === true && emails === 0 && passwords === 0 && newPasswords === 0 && !s.hasFileInput && fields.length >= 2
      && fields.some((x) => FIRST_NAME_RE.test(fieldText(x))) && fields.some((x) => LAST_NAME_RE.test(fieldText(x)))
      && fields.every((x) => x.type === 'tel' || x.type === 'checkbox' || PROFILE_FIELD_RE.test(fieldText(x)))
      && CONSENT_RE.test(String(f.text ?? ''))
      && !controls.some((t) => SIGN_IN_MARK_RE.test(t))) return 'profile';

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
      // One Next, or no control at all (a Next that stays hidden until an email is typed); any other control is not an identifier form.
      const nexts = controls.filter((t) => NEXT_RE.test(t.trim())).length;
      if (!(nexts === 1 || (nexts === 0 && controls.length === 0))) return 'unclear';
      if (NOT_IDENTIFIER_RE.test(String(f.action ?? '')) || NOT_IDENTIFIER_RE.test(String(opts.formId ?? '')) || NOT_IDENTIFIER_RE.test(String(opts.path ?? '')) ||fields.some((x) => NOT_IDENTIFIER_RE.test(fieldText(x)))) return 'unclear';
      return 'identifier';
    }
    return 'unclear';
  } catch {
    return 'unclear';
  }
}
