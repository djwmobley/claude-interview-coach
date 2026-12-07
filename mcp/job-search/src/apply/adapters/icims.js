// @ts-check
/**
 * iCIMS apply adapter (apply pipeline slice 8). Unlike Workday/Dayforce, an iCIMS posting is normally
 * reachable as a guest, single-page application -- structurally closer to Greenhouse/Lever/SmartRecruiters
 * (slices 5-6) than to a wizard-with-account ATS. `requires: []` reflects that: this adapter never signs in
 * and never creates an account. Some tenants nonetheless present a MANDATORY sign-in/registration panel
 * before the form is reachable (an iCIMS configuration option, not the default); this adapter recognizes
 * only that blocking shape and parks for a human, rather than attempting to sign in itself -- there is no
 * designed credential flow here, so a stored credential is never read, and generatePassword()/credential
 * write are never called (spec: "Never call credential write or generatePassword").
 *
 * KNOWN LIMITATION (see the PR body's Blind Spots section, and read this before touching SELECTORS): the
 * CSS selectors below are this build's best understanding of iCIMS's public apply-page DOM, written and
 * tested against a SCRIPTED FAKE page (test/icims-adapter.test.js) -- they have NOT been verified against a
 * live *.icims.com tenant in this sandboxed environment (no real Chrome/network available here). Every
 * iCIMS tenant carries its own theme/branding and some custom field configuration; the shapes here are the
 * common public-apply pattern, not a guarantee for any specific tenant. The failure mode on a wrong
 * selector is safe by construction, exactly like every other adapter in this package:
 * `cap.waitFor(..., {optional: true})` returns null rather than guessing, and every branch below that
 * cannot recognize what it sees parks in needs_human ('unrecognized_page', 'credential', or 'question' as
 * appropriate) instead of proceeding against a page it does not actually recognize.
 */
import { answerCustomFields, fillAndRecord, uploadAndRecord, uploadParkQuestion } from './form-fill.js';
import { CAPTCHA_SELECTOR, detectCaptcha, captchaPark } from '../captcha.js';
import { ICIMS_FRAME_URLS } from '../apply-capability.js';

/** Settle time before the pre-upload captcha look (a late hCaptcha frame). */
const PRE_UPLOAD_SETTLE_MS = 1500;

/** Selector contract this adapter targets. Grouped here (not inlined) so a future selector fix touches one place. */
export const SELECTORS = Object.freeze({
  // A general page-loaded probe (NOT the auth gate) whose captured text is reused for the captcha check --
  // exactly workday.js's checkCaptcha(cap, ctx) single-probe pattern, run before the auth-gate check
  // even runs, so a captcha wall in front of a guest-reachable posting is caught either way.
  pageProbe: '[data-testid="icimsApplyPage"], .iCIMS_JobsTable, #icims_content_iframe, .icims-content, .iCIMS_MainWrapper',
  captcha: CAPTCHA_SELECTOR,
  // MANDATORY sign-in/registration gate ONLY -- a password input inside the page's single application
  // form, or an explicit blocking "you must sign in to apply" container. A merely-present, dismissible
  // "Sign In" header link (present on nearly every iCIMS page, optional, not part of the application form)
  // must NEVER match here: it carries no password input of its own and does not block the form underneath.
  authGate: '[data-testid="mandatorySignIn"], .icims-signin-required, .icims-mandatory-authwall, form:only-of-type input[type="password"][required]',
  firstName: '#firstName, input[name="firstName"]',
  lastName: '#lastName, input[name="lastName"]',
  email: '#email, input[name="email"]',
  phone: '#phone, input[name="phone"], input[name="phoneNumber"]',
  resumeUpload: '#resume, input[name="resume"], input[type="file"][name*="resume" i]',
  coverLetterUpload: '#coverLetter, input[name="coverLetter"]',
  // Fallback when none of the named resume inputs exist: the form's file input (the live iCIMS form has one).
  anyFileInput: 'input[type="file"]',
  customFields: '[data-testid="question-field"], .iCIMS_MainWrapper .question-field, [data-field-type]',
  submit: '#icims_submit_button, button[type="submit"]',
});

/**
 * Captcha check: the shared detectCaptcha DOM/frame probe. A reCAPTCHA v3 script alone is score-only and
 * never presents a challenge, so it does not park. Never solved, only detected.
 * @param {import('../apply-capability.js').ApplyCapability} cap
 * @param {any} ctx
 * @param {number} [settleMs] wait before reading frames (a captcha frame can arrive after the page probe)
 */
async function checkCaptcha(cap, ctx, settleMs = 0) {
  const captchaHit = await detectCaptcha(cap, { selector: SELECTORS.captcha, settleMs, sleep: ctx.sleep });
  if (captchaHit) {
    return captchaPark(cap, ctx);
  }
  return null;
}

/**
 * Fill whichever profile fields are present. Every fill is guarded by an optional probe first.
 * @param {import('../apply-capability.js').ApplyCapability} cap
 * @param {any} ctx
 * @param {any[]} ledger appended to in place (see the form fill module)
 */
async function fillProfileFieldsIfPresent(cap, ctx, ledger) {
  if (ctx.profile.fullName) {
    const parts = String(ctx.profile.fullName).trim().split(/\s+/);
    const first = parts[0] ?? '';
    const last = parts.length > 1 ? parts.slice(1).join(' ') : '';
    if (await cap.waitFor(SELECTORS.firstName, { optional: true, timeoutMs: 1500 })) await fillAndRecord(cap, ledger, { key: 'first_name', selector: SELECTORS.firstName, label: 'First name', value: first, source: 'contact' });
    if (await cap.waitFor(SELECTORS.lastName, { optional: true, timeoutMs: 1500 })) await fillAndRecord(cap, ledger, { key: 'last_name', selector: SELECTORS.lastName, label: 'Last name', value: last, source: 'contact' });
  }
  if (ctx.profile.email && await cap.waitFor(SELECTORS.email, { optional: true, timeoutMs: 1500 })) await fillAndRecord(cap, ledger, { key: 'email', selector: SELECTORS.email, label: 'Email', value: ctx.profile.email, source: ctx.profile.emailSource ?? 'contact' });
  if (ctx.profile.phone && await cap.waitFor(SELECTORS.phone, { optional: true, timeoutMs: 1500 })) await fillAndRecord(cap, ledger, { key: 'phone', selector: SELECTORS.phone, label: 'Phone', value: ctx.profile.phone, source: 'contact' });
}

/**
 * Upload the linked resume/cover letter. Never proceeds past an unconfirmed upload -- same guard as every
 * other adapter in this package.
 * @param {import('../apply-capability.js').ApplyCapability} cap
 * @param {any} ctx
 * @param {any[]} ledger appended to in place
 * @returns {Promise<{ ok: true } | { ok: false, pendingQuestion: any }>}
 */
async function uploadDocumentsIfPresent(cap, ctx, ledger) {
  if (ctx.documents.resumePath || ctx.documents.coverletterPath) {
    // iCIMS injects its hCaptcha frame late; settle, then look again right before the upload.
    const late = await checkCaptcha(cap, ctx, PRE_UPLOAD_SETTLE_MS);
    if (late) return { ok: false, pendingQuestion: late.pendingQuestion };
  }
  if (ctx.documents.resumePath) {
    // A named resume input when the form has one, else the form's file input. State 'attached': file inputs are often hidden.
    const named = await cap.waitFor(SELECTORS.resumeUpload, { optional: true, state: 'attached', timeoutMs: 3000 });
    const selector = named ? SELECTORS.resumeUpload : SELECTORS.anyFileInput;
    const up = await uploadAndRecord(cap, ledger, { key: 'resume', selector, label: 'Resume', relPath: ctx.documents.resumePath });
    if (!up.name) {
      return { ok: false, pendingQuestion: uploadParkQuestion(ctx, up.reason) };
    }
  }
  if (ctx.documents.coverletterPath) {
    await uploadAndRecord(cap, ledger, { key: 'cover_letter', selector: SELECTORS.coverLetterUpload, label: 'Cover letter', relPath: ctx.documents.coverletterPath });
  }
  return { ok: true };
}

export const icims = {
  ats: 'icims',
  requires: [],
  classifyOnly: false,
  uploadHosts: [],
  /**
   * @param {import('../apply-capability.js').ApplyCapability} cap
   * @param {any} ctx
   */
  async run(baseCap, ctx) {
    // The form lives in an iframe (in_iframe=1) and a later step swaps it for a /forms?module=Forms frame, so
    // every form action below resolves its frame fresh by URL on each call. The gate probe and captcha look
    // stay page-level. A capability without scopedTo (a test double) acts on the page as before.
    const cap = typeof baseCap.scopedTo === 'function' ? baseCap.scopedTo(ICIMS_FRAME_URLS) : baseCap;
    // (1) One gate probe, then the captcha check -- the
    // workday.js checkCaptcha(cap, ctx) single-probe pattern, run before the auth-gate check.
    const gate = await baseCap.waitFor(SELECTORS.pageProbe, { optional: true, timeoutMs: 15000 });
    if (!gate) {
      return { outcome: 'needs_human', pendingQuestion: { kind: 'unrecognized_page', label: 'Could not find the iCIMS apply page on this URL.', page_url: ctx.applyUrl } };
    }
    const captchaHit = await checkCaptcha(cap, ctx);
    if (captchaHit) return captchaHit;

    // (2) Mandatory-auth-panel probe. A dismissible "Sign In" header link never matches SELECTORS.authGate
    // (see its own doc comment), so it never trips this park. This adapter has no designed sign-in flow:
    // it never reads a stored credential and never calls credential write/generatePassword.
    const authPanel = await baseCap.waitFor(SELECTORS.authGate, { optional: true, timeoutMs: 3000 });
    if (authPanel) {
      return {
        outcome: 'needs_human',
        pendingQuestion: {
          kind: 'credential', target: ctx.credentials?.target ?? null, username: ctx.profile.email,
          label: 'This iCIMS posting requires signing in or registering before applying. Sign in manually, then resume.',
          page_url: ctx.applyUrl,
        },
      };
    }

    // (3) Document uploads first (refuse submit if unconfirmed): iCIMS parses the resume on upload and rewrites
    // the profile fields, so (4) the profile fill and its read-back must run AFTER the parser has finished.
    /** @type {any[]} the fill ledger the click-time audit re-reads */
    const ledger = [];
    const uploadResult = await uploadDocumentsIfPresent(cap, ctx, ledger);
    if (!uploadResult.ok) return { outcome: 'needs_human', pendingQuestion: uploadResult.pendingQuestion };
    await fillProfileFieldsIfPresent(cap, ctx, ledger);

    // (5) Screening questions via the bank; a compensation-family label is routed through
    // classifyCompensationLabel (src/apply/adapters/form-fill.js answerCustomFields) before the generic matcher ever runs.
    const questionResult = await answerCustomFields(cap, ctx, SELECTORS.customFields, ledger);
    if (questionResult.parked) {
      return { outcome: 'needs_human', pendingQuestion: questionResult.pendingQuestion };
    }

    // (6) The click-time gate, the submit marker, the single click, and the confirmation check all live in
    // ctx.submit (src/apply/unattended-submit.js); a missing submit control parks there (review check).
    return ctx.submit({ submitSelector: SELECTORS.submit, scopeSelector: SELECTORS.pageProbe, ledger, cap });
  },
};
