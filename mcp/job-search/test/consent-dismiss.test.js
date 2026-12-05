// @ts-check
/**
 * Consent overlays never decide an apply outcome (src/apply/consent-dismiss.js). Stubbed pages and frames
 * only: no real browser, no network, no spawned powershell.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeName } from '../src/apply/assisted/guard.js';
import {
  CONSENT_PHRASES, CONSENT_FIND_FN, pickConsentClick, consentRefusal, dismissConsentOverlays, runConsentDismiss, MAX_CONSENT_CLICKS,
} from '../src/apply/consent-dismiss.js';

const COOKIE_TEXT = 'We use cookies to improve your experience.';

/** @param {Record<string, any>} [o] */
const fact = (o = {}) => ({
  idx: 0, tag: 'button', role: null, type: 'button', hasForm: false, text: 'Accept All Cookies', ariaLabel: '', value: '', title: '', href: null,
  nearestText: COOKIE_TEXT, overlayFields: false, ...o,
});

describe('phrases and the one normalizer', () => {
  test('every phrase is stored already normalized', () => {
    for (const p of CONSENT_PHRASES) assert.equal(normalizeName(p), p);
  });
  test('no non-English phrase is listed', () => {
    assert.ok(!CONSENT_PHRASES.includes('alle akzeptieren'));
  });
});

describe('pickConsentClick: match rule', () => {
  test("app 52's OneTrust labels: only Accept All Cookies is clicked", () => {
    const facts = [
      fact({ idx: 0, text: 'Cookies Settings' }),
      fact({ idx: 1, text: 'Reject All' }),
      fact({ idx: 2, text: 'Accept All Cookies' }),
      fact({ idx: 3, text: 'Apply with CV' }),
      fact({ idx: 4, text: 'Confirm My Choices' }),
    ];
    assert.deepEqual(pickConsentClick(facts), { idx: 2, name: 'accept all cookies' });
  });

  test('NBSP, zero-width and fullwidth variants still match', () => {
    for (const text of ['Accept All Cookies', 'Acc​ept all cookies', 'Ａｃｃｅｐｔ Ａｌｌ Ｃｏｏｋｉｅｓ', '  ACCEPT ALL COOKIES.  ']) {
      assert.deepEqual(pickConsentClick([fact({ text })]), { idx: 0, name: 'accept all cookies' }, JSON.stringify(text));
    }
  });

  test('an empty text falls back to the aria-label for equality', () => {
    assert.deepEqual(pickConsentClick([fact({ text: '', ariaLabel: 'Accept' })]), { idx: 0, name: 'accept' });
  });

  test('equality is strict: a longer name containing a phrase is not a match', () => {
    assert.equal(pickConsentClick([fact({ text: 'Accept all cookies and continue' })]), null);
  });

  test('refused: Submit, Confirm my choices, Apply now, fullwidth Submit and Apply', () => {
    for (const text of ['Submit', 'Confirm my choices', 'Apply now', 'Ｓubmit', 'Ａpply']) {
      assert.equal(pickConsentClick([fact({ text })]), null, text);
    }
    // a deny or apply word in ANY name source refuses an otherwise matching name
    assert.equal(pickConsentClick([fact({ title: 'Ｓubmit' })]), null);
    assert.equal(pickConsentClick([fact({ ariaLabel: 'Ａpply now' })]), null);
    assert.equal(pickConsentClick([fact({ value: 'Manage preferences' })]), null);
    for (const w of ['manage', 'settings', 'preferences', 'customize', 'policy', 'options', 'choices', 'vendors']) {
      assert.equal(consentRefusal(fact({ title: `view ${w}` })), 'deny_word', w);
    }
  });

  test('an anchor that navigates away is refused; empty, #, and javascript: hrefs are allowed', () => {
    assert.equal(pickConsentClick([fact({ tag: 'a', type: null, href: 'https://other.example/privacy' })]), null);
    assert.equal(pickConsentClick([fact({ tag: 'a', type: null, href: '/accept' })]), null);
    for (const href of ['', '#', '#accept', 'javascript:void(0)']) {
      assert.deepEqual(pickConsentClick([fact({ tag: 'a', type: null, href })]), { idx: 0, name: 'accept all cookies' }, href);
    }
  });

  test('an overlay with fields is refused', () => {
    assert.equal(pickConsentClick([fact({ overlayFields: true })]), null);
  });

  test('an overlay whose text lacks "cookie" is refused (text tier)', () => {
    assert.equal(pickConsentClick([fact({ nearestText: 'Sign up for our newsletter' })]), null);
    assert.equal(pickConsentClick([fact({ nearestText: 'Ｃｏｏｋｉｅ notice' })]) !== null, true);
  });

  test('no overlay ancestor refuses', () => {
    assert.equal(pickConsentClick([fact({ nearestText: null })]), null);
  });

  test('C16: form submitters are refused, a typed button in a form and a formless default button are not', () => {
    assert.equal(pickConsentClick([fact({ tag: 'button', type: 'submit', hasForm: true })]), null, 'no-type button in a form (DOM type submit)');
    assert.deepEqual(pickConsentClick([fact({ tag: 'button', type: 'button', hasForm: true })]), { idx: 0, name: 'accept all cookies' });
    assert.deepEqual(pickConsentClick([fact({ tag: 'button', type: 'submit', hasForm: false })]), { idx: 0, name: 'accept all cookies' });
    assert.equal(pickConsentClick([fact({ tag: 'input', type: 'submit', hasForm: false, text: '', value: 'Accept' })]), null);
    assert.equal(pickConsentClick([fact({ tag: 'input', type: 'image', hasForm: false, text: '', value: 'Accept' })]), null);
    assert.deepEqual(pickConsentClick([fact({ tag: 'div', role: 'button', type: null, hasForm: false })]), { idx: 0, name: 'accept all cookies' });
  });

  test('garbage input is total: no click', () => {
    assert.equal(pickConsentClick(/** @type {any} */ (null)), null);
    assert.equal(pickConsentClick(/** @type {any} */ ([null, 5, {}])), null);
  });
});

// ---- CONSENT_FIND_FN against a stubbed globalThis.document --------------------------------------------

/**
 * @param {string} tag
 * @param {{ attrs?: Record<string, string>, style?: Record<string, string>, rect?: { width: number, height: number }, disabled?: boolean, value?: string }} [o]
 * @param {any[]} [kids]
 */
function el(tag, o = {}, kids = []) {
  /** @type {any} */
  const e = {
    tagName: tag.toUpperCase(), nodeType: 1, attrs: new Map(Object.entries(o.attrs ?? {})), childNodes: [], parentElement: null, parentNode: null,
    shadowRoot: null, _style: o.style, rect: o.rect ?? { width: 10, height: 10 }, disabled: o.disabled, value: o.value,
    getAttribute(/** @type {string} */ k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
    setAttribute(/** @type {string} */ k, /** @type {string} */ v) { this.attrs.set(k, String(v)); },
    removeAttribute(/** @type {string} */ k) { this.attrs.delete(k); },
    getBoundingClientRect() { return this.rect; },
    querySelectorAll() { /** @type {any[]} */ const out = []; const walk = (/** @type {any} */ n) => { for (const c of n.childNodes) if (c.nodeType === 1) { out.push(c); walk(c); } }; walk(this); return out; },
    get textContent() { return this.childNodes.map((/** @type {any} */ c) => c.textContent).join(''); },
    get innerText() { return this.textContent; },
    get form() { for (let n = this.parentElement; n; n = n.parentElement) if (n.tagName === 'FORM') return n; return null; },
    get type() {
      const t = this.attrs.get('type');
      if (this.tagName === 'BUTTON') return (t ?? 'submit').toLowerCase();
      if (this.tagName === 'INPUT') return (t ?? 'text').toLowerCase();
      return undefined;
    },
  };
  for (const k of kids) adopt(e, k);
  return e;
}
/** @param {any} parent @param {any} kid */
function adopt(parent, kid) {
  const node = typeof kid === 'string' ? { nodeType: 3, textContent: kid } : kid;
  if (node.nodeType === 1) { node.parentElement = parent.nodeType === 1 ? parent : null; node.parentNode = parent; }
  parent.childNodes.push(node);
}
/** An open shadow root on `host`, with `kids` inside it. */
function shadow(host, kids) {
  const root = { nodeType: 11, childNodes: /** @type {any[]} */ ([]), host, querySelectorAll: host.querySelectorAll };
  root.querySelectorAll = function () { /** @type {any[]} */ const out = []; const walk = (/** @type {any} */ n) => { for (const c of n.childNodes) if (c.nodeType === 1) { out.push(c); walk(c); } }; walk(this); return out; };
  for (const k of kids) { adopt(root, k); }
  host.shadowRoot = root;
  return root;
}
const FIXED = { position: 'fixed', visibility: 'visible', display: 'block' };
const PLAIN = { position: 'static', visibility: 'visible', display: 'block' };

/** Run fn with a stubbed document and getComputedStyle built from `body`. @param {any} body @param {() => any} fn */
function withDom(body, fn) {
  const g = /** @type {any} */ (globalThis);
  const saved = { document: g.document, getComputedStyle: g.getComputedStyle };
  const html = el('html', {}, [body]);
  g.document = { body, querySelectorAll: () => html.querySelectorAll() };
  g.getComputedStyle = (/** @type {any} */ e) => e._style ?? PLAIN;
  try { return fn(); } finally { g.document = saved.document; g.getComputedStyle = saved.getComputedStyle; }
}
/** @param {any} body @param {Record<string, any>} [req] */
const find = (body, req = {}) => withDom(body, () => CONSENT_FIND_FN(/** @type {any} */ (null), { nonce: 'nn', isChild: false, ...req }));

describe('CONSENT_FIND_FN (stubbed document)', () => {
  const btn = (/** @type {string} */ label, /** @type {Record<string, string>} */ attrs = {}) => el('button', { attrs: { type: 'button', ...attrs } }, [label]);

  test('reports raw facts for a fixed-position cookie banner and stamps the candidates', () => {
    const accept = btn('Accept All Cookies');
    const body = el('body', {}, [el('div', { style: FIXED }, ['We use cookies. ', accept, btn('Cookies Settings')]), el('a', { attrs: { href: '/jobs' } }, ['Jobs'])]);
    const facts = find(body);
    assert.equal(facts.length, 2, 'the page link has no overlay ancestor and is not reported');
    assert.deepEqual(facts.map((/** @type {any} */ f) => f.text), ['Accept All Cookies', 'Cookies Settings']);
    assert.match(facts[0].nearestText, /cookies/i);
    assert.equal(facts[0].overlayFields, false);
    assert.equal(accept.getAttribute('data-jobsearch-consent'), 'nn:0');
    assert.deepEqual(pickConsentClick(facts), { idx: 0, name: 'accept all cookies' });
  });

  test('role=dialog and aria-modal ancestors count as overlays', () => {
    const a = btn('Accept');
    const b = btn('Accept');
    const body = el('body', {}, [el('div', { attrs: { role: 'dialog' } }, ['cookie ', a]), el('div', { attrs: { 'aria-modal': 'true' } }, ['cookie ', b])]);
    assert.equal(find(body).length, 2);
  });

  test('password and tel fields in the overlay refuse; checkbox and hidden do not', () => {
    for (const type of ['password', 'tel', 'text', 'email', 'file']) {
      const body = el('body', {}, [el('div', { style: FIXED }, ['cookie ', btn('Accept'), el('input', { attrs: { type } })])]);
      assert.equal(pickConsentClick(find(body)), null, type);
    }
    for (const type of ['checkbox', 'radio', 'hidden', 'submit']) {
      const body = el('body', {}, [el('div', { style: FIXED }, ['cookie ', btn('Accept'), el('input', { attrs: { type } })])]);
      assert.notEqual(pickConsentClick(find(body)), null, type);
    }
    const sel = el('body', {}, [el('div', { style: FIXED }, ['cookie ', btn('Accept'), el('select')])]);
    assert.equal(pickConsentClick(find(sel)), null);
    const ta = el('body', {}, [el('div', { style: FIXED }, ['cookie ', btn('Accept'), el('textarea')])]);
    assert.equal(pickConsentClick(find(ta)), null);
    const ce = el('body', {}, [el('div', { style: FIXED }, ['cookie ', btn('Accept'), el('div', { attrs: { contenteditable: 'true' } })])]);
    assert.equal(pickConsentClick(find(ce)), null);
  });

  test('a whole-page <form> wrapper with fields OUTSIDE the overlay still clicks a type=button banner button', () => {
    const accept = btn('Accept All Cookies');
    const form = el('form', {}, [el('input', { attrs: { type: 'text' } }), el('div', { style: FIXED }, ['We use cookies ', accept])]);
    const facts = find(el('body', {}, [form]));
    assert.equal(facts[0].hasForm, true);
    assert.equal(facts[0].overlayFields, false);
    assert.deepEqual(pickConsentClick(facts), { idx: 0, name: 'accept all cookies' });
  });

  test('C16: a banner <button> with no type inside a whole-page <form> is NOT clicked; type=button is; no type and no form is', () => {
    const noType = el('button', {}, ['Accept All Cookies']);
    const inForm = el('body', {}, [el('form', {}, [el('div', { style: FIXED }, ['We use cookies ', noType])])]);
    assert.equal(pickConsentClick(find(inForm)), null);
    const typed = el('body', {}, [el('form', {}, [el('div', { style: FIXED }, ['We use cookies ', btn('Accept All Cookies')])])]);
    assert.notEqual(pickConsentClick(find(typed)), null);
    const free = el('body', {}, [el('div', { style: FIXED }, ['We use cookies ', el('button', {}, ['Accept All Cookies'])])]);
    assert.notEqual(pickConsentClick(find(free)), null);
  });

  test('the cookie test uses the NEAREST overlay, the fields test the OUTERMOST', () => {
    const accept = btn('Accept');
    const inner = el('div', { attrs: { role: 'dialog' } }, ['Sign up now ', accept]);
    const outer = el('div', { style: FIXED }, ['We use cookies. ', inner]);
    assert.equal(pickConsentClick(find(el('body', {}, [outer]))), null, 'nearest overlay text has no cookie');
    const accept2 = btn('Accept');
    const inner2 = el('div', { attrs: { role: 'dialog' } }, ['cookie ', accept2]);
    const outer2 = el('div', { style: FIXED }, [inner2, el('input', { attrs: { type: 'email' } })]);
    assert.equal(pickConsentClick(find(el('body', {}, [outer2]))), null, 'the outermost overlay holds a field');
  });

  test('hidden, zero-size and disabled candidates are not reported', () => {
    const body = el('body', {}, [el('div', { style: FIXED }, [
      'cookie ',
      el('button', { attrs: { type: 'button' }, style: { ...FIXED, visibility: 'hidden' } }, ['Accept']),
      el('button', { attrs: { type: 'button' }, rect: { width: 0, height: 0 } }, ['Accept']),
      el('button', { attrs: { type: 'button' }, disabled: true }, ['Accept']),
    ])]);
    assert.equal(find(body).length, 0);
  });

  test('a hit inside an open shadow root, and an overlay ancestor walk that crosses the shadow host', () => {
    const accept = btn('Accept All Cookies');
    const host = el('div', { style: FIXED }, ['cookie banner']);
    shadow(host, [accept]);
    const facts = find(el('body', {}, [host]));
    assert.equal(facts.length, 1);
    assert.deepEqual(pickConsentClick(facts), { idx: 0, name: 'accept all cookies' });
  });

  test('a field inside the overlay shadow root refuses', () => {
    const accept = btn('Accept');
    const host = el('div', { style: FIXED }, ['cookie']);
    shadow(host, [accept, el('input', { attrs: { type: 'password' } })]);
    assert.equal(pickConsentClick(find(el('body', {}, [host]))), null);
  });

  test('in a child frame the overlay is the frame body (no ancestor needed)', () => {
    const accept = btn('Accept All Cookies');
    const body = el('body', {}, ['This site uses cookies ', accept]);
    assert.deepEqual(pickConsentClick(find(body, { isChild: true })), { idx: 0, name: 'accept all cookies' });
    assert.equal(find(body, { isChild: false }).length, 0, 'main frame with no overlay ancestor reports nothing');
  });

  test('only re-reports the stamped element; clear removes every stamp', () => {
    const accept = btn('Accept');
    const body = el('body', {}, [el('div', { style: FIXED }, ['cookie ', accept, btn('Close')])]);
    const html = el('html', {}, [body]);
    const g = /** @type {any} */ (globalThis);
    const saved = { document: g.document, getComputedStyle: g.getComputedStyle };
    g.document = { body, querySelectorAll: () => html.querySelectorAll() };
    g.getComputedStyle = (/** @type {any} */ e) => e._style ?? PLAIN;
    try {
      CONSENT_FIND_FN(/** @type {any} */ (null), { nonce: 'zz', isChild: false });
      const again = CONSENT_FIND_FN(/** @type {any} */ (null), { only: 'zz:1', isChild: false });
      assert.equal(again.length, 1);
      assert.equal(again[0].text, 'Close');
      assert.equal(again[0].idx, 1);
      CONSENT_FIND_FN(/** @type {any} */ (null), { clear: true });
      assert.equal(accept.getAttribute('data-jobsearch-consent'), null);
      assert.equal(CONSENT_FIND_FN(/** @type {any} */ (null), { only: 'zz:1', isChild: false }).length, 0);
    } finally { g.document = saved.document; g.getComputedStyle = saved.getComputedStyle; }
  });
});

// ---- dismissConsentOverlays over stubbed frames --------------------------------------------------------

/**
 * A stub frame: $eval answers the find, only and clear requests; click records the selector.
 * @param {{ facts?: any[], hang?: boolean, throwEval?: Error, clickThrows?: Error, reappear?: boolean, name?: string }} [o]
 */
function frame(o = {}) {
  const f = {
    name: o.name ?? 'frame',
    facts: o.facts ?? [],
    /** @type {string[]} */ clicks: [],
    clears: 0,
    evalCalls: 0,
    async $eval(/** @type {string} */ _sel, /** @type {any} */ _fn, /** @type {any} */ req) {
      f.evalCalls += 1;
      if (o.hang) return new Promise(() => {});
      if (o.throwEval) throw o.throwEval;
      if (req.clear) { f.clears += 1; return []; }
      if (req.only) { const idx = Number(req.only.split(':').pop()); return f.facts.filter((x) => x.idx === idx); }
      return f.facts;
    },
    async click(/** @type {string} */ sel, /** @type {any} */ opts) {
      if (o.clickThrows) throw o.clickThrows;
      f.clicks.push(sel);
      assert.ok(opts.timeout >= 1);
      if (!o.reappear) f.facts = [];
    },
    async waitForSelector() {},
  };
  return f;
}
/** @param {any} main @param {any[]} [children] */
function page(main, children = []) {
  return {
    mainFrame: () => main,
    frames: () => [main, ...children],
    click() { throw new Error('page.click must never be used'); },
  };
}

describe('dismissConsentOverlays', () => {
  test('clicks only the accept button through the owning frame, settles, clears the stamp', async () => {
    const main = frame({ facts: [fact({ idx: 0, text: 'Cookies Settings' }), fact({ idx: 1, text: 'Accept All Cookies' }), fact({ idx: 2, text: 'Apply with CV' })] });
    /** @type {number[]} */
    const settles = [];
    const r = await dismissConsentOverlays(page(main), { settle: async (ms) => { settles.push(ms); } });
    assert.equal(r.found, true);
    assert.equal(r.clicked, 'accept all cookies');
    assert.equal(r.error, null);
    assert.equal(main.clicks.length, 1);
    assert.match(main.clicks[0], /^\[data-jobsearch-consent="[0-9a-f]+:1"\]$/);
    assert.deepEqual(settles.length, 1);
    assert.ok(settles[0] <= 1500);
    assert.ok(main.clears >= 1, 'the nonce attribute is removed after the click');
  });

  test('a hit inside an iframe is clicked through that frame, never page.click', async () => {
    const main = frame({ facts: [fact({ text: 'Jobs' })] });
    const child = frame({ facts: [fact({ idx: 0 })] });
    const r = await dismissConsentOverlays(page(main, [child]), {});
    assert.equal(r.clicked, 'accept all cookies');
    assert.equal(child.clicks.length, 1);
    assert.equal(main.clicks.length, 0);
  });

  test('main frame is tried first when both have a hit', async () => {
    const main = frame({ facts: [fact()] });
    const child = frame({ facts: [fact()] });
    await dismissConsentOverlays(page(main, [child]), {});
    assert.equal(main.clicks.length, 1);
  });

  test('a hung $eval in one frame does not block a hit in another, and returns within budget', async () => {
    const main = frame({ hang: true });
    const child = frame({ facts: [fact()] });
    const t0 = Date.now();
    const r = await dismissConsentOverlays(page(main, [child]), { budgetMs: 4000 });
    assert.equal(r.clicked, 'accept all cookies');
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
  });

  test('every frame hung with waitMs 0: no candidate, under 300 ms, no error', async () => {
    const main = frame({ hang: true });
    const child = frame({ hang: true });
    const t0 = Date.now();
    const r = await dismissConsentOverlays(page(main, [child]), { waitMs: 0 });
    assert.deepEqual([r.found, r.clicked, r.error], [false, null, null]);
    assert.ok(Date.now() - t0 < 300, `took ${Date.now() - t0} ms`);
  });

  test('a hung $eval with a tiny budget still returns within that budget', async () => {
    const main = frame({ hang: true });
    const t0 = Date.now();
    await dismissConsentOverlays(page(main), { budgetMs: 120, waitMs: 5000 });
    assert.ok(Date.now() - t0 < 400);
  });

  test('a click that throws: logged as the error, nothing thrown, stamp cleared', async () => {
    const main = frame({ facts: [fact()], clickThrows: new Error('detached') });
    const r = await dismissConsentOverlays(page(main), {});
    assert.equal(r.found, true);
    assert.equal(r.clicked, null);
    assert.equal(r.error, 'detached');
    assert.ok(main.clears >= 1);
  });

  test('an aborted signal: no page work, error aborted', async () => {
    const main = frame({ facts: [fact()] });
    const ac = new AbortController();
    ac.abort();
    const r = await dismissConsentOverlays(page(main), { signal: ac.signal });
    assert.equal(r.error, 'aborted');
    assert.equal(main.evalCalls, 0);
    assert.equal(main.clicks.length, 0);
  });

  test('a page that cannot evaluate returns an error at once instead of polling', async () => {
    const main = frame({ throwEval: new Error('no page') });
    const t0 = Date.now();
    const r = await dismissConsentOverlays(page(main), { waitMs: 2500 });
    assert.equal(r.error, 'no page');
    assert.ok(Date.now() - t0 < 500);
  });

  test('waitMs polls for a banner that appears late', async () => {
    const main = frame({ facts: [] });
    setTimeout(() => { main.facts = [fact()]; }, 200);
    const r = await dismissConsentOverlays(page(main), { waitMs: 2000 });
    assert.equal(r.clicked, 'accept all cookies');
  });

  test('the per-cap counter stops a reappearing banner at 3, within one call and across calls', async () => {
    const main = frame({ facts: [fact()], reappear: true });
    const counter = { n: 0 };
    const r1 = await dismissConsentOverlays(page(main), { counter });
    assert.equal(main.clicks.length, MAX_CONSENT_CLICKS);
    assert.equal(counter.n, MAX_CONSENT_CLICKS);
    assert.equal(r1.clicked, 'accept all cookies, accept all cookies, accept all cookies');
    const r2 = await dismissConsentOverlays(page(main), { counter });
    assert.equal(main.clicks.length, MAX_CONSENT_CLICKS);
    assert.equal(r2.found, false);
  });

  test('the same name may be clicked again (the counter is the only repeat limit)', async () => {
    const main = frame({ facts: [fact()], reappear: true });
    const counter = { n: 1 };
    await dismissConsentOverlays(page(main), { counter });
    assert.equal(main.clicks.length, 2);
  });

  test('a stamped element that no longer matches on the re-check is not clicked', async () => {
    const main = frame({ facts: [fact()] });
    const orig = main.$eval;
    main.$eval = async (s, fn, req) => (req.only ? [fact({ text: 'Submit' })] : orig(s, fn, req));
    const r = await dismissConsentOverlays(page(main), {});
    assert.equal(r.error, 'recheck_failed');
    assert.equal(main.clicks.length, 0);
  });

  test('the post-click settle is capped by the remaining deadline', async () => {
    const main = frame({ facts: [fact()] });
    const t0 = Date.now();
    await dismissConsentOverlays(page(main), { budgetMs: 300, settle: () => new Promise(() => {}) });
    assert.ok(Date.now() - t0 < 700);
  });

  test('a page without frames() is treated as one frame', async () => {
    const f = frame({ facts: [fact()] });
    const r = await dismissConsentOverlays(/** @type {any} */ (f), {});
    assert.equal(r.clicked, 'accept all cookies');
  });
});

describe('runConsentDismiss (caller wrapper)', () => {
  test('logs consent_dismiss with at, found, clicked, ms, error; clips page-derived values to 80 chars', async () => {
    /** @type {any[]} */
    const logs = [];
    const cap = { dismissConsent: async () => ({ found: true, clicked: 'x'.repeat(200), ms: 7, error: null }) };
    await runConsentDismiss(cap, { at: 'test', log: (f) => logs.push(f) });
    assert.equal(logs.length, 1);
    assert.deepEqual(Object.keys(logs[0]), ['evt', 'at', 'found', 'clicked', 'ms', 'error']);
    assert.equal(logs[0].evt, 'consent_dismiss');
    assert.equal(logs[0].clicked.length, 80);
  });

  test('a missing function is logged and skipped; a throwing one is logged; neither throws', async () => {
    /** @type {any[]} */
    const logs = [];
    await runConsentDismiss({}, { at: 'a', log: (f) => logs.push(f) });
    await runConsentDismiss({ dismissConsent: async () => { throw new Error('x'.repeat(200)); } }, { at: 'b', log: (f) => logs.push(f) });
    assert.equal(logs[0].error, 'dismissConsent missing');
    assert.equal(logs[1].error.length, 80);
  });

  test('passes waitMs through to the capability', async () => {
    /** @type {any} */
    let seen;
    await runConsentDismiss({ dismissConsent: async (/** @type {any} */ o) => { seen = o; return { found: false, clicked: null, ms: 0, error: null }; } }, { at: 'w', waitMs: 2500 });
    assert.deepEqual(seen, { waitMs: 2500 });
  });
});
