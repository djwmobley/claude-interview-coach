/**
 * PR-S: recognize the last step from an aria step bar when the page has no "step N of M" text.
 * A SAFETY GATE: the default is refuse ([] = uncertain_last_step); a bar value >= 100 vetoes advancing.
 * Stubs only: a tiny DOM shim over cheerio (no browser, no network, no powershell).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import { gatherAriaStepBar, companyStepProgress, checkNotLastStep, PAGE_GUARD_FUNCTIONS } from '../src/apply/assisted/guard.js';
import { COMPANY_SITE_RULES } from '../src/apply/assisted/profiles/company-site.js';
import { PAGE_FUNCTION } from '../src/apply/easy-apply-driver.js';

/** Minimal DOM facade over cheerio: only the APIs the in-page gather uses. */
function dom(/** @type {string} */ html) {
  const $ = cheerio.load(html, {}, false);
  const cache = new WeakMap();
  const wrap = (/** @type {any} */ n) => {
    if (!cache.has(n)) {
      cache.set(n, {
        _n: n,
        get tagName() { return String(n.tagName || '').toUpperCase(); },
        get parentElement() { return n.parent && n.parent.type === 'tag' ? wrap(n.parent) : null; },
        getAttribute: (/** @type {string} */ k) => (n.attribs && k in n.attribs ? n.attribs[k] : null),
        querySelectorAll: (/** @type {string} */ sel) => $(n).find(sel).toArray().map(wrap),
        get textContent() { return $(n).text(); },
      });
    }
    return cache.get(n);
  };
  return { querySelectorAll: (/** @type {string} */ sel) => $(sel).toArray().map(wrap) };
}
const visible = () => true;

const LABELS = ['My Information', 'My Experience', 'Application Questions', 'Voluntary Disclosures', 'Review'];
const item = (/** @type {string} */ t, /** @type {boolean} */ cur, /** @type {string} */ extra = '') =>
  `<div class="slick-slide" aria-hidden="false"><div><li role="button" ${cur ? 'aria-current="step"' : ''} aria-hidden="false" ${extra}><a><span class="title">${t}</span></a></li></div></div>`;
/** The app 58 (Phenom) shape: li items under nested div wrappers inside a ul role=presentation. */
const bar = (/** @type {string[]} */ labels, /** @type {number} */ cur) =>
  `<ul class="progressbarlist breadcrumb-list" role="presentation"><div class="slick-slider"><div class="slick-list"><div class="slick-track">${labels.map((l, i) => item(l, i === cur)).join('')}</div></div></div></ul>`;
const gather = (/** @type {string} */ html) => gatherAriaStepBar(dom(html), visible);
const allowed = (/** @type {number[]} */ v) => checkNotLastStep({ buttonKind: 'next', progressValues: v, submitVisible: false }).ok;
const forward = (/** @type {string} */ html, /** @type {string[]} */ texts = ['Apply']) => companyStepProgress({ texts, bar: gather(html) });

describe('PR-S: app 58 structure', () => {
  test('step 1 of 5 allows advance', () => {
    assert.deepEqual(gather(bar(LABELS, 0)), [0]);
    assert.equal(allowed(forward(bar(LABELS, 0))), true);
  });
  test('Questions and Disclosures (Review next, not current) allow advance', () => {
    assert.equal(allowed(forward(bar(LABELS, 2))), true);
    assert.equal(allowed(forward(bar(LABELS, 3))), true);
  });
  test('Review current (5 of 5) is refused', () => {
    assert.deepEqual(gather(bar(LABELS, 4)), [100]);
    assert.equal(allowed(forward(bar(LABELS, 4))), false);
  });
});

describe('PR-S: never not-last near the end (S2, S7, S12)', () => {
  const withConfirm = ['Information', 'Experience', 'Questions', 'Review', 'Confirmation'];
  test('Review current with a Confirmation item after it is refused', () => {
    assert.equal(allowed(forward(bar(withConfirm, 3))), false);
  });
  test('Info current on the same bar is allowed', () => {
    assert.equal(allowed(forward(bar(withConfirm, 0))), true);
  });
  test('a non-final Review item that is current is refused', () => {
    assert.equal(allowed(forward(bar(['Information', 'Review', 'Documents', 'Extras'], 1))), false);
  });
  test('the item AFTER current naming confirmation or completion makes it terminal', () => {
    for (const nxt of ['Confirmation', 'Complete', 'Thank you', 'Done', 'Submitted', 'Finish', 'Finalize', 'Send']) {
      assert.deepEqual(gather(bar(['Information', 'Questions', nxt, 'Extra'], 1)), [100], nxt);
    }
  });
  test('current labels with submit-like words are terminal (word starts, US spelling)', () => {
    for (const cur of ['Submit', 'Confirm details', 'Complete', 'Finish', 'Done', 'Summary', 'Sign and date', 'Attestation', 'Certify', 'Acknowledgment', 'Acknowledge', 'Authorization', 'Preview', 'Verify', 'Finalize', 'Send application']) {
      assert.deepEqual(gather(bar(['Information', cur, 'Questions', 'Extra'], 1)), [100], cur);
    }
  });
  test('Review current plus stray "step 2 of 5" text is refused (veto)', () => {
    assert.equal(allowed(forward(bar(LABELS, 4), ['Step 2 of 5'])), false);
  });
  test('a terminal current label vetoes even when the rest of the bar is malformed', () => {
    assert.deepEqual(gather('<ul><li aria-current="step">Review</li></ul>'), [100]);
  });
});

describe('PR-S: bar and text combination', () => {
  test('text wins when present', () => {
    assert.deepEqual(companyStepProgress({ texts: ['Step 2 of 5'], bar: [0] }), [40]);
  });
  test('unparseable text refuses even with a good bar', () => {
    assert.deepEqual(companyStepProgress({ texts: ['Step 1 of 3 and Step 2 of 5'], bar: [0] }), []);
    assert.deepEqual(companyStepProgress({ texts: ['Step 3 of 3'], bar: [0] }), []);
  });
  test('a bar value of 100 or more vetoes lower text', () => {
    assert.deepEqual(companyStepProgress({ texts: ['Step 2 of 5'], bar: [100] }), [100]);
    assert.deepEqual(companyStepProgress({ texts: ['Step 2 of 5'], bar: [250] }), [100]);
  });
  test('no text, no bar: refuse; percentage progress alone never counts', () => {
    assert.deepEqual(companyStepProgress({ texts: ['progress 40%'], bar: [] }), []);
  });
  test('no bar: the existing text rule is unchanged', () => {
    assert.deepEqual(companyStepProgress({ texts: ['Step 2 of 5'], bar: [] }), [40]);
  });
  test('malformed bar values refuse', () => {
    for (const b of [[Number.NaN], [-5], [10, 20], ['40'], 'x', null, undefined]) {
      assert.equal(allowed(companyStepProgress({ texts: ['Step 2 of 5'], bar: /** @type {any} */ (b) })), false, String(b));
      assert.equal(allowed(companyStepProgress({ texts: ['Apply'], bar: /** @type {any} */ (b) })), false, String(b));
    }
  });
  test('junk input refuses', () => {
    for (const j of [null, undefined, 5, 'x', {}, { texts: null, bar: [0] }, { texts: 'Step 2 of 5', bar: [0] }]) {
      assert.deepEqual(companyStepProgress(/** @type {any} */ (j)), [], String(j));
    }
  });
});

describe('PR-S: no signal means refuse', () => {
  test('no aria-current at all', () => {
    assert.deepEqual(gather(bar(LABELS, -1)), []);
  });
  test('two visible aria-current="step" elements', () => {
    const two = bar(LABELS, 0).replace('<li role="button"  aria-hidden="false" ><a><span class="title">My Experience', '<li role="button" aria-current="step" aria-hidden="false" ><a><span class="title">My Experience');
    assert.match(two, /aria-current="step"[\s\S]*aria-current="step"/);
    assert.deepEqual(gather(two), []);
  });
  test('fewer than 3 items (one, two)', () => {
    assert.deepEqual(gather(bar(['Only'], 0)), []);
    assert.deepEqual(gather(bar(['One', 'Two'], 0)), []);
  });
  test('an empty label', () => {
    assert.deepEqual(gather(bar(['One', '  ', 'Three', 'Four'], 0)), []);
  });
  test('duplicate item texts (carousel clones), case and whitespace folded', () => {
    assert.deepEqual(gather(bar(['One', 'Two', 'Three', 'two  '], 0)), []);
  });
  test('the current element is not among the items', () => {
    assert.deepEqual(gather('<ul><li>A</li><li>B</li><li>C</li><div aria-current="step">X</div></ul>'), []);
  });
  test('an <ol> of instructions containing <p> is refused', () => {
    const ol = '<ol><li aria-current="step"><p>Open the form</p></li><li><p>Fill it</p></li><li><p>Send it</p></li><li><p>Wait</p></li></ol>';
    assert.deepEqual(gather(ol), []);
  });
  test('a <p> anywhere in the list container refuses', () => {
    assert.deepEqual(gather(bar(LABELS, 0).replace('</ul>', '<p>note</p></ul>')), []);
  });
  test('an invisible current element is not a signal', () => {
    assert.deepEqual(gatherAriaStepBar(dom(bar(LABELS, 0)), () => false), []);
  });
  test('junk input', () => {
    for (const d of [null, undefined, {}, 5, 'x']) assert.deepEqual(gatherAriaStepBar(/** @type {any} */ (d), visible), []);
    assert.deepEqual(gatherAriaStepBar(dom(bar(LABELS, 0)), /** @type {any} */ (null)), []);
    assert.deepEqual(gatherAriaStepBar({ querySelectorAll() { throw new Error('boom'); } }, visible), []);
  });
});

describe('PR-S: aria-hidden handling (S3, S10)', () => {
  test('a hidden clone that also carries aria-current="step" is ignored; the real one is used', () => {
    const clone = `<div aria-hidden="true"><li aria-current="step" aria-hidden="true">Clone</li></div>`;
    const html = bar(LABELS, 0).replace('</ul>', `${clone}</ul>`);
    assert.deepEqual(gather(html), [0]);
  });
  test('aria-hidden clones of items are excluded, so they never create duplicates', () => {
    const clones = LABELS.map((l) => `<li aria-hidden="true">${l}</li>`).join('');
    const html = bar(LABELS, 1).replace('</ul>', `${clones}</ul>`);
    assert.deepEqual(gather(html), [25]);
  });
  test('an item inside an aria-hidden ancestor is excluded (no track exemption)', () => {
    const html = `<ul><div class="slick-track" aria-hidden="true"><li>A</li><li>B</li></div><li aria-current="step">C</li><li>D</li></ul>`;
    // only C and D survive: fewer than 3 items
    assert.deepEqual(gather(html), []);
  });
  test('a current element under an aria-hidden ancestor is no candidate', () => {
    const html = `<div aria-hidden="true">${bar(LABELS, 0)}</div>`;
    assert.deepEqual(gather(html), []);
  });
  test('aria-current compare is trimmed and case-insensitive', () => {
    const html = bar(LABELS, 0).replace('aria-current="step"', 'aria-current=" STEP "');
    assert.deepEqual(gather(html), [0]);
  });
  test('aria-current="page" or "true" is not a step signal', () => {
    assert.deepEqual(gather(bar(LABELS, 0).replace('aria-current="step"', 'aria-current="page"')), []);
    assert.deepEqual(gather(bar(LABELS, 0).replace('aria-current="step"', 'aria-current="true"')), []);
  });
});

describe('PR-S: list kinds', () => {
  test('a role=tablist uses role=tab items', () => {
    const html = '<div role="tablist"><div role="tab" aria-current="step">One</div><div role="tab">Two</div><div role="tab">Three</div></div>';
    assert.deepEqual(gather(html), [0]);
  });
  test('role=tab items are ignored when the list is not a tablist', () => {
    const html = '<ul><div role="tab" aria-current="step">One</div><div role="tab">Two</div><div role="tab">Three</div></ul>';
    assert.deepEqual(gather(html), []);
  });
  test('an element with no list ancestor is no signal', () => {
    assert.deepEqual(gather('<div><li aria-current="step">A</li><li>B</li><li>C</li></div>'), []);
  });
});

describe('PR-S: wiring', () => {
  test('both functions are shipped into the page', () => {
    assert.ok(PAGE_GUARD_FUNCTIONS.includes(gatherAriaStepBar));
    assert.ok(PAGE_GUARD_FUNCTIONS.includes(companyStepProgress));
    assert.match(PAGE_FUNCTION, /function gatherAriaStepBar/);
    assert.match(PAGE_FUNCTION, /function companyStepProgress/);
    assert.match(PAGE_FUNCTION, /G\.companyStepProgress\(/);
    assert.match(PAGE_FUNCTION, /G\.gatherAriaStepBar\(/);
  });
  test('the page code only reads the aria bar when the profile flag is exactly true', () => {
    assert.match(PAGE_FUNCTION, /R\.progress\.ariaStepBar === true/);
  });
  test('company-site profile sets the flag and keeps stepText mode', () => {
    assert.equal(/** @type {any} */ (COMPANY_SITE_RULES).progress.mode, 'stepText');
    assert.equal(/** @type {any} */ (COMPANY_SITE_RULES).progress.ariaStepBar, true);
  });
});
