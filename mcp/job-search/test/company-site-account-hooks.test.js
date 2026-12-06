// @ts-check
/**
 * company_site account-step hooks (PR C2): login_wall, revealed_no_form and account_wall each try the scripted
 * account step, park exactly as before without an account context, and park account_loop on a second entry.
 * Stubs only: no DB, no browser, no model, no Gmail, no credential store.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { companySite } from '../src/apply/adapters/company-site.js';
import { COMPANY_SITE_FORM_SELECTOR } from '../src/apply/assisted/profiles/company-site.js';

const URL0 = 'https://careers.acme-hr.com/jobs/123';
const FORM_REAL = { id: 'apply', text: 'First name Last name Email Resume Upload Submit application', hasFile: true };
const GEN_PW = 'Gen#Pass-24xYz!qq';
const STORED_PW = 'Stored-Secret-77!';

const emailField = { type: 'email', autocomplete: 'email', name: 'email', id: 'email', label: 'Email address', placeholder: '', maxlength: null, inputmode: '', required: true };
const snapOf = (/** @type {any} */ o) => ({ formCount: 1, hasFileInput: false, forms: [{ action: '/auth', text: '', headings: [], controls: [{ text: 'Next' }], fields: [emailField], passwordCount: 0, newPasswordCount: 0, ...o }] });
const SIGN_IN = () => snapOf({ passwordCount: 1, controls: [{ text: 'Sign in' }], headings: ['Sign in'] });
const CREATE = () => snapOf({ passwordCount: 2, newPasswordCount: 1, controls: [{ text: 'Create account' }], headings: ['Create your account'] });

/** @param {Record<string, any>} pages @param {string} start */
function fakeSite(pages, start) {
  let cur = start;
  /** @type {Array<{ sel: string, value: string }>} */
  const fills = [];
  const pg = () => pages[cur];
  const go = (/** @type {any} */ next) => { if (next) cur = next; };
  const cap = {
    signal: new AbortController().signal,
    applicationId: 1,
    async pageState() {
      const p = pg();
      return { url: p.url ?? URL0, text: p.text ?? 'Director of Things', title: 'Job', headings: [], buttons: [], fields: p.fields ?? [], passwordFields: p.passwordFields ?? 0 };
    },
    /** @param {string} sel @param {any} o */
    async waitFor(sel, o = {}) {
      const forms = pg().forms ?? [];
      if (sel === 'form') return forms.map((/** @type {any} */ f) => ({ tagName: 'form', id: f.id, text: f.text }));
      if (sel === COMPANY_SITE_FORM_SELECTOR) return forms.filter((/** @type {any} */ f) => f.hasFile).map((/** @type {any} */ f) => ({ tagName: 'form', id: f.id, text: f.text }));
      if (sel === 'input[type="password"]' && o.all) return Array.from({ length: pg().snap?.forms[0]?.passwordCount ?? 0 }, () => ({ tagName: 'input' }));
      return null;
    },
    async accountFormState() { return pg().snap ?? { formCount: 0, forms: [], hasFileInput: false }; },
    async listControls() { return { nonce: 'nn', controls: (pg().controls ?? []).map((/** @type {any} */ c, /** @type {number} */ idx) => ({ idx, ...c })) }; },
    /** @param {string} sel @param {any} o */
    async clickSingle(sel, o = {}) {
      const m = /"nn:(\d+)"/.exec(sel);
      const p = pg();
      if (m) {
        const idx = Number(m[1]);
        if (p.reveal) Object.assign(pages[cur], p.reveal);
        go(p.next?.[idx]);
      } else {
        go(p.on?.[String((o.names ?? [''])[0])]);
      }
      return { clicked: true, count: 1 };
    },
    async fill(/** @type {string} */ sel, /** @type {string} */ value) { fills.push({ sel, value }); },
    async press() {},
    async settle() {},
    async dismissConsent() { return { found: false, clicked: null, ms: 0, error: null }; },
    async screenshot() { return { relPath: 'x', absPath: 'x' }; },
  };
  return { cap, fills, now: () => cur };
}

/** @param {{ stored?: any, account?: boolean, classify?: any }} [o] */
function makeCtx(o = {}) {
  /** @type {any[]} */
  const logs = [];
  /** @type {string[]} */
  const writes = [];
  /** @type {any} */
  const ctx = {
    applyUrl: URL0, sleep: async () => {}, rescope: () => {}, listing: { title: 'Director of Things', company: 'Acme' },
    log: (/** @type {any} */ e) => logs.push(e), profile: { email: 'me@example.com' },
  };
  if (o.account !== false) {
    ctx.credentialsFor = (/** @type {string} */ host) => ({
      host, target: `ic-jobsearch/${host}`,
      read: async () => o.stored ?? null, write: async (/** @type {string} */ _u, /** @type {string} */ p) => { writes.push(p); },
      delete: async () => {}, generatePassword: () => GEN_PW,
    });
    ctx.gmailCodeFor = async () => ({ ok: true, messages: [] });
  }
  if (o.classify) ctx.classifyPage = async () => o.classify;
  return { ctx, logs, writes };
}

const LOGIN = (/** @type {any} */ o = {}) => ({ text: 'Sign in to continue to apply', passwordFields: 1, forms: [], snap: CREATE(), on: { 'create account': 'form' }, ...o });
const FORM = { text: 'Director of Things application', forms: [FORM_REAL], snap: { formCount: 0, forms: [], hasFileInput: false } };

describe('login_wall hook', () => {
  test('the account step creates the account, then the page loop reaches the application form', async () => {
    const s = fakeSite({ login: LOGIN(), form: FORM }, 'login');
    const c = makeCtx();
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(r.outcome, 'ok', JSON.stringify(r));
    assert.deepEqual(c.writes, [GEN_PW]);
    assert.equal(s.now(), 'form');
  });
  test('with no account context the park is exactly as today (login_wall) and nothing is filled', async () => {
    const s = fakeSite({ login: LOGIN(), form: FORM }, 'login');
    const c = makeCtx({ account: false });
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(r.outcome, 'needs_human');
    assert.equal(/** @type {any} */ (r).pendingQuestion.assisted_reason, 'login_wall');
    assert.equal(s.fills.length, 0);
    assert.equal(c.writes.length, 0);
  });
  test('an account step that leaves the page on the login wall parks account_loop on the second entry', async () => {
    const s = fakeSite({ login: LOGIN({ on: { 'create account': 'login2' } }), login2: LOGIN({ snap: { formCount: 0, forms: [], hasFileInput: false }, on: {} }) }, 'login');
    const c = makeCtx();
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(r.outcome, 'needs_human');
    assert.equal(/** @type {any} */ (r).pendingQuestion.assisted_reason, 'account_loop');
    assert.equal(c.writes.length, 1, 'exactly one credential was written; no second account attempt');
  });
  test('a saved credential signs in; no new credential is written', async () => {
    const s = fakeSite({ login: LOGIN({ snap: SIGN_IN(), on: { 'sign in': 'form' } }), form: FORM }, 'login');
    const c = makeCtx({ stored: { username: 'me@example.com', password: STORED_PW } });
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(r.outcome, 'ok');
    assert.equal(c.writes.length, 0);
  });
  test('an identity-provider host never reaches the account step', async () => {
    const s = fakeSite({ login: LOGIN({ url: 'https://accounts.google.com/signin' }) }, 'login');
    const c = makeCtx();
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(r.outcome, 'needs_human');
    assert.equal(s.fills.length, 0);
  });
});

describe('revealed_no_form hook', () => {
  const revealPages = () => ({
    job: {
      forms: [], snap: SIGN_IN(), controls: [{ role: 'button', name: 'Apply now', host: '', labels: ['Apply now'] }], next: {},
      reveal: { fields: [{ tag: 'input', type: 'email', name: 'email', id: 'email', label: 'Email', visible: true, inForm: true }], on: { 'sign in': 'form' } },
    },
    form: FORM,
  });
  const classify = { class: 'job_page_with_apply', idx: 0, reason: 'apply control' };
  test('revealed fields that are a sign-in form run the account step', async () => {
    const s = fakeSite(revealPages(), 'job');
    const c = makeCtx({ stored: { username: 'me@example.com', password: STORED_PW }, classify });
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(r.outcome, 'ok', JSON.stringify(r));
    assert.ok(s.fills.some((f) => f.value === STORED_PW));
  });
  test('without an account context the park is exactly as today (revealed_no_form)', async () => {
    const s = fakeSite(revealPages(), 'job');
    const c = makeCtx({ account: false, classify });
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(r.outcome, 'needs_human');
    assert.equal(/** @type {any} */ (r).pendingQuestion.assisted_reason, 'revealed_no_form');
  });
  test('an identifier form from revealed_no_form parks account_form_unclear (B5)', async () => {
    const pages = revealPages();
    pages.job.snap = snapOf({ controls: [{ text: 'Next' }] });
    const s = fakeSite(pages, 'job');
    const c = makeCtx({ classify });
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(/** @type {any} */ (r).pendingQuestion.assisted_reason, 'account_form_unclear');
  });
});

describe('account_wall hook (B11)', () => {
  const wallPages = () => ({
    job: { forms: [], snap: SIGN_IN(), controls: [{ role: 'button', name: 'Continue', host: '', labels: ['Continue'] }], on: { 'sign in': 'form' } },
    form: FORM,
  });
  const classify = { class: 'account_wall', idx: null, reason: 'sign-in form' };
  test('an account_wall classification runs the account step before the generic park', async () => {
    const s = fakeSite(wallPages(), 'job');
    const c = makeCtx({ stored: { username: 'me@example.com', password: STORED_PW }, classify });
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(r.outcome, 'ok', JSON.stringify(r));
  });
  test('without an account context the generic account_wall park is unchanged', async () => {
    const s = fakeSite(wallPages(), 'job');
    const c = makeCtx({ account: false, classify });
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(r.outcome, 'needs_human');
    assert.equal(/** @type {any} */ (r).pendingQuestion.assisted_reason, 'account_wall');
  });
});

describe('PR-M resume at form_url skips the account step', () => {
  test('the worker strips credentialsFor and gmailCodeFor from the resume prepare call', () => {
    const src = fs.readFileSync(new URL('../src/apply/worker.js', import.meta.url), 'utf8');
    assert.match(src, /adapter\.prepare\(cap, \{ \.\.\.ctx, classifyPage: undefined, reroute: null, verify: null, credentialsFor: undefined, gmailCodeFor: undefined \}\)/);
  });
  test('prepare with no credentialsFor parks as today', async () => {
    const s = fakeSite({ login: LOGIN() }, 'login');
    const c = makeCtx({ account: false });
    const r = await companySite.prepare(/** @type {any} */ (s.cap), c.ctx);
    assert.equal(/** @type {any} */ (r).pendingQuestion.assisted_reason, 'login_wall');
  });
});
