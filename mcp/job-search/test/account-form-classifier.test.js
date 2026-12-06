// @ts-check
/**
 * src/apply/account-form.js (PR C1): classifyAccountForm over a cap.accountFormState() snapshot, and the
 * capability's read-only accountFormState(). Pure data and a scripted fake page. No browser, no network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAccountForm } from '../src/apply/account-form.js';
import { makeApplyCapability } from '../src/apply/apply-capability.js';

const email = (/** @type {any} */ o = {}) => ({ type: 'email', autocomplete: 'email', name: 'email', id: 'email', label: 'Email address', placeholder: '', maxlength: null, inputmode: '', ...o });
const text = (/** @type {any} */ o = {}) => ({ type: 'text', autocomplete: '', name: '', id: '', label: '', placeholder: '', maxlength: null, inputmode: '', ...o });

/** @param {any} o */
function form(o = {}) {
  return {
    action: '/auth', text: '', headings: [], controls: [{ text: 'Next' }],
    fields: [email()], passwordCount: 0, newPasswordCount: 0, ...o,
  };
}

/** @param {any[]} forms @param {any} [o] */
function snap(forms, o = {}) {
  return { formCount: forms.length, forms, hasFileInput: false, ...o };
}

const cls = (/** @type {any} */ s, /** @type {any} */ src) => classifyAccountForm(s, src ? { source: src } : undefined);

describe('classifyAccountForm: each type', () => {
  test('identifier: 1 email, 0 passwords, exactly one Next', () => {
    assert.equal(cls(snap([form()]), 'login_wall'), 'identifier');
    assert.equal(cls(snap([form({ controls: [{ text: 'Continue' }] })]), 'account_wall'), 'identifier');
  });
  test('sign_in: 1 email, 1 password, not new-password', () => {
    const f = form({ passwordCount: 1, controls: [{ text: 'Sign in' }] });
    assert.equal(cls(snap([f]), 'login_wall'), 'sign_in');
  });
  test('create: 1 email, 2 passwords and a create heading', () => {
    const f = form({ passwordCount: 2, headings: ['Create your account'], controls: [{ text: 'Submit' }] });
    assert.equal(cls(snap([f]), 'login_wall'), 'create');
  });
  test('create: any autocomplete=new-password with a Register button', () => {
    const f = form({ passwordCount: 1, newPasswordCount: 1, controls: [{ text: 'Register' }] });
    assert.equal(cls(snap([f]), 'login_wall'), 'create');
  });
  test('code: autocomplete=one-time-code with maxlength <= 8', () => {
    const f = form({ fields: [text({ autocomplete: 'one-time-code', maxlength: 6 })], controls: [{ text: 'Verify' }] });
    assert.equal(cls(snap([f]), 'login_wall'), 'code');
  });
  test('code: a "Verification code" label with inputmode=numeric', () => {
    const f = form({ fields: [text({ label: 'Verification code', inputmode: 'numeric' })] });
    assert.equal(cls(snap([f]), 'revealed_no_form'), 'code');
  });
  test('code: security code, passcode, one-time and otp markers', () => {
    for (const label of ['Security code', 'Passcode', 'One-time password', 'OTP']) {
      const f = form({ fields: [text({ label, maxlength: 6 })] });
      assert.equal(cls(snap([f]), 'login_wall'), 'code', label);
    }
    const f = form({ fields: [text({ name: 'otp_input', maxlength: 8 })] });
    assert.equal(cls(snap([f]), 'login_wall'), 'code');
  });
  test('unclear: an empty snapshot, a null snapshot, an unknown shape', () => {
    assert.equal(cls(snap([]), 'login_wall'), 'unclear');
    assert.equal(cls(null, 'login_wall'), 'unclear');
    assert.equal(cls(undefined), 'unclear');
    assert.equal(cls({}, 'login_wall'), 'unclear');
    assert.equal(cls('x', 'login_wall'), 'unclear');
  });
  test('unclear: 1 email, 1 password but also an extra text field is still sign_in only when fields match', () => {
    const f = form({ fields: [email(), email({ name: 'email2', id: 'email2', label: 'Confirm email' })], passwordCount: 1 });
    assert.equal(cls(snap([f]), 'login_wall'), 'unclear');
  });
});

describe('classifyAccountForm: A6 and B5 guards', () => {
  test('a bare "code" never qualifies as a code field (Zip code, Promo code)', () => {
    for (const label of ['Zip code', 'Promo code', 'Postal code', 'Code']) {
      const f = form({ fields: [text({ label, maxlength: 6, inputmode: 'numeric' })], controls: [{ text: 'Continue' }] });
      assert.notEqual(cls(snap([f]), 'login_wall'), 'code', label);
    }
  });
  test('a code marker with no maxlength <= 8 and no numeric inputmode is not a code field', () => {
    const f = form({ fields: [text({ label: 'Verification code' })] });
    assert.equal(cls(snap([f]), 'login_wall'), 'unclear');
    const g = form({ fields: [text({ label: 'Verification code', maxlength: 64 })] });
    assert.equal(cls(snap([g]), 'login_wall'), 'unclear');
  });
  test('autocomplete=one-time-code alone, without maxlength or numeric, is unclear (literal A6 AND)', () => {
    const f = form({ fields: [text({ autocomplete: 'one-time-code' })] });
    assert.equal(cls(snap([f]), 'login_wall'), 'unclear');
  });
  test('precedence: code beats create beats sign_in beats identifier', () => {
    const codeAndEmail = form({ fields: [email(), text({ autocomplete: 'one-time-code', maxlength: 6 })], passwordCount: 2, headings: ['Create account'] });
    assert.equal(cls(snap([codeAndEmail]), 'login_wall'), 'code');
    const createAndSignIn = form({ passwordCount: 2, headings: ['Sign up'], controls: [{ text: 'Sign in' }] });
    assert.equal(cls(snap([createAndSignIn]), 'login_wall'), 'create');
  });
  test('more than one visible form is unclear', () => {
    assert.equal(cls(snap([form(), form()]), 'login_wall'), 'unclear');
    assert.equal(cls({ formCount: 2, forms: [form()], hasFileInput: false }, 'login_wall'), 'unclear');
  });
  test('identifier: a visible file input anywhere on the page is unclear', () => {
    assert.equal(cls(snap([form()], { hasFileInput: true }), 'login_wall'), 'unclear');
  });
  test('identifier: two Next-like controls or none is unclear', () => {
    assert.equal(cls(snap([form({ controls: [{ text: 'Next' }, { text: 'Continue' }] })]), 'login_wall'), 'unclear');
    assert.equal(cls(snap([form({ controls: [] })]), 'login_wall'), 'unclear');
    assert.equal(cls(snap([form({ controls: [{ text: 'Go' }] })]), 'login_wall'), 'unclear');
  });
  test('identifier: an alert / newsletter / subscribe / talent / community / notify form is unclear', () => {
    for (const w of ['alert', 'newsletter', 'subscribe', 'talent', 'community', 'notify']) {
      assert.equal(cls(snap([form({ action: `/${w}/join` })]), 'login_wall'), 'unclear', `action ${w}`);
      assert.equal(cls(snap([form({ fields: [email({ label: `Email for ${w} updates` })] })]), 'login_wall'), 'unclear', `label ${w}`);
    }
  });
  test('identifier: an extra non-email field is unclear', () => {
    assert.equal(cls(snap([form({ fields: [email(), text({ name: 'fullname', label: 'Full name' })] })]), 'login_wall'), 'unclear');
  });
  test('identifier proceeds only from login_wall and account_wall', () => {
    assert.equal(cls(snap([form()]), 'revealed_no_form'), 'unclear');
    assert.equal(cls(snap([form()]), 'login_wall'), 'identifier');
    assert.equal(cls(snap([form()]), 'account_wall'), 'identifier');
    assert.equal(cls(snap([form()])), 'unclear');
  });
  test('sign_in, create and code all proceed from revealed_no_form', () => {
    assert.equal(cls(snap([form({ passwordCount: 1 })]), 'revealed_no_form'), 'sign_in');
    assert.equal(cls(snap([form({ passwordCount: 2, headings: ['Join'] })]), 'revealed_no_form'), 'create');
  });
  test('create: needs a create/register/sign up/join heading or button', () => {
    assert.equal(cls(snap([form({ passwordCount: 2, headings: ['Welcome'], controls: [{ text: 'Submit' }] })]), 'login_wall'), 'unclear');
    for (const t of ['Create account', 'Register now', 'Sign up', 'Join us']) {
      assert.equal(cls(snap([form({ passwordCount: 2, controls: [{ text: t }] })]), 'login_wall'), 'create', t);
    }
  });
  test('create: "change password" text vetoes it', () => {
    const f = form({ passwordCount: 2, headings: ['Create new login'], text: 'Change password' });
    assert.equal(cls(snap([f]), 'login_wall'), 'unclear');
    const g = form({ passwordCount: 2, headings: ['Change password'], controls: [{ text: 'Create' }] });
    assert.equal(cls(snap([g]), 'login_wall'), 'unclear');
  });
  test('sign_in is not claimed when the one password is autocomplete=new-password and no create text', () => {
    const f = form({ passwordCount: 1, newPasswordCount: 1, controls: [{ text: 'Submit' }] });
    assert.equal(cls(snap([f]), 'login_wall'), 'unclear');
  });
  test('0 emails with a password is unclear', () => {
    assert.equal(cls(snap([form({ fields: [text({ name: 'user' })], passwordCount: 1 })]), 'login_wall'), 'unclear');
  });
  test('email found by name/id/autocomplete when type is text', () => {
    const f = form({ fields: [text({ name: 'user_email' })], passwordCount: 1 });
    assert.equal(cls(snap([f]), 'login_wall'), 'sign_in');
  });
});

/** A fake playwright page: records every call. $eval runs the in-page function against a stub root. */
function fakePage(/** @type {any} */ state) {
  /** @type {any[]} */
  const calls = [];
  return {
    calls,
    url: () => 'https://careers.acme-hr.com/login',
    async $eval(/** @type {string} */ sel, /** @type {Function} */ fn, /** @type {any} */ arg) {
      calls.push({ sel, fnSource: String(fn), arg });
      return state;
    },
  };
}

describe('cap.accountFormState', () => {
  test('returns the in-page snapshot with the url, via one page.$eval on html', async () => {
    const page = fakePage({ formCount: 1, forms: [form()], hasFileInput: false });
    const cap = makeApplyCapability(/** @type {any} */ (page), { signal: new AbortController().signal, applicationId: 1, outputRoot: '/tmp' });
    const out = await cap.accountFormState();
    assert.equal(page.calls.length, 1);
    assert.equal(page.calls[0].sel, 'html');
    assert.equal(out.formCount, 1);
    assert.equal(classifyAccountForm(out, { source: 'login_wall' }), 'identifier');
  });
  test('a malformed in-page result is normalized to an empty snapshot', async () => {
    const page = fakePage(null);
    const cap = makeApplyCapability(/** @type {any} */ (page), { signal: new AbortController().signal, applicationId: 1, outputRoot: '/tmp' });
    const out = await cap.accountFormState();
    assert.deepEqual(out, { formCount: 0, forms: [], hasFileInput: false });
  });
  test('the in-page function never reads a value or a click-capable method (static source check)', async () => {
    const page = fakePage({ formCount: 0, forms: [], hasFileInput: false });
    const cap = makeApplyCapability(/** @type {any} */ (page), { signal: new AbortController().signal, applicationId: 1, outputRoot: '/tmp' });
    await cap.accountFormState();
    const src = page.calls[0].fnSource;
    assert.ok(src.length > 200, 'the in-page function source was captured');
    assert.doesNotMatch(src, /\.value\b/, 'never reads .value');
    assert.doesNotMatch(src, /getAttribute\(\s*['"]value['"]/, 'never reads the value attribute');
    assert.doesNotMatch(src, /\.(click|focus|dispatchEvent|submit|setAttribute|removeAttribute)\s*\(/, 'read-only');
    assert.match(src, /password/);
  });
  test('an aborted run throws before touching the page', async () => {
    const page = fakePage({});
    const ac = new AbortController();
    ac.abort();
    const cap = makeApplyCapability(/** @type {any} */ (page), { signal: ac.signal, applicationId: 1, outputRoot: '/tmp' });
    await assert.rejects(() => cap.accountFormState());
    assert.equal(page.calls.length, 0);
  });
});
