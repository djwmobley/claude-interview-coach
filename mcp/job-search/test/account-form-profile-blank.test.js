// @ts-check
/**
 * Account form reader: a third-party sign-in button beside the form, a follow-on profile form (name, phone,
 * consent), an identifier form whose Next stays hidden until an email is typed; and the blank-page wait.
 * Pure data and fakes. No browser, no network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAccountForm, THIRD_PARTY_RE } from '../src/apply/account-form.js';
import { waitForContent, isBlankPage } from '../src/apply/adapters/company-site.js';

const field = (/** @type {any} */ o = {}) => ({ type: 'text', autocomplete: '', name: '', id: '', label: '', placeholder: '', maxlength: null, inputmode: '', required: false, ...o });
const emailField = () => field({ type: 'text', autocomplete: 'email', name: 'email', id: 'email', required: true });
const snap = (/** @type {any} */ f, /** @type {any} */ o = {}) => ({ formCount: 1, forms: [f], hasFileInput: false, ...o });
const base = (/** @type {any} */ o = {}) => ({ action: '', text: '', headings: [], controls: [], fields: [], passwordCount: 0, newPasswordCount: 0, ...o });

describe('Auth0-style sign-up beside a third-party button', () => {
  const signup = (/** @type {any} */ o = {}) => base({
    fields: [emailField()], passwordCount: 1, newPasswordCount: 1,
    controls: [{ text: 'Continue' }, { text: 'Continue with Google' }], ...o,
  });
  test('create, heading in an h1', () => {
    assert.equal(classifyAccountForm(snap(signup({ headings: ['Create your account'] })), { source: 'login_wall' }), 'create');
  });
  test('the third-party button is not a create mark: no create heading stays unclear', () => {
    assert.equal(classifyAccountForm(snap(signup()), { source: 'login_wall' }), 'unclear');
  });
  test('a change-password heading stays unclear', () => {
    assert.equal(classifyAccountForm(snap(signup({ headings: ['Create or change password'] })), { source: 'login_wall' }), 'unclear');
  });
  test('sign in with Google beside it does not stop the sign-in form', () => {
    const f = base({ fields: [emailField()], passwordCount: 1, controls: [{ text: 'Sign in' }, { text: 'Continue with Google' }] });
    assert.equal(classifyAccountForm(snap(f), { source: 'login_wall' }), 'sign_in');
  });
});

describe('THIRD_PARTY_RE', () => {
  test('matches sign-in phrasing and bare provider names', () => {
    for (const t of ['Continue with Google', 'Sign in with Microsoft', 'Log in with LinkedIn', 'Sign up with Apple', 'Apply with Indeed', 'Continue with SSO', 'Google', 'LinkedIn']) assert.equal(THIRD_PARTY_RE.test(t), true, t);
  });
  test('defect 3: Okta, Yahoo, Twitter, X, Workday, SSO, "using" and "with your <provider> account" are third-party', () => {
    for (const t of ['Continue with Okta', 'Sign in with Yahoo', 'Log in with Twitter', 'Continue with X', 'Sign in with Workday', 'Sign in using Google', 'Continue using Okta', 'Sign in with your Okta account', 'Log in with your Google account', 'Okta', 'X']) assert.equal(THIRD_PARTY_RE.test(t), true, t);
  });
  test('defect 3: a word that merely starts with x is a real control', () => {
    for (const t of ['Continue with Xerox referral', 'Next']) assert.equal(THIRD_PARTY_RE.test(t), false, t);
  });
  test('a bare "with" is a real control', () => {
    for (const t of ['Submit with resume', 'Continue with application', 'Create account', 'Next', 'Apply with a referral']) assert.equal(THIRD_PARTY_RE.test(t), false, t);
  });
});

describe('profile form (Almost there)', () => {
  const profile = (/** @type {any} */ o = {}) => base({
    text: 'First name Last name Phone number By checking this box, I have read and agree to the Consent and Privacy Policy*',
    fields: [field({ name: 'firstName', label: 'First name', required: true }), field({ name: 'lastName', label: 'Last name', required: true }), field({ type: 'tel', name: 'phoneNumber', label: 'Phone number' })],
    ...o,
  });
  test('name, phone and a consent line is profile', () => {
    assert.equal(classifyAccountForm(snap(profile()), { source: 'login_wall', profile: true }), 'profile');
  });
  test('no consent line, an email, or a password is not profile', () => {
    const o = { source: 'login_wall', profile: true };
    assert.equal(classifyAccountForm(snap(profile({ text: 'First name Last name' })), o), 'unclear');
    assert.equal(classifyAccountForm(snap(profile({ fields: [...profile().fields, emailField()] })), o), 'unclear');
    assert.equal(classifyAccountForm(snap(profile({ passwordCount: 1 })), o), 'unclear');
  });
  test('an extra non-profile field (salary) is not profile', () => {
    assert.equal(classifyAccountForm(snap(profile({ fields: [...profile().fields, field({ name: 'salary', label: 'Expected salary' })] })), { source: 'login_wall', profile: true }), 'unclear');
  });
  test('a file input is not profile', () => {
    assert.equal(classifyAccountForm(snap(profile(), { hasFileInput: true }), { source: 'login_wall', profile: true }), 'unclear');
  });
  test('defect 2: an application-style form (name, phone, consent line) is not profile unless profile is allowed', () => {
    for (const src of ['apply_form_no_file', 'revealed_no_form', 'account_wall', 'login_wall']) {
      assert.equal(classifyAccountForm(snap(profile()), { source: /** @type {any} */ (src) }), 'unclear', src);
    }
  });
});

describe('identifier form whose Next is hidden until an email is typed', () => {
  const ident = (/** @type {any} */ controls) => base({ fields: [emailField()], controls });
  test('no controls at all is identifier', () => {
    assert.equal(classifyAccountForm(snap(ident([])), { source: 'login_wall' }), 'identifier');
  });
  test('a third-party button only is identifier', () => {
    assert.equal(classifyAccountForm(snap(ident([{ text: 'Continue with Google' }])), { source: 'login_wall' }), 'identifier');
  });
  test('a non-Next control with no Next stays unclear (a subscribe box)', () => {
    assert.equal(classifyAccountForm(snap(ident([{ text: 'Subscribe' }])), { source: 'login_wall' }), 'unclear');
  });
  test('two Next controls stay unclear', () => {
    assert.equal(classifyAccountForm(snap(ident([{ text: 'Next' }, { text: 'Continue' }])), { source: 'login_wall' }), 'unclear');
  });
  test('the not-identifier guards still apply with no controls', () => {
    assert.equal(classifyAccountForm(snap({ ...ident([]), action: '/newsletter' }), { source: 'login_wall' }), 'unclear');
  });
});

describe('blank page wait', () => {
  const blank = { title: '', text: '', url: 'https://x.example/' };
  const full = { title: 'Apply', text: 'Hello', url: 'https://x.example/' };
  test('isBlankPage needs no title, no text and no controls', () => {
    assert.equal(isBlankPage(blank, { controls: [] }), true);
    assert.equal(isBlankPage(blank, { controls: [{ name: 'Go' }] }), false);
    assert.equal(isBlankPage(full, { controls: [] }), false);
  });
  test('a page that fills in during the wait is returned filled', async () => {
    let n = 0;
    const cap = { applicationId: 1, pageState: async () => (++n >= 3 ? full : blank), listControls: async () => ({ nonce: 'n', controls: [] }) };
    const slept = [];
    const out = await waitForContent(cap, { sleep: async (/** @type {number} */ ms) => { slept.push(ms); } }, blank, { nonce: 'n', controls: [] });
    assert.equal(out.state.title, 'Apply');
    assert.equal(slept.length, 3);
  });
  test('a page that stays blank waits the full 20 s budget, then is returned blank', async () => {
    const cap = { applicationId: 1, pageState: async () => blank, listControls: async () => ({ nonce: 'n', controls: [] }) };
    let total = 0;
    const out = await waitForContent(cap, { sleep: async (/** @type {number} */ ms) => { total += ms; } }, blank, { nonce: 'n', controls: [] });
    assert.equal(total, 20000);
    assert.equal(isBlankPage(out.state, out.listed), true);
  });
  test('a page with content is not waited on', async () => {
    let called = false;
    const cap = { applicationId: 1, pageState: async () => { called = true; return full; }, listControls: async () => ({ nonce: 'n', controls: [] }) };
    const out = await waitForContent(cap, { sleep: async () => { called = true; } }, full, { nonce: 'n', controls: [] });
    assert.equal(called, false);
    assert.equal(out.state, full);
  });
});
