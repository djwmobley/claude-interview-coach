// @ts-check
/**
 * src/apply/account-step.js (PR C2): the scripted employer-site account step. A scripted fake page, a FAKE
 * credential store and a FAKE Gmail: no browser, no network, no powershell, no real Gmail.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { accountStep } from '../src/apply/account-step.js';
import { mergeAccountControls } from '../src/apply/apply-capability.js';

const HOST = 'careers.acme-hr.com';
const URL_ = `https://${HOST}/login`;
const GEN_PW = 'Gen#Pass-24xYz!qq';
const STORED_PW = 'Stored-Secret-77!';
const EMAIL = 'me@example.com';

const b64 = (/** @type {string} */ s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const emailField = (/** @type {any} */ o = {}) => ({ type: 'email', autocomplete: 'email', name: 'email', id: 'email', label: 'Email address', placeholder: '', maxlength: null, inputmode: '', required: true, ...o });
const codeField = (/** @type {any} */ o = {}) => ({ type: 'text', autocomplete: 'one-time-code', name: 'otp', id: 'otp', label: 'Verification code', placeholder: '', maxlength: 6, inputmode: 'numeric', required: true, ...o });
const textField = (/** @type {any} */ o = {}) => ({ type: 'text', autocomplete: '', name: 'phone', id: 'phone', label: 'Phone', placeholder: '', maxlength: null, inputmode: '', required: true, ...o });

/** @param {any} o */
function snapOf(o = {}) {
  const f = { action: '/auth', text: '', headings: [], controls: [{ text: 'Next' }], fields: [emailField()], passwordCount: 0, newPasswordCount: 0, ...o };
  return { formCount: 1, forms: [f], hasFileInput: false };
}
const SIGN_IN = () => snapOf({ passwordCount: 1, controls: [{ text: 'Sign in' }], headings: ['Sign in'] });
const CREATE = (/** @type {any} */ o = {}) => snapOf({ passwordCount: 2, newPasswordCount: 1, controls: [{ text: 'Create account' }], headings: ['Create your account'], ...o });
const IDENTIFIER = () => snapOf({ controls: [{ text: 'Next' }] });
const CODE = () => snapOf({ fields: [codeField()], controls: [{ text: 'Verify' }] });
const APP = () => ({ formCount: 1, forms: [{ action: '/apply', text: 'Resume', headings: ['Apply'], controls: [{ text: 'Submit application' }], fields: [textField({ name: 'first_name', id: 'fn', label: 'First name' })], passwordCount: 0, newPasswordCount: 0 }], hasFileInput: true });

/**
 * A scripted site. pages[key] = { url?, text?, snap, links?: string[], error?: boolean, on?: {name: key|fn} }.
 * `on` is keyed by the normalized control name (or '__enter' for Enter). Page changes clear typed values.
 * @param {Record<string, any>} pages
 * @param {string} start
 * @param {{ order?: string[], failFill?: (sel: string, value: string) => Error|null }} [o]
 */
function site(pages, start, o = {}) {
  let cur = start;
  /** @type {Record<string, string>} */
  let values = {};
  /** @type {string[]} */
  const clicks = [];
  /** @type {Array<{ sel: string, value: string }>} */
  const fills = [];
  /** @type {boolean[]} */
  const shots = [];
  const order = o.order ?? [];
  const go = (/** @type {any} */ next) => {
    if (!next) return;
    const key = typeof next === 'function' ? next() : next;
    if (key && key !== cur) { cur = key; values = {}; }
  };
  const pwFilled = () => Object.entries(values).some(([sel, v]) => sel.includes('password') && v !== '');
  const cap = {
    signal: new AbortController().signal,
    applicationId: 7,
    async pageState() { const p = pages[cur]; return { url: p.url ?? URL_, text: p.text ?? '' }; },
    async accountFormState() { return pages[cur].snap; },
    async listControls() { return { nonce: 'nn', controls: (pages[cur].links ?? []).map((/** @type {string} */ name, /** @type {number} */ idx) => ({ idx, role: 'link', name, host: '', labels: [name] })) }; },
    /** @param {string} sel @param {any} opts */
    async clickSingle(sel, opts = {}) {
      const m = /"nn:(\d+)"/.exec(sel);
      const name = m ? String(pages[cur].links[Number(m[1])]).toLowerCase() : String((opts.names ?? [''])[0]);
      clicks.push(name);
      order.push(`click:${name}`);
      go(pages[cur].on?.[name]);
      return { clicked: true, count: 1 };
    },
    /** @param {string} sel @param {string} value */
    async fill(sel, value) {
      const err = o.failFill ? o.failFill(sel, value) : null;
      if (err) throw err;
      values[sel] = value;
      fills.push({ sel, value });
      if (sel.includes('password') && value !== '') order.push('fill:password');
    },
    /** @param {string} sel @param {string} key */
    async press(sel, key) { clicks.push(`press:${key}`); go(pages[cur].on?.__enter); },
    /** @param {string} sel @param {any} opts */
    async waitFor(sel, opts = {}) {
      if (sel.includes('checkbox')) return pages[cur].boxes ?? [];
      if (sel === 'input[type="password"]' && opts.all) return Array.from({ length: pages[cur].snap.forms[0]?.passwordCount ?? 0 }, () => ({ tagName: 'input' }));
      if (/error|alert/i.test(sel)) return pages[cur].error ? { tagName: 'div', text: 'Something went wrong' } : null;
      return null;
    },
    async settle() {},
    /** @param {string} sel */
    async click(sel) { clicks.push(`box:${sel}`); order.push('box'); },
    async screenshot() { shots.push(pwFilled()); return { relPath: 'x', absPath: 'x' }; },
  };
  return { cap, clicks, fills, shots, now: () => cur, pwFilled, values: () => values };
}

/**
 * @param {{ stored?: { username: string, password: string }|null, gmail?: (host: string, after: number, n: number) => any, order?: string[], credentialsFor?: any, email?: string|null, noGmail?: boolean, nowStart?: number }} [o]
 */
function makeCtx(o = {}) {
  /** @type {any[]} */
  const logs = [];
  /** @type {number[]} */
  const sleeps = [];
  /** @type {string[]} */
  const ops = o.order ?? [];
  /** @type {string[]} */
  const forHosts = [];
  /** @type {{ username: string, password: string }|null} */
  let saved = o.stored ?? null;
  /** @type {Array<{ host: string, after: number }>} */
  const gmailCalls = [];
  let t = o.nowStart ?? 1_800_000_000_000;
  const ctx = {
    applyUrl: 'https://careers.acme-hr.com/jobs/1',
    tenantHost: 'jobs.other-tenant.example',
    profile: { email: o.email === undefined ? EMAIL : o.email, fullName: 'Pat Q Example', phone: '5551230000' },
    listing: { title: 'Director', company: 'Acme' },
    sleep: async (/** @type {number} */ ms) => { sleeps.push(ms); },
    log: (/** @type {any} */ e) => logs.push(e),
    nowMs: () => { t += 1000; return t; },
    credentialsFor: o.credentialsFor ?? ((/** @type {string} */ host) => {
      forHosts.push(host);
      return {
        host, target: `ic-jobsearch/${host}`,
        read: async () => { ops.push('read'); return saved; },
        write: async (/** @type {string} */ u, /** @type {string} */ p) => { ops.push('write'); saved = { username: u, password: p }; },
        generatePassword: () => GEN_PW,
      };
    }),
    gmailCodeFor: o.noGmail ? undefined : async (/** @type {string} */ host, /** @type {number} */ after) => {
      gmailCalls.push({ host, after });
      return o.gmail ? o.gmail(host, after, gmailCalls.length) : { ok: true, messages: [] };
    },
  };
  return { ctx, logs, sleeps, ops, forHosts, gmailCalls, saved: () => saved };
}

/** @param {{ id?: string, from?: string, text?: string, internalDate?: number }} o */
function mail(o = {}) {
  return {
    id: o.id ?? 'g1', internalDate: String(o.internalDate ?? 1_800_000_999_000),
    payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: o.from ?? `Acme <no-reply@mail.acme-hr.com>` }, { name: 'Subject', value: 'Your verification code' }], parts: [{ mimeType: 'text/plain', body: { data: b64(o.text ?? 'Your verification code is 482913') } }] },
  };
}

const run = (/** @type {any} */ s, /** @type {any} */ c, /** @type {any} */ extra = {}) => accountStep(s.cap, c.ctx, { source: 'login_wall', acct: { used: false }, ...extra });
const reason = (/** @type {any} */ r) => r?.pendingQuestion?.assisted_reason;

describe('accountStep: profile form', () => {
  // The profile form is read only when the source is null (or after an account attempt).
  const run = (/** @type {any} */ s, /** @type {any} */ c, /** @type {any} */ extra = {}) => accountStep(s.cap, c.ctx, { source: null, acct: { used: false }, ...extra });
  const fld = (/** @type {any} */ o) => ({ type: 'text', autocomplete: '', name: '', id: '', label: '', placeholder: '', maxlength: null, inputmode: '', required: true, ...o });
  const PROFILE = (/** @type {any} */ o = {}) => snapOf({
    text: 'First name Last name Phone number I have read and agree to the Consent and Privacy Policy',
    headings: ['Almost there'], controls: [{ text: 'Create account' }, { text: 'Continue with Google' }],
    fields: [fld({ name: 'firstName', id: 'fn', label: 'First name' }), fld({ name: 'lastName', id: 'ln', label: 'Last name' }), fld({ type: 'tel', name: 'phoneNumber', id: 'ph', label: 'Phone number', required: false }), fld({ type: 'checkbox', name: 'consent', id: 'cb', label: 'By checking this box, I have read and agree to the Consent and Privacy Policy*' })],
    ...o,
  });
  test('fills name and phone, ticks the one consent box, clicks Create account once, then continues', async () => {
    const order = /** @type {string[]} */ ([]);
    const s = site({ prof: { snap: PROFILE(), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof', { order });
    const c = makeCtx({ order });
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.deepEqual(s.fills.filter((f) => f.value !== '').map((f) => f.value), ['Pat', 'Q Example', '5551230000']);
    assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 1);
    assert.equal(s.clicks.filter((x) => x === 'create account').length, 1);
    assert.equal(s.clicks.some((x) => /google/.test(x)), false);
    assert.ok(order.indexOf('box') < order.indexOf('click:create account'), JSON.stringify(order));
  });
  const withBoxes = (/** @type {any[]} */ extra) => PROFILE({ fields: [
    fld({ name: 'firstName', id: 'fn', label: 'First name' }), fld({ name: 'lastName', id: 'ln', label: 'Last name' }),
    fld({ type: 'tel', name: 'phoneNumber', id: 'ph', label: 'Phone number', required: false }), ...extra] });
  const consentBox = fld({ type: 'checkbox', name: 'consent', id: 'cb', label: 'I agree to the Terms and Privacy Policy' });
  const newsBox = fld({ type: 'checkbox', name: 'news', id: 'nl', label: 'Subscribe to our newsletter', required: false });
  test('a consent box is ticked by its own selector', async () => {
    const s = site({ prof: { snap: withBoxes([consentBox]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
    assert.deepEqual(await run(s, makeCtx()), { outcome: 'continue' });
    assert.deepEqual(s.clicks.filter((x) => x.startsWith('box:')), ['box:[id="cb"]:not(:checked)']);
  });
  test('a newsletter-only box is left unticked and the form continues', async () => {
    const s = site({ prof: { snap: withBoxes([newsBox]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
    assert.deepEqual(await run(s, makeCtx()), { outcome: 'continue' });
    assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 0);
  });
  test('a consent box plus a newsletter box: only the consent box is ticked', async () => {
    const s = site({ prof: { snap: withBoxes([newsBox, consentBox]), boxes: [{ tagName: 'input' }, { tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
    assert.deepEqual(await run(s, makeCtx()), { outcome: 'continue' });
    assert.deepEqual(s.clicks.filter((x) => x.startsWith('box:')), ['box:[id="cb"]:not(:checked)']);
  });
  test('an unlabeled box parks without filling or clicking', async () => {
    const blank = fld({ type: 'checkbox', name: 'x1', id: '', label: '', required: false });
    const s = site({ prof: { snap: withBoxes([blank]), boxes: [{ tagName: 'input' }] } }, 'prof');
    const r = await run(s, makeCtx());
    assert.equal(reason(r), 'account_profile_incomplete');
    assert.equal(s.fills.filter((f) => f.value !== '').length, 0);
    assert.equal(s.clicks.length, 0);
  });
  test('a marketing box that also says agree is not ticked', async () => {
    const both = fld({ type: 'checkbox', name: 'm', id: 'm1', label: 'I agree to receive marketing offers', required: false });
    const s = site({ prof: { snap: withBoxes([both]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
    await run(s, makeCtx());
    assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 0);
  });
  test('defect 1: marketing opt-ins that say agree or consent are left unticked', async () => {
    for (const label of ['I agree to receive emails about job opportunities', 'I consent to be contacted about other roles', 'I agree to receive communications from Acme']) {
      const box = fld({ type: 'checkbox', name: 'm', id: 'm1', label, required: false });
      const s = site({ prof: { snap: withBoxes([box]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
      assert.deepEqual(await run(s, makeCtx()), { outcome: 'continue' }, label);
      assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 0, label);
    }
  });
  test('defect 1: a bare agree or consent box parks', async () => {
    for (const label of ['I agree', 'I consent', 'I accept']) {
      const box = fld({ type: 'checkbox', name: 'm', id: 'm1', label, required: false });
      const s = site({ prof: { snap: withBoxes([box]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
      const r = await run(s, makeCtx());
      assert.equal(reason(r), 'account_profile_incomplete', label);
      assert.equal(s.clicks.length, 0, label);
    }
  });
  test('defect 1: terms, privacy and policy boxes are ticked', async () => {
    for (const label of ['I accept the terms of use', 'I agree to the Terms and Conditions', 'I have read the privacy notice', 'I agree to the Acme policy']) {
      const box = fld({ type: 'checkbox', name: 'c', id: 'cb', label });
      const s = site({ prof: { snap: withBoxes([box]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
      assert.deepEqual(await run(s, makeCtx()), { outcome: 'continue' }, label);
      assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 1, label);
    }
  });
  test('consent needs an agreement verb governing a document word; marketing wording that names a policy parks', async () => {
    const parks = ['Privacy: send me job matches', 'Yes, share my details with employers (see Privacy Policy)', 'Keep me posted on the Terms of new roles',
      'I agree to receive emails about job opportunities', 'I consent to be contacted about other roles', 'I agree to receive communications from Acme', 'Opt in to job recommendations: I accept'];
    for (const label of parks) {
      const box = fld({ type: 'checkbox', name: 'm', id: 'm1', label, required: false });
      const s = site({ prof: { snap: withBoxes([box]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
      await run(s, makeCtx());
      assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 0, label);
    }
    const ticks = ['By checking this box, I have read and agree to the Consent and Privacy Policy*', 'I accept the Terms of Use', 'I acknowledge the Privacy Policy',
      'I agree to the Terms and Conditions', 'I accept the Terms of Use and Privacy Policy of Acme Inc.', 'I have read the Privacy Notice for this application (required)'];
    for (const label of ticks) {
      const box = fld({ type: 'checkbox', name: 'c', id: 'cb', label });
      const s = site({ prof: { snap: withBoxes([box]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
      assert.deepEqual(await run(s, makeCtx()), { outcome: 'continue' }, label);
      assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 1, label);
    }
  });
  test('a consent box whose scope runs on past the document parks', async () => {
    const box = fld({ type: 'checkbox', name: 'c', id: 'cb', label: 'I agree to the terms and privacy policy for making my resume searchable by employers', required: false });
    const s = site({ prof: { snap: withBoxes([box]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
    await run(s, makeCtx());
    assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 0);
  });
  test('talent-pool and notification opt-ins that also say agree are left unticked', async () => {
    const labels = ['I accept the terms and would like to be notified of similar roles', 'I agree to be added to the talent community per the privacy policy',
      'I agree to the privacy policy and to be considered for future openings'];
    for (const label of labels) {
      const box = fld({ type: 'checkbox', name: 'm', id: 'm1', label, required: false });
      const s = site({ prof: { snap: withBoxes([box]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
      await run(s, makeCtx());
      assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 0, label);
    }
  });
  test('a box that bundles consent with a second commitment parks, whatever the wording', async () => {
    const labels = ['I agree to the privacy policy and to join our network', 'I accept the terms and would like to hear about events',
      'I agree to the Terms and allow Acme to share my profile',
      'I agree to the terms, and sign me up', 'I accept the terms and join our network', 'I agree to the terms. Add me to the pool'];
    for (const label of labels) {
      const box = fld({ type: 'checkbox', name: 'm', id: 'm1', label, required: false });
      const s = site({ prof: { snap: withBoxes([box]), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
      await run(s, makeCtx());
      assert.equal(s.clicks.filter((x) => x.startsWith('box:')).length, 0, label);
    }
  });
  test('defect 2: Submit, Save, Finish and Done are not profile submit controls', async () => {
    for (const name of ['Submit', 'Save', 'Finish', 'Done']) {
      const s = site({ prof: { snap: PROFILE({ controls: [{ text: name }] }), boxes: [{ tagName: 'input' }], on: { [name.toLowerCase()]: 'app' } }, app: { snap: APP() } }, 'prof');
      const r = await run(s, makeCtx());
      assert.equal(reason(r), 'account_profile_incomplete', name);
      assert.equal(s.clicks.filter((x) => x === name.toLowerCase()).length, 0, name);
    }
  });
  test('defect 3: a Continue with Okta control beside Create account is never clicked', async () => {
    const s = site({ prof: { snap: PROFILE({ controls: [{ text: 'Create account' }, { text: 'Continue with Okta' }, { text: 'Sign in using Yahoo' }] }), boxes: [{ tagName: 'input' }], on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
    assert.deepEqual(await run(s, makeCtx()), { outcome: 'continue' });
    assert.equal(s.clicks.some((x) => /okta|yahoo/.test(x)), false);
  });
  test('still on the profile form after the click parks with the visible error text', async () => {
    const s = site({ prof: { snap: PROFILE(), boxes: [{ tagName: 'input' }], error: true } }, 'prof');
    const r = await run(s, makeCtx());
    assert.equal(reason(r), 'account_profile_rejected');
    assert.match(r.pendingQuestion.label, /Something went wrong/);
    assert.equal(s.clicks.filter((x) => x === 'create account').length, 1);
  });
});

describe('accountStep: create', () => {
  test('the password is saved before it is filled; both password inputs and the email are filled; the page then moves on', async () => {
    const order = /** @type {string[]} */ ([]);
    const s = site({ login: { snap: CREATE(), on: { 'create account': 'app' } }, app: { snap: APP() } }, 'login', { order });
    const c = makeCtx({ order });
    const r = await run(s, c);
    assert.deepEqual(r, { outcome: 'continue' });
    assert.ok(order.indexOf('write') >= 0 && order.indexOf('write') < order.indexOf('fill:password'), JSON.stringify(order));
    assert.equal(c.saved()?.password, GEN_PW);
    assert.equal(c.saved()?.username, EMAIL);
    const pwFills = s.fills.filter((f) => f.sel.includes('password'));
    assert.deepEqual(pwFills.map((f) => f.value), [GEN_PW, GEN_PW]);
    assert.ok(s.fills.some((f) => f.value === EMAIL));
  });
  test('the credential is keyed by the host the form loaded on, never the tenant or apply host', async () => {
    const s = site({ login: { url: 'https://id.employer-sso.example.org/auth', snap: CREATE(), on: { 'create account': 'app' } }, app: { snap: APP() } }, 'login');
    const c = makeCtx();
    await run(s, c);
    assert.deepEqual(c.forHosts, ['id.employer-sso.example.org']);
  });
  test('a credentialTarget VALIDATION (an IP host) parks account_form_unclear and touches nothing', async () => {
    const s = site({ login: { url: 'https://10.1.2.3/login', snap: CREATE() } }, 'login');
    const c = makeCtx({ credentialsFor: () => { const e = new Error('bad host'); /** @type {any} */ (e).code = 'VALIDATION'; throw e; } });
    const r = await run(s, c);
    assert.equal(reason(r), 'account_form_unclear');
    assert.equal(s.fills.length, 0);
  });
  test('a create form with an extra required field parks account_create_rejected WITHOUT saving or filling', async () => {
    const s = site({ login: { snap: CREATE({ fields: [emailField(), textField()] }) } }, 'login');
    const c = makeCtx();
    const r = await run(s, c);
    assert.equal(reason(r), 'account_create_rejected');
    assert.equal(c.ops.includes('write'), false);
    assert.equal(c.saved(), null);
    assert.equal(s.fills.filter((f) => f.value !== '').length, 0, 'only clears (empty fills) may follow');
  });
  test('an optional extra field does not block the create', async () => {
    const s = site({ login: { snap: CREATE({ fields: [emailField(), textField({ required: false })] }), on: { 'create account': 'app' } }, app: { snap: APP() } }, 'login');
    const c = makeCtx();
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
  });
  test('create rejected: the credential is KEPT, the passwords are cleared before the park, and the note names the target', async () => {
    const s = site({ login: { snap: CREATE(), error: true, on: {} } }, 'login');
    const c = makeCtx();
    const r = await run(s, c);
    assert.equal(reason(r), 'account_create_rejected');
    assert.equal(r.pendingQuestion.kind, 'credential');
    assert.equal(r.pendingQuestion.target, `ic-jobsearch/${HOST}`);
    assert.match(r.pendingQuestion.label, /credential saved; account may not exist/);
    assert.match(r.pendingQuestion.label, new RegExp(`ic-jobsearch/${HOST.replace(/\./g, '\\.')}`));
    assert.equal(c.saved()?.password, GEN_PW);
    assert.equal(s.pwFilled(), false, 'password inputs are empty when the step returns');
  });
  test('the page says an account exists after the create submit: the credential is KEPT, park account_exists_credential_kept', async () => {
    const s = site({ login: { snap: CREATE(), on: { 'create account': 'dup' } }, dup: { snap: CREATE(), text: 'An account with this email already exists.' } }, 'login');
    const c = makeCtx();
    const r = await run(s, c);
    assert.equal(reason(r), 'account_exists_credential_kept');
    assert.equal(c.saved()?.password, GEN_PW);
    assert.equal(r.pendingQuestion.kind, 'credential');
  });
  test('anti-enumeration wording after a create submit: credential kept, parked with the kept-credential wording', async () => {
    const s = site({ login: { snap: CREATE(), on: { 'create account': 'dup' } }, dup: { snap: CREATE(), text: 'If an account already exists for this email, we sent a link.' } }, 'login');
    const c = makeCtx();
    const r = await run(s, c);
    assert.equal(reason(r), 'account_exists_credential_kept');
    assert.equal(c.saved()?.password, GEN_PW);
    assert.equal(r.pendingQuestion.label, `The page says an account may already exist for this email. The credential written this run was kept as ic-jobsearch/${HOST} in case the account was created; if sign-in later fails, reset the password on the site.`);
    assert.equal(JSON.stringify(r).includes(GEN_PW), false);
  });
  test('"Already registered? Sign in" link text before and after the create submit is not an exists signal: credential kept, not account_exists_credential_kept', async () => {
    const T = 'Already registered? Sign in';
    const s = site({ login: { snap: CREATE(), text: T, on: { 'create account': 'dup' } }, dup: { snap: CREATE(), text: T } }, 'login');
    const c = makeCtx();
    const r = await run(s, c);
    assert.notEqual(reason(r), 'account_exists_credential_kept');
    assert.equal(c.saved()?.password, GEN_PW);
  });
  test('exists text already on the page before the submit is not new after it: credential kept', async () => {
    const T = 'An account with this email already exists.';
    const s = site({ login: { snap: CREATE(), text: T, on: { 'create account': 'dup' } }, dup: { snap: CREATE(), text: T } }, 'login');
    const c = makeCtx();
    const r = await run(s, c);
    assert.notEqual(reason(r), 'account_exists_credential_kept');
  });
  test('exists error new after the submit on a page that carried "Already registered?" before: credential kept and parked', async () => {
    const s = site({ login: { snap: CREATE(), text: 'Already registered? Sign in', on: { 'create account': 'dup' } }, dup: { snap: CREATE(), text: 'Already registered? Sign in. An account with this email already exists.' } }, 'login');
    const c = makeCtx();
    const r = await run(s, c);
    assert.equal(reason(r), 'account_exists_credential_kept');
    assert.equal(c.saved()?.password, GEN_PW);
  });
  test('"Already have an account?" on the create panel is not an exists signal', async () => {
    const s = site({ login: { snap: CREATE(), text: 'Already have an account? Sign in', on: { 'create account': 'app' } }, app: { snap: APP() } }, 'login');
    const c = makeCtx();
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
  });
});

describe('accountStep: sign in and the toggle', () => {
  test('a saved credential means sign_in: no second account is created, the saved password is typed', async () => {
    const s = site({ login: { snap: SIGN_IN(), on: { 'sign in': 'app' } }, app: { snap: APP() } }, 'login');
    const c = makeCtx({ stored: { username: 'saved@example.com', password: STORED_PW } });
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.equal(c.ops.includes('write'), false);
    assert.deepEqual(s.fills.filter((f) => f.sel.includes('password')).map((f) => f.value), [STORED_PW]);
    assert.ok(s.fills.some((f) => f.value === 'saved@example.com'));
  });
  test('a rejected sign-in parks account_sign_in_rejected and never creates', async () => {
    const s = site({ login: { snap: SIGN_IN(), error: true, links: ['Create account'], on: { 'create account': 'create' } }, create: { snap: CREATE() } }, 'login');
    const c = makeCtx({ stored: { username: EMAIL, password: STORED_PW } });
    const r = await run(s, c);
    assert.equal(reason(r), 'account_sign_in_rejected');
    assert.equal(c.ops.includes('write'), false);
    assert.equal(s.now(), 'login');
    assert.equal(s.pwFilled(), false);
  });
  test('wrong panel with a saved credential: exactly one Sign in link is clicked, then it signs in', async () => {
    const s = site({
      create: { snap: CREATE(), links: ['Already have an account? Sign in'], on: { 'already have an account? sign in': 'login' } },
      login: { snap: SIGN_IN(), on: { 'sign in': 'app' } }, app: { snap: APP() },
    }, 'create');
    const c = makeCtx({ stored: { username: EMAIL, password: STORED_PW } });
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.equal(c.ops.includes('write'), false);
  });
  test('wrong panel and no toggle control: park account_toggle_missing', async () => {
    const s = site({ create: { snap: CREATE(), links: ['Help', 'Privacy'] } }, 'create');
    const c = makeCtx({ stored: { username: EMAIL, password: STORED_PW } });
    const r = await run(s, c);
    assert.equal(reason(r), 'account_toggle_missing');
    assert.equal(s.fills.filter((f) => f.value !== '').length, 0);
  });
  test('wrong panel and TWO candidate toggles: park account_toggle_missing', async () => {
    const s = site({ create: { snap: CREATE(), links: ['Sign in', 'Log in'] } }, 'create');
    const c = makeCtx({ stored: { username: EMAIL, password: STORED_PW } });
    assert.equal(reason(await run(s, c)), 'account_toggle_missing');
  });
  test('sign-in panel with a password-recovery link that also says "Create": only the Sign up control is the toggle', async () => {
    const s = site({
      login: { snap: SIGN_IN(), links: ['Create or reset your password', 'Sign up', 'Forgot password?'], on: { 'sign up': 'create' } },
      create: { snap: CREATE(), on: { 'create account': 'app' } }, app: { snap: APP() },
    }, 'login');
    const c = makeCtx({});
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.ok(s.clicks.includes('sign up'));
    assert.equal(s.clicks.includes('create or reset your password'), false);
  });
  test('create panel with a "Sign in" toggle and a "Trouble signing in" recovery link: the toggle is clicked', async () => {
    const s = site({
      create: { snap: CREATE(), links: ['Trouble logging in?', 'Log in'], on: { 'log in': 'login' } },
      login: { snap: SIGN_IN(), on: { 'sign in': 'app' } }, app: { snap: APP() },
    }, 'create');
    const c = makeCtx({ stored: { username: EMAIL, password: STORED_PW } });
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.ok(s.clicks.includes('log in'));
  });
  test('a sole recovery-looking "Create or reset your password" link is still clicked as the toggle', async () => {
    const s = site({
      login: { snap: SIGN_IN(), links: ['Create or reset your password'], on: { 'create or reset your password': 'create' } },
      create: { snap: CREATE(), on: { 'create account': 'app' } }, app: { snap: APP() },
    }, 'login');
    const c = makeCtx({});
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.ok(s.clicks.includes('create or reset your password'));
  });
  test('a sole "Create a password" control is clicked as the toggle', async () => {
    const s = site({
      login: { snap: SIGN_IN(), links: ['Create a password'], on: { 'create a password': 'create' } },
      create: { snap: CREATE(), on: { 'create account': 'app' } }, app: { snap: APP() },
    }, 'login');
    const c = makeCtx({});
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.ok(s.clicks.includes('create a password'));
  });
  test('sign-in panel with NO saved credential: toggles to create, saves first, then creates', async () => {
    const order = /** @type {string[]} */ ([]);
    const s = site({
      login: { snap: SIGN_IN(), links: ['Create account'], on: { 'create account': 'create' } },
      create: { snap: CREATE(), on: { 'create account': 'app' } }, app: { snap: APP() },
    }, 'login', { order });
    const c = makeCtx({ order });
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.ok(order.indexOf('write') < order.indexOf('fill:password'));
  });
});

describe('accountStep: emailed codes through a fake Gmail', () => {
  const codePages = () => ({ login: { snap: CREATE(), on: { 'create account': 'code' } }, code: { snap: CODE(), on: { verify: 'app' } }, app: { snap: APP() } });
  test('a code arrives, is typed once, and the page moves on; sentAfter is the create click time', async () => {
    const s = site(codePages(), 'login');
    const c = makeCtx({ gmail: (_h, _a, n) => (n < 3 ? { ok: true, messages: [] } : { ok: true, messages: [mail()] }) });
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.equal(c.gmailCalls.length, 3);
    assert.ok(c.gmailCalls.every((g) => g.host === HOST));
    assert.ok(s.fills.some((f) => f.value === '482913'));
    assert.deepEqual(c.sleeps, [15000, 15000]);
    assert.ok(c.gmailCalls[0].after > 1_800_000_000_000);
  });
  test('no code after 6 polls, 15 s apart: park account_code_not_found without link', async () => {
    const s = site(codePages(), 'login');
    const c = makeCtx();
    const r = await run(s, c);
    assert.equal(reason(r), 'account_code_not_found');
    assert.equal(r.pendingQuestion.link, undefined);
    assert.equal(c.gmailCalls.length, 6);
    assert.deepEqual(c.sleeps, [15000, 15000, 15000, 15000, 15000]);
  });
  test('a link-only email parks account_code_not_found with link:true', async () => {
    const s = site(codePages(), 'login');
    const linkMail = mail({ text: 'Confirm your account: https://careers.acme-hr.com/verify?token=abc' });
    const c = makeCtx({ gmail: () => ({ ok: true, messages: [linkMail] }) });
    const r = await run(s, c);
    assert.equal(reason(r), 'account_code_not_found');
    assert.equal(r.pendingQuestion.link, true);
  });
  test('another service\'s code (a different sender that never names the form host) is never typed', async () => {
    const s = site(codePages(), 'login');
    const bank = mail({ from: 'Bank <alerts@bigbank.example>', text: 'Your Acme Robotics verification code is 482913' });
    const c = makeCtx({ gmail: () => ({ ok: true, messages: [bank] }) });
    const r = await run(s, c);
    assert.equal(reason(r), 'account_code_not_found');
    assert.equal(s.fills.some((f) => f.value === '482913'), false);
  });
  test('Gmail auth failures park account_gmail_auth (gmail_auth_*, 401, no token file)', async () => {
    for (const why of ['gmail_auth_invalid_grant', 'gmail_list_401', 'gmail_get_401', 'no_token_file']) {
      const s = site(codePages(), 'login');
      const c = makeCtx({ gmail: () => ({ ok: false, reason: why }) });
      assert.equal(reason(await run(s, c)), 'account_gmail_auth', why);
      assert.equal(c.gmailCalls.length, 1);
    }
  });
  test('a transient Gmail failure keeps polling', async () => {
    const s = site(codePages(), 'login');
    const c = makeCtx({ gmail: (_h, _a, n) => (n === 1 ? { ok: false, reason: 'gmail_list_http_500' } : { ok: true, messages: [mail()] }) });
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.equal(c.gmailCalls.length, 2);
  });
  test('a rejected code parks account_code_rejected; its message id is spent (never typed twice)', async () => {
    const s = site({ login: { snap: CREATE(), on: { 'create account': 'code' } }, code: { snap: CODE(), on: { verify: 'bad' } }, bad: { snap: CODE(), error: true } }, 'login');
    const c = makeCtx({ gmail: () => ({ ok: true, messages: [mail()] }) });
    const r = await run(s, c);
    assert.equal(reason(r), 'account_code_rejected');
    assert.equal(s.fills.filter((f) => f.value === '482913').length, 1);
  });
  test('a code form with no Verify button submits with Enter', async () => {
    const s = site({ login: { snap: CREATE(), on: { 'create account': 'code' } }, code: { snap: snapOf({ fields: [codeField()], controls: [] }), on: { __enter: 'app' } }, app: { snap: APP() } }, 'login');
    const c = makeCtx({ gmail: () => ({ ok: true, messages: [mail()] }) });
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
    assert.ok(s.clicks.includes('press:Enter'));
  });
});

describe('accountStep: entry rules', () => {
  test('no email in the bank, no credentialsFor, or no gmailCodeFor: null (park exactly as today)', async () => {
    const mk = () => site({ login: { snap: CREATE() } }, 'login');
    assert.equal(await run(mk(), makeCtx({ email: null })), null);
    assert.equal(await run(mk(), makeCtx({ noGmail: true })), null);
    const c = makeCtx();
    delete /** @type {any} */ (c.ctx).credentialsFor;
    assert.equal(await run(mk(), c), null);
  });
  test('a credential store read failure is null (park as today), nothing typed', async () => {
    const s = site({ login: { snap: CREATE() } }, 'login');
    const c = makeCtx({ credentialsFor: (/** @type {string} */ host) => ({ host, target: `ic-jobsearch/${host}`, read: async () => { throw new Error('store down'); }, write: async () => {}, generatePassword: () => GEN_PW }) });
    assert.equal(await run(s, c), null);
    assert.equal(s.fills.length, 0);
  });
  test('an identity-provider host is skipped (null)', async () => {
    const s = site({ login: { url: 'https://accounts.google.com/signin', snap: IDENTIFIER() } }, 'login');
    const c = makeCtx();
    assert.equal(await run(s, c, { skipHost: (/** @type {string} */ h) => h === 'accounts.google.com' }), null);
    assert.equal(s.fills.length, 0);
  });
  test('an unclear form parks account_form_unclear', async () => {
    const s = site({ login: { snap: { formCount: 2, forms: [], hasFileInput: false } } }, 'login');
    assert.equal(reason(await run(s, makeCtx())), 'account_form_unclear');
  });
  test('a code form at entry (no click of ours triggered it) parks account_form_unclear', async () => {
    const s = site({ login: { snap: CODE() } }, 'login');
    const c = makeCtx();
    assert.equal(reason(await run(s, c)), 'account_form_unclear');
    assert.equal(c.gmailCalls.length, 0);
  });
  test('a second entry in the same run parks account_loop', async () => {
    const acct = { used: false };
    const s1 = site({ login: { snap: CREATE(), on: { 'create account': 'app' } }, app: { snap: APP() } }, 'login');
    assert.deepEqual(await run(s1, makeCtx(), { acct }), { outcome: 'continue' });
    const s2 = site({ login: { snap: CREATE() } }, 'login');
    const r = await run(s2, makeCtx(), { acct });
    assert.equal(reason(r), 'account_loop');
    assert.equal(s2.fills.length, 0);
  });
  test('identifier form: email, Next, then the create form is handled (login_wall source)', async () => {
    const s = site({ id: { snap: IDENTIFIER(), on: { next: 'create' } }, create: { snap: CREATE(), on: { 'create account': 'app' } }, app: { snap: APP() } }, 'id');
    const c = makeCtx();
    assert.deepEqual(await run(s, c), { outcome: 'continue' });
  });
  test('identifier form from revealed_no_form is unclear (B5)', async () => {
    const s = site({ id: { snap: IDENTIFIER(), on: { next: 'create' } }, create: { snap: CREATE() } }, 'id');
    assert.equal(reason(await run(s, makeCtx(), { source: 'revealed_no_form' })), 'account_form_unclear');
    assert.equal(s.fills.length, 0);
  });
});

describe('accountStep: password safety (A11, B9)', () => {
  /** every string the step could have leaked into */
  const haystack = (/** @type {any} */ c, /** @type {any} */ r, /** @type {any} */ extra = '') => JSON.stringify([c.logs, r, extra]);

  test('no log line and no pendingQuestion holds the generated or the stored password, across every outcome', async () => {
    const scenarios = [
      () => ({ s: site({ login: { snap: CREATE(), on: { 'create account': 'app' } }, app: { snap: APP() } }, 'login'), c: makeCtx() }),
      () => ({ s: site({ login: { snap: CREATE(), error: true } }, 'login'), c: makeCtx() }),
      () => ({ s: site({ login: { snap: CREATE(), on: { 'create account': 'dup' } }, dup: { snap: CREATE(), text: 'account already exists' } }, 'login'), c: makeCtx() }),
      () => ({ s: site({ login: { snap: SIGN_IN(), error: true } }, 'login'), c: makeCtx({ stored: { username: EMAIL, password: STORED_PW } }) }),
      () => ({ s: site({ login: { snap: SIGN_IN(), on: { 'sign in': 'app' } }, app: { snap: APP() } }, 'login'), c: makeCtx({ stored: { username: EMAIL, password: STORED_PW } }) }),
      () => ({ s: site({ login: { snap: CREATE(), on: { 'create account': 'code' } }, code: { snap: CODE(), on: { verify: 'bad' } }, bad: { snap: CODE(), error: true } }, 'login'), c: makeCtx({ gmail: () => ({ ok: true, messages: [mail()] }) }) }),
      () => ({ s: site({ login: { snap: CREATE(), on: { 'create account': 'code' } }, code: { snap: CODE() } }, 'login'), c: makeCtx() }),
    ];
    for (const mk of scenarios) {
      const { s, c } = mk();
      const r = await run(s, c);
      const h = haystack(c, r);
      assert.equal(h.includes(GEN_PW), false, `generated password leaked: ${h}`);
      assert.equal(h.includes(STORED_PW), false, `stored password leaked: ${h}`);
      assert.equal(s.pwFilled(), false, 'password inputs are cleared when the step returns');
      assert.equal(s.shots.every((x) => x === false), true);
    }
  });
  test('a cap.fill that throws with the value in its message is rethrown without the value (message and stack)', async () => {
    const s = site({ login: { snap: CREATE() } }, 'login', { failFill: (sel, value) => (sel.includes('password') ? new Error(`page.fill: bad value ${value} for ${sel}`) : null) });
    const c = makeCtx();
    /** @type {any} */
    let caught = null;
    try { await run(s, c); } catch (e) { caught = e; }
    assert.ok(caught, 'the step rethrows');
    assert.equal(String(caught.message).includes(GEN_PW), false);
    assert.equal(String(caught.stack).includes(GEN_PW), false);
    assert.equal(JSON.stringify(c.logs).includes(GEN_PW), false);
    assert.equal(s.pwFilled(), false);
  });
  test('a sign-in fill failure does not leak the stored password either', async () => {
    const s = site({ login: { snap: SIGN_IN() } }, 'login', { failFill: (sel, value) => (sel.includes('password') && value !== '' ? new Error(`boom ${value}`) : null) });
    const c = makeCtx({ stored: { username: EMAIL, password: STORED_PW } });
    /** @type {any} */
    let caught = null;
    try { await run(s, c); } catch (e) { caught = e; }
    assert.ok(caught);
    assert.equal(String(caught.message + caught.stack).includes(STORED_PW), false);
  });
  test('the pending question never carries field values: no email, no code, no password on non-credential parks', async () => {
    const s = site({ login: { snap: CREATE(), on: { 'create account': 'code' } }, code: { snap: CODE() } }, 'login');
    const c = makeCtx({ gmail: () => ({ ok: true, messages: [] }) });
    const r = await run(s, c);
    assert.equal(reason(r), 'account_code_not_found');
    assert.equal(r.pendingQuestion.username, undefined);
    assert.equal(JSON.stringify(r).includes(EMAIL), false);
  });
});

describe('accountStep: first read of a page still rendering', () => {
  const HYDRATING = () => snapOf({ passwordCount: 0, controls: [{ text: 'Sign in' }], headings: ['Welcome, come on in!'] });
  /** A scripted page whose accountFormState() returns the given snapshots in turn, then the last one for good. @param {any[]} snaps */
  const rendering = (snaps) => {
    const s = site({ login: { snap: snaps[0], on: { 'sign in': 'app' } }, app: { snap: APP() } }, 'login');
    let n = 0;
    s.cap.accountFormState = async () => (s.now() === 'login' ? snaps[Math.min(n++, snaps.length - 1)] : APP());
    return s;
  };
  test('a sign-in form unclear on the first read, whole on the second, is signed in with the stored credential', async () => {
    const s = rendering([HYDRATING(), SIGN_IN()]);
    const c = makeCtx({ stored: { username: EMAIL, password: STORED_PW } });
    const r = await run(s, c);
    assert.deepEqual(r, { outcome: 'continue' });
    assert.ok(s.fills.some((f) => f.value === STORED_PW));
    assert.ok(c.sleeps.length >= 1);
  });
  test('a form that stays unclear parks account_form_unclear after the re-reads, with nothing filled', async () => {
    const s = rendering([HYDRATING()]);
    const c = makeCtx({ stored: { username: EMAIL, password: STORED_PW } });
    const r = await run(s, c);
    assert.equal(reason(r), 'account_form_unclear');
    assert.equal(s.fills.filter((f) => f.value !== '').length, 0);
    assert.equal(s.clicks.length, 0);
  });
});

describe('accountStep: park evidence', () => {
  const evOf = (/** @type {any} */ r) => r.pendingQuestion.evidence;
  test('a park carries an evidence object with shapes only, and no value, password or query string', async () => {
    const FIELD_VALUE = 'typed-secret-value-9';
    const snap = snapOf({ passwordCount: 1, controls: [{ text: 'Sign in' }, { text: 'x'.repeat(80) }], fields: [emailField({ value: FIELD_VALUE, label: 'L'.repeat(100) })] });
    const s = site({ login: { url: `https://${HOST}/login/step?token=SECRETTOKEN&e=${EMAIL}`, snap, error: true } }, 'login');
    const c = makeCtx({ stored: { username: EMAIL, password: STORED_PW } });
    const r = await run(s, c);
    assert.equal(reason(r), 'account_sign_in_rejected');
    const ev = evOf(r);
    assert.equal(ev.step, 'park');
    assert.equal(ev.reason, 'account_sign_in_rejected');
    assert.equal(ev.source, 'login_wall');
    assert.equal(ev.host, HOST);
    assert.equal(ev.path, '/login/step');
    assert.equal(ev.formCount, 1);
    assert.equal(ev.passwordCount, 1);
    assert.equal(ev.fields[0].type, 'email');
    assert.equal(ev.fields[0].label.length, 60);
    assert.equal(ev.controls.every((/** @type {string} */ t) => t.length <= 40), true);
    assert.ok(ev.attempt >= 1);
    for (const h of [JSON.stringify(ev), JSON.stringify(c.logs)]) {
      for (const bad of [STORED_PW, GEN_PW, FIELD_VALUE, 'SECRETTOKEN', '?token', EMAIL]) assert.equal(h.includes(bad), false, `leaked ${bad}`);
    }
    assert.ok(c.logs.some((l) => l.evt === 'account_step' && l.outcome === 'evidence' && l.step === 'park'));
    assert.ok(c.logs.some((l) => l.evt === 'account_step' && l.outcome === 'evidence' && l.step === 'classify'));
  });
  const pathEv = async (/** @type {string} */ p, /** @type {any} */ snap) => {
    const s = site({ login: { url: `https://${HOST}${p}`, snap: snap || snapOf({ passwordCount: 1, controls: [{ text: 'Sign in' }] }), error: true } }, 'login');
    return evOf(await run(s, makeCtx({ stored: { username: EMAIL, password: STORED_PW } })));
  };
  test('a token-like path segment is redacted, ordinary segments are kept', async () => {
    assert.equal((await pathEv('/u/reset/abcDEF1234567890xyz')).path, '/u/reset/<redacted>');
    assert.equal((await pathEv('/JobBoard/3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e/login')).path, '/JobBoard/<redacted>/login');
    assert.equal((await pathEv('/verify/482913')).path, '/verify/<redacted>');
    assert.equal((await pathEv('/u/login')).path, '/u/login');
    assert.equal((await pathEv('/reset/Ab3dE9xK')).path, '/reset/<redacted>');
    assert.equal((await pathEv('/signup/JobBoard')).path, '/signup/JobBoard');
  });
  test('labels and control names lose emails and long digit runs', async () => {
    const snap = snapOf({ passwordCount: 1, controls: [{ text: 'Send code to me@x.com' }], fields: [emailField({ label: 'Email: me@x.com code 123456' })] });
    const ev = await pathEv('/login', snap);
    assert.equal(ev.fields[0].label, 'Email: <email> code <digits>');
    assert.equal(ev.controls[0], 'Send code to <email>');
    const sp = await pathEv('/login', snapOf({ passwordCount: 1, controls: [{ text: 'Sign in' }], fields: [emailField({ label: 'Code 123-456-789' })] }));
    assert.equal(sp.fields[0].label, 'Code <digits>');
  });
  test('an unclear form parks with the number of reads in the evidence', async () => {
    const s = site({ login: { snap: snapOf({ passwordCount: 0, controls: [{ text: 'Sign in' }], headings: ['Welcome'] }) } }, 'login');
    const r = await run(s, makeCtx({ stored: { username: EMAIL, password: STORED_PW } }));
    assert.equal(reason(r), 'account_form_unclear');
    assert.equal(evOf(r).classification, 'unclear');
    assert.equal(evOf(r).attempt, 5);
  });
});

// UKG Register page: a live sign-in session lands the account wall on the profile page at the first read, and its
// consent box and Create account button are custom elements the plain snapshot does not list.
const UKG = JSON.parse(readFileSync(new URL('./fixtures/account-form/ukg-register-profile.json', import.meta.url), 'utf8'));
const NONCE = 'zz';

describe('accountStep: UKG Register page as the first read', () => {
  /** A site whose custom box flips to checked when its sel is clicked, and whose Create account click moves on. */
  const ukgSite = (/** @type {{ stickyBox?: boolean }} */ o = {}) => {
    const s = site({ prof: { snap: UKG.plain, on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
    let ticked = false;
    const ctlClicks = /** @type {string[]} */ ([]);
    s.cap.accountFormState = async () => (s.now() === 'prof'
      ? mergeAccountControls(UKG.plain, UKG.listed.map((/** @type {any} */ c) => (c.role === 'checkbox' ? { ...c, checked: ticked } : c)), NONCE)
      : APP());
    s.cap.click = async (/** @type {string} */ sel) => {
      ctlClicks.push(sel);
      if (sel === `[data-jobsearch-ctl="${NONCE}:0"]`) ticked = o.stickyBox ? false : true;
      if (sel === `[data-jobsearch-ctl="${NONCE}:1"]`) await s.cap.clickSingle('', { names: ['create account'] });
    };
    return { s, ctlClicks };
  };
  const first = (/** @type {any} */ s, /** @type {any} */ source) => accountStep(s.cap, makeCtx().ctx, { source, acct: { used: false } });

  for (const source of ['account_wall', 'login_wall']) {
    test(`${source}: ticks the custom consent box, clicks the custom Create account, continues`, async () => {
      const { s, ctlClicks } = ukgSite();
      assert.deepEqual(await first(s, source), { outcome: 'continue' });
      assert.deepEqual(ctlClicks, [`[data-jobsearch-ctl="${NONCE}:0"]`, `[data-jobsearch-ctl="${NONCE}:1"]`]);
      assert.deepEqual(s.fills.filter((f) => f.value !== '').map((f) => f.value), ['Pat', 'Q Example', '5551230000']);
    });
  }
  test('a box that does not show as ticked parks before any submit', async () => {
    const { s, ctlClicks } = ukgSite({ stickyBox: true });
    assert.equal(reason(await first(s, 'account_wall')), 'account_profile_incomplete');
    assert.equal(ctlClicks.length, 1);
  });
  test('an application source never reads the page as a profile form', async () => {
    for (const source of ['apply_form_no_file', 'revealed_no_form']) {
      const { s, ctlClicks } = ukgSite();
      const r = await first(s, source);
      assert.notDeepEqual(r, { outcome: 'continue' }, source);
      assert.equal(ctlClicks.length, 0, source);
    }
  });
  test('a custom consent box whose label is marketing is never ticked', async () => {
    const { s, ctlClicks } = ukgSite();
    s.cap.accountFormState = async () => mergeAccountControls(UKG.plain, [{ ...UKG.listed[0], name: 'I agree to receive marketing offers' }, UKG.listed[1]], NONCE);
    await first(s, 'account_wall');
    assert.equal(ctlClicks.includes(`[data-jobsearch-ctl="${NONCE}:0"]`), false);
  });
});

describe('accountStep: cookie and third-party controls on the profile page', () => {
  test('a cookie box ("Accept all cookies (see Privacy Policy)") is never ticked', async () => {
    const s = site({ prof: { snap: UKG.plain, on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
    const clicks = /** @type {string[]} */ ([]);
    s.cap.accountFormState = async () => mergeAccountControls(UKG.plain, [{ ...UKG.listed[0], name: 'Accept all cookies (see Privacy Policy)' }, UKG.listed[1]], NONCE);
    s.cap.click = async (/** @type {string} */ sel) => { clicks.push(sel); };
    await accountStep(s.cap, makeCtx().ctx, { source: 'account_wall', acct: { used: false } });
    assert.equal(clicks.includes(`[data-jobsearch-ctl="${NONCE}:0"]`), false);
  });
  for (const label of ['Create account with Google', 'Create account using Microsoft', 'Next with SSO']) {
    test(`"${label}" is never counted as the submit control`, async () => {
      const s = site({ prof: { snap: UKG.plain, on: {} } }, 'prof');
      const clicks = /** @type {string[]} */ ([]);
      s.cap.accountFormState = async () => mergeAccountControls(UKG.plain, [UKG.listed[0], { ...UKG.listed[1], name: label }], NONCE);
      s.cap.click = async (/** @type {string} */ sel) => { clicks.push(sel); };
      const r = await accountStep(s.cap, makeCtx().ctx, { source: 'account_wall', acct: { used: false } });
      assert.equal(reason(r), 'account_profile_incomplete');
      assert.equal(clicks.includes(`[data-jobsearch-ctl="${NONCE}:1"]`), false);
    });
  }
});

// Park record of application 79: the account-mode read listed the page header navigation and the page text as controls.
const NAV_LISTED = [
  { idx: 0, role: 'checkbox', name: 'By checking this box, I have read and agree to the Consent and Privacy Policy*', host: '', labels: [], checked: false, required: true, disabled: false },
  { idx: 1, role: 'button', name: 'Create account', host: '', labels: ['Create account'], disabled: false, chrome: false, text: false, scoped: true },
  { idx: 2, role: 'link', name: 'Find Opportunities', host: '', labels: [], disabled: false, chrome: true, text: false, scoped: false },
  { idx: 3, role: 'button', name: 'U.S. English', host: '', labels: [], disabled: false, chrome: true, text: false, scoped: false },
  { idx: 4, role: 'link', name: 'Sign In', host: '', labels: [], disabled: false, chrome: true, text: false, scoped: false },
  { idx: 5, role: 'button', name: 'Almost there!', host: '', labels: [], disabled: false, chrome: false, text: true, scoped: true },
  { idx: 6, role: 'button', name: 'Please provide your name to set up your account', host: '', labels: [], disabled: false, chrome: false, text: true, scoped: true },
  { idx: 7, role: 'button', name: 'First name', host: '', labels: [], disabled: false, chrome: false, text: true, scoped: true },
  { idx: 8, role: 'button', name: 'Last name', host: '', labels: [], disabled: false, chrome: false, text: true, scoped: true },
  { idx: 9, role: 'button', name: 'Phone number', host: '', labels: [], disabled: false, chrome: false, text: true, scoped: true },
  { idx: 10, role: 'link', name: 'Consent and Privacy Policy*', host: '', labels: [], disabled: false, chrome: false, text: false, scoped: true },
];

describe('accountStep: page navigation is not part of the account form', () => {
  test('header navigation and label text are dropped; Create account stays the only control', () => {
    const m = mergeAccountControls(UKG.plain, NAV_LISTED, NONCE);
    assert.deepEqual(m.forms[0].controls.map((/** @type {any} */ c) => c.text), ['Create account']);
  });
  test('without the in-page flags, labels, headings and the consent link are still dropped by text', () => {
    const bare = NAV_LISTED.map(({ chrome, text, scoped, ...c }) => c).filter((c) => !/^(Find Opportunities|U\.S\. English|Sign In)$/.test(c.name));
    const m = mergeAccountControls(UKG.plain, bare, NONCE);
    assert.deepEqual(m.forms[0].controls.map((/** @type {any} */ c) => c.text), ['Create account', 'Please provide your name to set up your account']);
  });
  test('a header Sign In classifies the page as profile, picks Create account and ticks the consent box', async () => {
    const s = site({ prof: { snap: UKG.plain, on: { 'create account': 'app' } }, app: { snap: APP() } }, 'prof');
    let ticked = false;
    const ctlClicks = /** @type {string[]} */ ([]);
    s.cap.accountFormState = async () => (s.now() === 'prof'
      ? mergeAccountControls(UKG.plain, NAV_LISTED.map((c) => (c.role === 'checkbox' ? { ...c, checked: ticked } : c)), NONCE)
      : APP());
    s.cap.click = async (/** @type {string} */ sel) => {
      ctlClicks.push(sel);
      if (sel === `[data-jobsearch-ctl="${NONCE}:0"]`) ticked = true;
      if (sel === `[data-jobsearch-ctl="${NONCE}:1"]`) await s.cap.clickSingle('', { names: ['create account'] });
    };
    const r = await accountStep(s.cap, makeCtx().ctx, { source: 'account_wall', acct: { used: false } });
    assert.deepEqual(r, { outcome: 'continue' });
    assert.deepEqual(ctlClicks, [`[data-jobsearch-ctl="${NONCE}:0"]`, `[data-jobsearch-ctl="${NONCE}:1"]`]);
  });
  test('a Sign In link that is inside the form container still blocks the profile class', () => {
    const inForm = [{ idx: 0, role: 'link', name: 'Sign In', host: '', labels: [], disabled: false, chrome: false, text: false, scoped: true }];
    const m = mergeAccountControls(UKG.plain, inForm, NONCE);
    assert.deepEqual(m.forms[0].controls.map((/** @type {any} */ c) => c.text), ['Sign In']);
  });
});

describe('mergeAccountControls', () => {
  test('adds the custom checkbox as a field and the custom button as a control, each with its tag', () => {
    const m = mergeAccountControls(UKG.plain, UKG.listed, NONCE);
    const f = m.forms[0];
    const box = f.fields.find((/** @type {any} */ x) => x.type === 'checkbox');
    assert.equal(box.custom, true);
    assert.equal(box.checked, false);
    assert.equal(box.sel, `[data-jobsearch-ctl="${NONCE}:0"]`);
    assert.deepEqual(f.controls.map((/** @type {any} */ c) => c.text), ['Create account']);
  });
  test('a control the native read already has is not added twice; two forms are left alone', () => {
    const plain = { ...UKG.plain, forms: [{ ...UKG.plain.forms[0], controls: [{ text: 'Create account' }] }] };
    assert.equal(mergeAccountControls(plain, UKG.listed, NONCE).forms[0].controls.length, 1);
    const two = { formCount: 2, forms: [UKG.plain.forms[0], UKG.plain.forms[0]], hasFileInput: false };
    assert.equal(mergeAccountControls(two, UKG.listed, NONCE), two);
  });
});
