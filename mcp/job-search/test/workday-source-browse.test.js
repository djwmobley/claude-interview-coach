// @ts-check
/**
 * Workday source multiselect, browsed: choose the job board category first, then the leaf. Fakes only:
 * no browser, no PowerShell, no database.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fillSourceBrowse } from '../src/apply/assisted/source-browse.js';
import { pendingOptionFields } from '../src/apply/assisted/field-policy.js';
import { WORKDAY_PROFILE, JOB_BOARD_CATEGORY_ALIASES } from '../src/apply/assisted/profiles/workday.js';

const TOP = ['Agency', 'Company Website', 'Job Posting Site', 'Recruiting Event', 'University Recruiting'];
const LEAVES = ['Posting Site - Built in Austin', 'Posting Site - GlassDoor', 'Posting Site - Indeed', 'Posting Site - Linkedin', 'Posting Site - Naukri.com'];

/**
 * @param {{ top?: string[], topKinds?: Record<string,string>, children?: Record<string, string[]>, categoryPills?: boolean, neverExpands?: boolean, leafPills?: (leaf: string) => string[], removeFail?: boolean }} [o]
 */
function fake(o = {}) {
  const top = o.top ?? TOP;
  const children = o.children ?? { 'Job Posting Site': LEAVES };
  const d = {
    expanded: /** @type {string|null} */ (null), pills: /** @type {string[]} */ ([]), clicks: /** @type {any[]} */ ([]), removed: 0,
    async msSrcOpen() { return { ok: true }; },
    async msSrcRows() {
      const rows = d.expanded
        ? (children[d.expanded] ?? []).map((t) => ({ text: t, kind: 'leaf' }))
        : top.map((t) => ({ text: t, kind: (o.topKinds ?? {})[t] ?? (t in children || t === 'Job Posting Site' ? 'category' : 'leaf') }));
      return { ok: true, rows, pills: d.pills };
    },
    async msSrcClick(/** @type {string} */ _r, /** @type {string} */ text, /** @type {string} */ kind) {
      d.clicks.push([kind, text]);
      if (kind === 'category') { if (o.categoryPills) d.pills = [text]; else d.expanded = text; } else d.pills = o.leafPills ? o.leafPills(text) : [text];
      return { ok: true };
    },
    async msSrcAwaitExpanded() {
      if (o.neverExpands) return { ok: false, reason: 'category_not_expanded', rows: top.map((t) => ({ text: t, kind: 'category' })) };
      return { ok: true, rows: (d.expanded ? children[d.expanded] ?? [] : []).map((t) => ({ text: t, kind: 'leaf' })) };
    },
    async msSrcPills() { return { ok: true, pills: d.pills }; },
    async msSrcRemovePills() { d.removed++; if (o.removeFail) return { ok: false, reason: 'pill_not_removed' }; d.pills = []; return { ok: true }; },
  };
  return d;
}
const run = (/** @type {any} */ d, /** @type {string|null} */ board) => fillSourceBrowse({ driver: d, ref: 'e1', board, aliases: JOB_BOARD_CATEGORY_ALIASES });

describe('source browse', () => {
  test('Job Posting Site, then "Posting Site - Indeed", verified (live labels)', async () => {
    const d = fake();
    const r = await run(d, 'Indeed');
    assert.deepEqual(r, { ok: true, picked: 'Posting Site - Indeed', rank: 1 });
    assert.deepEqual(d.clicks, [['category', 'Job Posting Site'], ['leaf', 'Posting Site - Indeed']]);
    assert.deepEqual(d.pills, ['Posting Site - Indeed']);
  });
  test('lowercase "Posting Site - Linkedin" equals the LinkedIn board', async () => {
    const r = await run(fake(), 'LinkedIn');
    assert.deepEqual(r, { ok: true, picked: 'Posting Site - Linkedin', rank: 1 });
  });
  test('ranked candidates: the board first, then the bank value and its fallbacks in order', async () => {
    const run2 = (/** @type {string[]} */ cands) => fillSourceBrowse({ driver: fake(), ref: 'e1', candidates: cands, aliases: JOB_BOARD_CATEGORY_ALIASES });
    assert.deepEqual(await run2(['Indeed', 'LinkedIn']), { ok: true, picked: 'Posting Site - Indeed', rank: 1 });
    assert.deepEqual(await run2(['Monster', 'LinkedIn', 'Indeed']), { ok: true, picked: 'Posting Site - Linkedin', rank: 2 });
    const none = /** @type {any} */ (await run2(['Monster', 'Dice']));
    assert.deepEqual([none.ok, none.reason], [false, 'no_exact_option']);
  });
  test('a null board parks with the leaf labels, nothing picked', async () => {
    const d = fake();
    const r = /** @type {any} */ (await run(d, null));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no_exact_option');
    for (const l of LEAVES) assert.ok(r.labels.includes(l), l);
    assert.ok(r.labels.includes('Job Posting Site'));
    assert.deepEqual(d.clicks, [['category', 'Job Posting Site']]);
  });
  test('a board with no leaf (Glassdoor-less list) parks with the labels', async () => {
    const r = /** @type {any} */ (await run(fake({ children: { 'Job Posting Site': ['Posting Site - GlassDoor'] } }), 'Indeed'));
    assert.deepEqual([r.ok, r.reason, r.labels.includes('Posting Site - GlassDoor')], [false, 'no_exact_option', true]);
  });
  test('two leaves matching the board park as ambiguous', async () => {
    const r = /** @type {any} */ (await run(fake({ children: { 'Job Posting Site': ['Posting Site - Indeed', 'Other - Indeed'] } }), 'Indeed'));
    assert.equal(r.reason, 'ambiguous_option');
  });
  test('a category click that pills is removed, verified, and parked', async () => {
    const d = fake({ categoryPills: true });
    const r = /** @type {any} */ (await run(d, 'Indeed'));
    assert.deepEqual([r.ok, r.reason], [false, 'category_selected']);
    assert.equal(d.removed, 1);
    assert.deepEqual(d.pills, []);
  });
  test('a category that never expands parks category_not_expanded with the labels, no leaf click', async () => {
    const d = fake({ neverExpands: true });
    const r = /** @type {any} */ (await run(d, 'Indeed'));
    assert.deepEqual([r.ok, r.reason], [false, 'category_not_expanded']);
    assert.ok(r.labels.includes('Agency'));
    assert.deepEqual(d.clicks, [['category', 'Job Posting Site']]);
  });
  test('a failed pill cleanup says so', async () => {
    const r = /** @type {any} */ (await run(fake({ categoryPills: true, removeFail: true }), 'Indeed'));
    assert.equal(r.reason, 'pill_cleanup_failed');
  });
  test('two alias categories park, nothing clicked', async () => {
    const d = fake({ top: ['Job Board', 'Job Posting Site'], topKinds: { 'Job Board': 'category', 'Job Posting Site': 'category' } });
    const r = /** @type {any} */ (await run(d, 'Indeed'));
    assert.equal(r.reason, 'ambiguous_category');
    assert.deepEqual(d.clicks, []);
  });
  test('no alias category parks with the visible labels; a leaf row named like an alias is not a category', async () => {
    const none = /** @type {any} */ (await run(fake({ top: ['Agency', 'Company Website'] }), 'Indeed'));
    assert.deepEqual([none.reason, none.labels], ['no_job_board_category', ['Agency', 'Company Website']]);
    const asLeaf = /** @type {any} */ (await run(fake({ top: ['Job Board'], topKinds: { 'Job Board': 'leaf' } }), 'Indeed'));
    assert.equal(asLeaf.reason, 'no_job_board_category');
  });
  test('a wrong pill is removed and parked', async () => {
    const d = fake({ leafPills: () => ['Posting Site - GlassDoor'] });
    const r = /** @type {any} */ (await run(d, 'Indeed'));
    assert.deepEqual([r.ok, r.reason], [false, 'multiselect_extra_pill']);
    assert.equal(d.removed, 1);
    assert.deepEqual(d.pills, []);
  });
  test('an extra pill beside the right one is removed and parked', async () => {
    const d = fake({ leafPills: (l) => [l, '+1 555 0100'] });
    const r = /** @type {any} */ (await run(d, 'Indeed'));
    assert.equal(r.reason, 'multiselect_extra_pill');
    assert.equal(d.removed, 1);
  });
  test('a prefilled pill parks before any click', async () => {
    const d = fake();
    d.pills = ['Something'];
    const r = /** @type {any} */ (await run(d, 'Indeed'));
    assert.equal(r.reason, 'prefilled_pill');
    assert.deepEqual(d.clicks, []);
  });
  test('known false positive: a leaf under a matched category whose suffix equals the board is accepted', async () => {
    const r = await run(fake({ children: { 'Job Posting Site': ['Referral Bonus - Indeed'] } }), 'Indeed');
    assert.deepEqual(r, { ok: true, picked: 'Referral Bonus - Indeed', rank: 1 });
  });
});

describe('field_kind is always emitted', () => {
  test('with options, without options, and without a kind', () => {
    assert.deepEqual(pendingOptionFields({ kind: 'multiselect', options: ['A'] }, WORKDAY_PROFILE), { options: ['A'], field_kind: 'multiselect' });
    assert.deepEqual(pendingOptionFields({ kind: 'multiselect', options: [] }, WORKDAY_PROFILE), { field_kind: 'multiselect' });
    assert.deepEqual(pendingOptionFields({ kind: 'multiselect' }, WORKDAY_PROFILE), { field_kind: 'multiselect' });
    assert.deepEqual(pendingOptionFields({}, WORKDAY_PROFILE), { field_kind: null });
  });
  test('the closed alias list is exactly the specified five', () => {
    assert.deepEqual([...JOB_BOARD_CATEGORY_ALIASES], ['job board', 'job boards', 'job posting site', 'job posting sites', 'online job board']);
  });
});
