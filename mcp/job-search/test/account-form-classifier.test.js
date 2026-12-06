// @ts-check
/**
 * src/apply/account-form.js (PR C1): classifyAccountForm over a cap.accountFormState() snapshot, and the
 * capability's read-only accountFormState(). Pure data and a scripted fake page. No browser, no network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyAccountForm, THIRD_PARTY_RE } from '../src/apply/account-form.js';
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
  test('identifier: two Next-like controls, or another control and no Next, is unclear (no control at all is a hidden Next)', () => {
    assert.equal(cls(snap([form({ controls: [{ text: 'Next' }, { text: 'Continue' }] })]), 'login_wall'), 'unclear');
    assert.equal(cls(snap([form({ controls: [] })]), 'login_wall'), 'identifier');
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
  test('returns the in-page snapshot, via the native read plus the shared account-mode controls read, both on html', async () => {
    const page = fakePage({ formCount: 1, forms: [form()], hasFileInput: false });
    const cap = makeApplyCapability(/** @type {any} */ (page), { signal: new AbortController().signal, applicationId: 1, outputRoot: '/tmp' });
    const out = await cap.accountFormState();
    assert.equal(page.calls.length, 2);
    assert.equal(page.calls[0].sel, 'html');
    assert.equal(page.calls[1].sel, 'html');
    assert.match(page.calls[1].fnSource, /data-jobsearch-ctl/, 'the second read is LIST_CONTROLS_FN, not a second selector list');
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
    // The one allowed value read: a single helper that checks the input type first, then getAttribute('value').
    const reads = src.match(/getAttribute\(\s*['"]value['"]\s*\)/g) || [];
    assert.equal(reads.length, 1, 'exactly one value-attribute read');
    assert.match(src, /=== 'submit' \|\| \w+ === 'button' \? \w+\.getAttribute\('value'\)/, 'guarded by an exact submit/button type check');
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

/** Runs the real in-page function against a minimal fake DOM (no browser). */
async function runInPage(/** @type {{ inputs: any[], controls: any[] }} */ dom) {
  class FakeEl {}
  const mk = (/** @type {any} */ o) => Object.assign(new FakeEl(), {
    tagName: 'INPUT', type: 'text', id: '', labels: [], innerText: '', textContent: '', maxLength: -1,
    getBoundingClientRect: () => ({ width: 10, height: 10 }),
    closest: () => null,
    getAttribute(/** @type {string} */ n) { return this.attrs && n in this.attrs ? this.attrs[n] : null; },
    ...o,
  });
  const inputs = dom.inputs.map(mk);
  const controls = dom.controls.map(mk);
  const body = mk({ tagName: 'BODY', innerText: 'Sign in', querySelectorAll: () => controls });
  const doc = {
    body,
    getElementById: () => null,
    querySelectorAll: (/** @type {string} */ sel) => (sel.startsWith('input') ? inputs : []),
  };
  const g = /** @type {any} */ (globalThis);
  const saved = { document: g.document, Element: g.Element, getComputedStyle: g.getComputedStyle };
  g.document = doc; g.Element = FakeEl; g.getComputedStyle = () => ({ visibility: 'visible', display: 'block' });
  try {
    const page = fakePage(null);
    page.$eval = async (/** @type {string} */ _s, /** @type {Function} */ fn) => fn({});
    const cap = makeApplyCapability(/** @type {any} */ (page), { signal: new AbortController().signal, applicationId: 1, outputRoot: '/tmp' });
    return await cap.accountFormState();
  } finally {
    g.document = saved.document; g.Element = saved.Element; g.getComputedStyle = saved.getComputedStyle;
  }
}

describe('cap.accountFormState: control text of submit inputs, no other value reads', () => {
  test('email input plus <input type=submit value="Next"> classifies as identifier', async () => {
    const out = await runInPage({
      inputs: [{ type: 'email', attrs: { type: 'email', name: 'email', autocomplete: 'email', value: 'me@example.com' }, value: 'me@example.com' }],
      controls: [{ type: 'submit', attrs: { type: 'submit', value: 'Next' }, value: 'Next', id: 'edit-action-next' }],
    });
    assert.deepEqual(out.forms[0].controls, [{ text: 'Next' }]);
    assert.equal(classifyAccountForm(out, { source: 'login_wall' }), 'identifier');
  });
  test('a password input value never appears in the state output', async () => {
    const out = await runInPage({
      inputs: [
        { type: 'email', attrs: { type: 'email', name: 'email', autocomplete: 'email' } },
        { type: 'password', attrs: { type: 'password', value: 'secret123' }, value: 'secret123' },
      ],
      controls: [{ type: 'submit', attrs: { type: 'submit', value: 'Sign in' }, value: 'Sign in' }],
    });
    assert.equal(out.forms[0].passwordCount, 1);
    assert.doesNotMatch(JSON.stringify(out), /secret123/);
  });
});

describe('D2: sign_in and create need exactly one visible email input', () => {
  test('create with no email input is unclear even with new-password', () => {
    const f = form({ fields: [], passwordCount: 2, newPasswordCount: 2, controls: [{ text: 'Register' }] });
    assert.equal(cls(snap([f]), 'login_wall'), 'unclear');
  });
  test('create with two email inputs is unclear', () => {
    const f = form({ fields: [email(), email({ name: 'email2', id: 'email2', label: 'Confirm email' })], passwordCount: 2, newPasswordCount: 1, controls: [{ text: 'Sign up' }] });
    assert.equal(cls(snap([f]), 'login_wall'), 'unclear');
  });
  test('sign_in with two email inputs is unclear', () => {
    const f = form({ fields: [email(), email({ name: 'e2', id: 'e2', label: 'Email again' })], passwordCount: 1, controls: [{ text: 'Sign in' }] });
    assert.equal(cls(snap([f]), 'login_wall'), 'unclear');
  });
  test('the snapshot reports a required flag per field (the extra-field check reads it)', async () => {
    const out = await runInPage({
      inputs: [
        { type: 'email', attrs: { type: 'email', name: 'email', autocomplete: 'email' } },
        { type: 'text', attrs: { type: 'text', name: 'phone', required: '' } },
      ],
      controls: [{ type: 'submit', attrs: { type: 'submit', value: 'Next' }, value: 'Next' }],
    });
    const byName = Object.fromEntries(out.forms[0].fields.map((/** @type {any} */ f) => [f.name, f.required]));
    assert.equal(byName.email, false);
    assert.equal(byName.phone, true);
  });
});

describe('classifyAccountForm: apply_form_no_file source', () => {
  test('identifier is allowed from apply_form_no_file', () => {
    assert.equal(cls(snap([form()]), 'apply_form_no_file'), 'identifier');
  });
  test('revealed_no_form still never yields identifier', () => {
    assert.equal(cls(snap([form()]), 'revealed_no_form'), 'unclear');
  });
  test('E5: NOT_IDENTIFIER_RE also reads the form id and the URL path', () => {
    assert.equal(classifyAccountForm(snap([form()]), { source: 'apply_form_no_file', formId: 'job-alert-apply' }), 'unclear');
    assert.equal(classifyAccountForm(snap([form()]), { source: 'apply_form_no_file', path: '/talent-community/apply' }), 'unclear');
    assert.equal(classifyAccountForm(snap([form()]), { source: 'apply_form_no_file', formId: 'mp-job-apply', path: '/job-apply/1' }), 'identifier');
  });
});

describe('classifyAccountForm: UKG/Auth0 sign-in page (captured snapshot)', () => {
  const real = JSON.parse(readFileSync(new URL('./fixtures/account-form/ukg-auth0-sign-in.json', import.meta.url), 'utf8'));
  test('the captured sign-in page reads as sign_in from every account source', () => {
    for (const source of ['login_wall', 'account_wall', 'revealed_no_form']) assert.equal(classifyAccountForm(real.snap, { source }), 'sign_in', source);
    assert.equal(classifyAccountForm(real.snap, { source: null, profile: true }), 'sign_in');
  });
  test('a Continue with Google, Sign up or recovery control inside the form does not change the class', () => {
    const f = { ...real.snap.forms[0], controls: [...real.snap.forms[0].controls, { text: 'Continue with Google' }, { text: 'Sign up' }, { text: 'Create or reset your password' }] };
    assert.equal(classifyAccountForm(snap([f]), { source: 'login_wall' }), 'sign_in');
  });
  test('THIRD_PARTY_RE is verb-agnostic and never matches a plain control', () => {
    for (const t of ['Create account with Google', 'Create account using Microsoft', 'Next with SSO', 'Join with LinkedIn', 'Get started with Okta', 'Sign in with your Apple account', 'Google', 'Create account via Google', 'Sign up through Google', 'Continue to Google', 'Google sign up', 'Google sign-in', 'Sign in with Gmail', 'Continue with X', 'Sign in with Workday', 'SSO']) assert.equal(THIRD_PARTY_RE.test(t), true, t);
    for (const t of ['Create account', 'Next', 'Submit with a resume', 'Continue', 'Submit', 'Sign in', 'Step 1 of X', 'Continue to X', 'Next: Workday details']) assert.equal(THIRD_PARTY_RE.test(t), false, t);
  });
  test('the same page before its password field renders is unclear, never sign_in (passes only once the field is shown)', () => {
    const f = { ...real.snap.forms[0], passwordCount: 0 };
    assert.equal(classifyAccountForm(snap([f]), { source: 'login_wall' }), 'unclear');
  });
  test('a second visible form beside the sign-in form stays unclear', () => {
    assert.equal(classifyAccountForm(snap([real.snap.forms[0], form({ fields: [text({ name: 'q', label: 'Search' })] })]), { source: 'login_wall' }), 'unclear');
  });
});
