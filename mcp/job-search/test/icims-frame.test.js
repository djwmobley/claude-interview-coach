// @ts-check
/**
 * Frame-aware upload and form steps for the iCIMS adapter. The apply form lives in an iframe whose URL
 * contains in_iframe=1; a later step swaps it for a /forms?module=Forms frame. Every step must find its
 * fields by re-resolving the frame by URL, never from a cached frame. Fake pages and frames only.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApplyCapability, resolveApplyFrame, ICIMS_FRAME_URLS } from '../src/apply/apply-capability.js';
import { icims } from '../src/apply/adapters/icims.js';

/** @type {string} */
let outputRoot;
test.beforeEach(() => {
  outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsearch-icims-frame-'));
  fs.mkdirSync(path.join(outputRoot, 'resumes'), { recursive: true });
  fs.writeFileSync(path.join(outputRoot, 'resumes', 'sample-resume.docx'), 'fake docx bytes');
});
test.afterEach(() => {
  fs.rmSync(outputRoot, { recursive: true, force: true });
});

/**
 * A fake Playwright Frame (or Page): `has` lists the selectors it holds; `files` is the registered file
 * name (null until an upload); `body` is its visible text.
 * @param {string} url
 * @param {{ has?: string[], timeoutOnUpload?: boolean, noRegister?: boolean, visible?: boolean }} [o]
 */
function fakeFrame(url, o = {}) {
  const has = new Set(o.has ?? []);
  const holds = (/** @type {string} */ sel) => String(sel).split(',').some((p) => has.has(p.trim()));
  const f = {
    url: () => url,
    calls: /** @type {any[][]} */ ([]),
    files: /** @type {string|null} */ (null),
    body: '',
    async $(sel) { return holds(sel) ? {} : null; },
    async frameElement() { return { isVisible: async () => o.visible !== false }; },
    async fill(sel, v) { f.calls.push(['fill', sel, v]); },
    async selectOption(sel, v) { f.calls.push(['selectOption', sel, v]); },
    async click(sel) { f.calls.push(['click', sel]); },
    async press(sel, k) { f.calls.push(['press', sel, k]); },
    async setInputFiles(sel, p, opts) {
      f.calls.push(['setInputFiles', sel, path.basename(p), opts?.timeout ?? null]);
      if (o.timeoutOnUpload) { const e = new Error('locator.setInputFiles: Timeout 60000ms exceeded.'); e.name = 'TimeoutError'; throw e; }
      if (!o.noRegister) f.files = path.basename(p);
    },
    async waitForSelector(sel, opts) {
      f.calls.push(['waitForSelector', sel]);
      if (!holds(sel)) { const e = new Error('timeout'); e.name = 'TimeoutError'; throw e; }
      return {};
    },
    async $eval(sel, fn, arg) {
      if (sel === 'body') return f.body;
      if (sel === 'html') return arg && arg.nonce ? { count: 1 } : { marker: url };
      if (!holds(sel)) throw new Error('not attached');
      if (/files/.test(String(fn))) return f.files;
      return { tagName: 'input', type: 'text', name: null, id: null, text: '', value: '', required: false, options: null };
    },
    async $$eval(sel) { return holds(sel) ? [{ tagName: 'input', type: 'text', name: null, id: sel, text: '', value: '', required: false, options: null }] : []; },
    has,
  };
  return f;
}

/** @param {any} main @param {any[]} frames */
function fakePage(main, frames) {
  const page = Object.assign(main, {
    framesList: [main, ...frames],
    frames() { return page.framesList; },
    mainFrame() { return main; },
    async waitForTimeout() {},
  });
  return page;
}

const capFor = (/** @type {any} */ page) => makeApplyCapability(page, { signal: new AbortController().signal, applicationId: 1, outputRoot });

describe('resolveApplyFrame', () => {
  test('finds the in_iframe=1 frame by URL and the page when no frame matches', async () => {
    const inner = fakeFrame('https://careers.example.icims.com/jobs/1/job?in_iframe=1&mode=apply', { has: ['input[type="file"]'] });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job');
    const page = fakePage(main, [inner]);
    assert.equal(await resolveApplyFrame(page, ICIMS_FRAME_URLS, 'input[type="file"]'), inner);
    const bare = fakePage(fakeFrame('https://x.example/job'), []);
    assert.equal(await resolveApplyFrame(bare, ICIMS_FRAME_URLS, '#a'), bare);
  });

  test('re-resolves on every call: a frame swap between steps is followed', async () => {
    const first = fakeFrame('https://careers.example.icims.com/jobs/1/job?in_iframe=1', { has: ['#email'] });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job');
    const page = fakePage(main, [first]);
    assert.equal(await resolveApplyFrame(page, ICIMS_FRAME_URLS, '#email'), first);
    const second = fakeFrame('https://careers.example.icims.com/forms?module=Forms&x=1', { has: ['#icims_f_signature'] });
    page.framesList = [main, second];
    assert.equal(await resolveApplyFrame(page, ICIMS_FRAME_URLS, '#icims_f_signature'), second);
  });
});

describe('frame-scoped upload', () => {
  test('an iframe form uploads into the frame (not the main page) and returns the registered name', async () => {
    const inner = fakeFrame('https://careers.example.icims.com/jobs/1/job?in_iframe=1', { has: ['input[type="file"]'] });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job');
    const cap = capFor(fakePage(main, [inner])).scopedTo(ICIMS_FRAME_URLS);
    const name = await cap.upload('input[type="file"]', 'resumes/sample-resume.docx');
    assert.equal(name, 'sample-resume.docx');
    assert.equal(inner.calls.some((c) => c[0] === 'setInputFiles' && c[3] === 60000), true);
    assert.equal(main.calls.some((c) => c[0] === 'setInputFiles'), false);
  });

  test('a main-frame form (no iframe) still uploads', async () => {
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job?mode=apply', { has: ['input[type="file"]'] });
    const cap = capFor(fakePage(main, [])).scopedTo(ICIMS_FRAME_URLS);
    assert.equal(await cap.upload('input[type="file"]', 'resumes/sample-resume.docx'), 'sample-resume.docx');
    assert.equal(main.calls.some((c) => c[0] === 'setInputFiles'), true);
  });

  test('a hidden stale /forms?module=Forms frame holding a file input is skipped for the live in_iframe=1 frame', async () => {
    const stale = fakeFrame('https://careers.example.icims.com/forms?module=Forms&old=1', { has: ['input[type="file"]'], visible: false });
    const live = fakeFrame('https://careers.example.icims.com/jobs/1/job?in_iframe=1', { has: ['input[type="file"]'] });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job');
    const cap = capFor(fakePage(main, [stale, live])).scopedTo(ICIMS_FRAME_URLS);
    assert.equal(await cap.upload('input[type="file"]', 'resumes/sample-resume.docx'), 'sample-resume.docx');
    assert.equal(live.calls.some((c) => c[0] === 'setInputFiles'), true);
    assert.equal(stale.calls.some((c) => c[0] === 'setInputFiles'), false);
  });

  test('two live frames holding the file input is ambiguous: upload_failed, nothing uploaded', async () => {
    const a = fakeFrame('https://careers.example.icims.com/forms?module=Forms&a=1', { has: ['input[type="file"]'] });
    const b = fakeFrame('https://careers.example.icims.com/jobs/1/job?in_iframe=1', { has: ['input[type="file"]'] });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job');
    const cap = capFor(fakePage(main, [a, b])).scopedTo(ICIMS_FRAME_URLS);
    await assert.rejects(() => cap.upload('input[type="file"]', 'resumes/sample-resume.docx'), /More than one live frame/);
    assert.equal(a.calls.some((c) => c[0] === 'setInputFiles') || b.calls.some((c) => c[0] === 'setInputFiles'), false);
  });

  test('a frame already showing the file name, with an input that received nothing, gives upload_failed through the adapter', async () => {
    const inner = fakeFrame('https://careers.example.icims.com/jobs/1/job?in_iframe=1', { has: ['input[type="file"]'], noRegister: true });
    inner.body = 'Resume on file: sample-resume.docx';
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job', { has: ['.iCIMS_MainWrapper'] });
    const cap = makeApplyCapability(fakePage(main, [inner]), { signal: new AbortController().signal, applicationId: 1, outputRoot, uploadConfirmMs: 50 });
    const ctx = {
      applyUrl: 'https://careers.example.icims.com/jobs/1/job', profile: {}, documents: { resumePath: 'resumes/sample-resume.docx', coverletterPath: null },
      sleep: async () => {}, answers: { lookup: () => null }, submit: async () => ({ outcome: 'submitted' }),
    };
    const result = /** @type {any} */ (await icims.run(cap, /** @type {any} */ (ctx)));
    assert.equal(result.outcome, 'needs_human');
    assert.equal(result.pendingQuestion.kind, 'upload_failed');
    assert.match(result.pendingQuestion.reason, /did not register the file/);
  });

  test('waitFor and fill follow a frame swap between steps', async () => {
    const first = fakeFrame('https://careers.example.icims.com/jobs/1/job?in_iframe=1', { has: ['#email'] });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job');
    const page = fakePage(main, [first]);
    const cap = capFor(page).scopedTo(ICIMS_FRAME_URLS);
    await cap.fill('#email', 'a@example.com');
    assert.deepEqual(first.calls.filter((c) => c[0] === 'fill'), [['fill', '#email', 'a@example.com']]);
    // The form swaps to a different frame; the very next step must find its fields there.
    const second = fakeFrame('https://careers.example.icims.com/forms?module=Forms&y=2', { has: ['#icims_f_signature'] });
    page.framesList = [main, second];
    const hit = await cap.waitFor('#icims_f_signature', { timeoutMs: 1500 });
    assert.equal(hit?.tagName, 'input');
    await cap.click('#icims_f_signature');
    assert.deepEqual(second.calls.filter((c) => c[0] === 'click'), [['click', '#icims_f_signature']]);
    assert.equal(first.calls.some((c) => c[0] === 'click'), false);
  });
});

describe('iCIMS submit and click-time audit follow the current frame', () => {
  const SUBMIT = '#icims_submit_button, button[type="submit"]';
  const FIRST = 'https://careers.example.icims.com/jobs/1/job?in_iframe=1';
  const SECOND = 'https://careers.example.icims.com/forms?module=Forms&y=2';

  test('after the form swaps frames, the audit snapshot reads and the submit clicks inside the current frame', async () => {
    const first = fakeFrame(FIRST, { has: ['#icims_submit_button'] });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job');
    const page = fakePage(main, [first]);
    const cap = capFor(page).scopedTo(ICIMS_FRAME_URLS);
    assert.equal((await cap.pageState({ submitSelector: SUBMIT })).marker, FIRST);
    // The form swaps to the /forms?module=Forms frame; the next audit and click must follow it.
    const second = fakeFrame(SECOND, { has: ['#icims_submit_button'] });
    page.framesList = [main, second];
    assert.equal((await cap.pageState({ submitSelector: SUBMIT })).marker, SECOND);
    const click = await cap.clickSingle(SUBMIT, {});
    assert.equal(click.clicked, true);
    assert.equal(second.calls.some((c) => c[0] === 'click' && /data-jobsearch-click/.test(c[1])), true);
    assert.equal(first.calls.some((c) => c[0] === 'click'), false);
    assert.equal(main.calls.some((c) => c[0] === 'click'), false);
  });

  test('the adapter hands ctx.submit the frame-scoped capability, so its audit and click use the current frame', async () => {
    const first = fakeFrame(FIRST, { has: ['#icims_submit_button'] });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job', { has: ['.iCIMS_MainWrapper'] });
    const page = fakePage(main, [first]);
    const second = fakeFrame(SECOND, { has: ['#icims_submit_button'] });
    /** @type {any} */
    let seen = null;
    const ctx = {
      applyUrl: 'https://careers.example.icims.com/jobs/1/job',
      profile: {}, documents: { resumePath: null, coverletterPath: null }, sleep: async () => {}, answers: { lookup: () => null },
      submit: async (/** @type {any} */ o) => {
        page.framesList = [main, second]; // the swap happens between the field steps and the submit
        seen = { marker: (await o.cap.pageState({ submitSelector: o.submitSelector, scopeSelector: o.scopeSelector })).marker };
        await o.cap.clickSingle(o.submitSelector, {});
        return { outcome: 'submitted' };
      },
    };
    await icims.run(capFor(page), /** @type {any} */ (ctx));
    assert.equal(seen.marker, SECOND);
    assert.equal(second.calls.some((c) => c[0] === 'click'), true);
    assert.equal(first.calls.some((c) => c[0] === 'click'), false);
  });
});

describe('iCIMS adapter, frame form', () => {
  /** @param {any} cap */
  const ctxFor = (cap, extra = {}) => ({
    applyUrl: 'https://careers.example.icims.com/jobs/1/job',
    profile: { fullName: 'Sam Example', email: 'sam@example.com', phone: '5550100' },
    documents: { resumePath: 'resumes/sample-resume.docx', coverletterPath: null },
    sleep: async () => {},
    answers: { lookup: () => null },
    submit: async () => ({ outcome: 'submitted', fakeCalled: true }),
    ...extra,
  });

  test('uploads in the frame BEFORE filling profile fields, then fills them in the frame', async () => {
    const inner = fakeFrame('https://careers.example.icims.com/jobs/1/job?in_iframe=1', { has: ['input[type="file"]', '#firstName', '#lastName', '#email', '#phone'] });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job', { has: ['.iCIMS_MainWrapper'] });
    const cap = capFor(fakePage(main, [inner]));
    const result = await icims.run(cap, /** @type {any} */ (ctxFor(cap)));
    const order = inner.calls.map((c) => c[0]).filter((n) => n === 'setInputFiles' || n === 'fill');
    assert.equal(order[0], 'setInputFiles');
    assert.ok(order.includes('fill'));
    assert.equal(main.calls.some((c) => c[0] === 'fill' || c[0] === 'setInputFiles'), false);
    assert.equal(/** @type {any} */ (result).fakeCalled, true);
  });

  test('an upload timeout parks upload_failed with a reason and no file path', async () => {
    const inner = fakeFrame('https://careers.example.icims.com/jobs/1/job?in_iframe=1', { has: ['input[type="file"]'], timeoutOnUpload: true });
    const main = fakeFrame('https://careers.example.icims.com/jobs/1/job', { has: ['.iCIMS_MainWrapper'] });
    const cap = capFor(fakePage(main, [inner]));
    const result = /** @type {any} */ (await icims.run(cap, /** @type {any} */ (ctxFor(cap))));
    assert.equal(result.outcome, 'needs_human');
    assert.equal(result.pendingQuestion.kind, 'upload_failed');
    assert.match(result.pendingQuestion.reason, /timed out/i);
    assert.doesNotMatch(result.pendingQuestion.reason, /sample-resume|[A-Za-z]:\\/);
  });
});
