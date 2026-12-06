// @ts-check
/**
 * Greenhouse apply adapter (apply pipeline slice 5, plan section 3). No account needed, a single-page
 * form: fill from ctx.profile, upload the linked resume/cover letter, answer screening questions from the
 * bank (auto-answer only 'learned'-tier matches; anything else parks with a screenshot), then hand the
 * final Submit to ctx.submit (src/apply/unattended-submit.js via src/apply/worker.js): the click-time
 * gate, the atomic submit marker, the single click, and the baseline-aware confirmation check all live
 * there, never in this adapter (unattended submit spec items 1-3, D1-D3).
 *
 * KNOWN LIMITATION (see the PR body's Blind Spots section): the CSS selectors below are this build's best
 * understanding of Greenhouse's application-form DOM, written and tested against a SCRIPTED FAKE page
 * (test/apply-adapters.test.js) and local HTML fixtures (test/unattended-submit-dom.test.js) -- they have
 * not been verified against a live boards.greenhouse.io page in this sandboxed environment. Greenhouse has
 * shipped more than one application-form UI generation ("Job Board 2.0" vs the classic embed) with
 * different markup. The FAILURE MODE if a selector is wrong is safe by construction, not silent:
 * `cap.waitFor(..., {optional: true})` returns null rather than guessing, and this adapter treats "the form
 * probe selector never matched" as `needs_human` (kind 'unrecognized_page') rather than proceeding to
 * fill/submit against a page it does not actually recognize.
 */
import { detectRecaptchaV3Script } from '../../browser/wall.js';
import { answerCustomFields, fillAndRecord, uploadAndRecord, uploadParkQuestion } from './form-fill.js';
import { CAPTCHA_SELECTOR, detectCaptcha, captchaPark } from '../captcha.js';
import { unattendedSubmitConfig } from '../submit-gate.js';

/** Selector contract this adapter targets. Grouped here (not inlined) so a future selector fix touches one place. */
export const SELECTORS = Object.freeze({
  formProbe: '#application_form, form[action*="submit_application"], form[data-qa="application-form"]',
  firstName: '#first_name, input[name="job_application[first_name]"]',
  lastName: '#last_name, input[name="job_application[last_name]"]',
  email: '#email, input[name="job_application[email]"]',
  phone: '#phone, input[name="job_application[phone]"]',
  resumeUpload: '#resume_upload_input, input[name="job_application[resume]"]',
  coverLetterUpload: '#cover_letter_upload_input, input[name="job_application[cover_letter]"]',
  captcha: CAPTCHA_SELECTOR,
  customFields: '[data-field-id], .application--field',
  submit: '#submit_app, button[type="submit"]',
});

/**
 * @param {string|null|undefined} fullName
 */
function splitName(fullName) {
  if (!fullName || !String(fullName).trim()) return { first: null, last: null };
  const parts = String(fullName).trim().split(/\s+/);
  if (parts.length === 1) return { first: parts[0], last: '' };
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
}

/** The security code prompt: one single-character input per code character (8 on Greenhouse). */
export const CODE_INPUT_SELECTOR = 'input[maxlength="1"]';
const CODE_INPUT_MIN = 6;
export const PROMPT_WAIT_MS = 5000;
export const PROMPT_STEP_MS = 500;
export const CODE_POLL_MS = 10000;
export const CODE_MAX_WAIT_MS = 180000;
export const CODE_KEY_MS = 150;

/**
 * Post-click hook for runGuardedSubmit (src/apply/unattended-submit.js): Greenhouse answers the first Submit
 * with a security code prompt and emails the code. When the prompt appears, read the code from Gmail
 * (ctx.gmailCode), type it, and click Submit once more through cap.clickSingle (the same application's
 * continuation: no second marker, no second cap slot). Returns undefined (no prompt: the existing
 * confirmation poll runs on the original baseline), { baseline } (code entered and Submit clicked again), or
 * { park } (park submit_unconfirmed; Submit is never clicked a third time).
 * @param {any} ctx
 * @returns {import('../unattended-submit.js').PostClickHook}
 */
export function makeSecurityCodeHook(ctx) {
  const codeProbe = { extras: [{ key: 'codeInputs', selector: CODE_INPUT_SELECTOR }] };
  return async ({ T, cap, baseline, loadConfig }) => {
    const peek = async () => {
      try {
        return await cap.pageState(codeProbe);
      } catch {
        return null;
      }
    };
    const promptShown = (/** @type {any} */ s) => Boolean(s && s.extras && s.extras.codeInputs && s.extras.codeInputs.count >= CODE_INPUT_MIN);
    const baseUrl = baseline && typeof baseline.url === 'string' ? baseline.url : '';

    // A2: up to 5 s in 500 ms steps for the prompt or a URL change; neither falls through to the poll.
    let prompt = false;
    for (let waited = 0; ; waited += PROMPT_STEP_MS) {
      const s = await peek();
      if (promptShown(s)) { prompt = true; break; }
      if (s && typeof s.url === 'string' && s.url !== baseUrl) return undefined;
      if (waited >= PROMPT_WAIT_MS) break;
      await ctx.sleep(PROMPT_STEP_MS);
    }
    if (!prompt) return undefined;

    // Poll Gmail every 10 s for up to 180 s.
    /** @type {string|null} */
    let code = null;
    for (let waited = 0; waited <= CODE_MAX_WAIT_MS; waited += CODE_POLL_MS) {
      const r = await ctx.gmailCode({ sentAfterMs: T.getTime() });
      if (!r || r.ok !== true) return { park: `the emailed security code could not be read (${String(r && r.reason ? r.reason : 'gmail unavailable').slice(0, 100)})` };
      if (r.code) { code = r.code; break; }
      if (waited + CODE_POLL_MS > CODE_MAX_WAIT_MS) break;
      await ctx.sleep(CODE_POLL_MS);
    }
    if (!code) return { park: 'the emailed security code did not arrive within 3 minutes' };

    // Type the code into the first single-character input with the keyboard, one key at a time.
    await cap.click(`${CODE_INPUT_SELECTOR} >> nth=0`);
    for (const ch of code) {
      await cap.press(`${CODE_INPUT_SELECTOR}:focus`, ch);
      await ctx.sleep(CODE_KEY_MS);
    }

    // A1: re-snapshot the baseline only here, after the code is typed and right before the second click.
    const fresh = await peek();
    if (!fresh) return { park: 'the page could not be read after the security code was typed' };
    if (!promptShown(fresh)) return undefined;

    // A3: re-read config; kill switch, Greenhouse disabled, or a config throw parks with no click.
    try {
      const usc = unattendedSubmitConfig(loadConfig());
      if (usc.enabled !== true || usc.ats.greenhouse !== true) return { park: 'unattended submit was switched off before the security code step; the second Submit was not clicked' };
    } catch {
      return { park: 'the config could not be read before the security code step; the second Submit was not clicked' };
    }

    const click = await cap.clickSingle(SELECTORS.submit, { names: null });
    if (!click.clicked) return { park: `the submit control changed at the security code step (${click.count} matches); the second Submit was not clicked` };
    return { baseline: fresh };
  };
}

export const greenhouse = {
  ats: 'greenhouse',
  requires: [],
  classifyOnly: false,
  /** Upload allow-class (amended spec): Greenhouse's own application form posts (including the resume
   * multipart field) directly to its own tenant-scoped board host -- no separate CDN/S3 upload host is
   * used by this ATS's direct-post-to-tenant flow as far as this build could determine without live
   * verification. Every registered Greenhouse host is included so a tenant landing on any of them still
   * gets a working upload allowlist. */
  uploadHosts: ['boards.greenhouse.io', 'job-boards.greenhouse.io', 'boards.eu.greenhouse.io', 'boards-api.greenhouse.io', 'my.greenhouse.io'],
  /**
   * @param {import('../apply-capability.js').ApplyCapability} cap
   * @param {any} ctx
   */
  async run(cap, ctx) {
    const formInfo = await cap.waitFor(SELECTORS.formProbe, { optional: true, timeoutMs: 15000 });
    if (!formInfo) {
      return { outcome: 'needs_human', pendingQuestion: { kind: 'unrecognized_page', label: 'Could not find the Greenhouse application form on this page.', page_url: ctx.applyUrl } };
    }

    // Captcha wall: frames and selectors via the shared detector, never solve.
    if (await detectCaptcha(cap, { selector: SELECTORS.captcha, sleep: ctx.sleep })) return captchaPark(cap, ctx);
    if (typeof formInfo.text === 'string' && detectRecaptchaV3Script(formInfo.text)) {
      return captchaPark(cap, ctx, 'A reCAPTCHA v3 script is present on this page; this is never solved automatically.');
    }

    /** @type {any[]} the fill ledger the click-time audit re-reads (src/apply/submit-gate.js auditForm) */
    const ledger = [];
    const { first, last } = splitName(ctx.profile.fullName);
    if (first !== null) await fillAndRecord(cap, ledger, { key: 'first_name', selector: SELECTORS.firstName, label: 'First name', value: first, source: 'contact' });
    if (last !== null) await fillAndRecord(cap, ledger, { key: 'last_name', selector: SELECTORS.lastName, label: 'Last name', value: last, source: 'contact' });
    if (ctx.profile.email) await fillAndRecord(cap, ledger, { key: 'email', selector: SELECTORS.email, label: 'Email', value: ctx.profile.email, source: ctx.profile.emailSource ?? 'contact' });
    if (ctx.profile.phone) await fillAndRecord(cap, ledger, { key: 'phone', selector: SELECTORS.phone, label: 'Phone', value: ctx.profile.phone, source: 'contact' });

    if (ctx.documents.resumePath) {
      const up = await uploadAndRecord(cap, ledger, { key: 'resume', selector: SELECTORS.resumeUpload, label: 'Resume', relPath: ctx.documents.resumePath });
      if (!up.name) {
        // The browser's own file input never registered a file: uploading is not confirmed even locally,
        // let alone over the (route-policy-gated) network request that follows. Never proceed to submit on
        // an unconfirmed upload -- that is exactly the "silently looks submitted" failure mode the amended
        // spec calls out.
        return { outcome: 'needs_human', pendingQuestion: uploadParkQuestion(ctx, up.reason) };
      }
    }
    if (ctx.documents.coverletterPath) {
      await uploadAndRecord(cap, ledger, { key: 'cover_letter', selector: SELECTORS.coverLetterUpload, label: 'Cover letter', relPath: ctx.documents.coverletterPath });
    }

    const questionResult = await answerCustomFields(cap, ctx, SELECTORS.customFields, ledger);
    if (questionResult.parked) {
      return { outcome: 'needs_human', pendingQuestion: questionResult.pendingQuestion };
    }

    // The click-time gate, the submit marker, the single click, and the confirmation check (D1, D2).
    return ctx.submit({ submitSelector: SELECTORS.submit, scopeSelector: SELECTORS.formProbe, ledger, onPostClick: makeSecurityCodeHook(ctx) });
  },
};
