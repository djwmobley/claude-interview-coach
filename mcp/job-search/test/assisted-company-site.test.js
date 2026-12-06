// @ts-check
/**
 * company_site assisted filler (PR B). No DB, no browser: a fake apply capability drives prepare(), and the
 * shared field policy and guard are exercised with the company_site profile. Covers: guest form, login wall,
 * already-applied page, known ATS (landed, rerouted, new tab), deny-host redirect, a newsletter form beside
 * the real form, no answer source, read-back fold, final-step stop, and registry wiring.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { companySite, selectApplicationForm, classifyLanding } from '../src/apply/adapters/company-site.js';
import { ADAPTERS } from '../src/apply/adapters/index.js';
import { profileForAts } from '../src/apply/assisted/profiles/index.js';
import { COMPANY_SITE_PROFILE, COMPANY_SITE_FORM_SELECTOR, COMPANY_SITE_RULES } from '../src/apply/assisted/profiles/company-site.js';
import { WORKDAY_PROFILE, WORKDAY_CONSENT_LABEL, WORKDAY_SENSITIVE_LABEL, WORKDAY_LABEL_POLICY } from '../src/apply/assisted/profiles/workday.js';
import { CONSENT_LABEL, SENSITIVE_LABEL, LABEL_POLICY, foldReadback } from '../src/apply/assisted/shared-policy.js';
import { preResolvePolicy } from '../src/apply/assisted/field-policy.js';
import { resolveFieldAnswer } from '../src/apply/assisted/answers.js';
import { parseAnswerBank } from '../src/apply/answers.js';
import { classifyAdvanceButton, checkNotLastStep } from '../src/apply/assisted/guard.js';

const FORM_REAL = { id: 'apply', text: 'First name Last name Email Resume Upload Submit application', hasFile: true };
const NEWSLETTER = { id: 'news', text: 'Subscribe to our newsletter Email Subscribe', hasFile: false };

/**
 * @param {{ url?: string, text?: string, fields?: any[], forms?: Array<{ id: string, text: string, hasFile: boolean }>, captcha?: boolean, passwordFields?: number }} o
 */
function fakeCap(o = {}) {
  const forms = o.forms ?? [FORM_REAL];
  const cap = {
    signal: new AbortController().signal,
    applicationId: 1,
    async pageState() {
      return { url: o.url ?? 'https://careers.acme.example/jobs/123/apply', text: o.text ?? 'Apply for Director', fields: o.fields ?? [], passwordFields: o.passwordFields ?? 0 };
    },
    /** @param {string} sel @param {any} opts */
    async waitFor(sel, opts = {}) {
      if (sel === 'form') return forms.map((f) => ({ tagName: 'form', id: f.id, text: f.text }));
      if (sel === COMPANY_SITE_FORM_SELECTOR) return forms.filter((f) => f.hasFile).map((f) => ({ tagName: 'form', id: f.id, text: f.text }));
      return o.captcha && sel.includes('recaptcha') ? { tagName: 'iframe' } : null;
    },
    async screenshot() { return { relPath: 'x', absPath: 'x' }; },
  };
  return cap;
}

/** @param {Record<string, any>} [extra] */
function makeCtx(extra = {}) {
  /** @type {string[]} */
  const rescoped = [];
  return { applyUrl: 'https://careers.acme.example/jobs/123', sleep: async () => {}, rescope: (/** @type {string} */ h) => rescoped.push(h), rescoped, ...extra };
}

describe('company_site prepare: park rules', () => {
  test('guest form: ok, route policy re-scoped to the landed host', async () => {
    const ctx = makeCtx();
    const r = await companySite.prepare(/** @type {any} */ (fakeCap()), ctx);
    assert.equal(r.outcome, 'ok');
    assert.deepEqual(ctx.rescoped, ['careers.acme.example']);
  });

  test('login wall (password field, then identity-provider host) parks before any fill', async () => {
    const a = await companySite.prepare(/** @type {any} */ (fakeCap({ passwordFields: 1 })), makeCtx());
    assert.equal(a.outcome, 'needs_human');
    assert.equal(/** @type {any} */ (a).pendingQuestion.assisted_reason, 'login_wall');
    const b = await companySite.prepare(/** @type {any} */ (fakeCap({ url: 'https://acme.okta.com/login/login.htm' })), makeCtx());
    assert.equal(/** @type {any} */ (b).pendingQuestion.assisted_reason, 'login_wall');
    const ctx = makeCtx();
    await companySite.prepare(/** @type {any} */ (fakeCap({ passwordFields: 1 })), ctx);
    assert.deepEqual(ctx.rescoped, []);
  });

  test('already-applied and thank-you pages park; an existing application for the same target key parks', async () => {
    const a = await companySite.prepare(/** @type {any} */ (fakeCap({ text: 'You have already applied to this job.' })), makeCtx());
    assert.equal(/** @type {any} */ (a).pendingQuestion.assisted_reason, 'already_applied');
    const t = await companySite.prepare(/** @type {any} */ (fakeCap({ text: 'Thank you for applying!' })), makeCtx());
    assert.equal(/** @type {any} */ (t).pendingQuestion.assisted_reason, 'already_applied');
    const d = await companySite.prepare(/** @type {any} */ (fakeCap()), makeCtx({ otherApplicationUrls: async () => ['https://www.careers.acme.example/jobs/123/apply/'] }));
    assert.equal(/** @type {any} */ (d).pendingQuestion.assisted_reason, 'existing_application');
  });

  test('known ATS landing parks; a reroute hook that reroutes is reported; a known ATS in a new tab parks', async () => {
    const gh = 'https://boards.greenhouse.io/acme/jobs/4567890';
    const a = await companySite.prepare(/** @type {any} */ (fakeCap({ url: gh })), makeCtx());
    assert.equal(/** @type {any} */ (a).pendingQuestion.assisted_reason, 'known_ats');
    /** @type {any[]} */
    const calls = [];
    const b = await companySite.prepare(/** @type {any} */ (fakeCap({ url: gh })), makeCtx({ reroute: async (/** @type {any} */ x) => { calls.push(x); return { outcome: 'rerouted' }; } }));
    assert.equal(/** @type {any} */ (b).pendingQuestion.assisted_reason, 'rerouted');
    assert.equal(calls.length, 1);
    const c = await companySite.prepare(/** @type {any} */ (fakeCap()), makeCtx({ otherTabUrls: async () => [gh] }));
    assert.equal(/** @type {any} */ (c).pendingQuestion.assisted_reason, 'known_ats_new_tab');
  });

  test('redirect to a deny host parks and never re-scopes', async () => {
    const ctx = makeCtx();
    const li = await companySite.prepare(/** @type {any} */ (fakeCap({ url: 'https://www.linkedin.com/jobs/view/1' })), makeCtx());
    assert.equal(li.outcome, 'needs_human');
    const r = await companySite.prepare(/** @type {any} */ (fakeCap({ url: 'https://www.facebook.com/acme/jobs/1' })), ctx);
    assert.equal(r.outcome, 'needs_human');
    assert.equal(/** @type {any} */ (r).pendingQuestion.assisted_reason, 'denied_host');
    assert.deepEqual(ctx.rescoped, []);
  });

  test('newsletter form beside the real form: the real form is chosen; no resume form or a tie parks', async () => {
    const r = await companySite.prepare(/** @type {any} */ (fakeCap({ forms: [NEWSLETTER, FORM_REAL] })), makeCtx());
    assert.equal(r.outcome, 'ok');
    const sel = selectApplicationForm([NEWSLETTER, FORM_REAL]);
    assert.equal(sel.ok && sel.index, 1);
    const none = await companySite.prepare(/** @type {any} */ (fakeCap({ forms: [NEWSLETTER] })), makeCtx());
    assert.equal(/** @type {any} */ (none).pendingQuestion.assisted_reason, 'no_form');
    const tie = selectApplicationForm([FORM_REAL, { ...FORM_REAL, id: 'apply2' }]);
    assert.deepEqual(tie, { ok: false, reason: 'ambiguous_form' });
  });

  test('a verification page pops through the coordinator; deferral parks, cleared proceeds', async () => {
    /** @type {any[]} */
    const seen = [];
    const cleared = await companySite.prepare(/** @type {any} */ (fakeCap({ captcha: true })), makeCtx({ verify: { onBlocked: async (/** @type {string} */ s, /** @type {any} */ i) => { seen.push([s, i.reason]); return 'cleared'; } } }));
    assert.equal(cleared.outcome, 'ok');
    assert.deepEqual(seen, [['company_site', 'captcha']]);
    const deferred = await companySite.prepare(/** @type {any} */ (fakeCap({ captcha: true })), makeCtx({ verify: { onBlocked: async () => 'deferred' } }));
    assert.equal(deferred.outcome, 'needs_human');
  });

  test('classifyLanding is total: unparseable url and empty state stay a candidate', () => {
    assert.deepEqual(classifyLanding({ url: 'not a url', text: '', fields: [] }), { kind: 'form_candidate' });
  });
});

describe('company_site profile: answers, read-back, final step', () => {
  test('a required field with no answer source parks, never invented', () => {
    const bank = parseAnswerBank('');
    const r = resolveFieldAnswer({ question: 'What is your favorite programming language?', kind: 'text', required: true, options: [] }, { bank, accountEmail: null, contactLabels: COMPANY_SITE_PROFILE.contactLabels });
    assert.equal(r.action, 'park');
    const c = preResolvePolicy({ question: 'I certify the above is true', kind: 'checkbox', required: true }, { profile: COMPANY_SITE_PROFILE, bank });
    assert.deepEqual([c.action, /** @type {any} */ (c).reason], ['park', 'consent_requires_bank_key']);
  });

  test('read-back fold: case-insensitive, trimmed, NFC; a real mismatch still differs', () => {
    assert.equal(COMPANY_SITE_PROFILE.readbackFold, true);
    assert.equal(foldReadback('  DAMIAN '), foldReadback('damian'));
    assert.equal(foldReadback('Café'), foldReadback('Café'));
    assert.notEqual(foldReadback('Damian M'), foldReadback('Damian'));
    assert.equal(/** @type {any} */ (WORKDAY_PROFILE).readbackFold, undefined);
  });

  test('resume upload is confirmed by the file input name, not resume cards', () => {
    assert.equal(COMPANY_SITE_PROFILE.resumeCheck, 'fileInput');
    assert.equal(WORKDAY_PROFILE.resumeCheck, 'uploadedItem');
  });

  test('final step: a visible Submit never advances, Next has no progress signal, Submit-named buttons are denied', () => {
    assert.equal(checkNotLastStep({ buttonKind: 'next', progressValues: [], submitVisible: true }).ok, false);
    assert.equal(checkNotLastStep({ buttonKind: 'next', progressValues: [], submitVisible: false }).ok, false);
    const btn = (/** @type {string} */ name) => ({ tag: 'button', name, ariaLabel: '', labelledByText: '', visibleText: name, inDialog: true, disabled: false, dataAttrs: [] });
    const submit = classifyAdvanceButton(/** @type {any} */ (btn('Submit application')), /** @type {any} */ (COMPANY_SITE_RULES));
    assert.equal(submit.ok, false);
    const apply = classifyAdvanceButton(/** @type {any} */ (btn('Apply now')), /** @type {any} */ (COMPANY_SITE_RULES));
    assert.equal(apply.ok, false);
  });
});

describe('wiring and shared policy', () => {
  test('company_site is registered as an assisted adapter with a profile and prepare; the unattended run parks', async () => {
    assert.equal(ADAPTERS.company_site, companySite);
    assert.equal(profileForAts('company_site'), COMPANY_SITE_PROFILE);
    assert.equal(companySite.assisted, true);
    assert.equal(typeof companySite.prepare, 'function');
    const r = await companySite.run(null, { applyUrl: 'https://x.example/a' });
    assert.equal(r.outcome, 'needs_human');
  });

  test('Workday and company_site share one consent, sensitive, and label-policy module', () => {
    assert.equal(WORKDAY_CONSENT_LABEL, CONSENT_LABEL);
    assert.equal(WORKDAY_SENSITIVE_LABEL, SENSITIVE_LABEL);
    assert.equal(WORKDAY_LABEL_POLICY, LABEL_POLICY);
    assert.equal(COMPANY_SITE_PROFILE.consentLabel, CONSENT_LABEL);
    assert.equal(COMPANY_SITE_PROFILE.sensitiveLabel, SENSITIVE_LABEL);
    assert.equal(COMPANY_SITE_PROFILE.labelPolicy, LABEL_POLICY);
  });
});
