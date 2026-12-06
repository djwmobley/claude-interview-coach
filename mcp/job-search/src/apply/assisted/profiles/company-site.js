// @ts-check
/**
 * Assisted apply profile: an employer's own careers site (ats_type 'company_site'; PR A resolves unknown
 * careers hosts to it). Same shape as the Workday profile, so the same model-driven loop (snapshot, answer,
 * upload_resume, advance, finish) runs it. Differences, all fail-closed:
 *   - scope is the ONE visible form that holds a file or email input, else the page body; Next is allowed only with a textual
 *     "step N of M" indicator and N < M (no indicator or the last step: refused) and a visible Submit stops the session at the final step
 *     (uncertain_last_step with every field verified -> awaiting_submit). Damian clicks Submit himself;
 *   - the resume upload is confirmed by the file input's own file name (resumeCheck 'fileInput');
 *   - consent, sensitive-class, and label-policy rules come from src/apply/assisted/shared-policy.js, the
 *     same values Workday uses; a field with no data source parks (field-policy.js + answers.js), never
 *     invented.
 * Login walls, SSO, already-applied pages, and known-ATS landings are parked by the scripted prepare
 * (adapters/company-site.js) before the model ever runs.
 */
import { WORKDAY_RULES, WORKDAY_PROMPT } from './workday.js';
import { CONSENT_LABEL, SENSITIVE_LABEL, LABEL_POLICY } from '../shared-policy.js';

/** @template T @param {T} o @returns {T} */
function deepFreeze(o) {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/** The form scope: a form holding a file input. adapters/company-site.js proves exactly one such form is the application. */
export const COMPANY_SITE_FORM_SELECTOR = 'form:has(input[type="file"])';

/**
 * The filler's scope: the single visible form holding a file or email input; with none or several, the page
 * body (bodyFallback, easy-apply-driver.js findDialog), so hidden file inputs outside the form (Phenom) stay
 * reachable by label. Never null on a page with inputs. Other profiles do not set bodyFallback.
 */
export const COMPANY_SITE_SCOPE_SELECTOR = 'form:has(input[type="file"]), form:has(input[type="email"])';

const { nameDeny, dataDeny, sent, challengeText, challengeUrl, reviewHeader, alreadyApplied, sessionTimeout, appliedEvidence } = WORKDAY_RULES;

export const COMPANY_SITE_RULES = deepFreeze({
  advanceKinds: { next: ['next', 'continue'] },
  nameDeny, dataDeny, sent, challengeText, challengeUrl, reviewHeader, alreadyApplied, sessionTimeout, appliedEvidence,
  authLost: { selector: 'input[type="password"]', text: { source: 'sign in to (?:continue|apply)|please (?:sign|log) in|log in to (?:continue|apply)', flags: 'i' } },
  scope: { containerSelector: COMPANY_SITE_SCOPE_SELECTOR, anyContainer: false, bodyFallback: true },
  // Next or Continue is allowed ONLY with a textual "step N of M" indicator and N < M; a bare progress bar,
  // or no indicator, refuses Next (guard.js stepTextProgress -> checkNotLastStep -> uncertain_last_step).
  // PR-S: ariaStepBar also reads one aria-current="step" bar (guard.js gatherAriaStepBar -> companyStepProgress);
  // a bar value at or above 100 vetoes, and the text still wins when present.
  progress: { mode: 'stepText', ariaStepBar: true },
  skipUnlabeledHidden: true,
  // PR-R: upload only to the ONE visible file input classified as the resume slot (guard.js pickResumeFileInput).
  resumeSlot: 'strict',
});

export const COMPANY_SITE_CONTACT_LABELS = deepFreeze({
  'first name': 'first_name', 'given name': 'first_name',
  'last name': 'last_name', surname: 'last_name', 'family name': 'last_name',
  name: 'full_name', 'full name': 'full_name', 'your name': 'full_name',
  email: 'email', 'email address': 'email', 'e-mail': 'email',
  phone: 'phone', 'phone number': 'phone', mobile: 'phone',
  city: 'city', state: 'state', country: 'country',
  'postal code': 'postal_code', 'zip code': 'postal_code', zip: 'postal_code',
});

export const COMPANY_SITE_PROMPT = WORKDAY_PROMPT
  .replace('ONE Workday application', 'ONE employer careers-site application')
  .replace('When snapshot reports step "review", call action "finish" and stop.', 'When no field is left and a Submit control is the only way forward, call action "finish" and stop.');

export const COMPANY_SITE_PROFILE = deepFreeze({
  id: 'company_site',
  ats: 'company_site',
  label: 'Company site',
  rules: COMPANY_SITE_RULES,
  contactLabels: COMPANY_SITE_CONTACT_LABELS,
  consentLabel: CONSENT_LABEL,
  sensitiveLabel: SENSITIVE_LABEL,
  labelPolicy: LABEL_POLICY,
  stripRequiredMark: true,
  requireTargetCheck: true,
  /** Upload read-back: the file input's own file name must equal the file sent (assisted_apply.js). */
  resumeCheck: 'fileInput',
  /** Read-back compares the live DOM value to the ledger value: NFC, trimmed, case-insensitive (shared-policy.js foldReadback). */
  readbackFold: true,
  parkUnsupportedRequired: true,
  multiselectSearch: false,
  acceptPrefilledNonSensitive: false,
  uncertainLastStepIsSuccess: false,
  breakerKey: 'company_site',
  runTimeoutMinutes: 15,
  prompt: COMPANY_SITE_PROMPT,
  runnerToolName: 'assisted_apply',
  leaseEnv: 'JOBSEARCH_ASSISTED_APPLY_LEASE',
});
