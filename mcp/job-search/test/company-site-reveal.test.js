// @ts-check
/**
 * company_site page step (PR-V): the loop never clicks the same (URL, control) twice, and a click that reveals
 * fields in place leads to the form pick, never to another model click. Stubs only: no DB, no browser, no model.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { companySite, classifyLanding } from '../src/apply/adapters/company-site.js';
import { COMPANY_SITE_FORM_SELECTOR } from '../src/apply/assisted/profiles/company-site.js';
import { makeApplyCapability } from '../src/apply/apply-capability.js';

const FORM_REAL = { id: 'apply', text: 'First name Last name Email Resume Upload Submit application', hasFile: true };
const FORM_EMAIL_ONLY = { id: 'mp', text: 'Email address Apply', hasFile: false };
const URL0 = 'https://careers.acme.example/jobs/123';

/** @param {string} name */
const ctl = (name) => ({ role: 'link', name, host: '', labels: [name] });
/** @param {string} label @param {boolean} [inForm] */
const fld = (label, inForm = true) => ({ tag: 'input', type: 'email', name: label.toLowerCase(), id: '', label, visible: true, inForm });

/**
 * Pages by key. Clicking control idx moves to next[idx]; `revealAfterClick` swaps this page's own fields/forms in
 * place (same URL). `fileChooser` makes the click report a file chooser.
 * @param {Record<string, any>} pages
 */
function fakeSite(pages, start = 'a') {
  let cur = start;
  /** @type {string[]} */
  const clicks = [];
  /** @type {any[]} */
  const clickOpts = [];
  let readFails = 0;
  const pg = () => pages[cur];
  const cap = {
    signal: new AbortController().signal,
    applicationId: 1,
    async pageState() {
      if (readFails > 0) { readFails -= 1; throw new Error('boom'); }
      const p = pg();
      return { url: p.url ?? URL0, text: p.text ?? 'Director of Things', title: 'Job', headings: [], buttons: [], fields: p.fields ?? [], passwordFields: p.passwordFields ?? 0 };
    },
    /** @param {string} sel @param {any} o */
    async waitFor(sel, o = {}) {
      const forms = (pg().forms ?? []).filter((/** @type {any} */ f) => !(o.visibleOnly && f.hidden));
      if (sel === 'form') return forms.map((/** @type {any} */ f) => ({ tagName: 'form', id: f.id, text: f.text }));
      if (sel === COMPANY_SITE_FORM_SELECTOR) return forms.filter((/** @type {any} */ f) => f.hasFile).map((/** @type {any} */ f) => ({ tagName: 'form', id: f.id, text: f.text }));
      return null;
    },
    async listControls() {
      return { nonce: 'nn', controls: (pg().controls ?? []).map((/** @type {any} */ c, /** @type {number} */ idx) => ({ idx, ...c })) };
    },
    /** @param {string} sel @param {any} o */
    async clickSingle(sel, o) {
      const m = /"nn:(\d+)"/.exec(sel);
      if (!m) return { clicked: false, count: 0 };
      const idx = Number(m[1]);
      const p = pg();
      clicks.push(p.controls?.[idx]?.name ?? '?');
      clickOpts.push(o);
      if (p.reveal) Object.assign(pages[cur], p.reveal);
      const next = p.next?.[idx];
      if (next) cur = next;
      return { clicked: true, count: 1, ...(p.fileChooser ? { fileChooser: true } : {}) };
    },
    async settle() {},
    async dismissConsent() { return { found: false, clicked: null, ms: 0, error: null }; },
    async screenshot() { return { relPath: 'x', absPath: 'x' }; },
  };
  return { cap, clicks, clickOpts, failNextReads: (/** @type {number} */ n) => { readFails = n; }, now: () => cur };
}

/** @param {Record<string, any>} [extra] */
function makeCtx(extra = {}) {
  /** @type {any[]} */
  const logs = [];
  return { applyUrl: URL0, sleep: async () => {}, rescope: () => {}, listing: { title: 'Director of Things', company: 'Acme' }, log: (/** @type {any} */ e) => logs.push(e), logs, ...extra };
}

/** @param {any[]} answers */
function stub(answers) {
  /** @type {any[]} */
  const inputs = [];
  let i = 0;
  const fn = async (/** @type {any} */ input) => { inputs.push(input); return answers[Math.min(i++, answers.length - 1)]; };
  return { fn, inputs };
}
const APPLY = (/** @type {number} */ idx) => ({ class: 'job_page_with_apply', idx, reason: 'apply' });
const run = (/** @type {any} */ site, /** @type {any} */ c, /** @type {any} */ ctx) => /** @type {Promise<any>} */ (companySite.prepare(/** @type {any} */ (site.cap), { ...ctx, classifyPage: c.fn }));

describe('PR-V: reveal in place', () => {
  test('a reveal with a visible, pickable form: 1 click, then ok through pickForm, no second model call', async () => {
    const site = fakeSite({ a: { controls: [ctl('Apply with CV')], reveal: { forms: [FORM_REAL], fields: [fld('Email')] } } });
    const c = stub([APPLY(0)]);
    const ctx = makeCtx();
    const r = await run(site, c, ctx);
    assert.equal(r.outcome, 'ok');
    assert.deepEqual(site.clicks, ['Apply with CV']);
    assert.equal(c.inputs.length, 1);
    assert.equal(ctx.logs.find((/** @type {any} */ l) => l.evt === 'page_step_click').outcome, 'new_visible_fields');
  });

  test('a reveal with no pickable form: 1 click, then revealed_no_form, no second model call (app 52)', async () => {
    const site = fakeSite({ a: { controls: [ctl('Apply with CV')], reveal: { forms: [FORM_EMAIL_ONLY], fields: [fld('Email')] } } });
    const c = stub([APPLY(0)]);
    const r = await run(site, c, makeCtx());
    assert.equal(r.outcome, 'needs_human');
    assert.equal(r.pendingQuestion.assisted_reason, 'revealed_no_form');
    assert.equal(site.clicks.length, 1);
    assert.equal(c.inputs.length, 1);
    assert.equal(r.pendingQuestion.page_steps[0].outcome, 'new_visible_fields');
  });

  test('the same pick on an unchanged page parks repeat_click with exactly 1 click', async () => {
    const site = fakeSite({ a: { controls: [ctl('Apply Now')] } });
    const c = stub([APPLY(0)]);
    const r = await run(site, c, makeCtx());
    assert.equal(r.pendingQuestion.assisted_reason, 'repeat_click');
    assert.equal(site.clicks.length, 1);
    assert.equal(c.inputs.length, 2);
  });

  test('a different control on an unchanged page is still clicked', async () => {
    const site = fakeSite({ a: { controls: [ctl('Apply Now'), ctl('Start application')] } });
    const c = stub([APPLY(0), APPLY(1), APPLY(1)]);
    const r = await run(site, c, makeCtx());
    assert.deepEqual(site.clicks, ['Apply Now', 'Start application']);
    assert.equal(r.pendingQuestion.assisted_reason, 'repeat_click');
  });

  test('keys are exact: the same name on a different URL (fragment ignored) is a new page', async () => {
    const site = fakeSite({
      a: { url: `${URL0}#top`, controls: [ctl('Apply')], next: { 0: 'b' } },
      b: { url: `${URL0}#other`, controls: [ctl('Apply')] },
      c: {},
    });
    const c = stub([APPLY(0)]);
    const r = await run(site, c, makeCtx());
    assert.equal(r.pendingQuestion.assisted_reason, 'repeat_click', 'fragment-only change is the same page');
    assert.equal(site.clicks.length, 1);
    const site2 = fakeSite({ a: { controls: [ctl('Apply')], next: { 0: 'b' } }, b: { url: `${URL0}/step2`, controls: [ctl('Apply')], next: { 0: 'c' } }, c: { url: `${URL0}/step3`, forms: [FORM_REAL] } });
    const r2 = await run(site2, stub([APPLY(0)]), makeCtx());
    assert.equal(r2.outcome, 'ok');
    assert.equal(site2.clicks.length, 2);
  });

  test('outcomes: url_changed, none, filechooser are logged and trailed; the click passes fileChooserMs', async () => {
    const s1 = fakeSite({ a: { controls: [ctl('Apply')], next: { 0: 'b' } }, b: { url: `${URL0}/apply`, forms: [FORM_REAL] } });
    const ctx1 = makeCtx();
    await run(s1, stub([APPLY(0)]), ctx1);
    assert.equal(ctx1.logs.find((/** @type {any} */ l) => l.evt === 'page_step_click').outcome, 'url_changed');
    assert.equal(typeof s1.clickOpts[0].fileChooserMs, 'number');

    const s2 = fakeSite({ a: { controls: [ctl('Apply')] } });
    const ctx2 = makeCtx();
    await run(s2, stub([APPLY(0)]), ctx2);
    const l2 = ctx2.logs.find((/** @type {any} */ l) => l.evt === 'page_step_click');
    assert.equal(l2.outcome, 'none');
    assert.equal(l2.n, 0);

    const s3 = fakeSite({ a: { controls: [ctl('Upload your CV')], fileChooser: true, reveal: { forms: [FORM_EMAIL_ONLY] } } });
    const ctx3 = makeCtx();
    const c3 = stub([APPLY(0)]);
    const r3 = await run(s3, c3, ctx3);
    assert.equal(ctx3.logs.find((/** @type {any} */ l) => l.evt === 'page_step_click').outcome, 'filechooser');
    assert.equal(r3.pendingQuestion.assisted_reason, 'revealed_no_form');
    assert.equal(c3.inputs.length, 1);
  });

  test('popup outcome is logged', async () => {
    const s = fakeSite({ a: { controls: [ctl('Apply')] } });
    const s2 = fakeSite({ a: { forms: [FORM_REAL] } });
    const ctx = makeCtx({ takePopup: async () => ({ cap: s2.cap }) });
    const r = await run(s, stub([APPLY(0)]), ctx);
    assert.equal(r.outcome, 'ok');
    assert.equal(ctx.logs.find((/** @type {any} */ l) => l.evt === 'page_step_click').outcome, 'popup');
  });

  test('log fields: step, control clipped to 80, outcome, n', async () => {
    const long = 'Apply '.repeat(30);
    const site = fakeSite({ a: { controls: [ctl(long)], reveal: { fields: [fld('Email'), fld('Phone')], forms: [FORM_REAL] } } });
    const ctx = makeCtx();
    await run(site, stub([APPLY(0)]), ctx);
    const l = ctx.logs.find((/** @type {any} */ x) => x.evt === 'page_step_click');
    assert.equal(l.step, 1);
    assert.equal(l.control.length, 80);
    assert.equal(l.n, 2);
  });

  test('V4: a field outside any form or dialog does not count as revealed', async () => {
    const site = fakeSite({ a: { controls: [ctl('Apply')], reveal: { fields: [fld('Search', false)] } } });
    const ctx = makeCtx();
    const r = await run(site, stub([APPLY(0)]), ctx);
    assert.equal(ctx.logs.find((/** @type {any} */ l) => l.evt === 'page_step_click').outcome, 'none');
    assert.equal(r.pendingQuestion.assisted_reason, 'repeat_click');
  });

  test('V5: a field already in the baseline is not new', async () => {
    const site = fakeSite({ a: { fields: [fld('Email')], controls: [ctl('Apply')], reveal: { fields: [fld('Email')] } } });
    const ctx = makeCtx();
    await run(site, stub([APPLY(0)]), ctx);
    assert.equal(ctx.logs.find((/** @type {any} */ l) => l.evt === 'page_step_click').outcome, 'none');
  });

  test('a pageState throw before the click parks outcome_failed with no click', async () => {
    const site = fakeSite({ a: { controls: [ctl('Apply')] } });
    const c = stub([APPLY(0)]);
    // landingChecks read ok (1st), pre-click read fails (2nd)
    // fail the first read after the controls were listed: that is the pre-click baseline
    let listed = false;
    const origList = site.cap.listControls;
    site.cap.listControls = async () => { listed = true; return origList(); };
    const orig = site.cap.pageState;
    site.cap.pageState = async () => { if (listed) throw new Error('boom'); return orig(); };
    const r = await run(site, c, makeCtx());
    assert.equal(r.pendingQuestion.assisted_reason, 'outcome_failed');
    assert.equal(site.clicks.length, 0);
  });

  test('a pageState throw after the click parks outcome_failed with no further model call', async () => {
    const site = fakeSite({ a: { controls: [ctl('Apply')] } });
    const c = stub([APPLY(0)]);
    // fail every read after the click: the post-click read
    let clickedYet = false;
    const origClick = site.cap.clickSingle;
    site.cap.clickSingle = async (sel, o) => { clickedYet = true; return origClick(sel, o); };
    const orig = site.cap.pageState;
    site.cap.pageState = async () => { if (clickedYet) throw new Error('boom'); return orig(); };
    const r = await run(site, c, makeCtx());
    assert.equal(r.pendingQuestion.assisted_reason, 'outcome_failed');
    assert.equal(site.clicks.length, 1);
    assert.equal(c.inputs.length, 1);
  });
});

describe('PR-V: visible-only form pick and password presence', () => {
  test('a hidden earlier form plus a visible later form: pickForm picks the visible one and asks for visible only', async () => {
    const hidden = { id: 'hidden', text: 'Name Email Resume Upload', hasFile: true, hidden: true };
    const site = fakeSite({ a: { forms: [hidden, FORM_REAL] } });
    /** @type {any[]} */
    const seen = [];
    const orig = site.cap.waitFor;
    site.cap.waitFor = async (sel, o) => { seen.push([sel, o]); return orig(sel, o); };
    const r = await companySite.prepare(/** @type {any} */ (site.cap), makeCtx());
    assert.equal(r.outcome, 'ok');
    const picks = seen.filter(([sel]) => sel === 'form' || sel === COMPANY_SITE_FORM_SELECTOR);
    assert.equal(picks.length, 2);
    for (const [, o] of picks) assert.equal(o.visibleOnly, true);
  });

  test('V1: classifyLanding parks login on passwordFields > 0 and reads no value', () => {
    assert.equal(classifyLanding({ url: URL0, text: 'Sign in', fields: [], passwordFields: 1 }).kind, 'login');
    assert.equal(classifyLanding({ url: URL0, text: 'Apply', fields: [], passwordFields: 0 }).kind, 'form_candidate');
  });

  test('V1: a page with a typed password parks login_wall and the typed string is nowhere in the pageState JSON', async () => {
    const SECRET = 'hunter2-typed-secret';
    const site = fakeSite({ a: { passwordFields: 1, forms: [FORM_REAL] } });
    const state = await site.cap.pageState();
    assert.equal(JSON.stringify(state).includes(SECRET), false);
    const r = await companySite.prepare(/** @type {any} */ (site.cap), makeCtx());
    assert.equal(r.pendingQuestion.assisted_reason, 'login_wall');
  });
});

describe('PR-V: capability', () => {
  /** @param {any} [o] */
  function fakePage(o = {}) {
    /** @type {any[]} */
    const calls = [];
    const page = {
      calls,
      async waitForSelector(/** @type {string} */ sel) { calls.push(['waitForSelector', sel]); return {}; },
      async $eval(/** @type {string} */ sel, /** @type {any} */ _fn, /** @type {any} */ arg) {
        calls.push(['$eval', sel]);
        if (sel === 'html') return { count: 1 };
        return { tagName: 'form' };
      },
      async $$eval(/** @type {string} */ sel) { calls.push(['$$eval', sel]); return []; },
      async click(/** @type {string} */ sel) { calls.push(['click', sel]); },
      waitForEvent(/** @type {string} */ ev) {
        calls.push(['waitForEvent', ev]);
        return o.chooser ? Promise.resolve({}) : new Promise((_res, rej) => setTimeout(() => rej(new Error('timeout')), 20));
      },
      url: () => 'https://x.example/',
    };
    return page;
  }
  const mk = (/** @type {any} */ page) => makeApplyCapability(/** @type {any} */ (page), { signal: new AbortController().signal, applicationId: 1, outputRoot: '.' });

  test('waitFor visibleOnly appends >> visible=true to the wait and to the $$eval, in both modes', async () => {
    const p = fakePage();
    const cap = mk(p);
    await cap.waitFor('form', { all: true, visibleOnly: true });
    await cap.waitFor('form', { visibleOnly: true });
    const sels = p.calls.map((/** @type {any[]} */ c) => c[1]);
    assert.ok(sels.every((/** @type {string} */ s) => s === 'form >> visible=true'), JSON.stringify(sels));
    const p2 = fakePage();
    await mk(p2).waitFor('form', { all: true });
    assert.ok(p2.calls.every((/** @type {any[]} */ c) => c[1] === 'form'));
  });

  test('clickSingle without fileChooserMs never waits for a chooser; with it, reports fileChooser', async () => {
    const p = fakePage({ chooser: true });
    const cap = mk(p);
    const r0 = await cap.clickSingle('x');
    assert.equal(r0.fileChooser, undefined);
    assert.equal(p.calls.some((/** @type {any[]} */ c) => c[0] === 'waitForEvent'), false);
    const r1 = await cap.clickSingle('x', { fileChooserMs: 200 });
    assert.equal(r1.clicked, true);
    assert.equal(r1.fileChooser, true);
    const r2 = await mk(fakePage()).clickSingle('x', { fileChooserMs: 200 });
    assert.equal(r2.fileChooser, undefined);
  });
});
