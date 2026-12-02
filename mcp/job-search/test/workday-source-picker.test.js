// @ts-check
/**
 * Workday "How Did You Hear About Us?" picker: the listing's board candidate (closed map), category
 * expansion, and the multiselect search box. Fixtures and fakes only: no browser, no database.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseAnswerBank, answerCandidates, boardCandidate } from '../src/apply/answers.js';
import { fillMultiselect } from '../src/apply/assisted/multiselect.js';
import { preResolvePolicy } from '../src/apply/assisted/field-policy.js';
import { resolveFieldAnswer } from '../src/apply/assisted/answers.js';
import { WORKDAY_PROFILE } from '../src/apply/assisted/profiles/workday.js';

const BANK = parseAnswerBank([
  '## how_did_you_hear', 'type: enum', 'value: Job Board', 'fallback: 2 | Internet Search', 'learned: How Did You Hear About Us?',
].join('\n'));
const FACT = /** @type {any} */ (BANK.facts.get('how_did_you_hear'));
const cands = (/** @type {string|null} */ board) => answerCandidates(FACT, FACT.value, board);

/**
 * Scripted multiselect driver. `script` maps a typed query to { rows, children }: top-level rows, and the
 * leaves shown under an expanded category. Clicking a leaf adds a pill (or `pills` overrides the read).
 * @param {Record<string, { rows: Array<{ text: string, kind: string }>, children?: Record<string, string[]> }>} script
 * @param {{ queryFail?: string, pills?: string[] }} [o]
 */
function fakeMs(script, o = {}) {
  const d = {
    query: '', expanded: /** @type {Set<string>} */ (new Set()), queries: /** @type {string[]} */ ([]), clicks: /** @type {any[]} */ ([]), picked: /** @type {string[]} */ ([]),
    async msQuery(/** @type {string} */ _ref, /** @type {string} */ text) {
      if (o.queryFail) return { ok: false, reason: o.queryFail };
      d.query = text; d.queries.push(text); d.expanded.clear();
      return { ok: true };
    },
    async msRows() {
      const s = script[d.query] ?? { rows: [] };
      /** @type {any[]} */
      const rows = [];
      for (const r of s.rows) {
        rows.push({ text: r.text, kind: r.kind, expanded: d.expanded.has(r.text) });
        if (r.kind === 'category' && d.expanded.has(r.text)) for (const t of (s.children ?? {})[r.text] ?? []) rows.push({ text: t, kind: 'leaf', expanded: false });
      }
      return { ok: true, rows, pills: d.picked };
    },
    async msClick(/** @type {string} */ _ref, /** @type {string} */ text, /** @type {string} */ kind) {
      d.clicks.push([kind, text]);
      if (kind === 'category') { if (d.expanded.has(text)) d.expanded.delete(text); else d.expanded.add(text); } else d.picked.push(text);
      return { ok: true };
    },
    async msPills() { return { ok: true, pills: o.pills ?? d.picked }; },
  };
  return d;
}
const run = (/** @type {any} */ d, /** @type {string|null} */ board) => fillMultiselect({ driver: d, ref: 'e1', candidates: cands(board), key: 'how_did_you_hear' });

describe('(A) board candidate', () => {
  test('closed map: linkedin and indeed only; anything else adds nothing', () => {
    assert.equal(boardCandidate('linkedin'), 'LinkedIn');
    assert.equal(boardCandidate(' Indeed '), 'Indeed');
    for (const s of ['workday', 'gmail', 'recruiter_mail', 'linkedin_ads', '', null, undefined, 42]) assert.equal(boardCandidate(s), null);
  });
  test('prepended for how_did_you_hear only; the bank order follows', () => {
    assert.deepEqual(cands('Indeed').map((c) => c.value), ['Indeed', 'Job Board', 'Internet Search']);
    assert.deepEqual(cands(null).map((c) => c.value), ['Job Board', 'Internet Search']);
    const other = /** @type {any} */ (parseAnswerBank(['## referral_source', 'type: enum', 'value: Job Board'].join('\n')).facts.get('referral_source'));
    assert.deepEqual(answerCandidates(other, other.value, 'Indeed').map((c) => c.value), ['Job Board']);
  });
  test('a select with the board option picks it over the bank value', () => {
    const d = resolveFieldAnswer({ question: 'How Did You Hear About Us?', kind: 'select', required: true, options: ['Job Board', 'Indeed'] }, { bank: BANK, accountEmail: null, board: 'Indeed' });
    assert.equal(d.action, 'fill');
    assert.equal(/** @type {any} */ (d).value, 'Indeed');
  });
});

describe('(C) multiselect search box', () => {
  test('Indeed leaf under a Job Board category: typed, category expanded one level, leaf clicked, pills equal {chosen}', async () => {
    const d = fakeMs({ Indeed: { rows: [{ text: 'Job Board', kind: 'category' }], children: { 'Job Board': ['Glassdoor', 'Indeed'] } } });
    const r = await run(d, 'Indeed');
    assert.deepEqual(r, { ok: true, picked: 'Indeed', rank: 1 });
    assert.deepEqual(d.queries, ['Indeed']);
    assert.deepEqual(d.clicks, [['category', 'Job Board'], ['leaf', 'Indeed']]);
  });
  test('falls back to Internet Search when earlier candidates show zero rows', async () => {
    const d = fakeMs({ 'Internet Search': { rows: [{ text: 'Internet Search', kind: 'leaf' }] } });
    const r = await run(d, 'Indeed');
    assert.deepEqual(r, { ok: true, picked: 'Internet Search', rank: 2 });
    assert.deepEqual(d.queries, ['Indeed', 'Job Board', 'Internet Search']);
  });
  test('"LinkedIn Ads" does not match LinkedIn: parks with the labels it saw, nothing clicked', async () => {
    const d = fakeMs({ LinkedIn: { rows: [{ text: 'LinkedIn Ads', kind: 'leaf' }] }, 'Job Board': { rows: [{ text: 'LinkedIn Ads', kind: 'leaf' }] }, 'Internet Search': { rows: [{ text: 'LinkedIn Ads', kind: 'leaf' }] } });
    const r = await run(d, 'LinkedIn');
    assert.deepEqual(r, { ok: false, reason: 'no_exact_option', labels: ['LinkedIn Ads'] });
    assert.deepEqual(d.clicks, []);
  });
  test('a prefilled pill parks before anything is clicked', async () => {
    const d = fakeMs({}, { queryFail: 'prefilled_pill' });
    const r = await run(d, 'Indeed');
    assert.deepEqual(r, { ok: false, reason: 'prefilled_pill', labels: [] });
    assert.deepEqual(d.clicks, []);
  });
  test('zero rows for every candidate parks; each candidate is typed exactly once', async () => {
    const d = fakeMs({});
    const r = await run(d, 'Indeed');
    assert.deepEqual(r, { ok: false, reason: 'no_exact_option', labels: [] });
    assert.deepEqual(d.queries, ['Indeed', 'Job Board', 'Internet Search']);
  });
  test('a matching category with no matching leaf is collapsed and the next candidate is tried', async () => {
    const d = fakeMs({
      Indeed: { rows: [{ text: 'Job Board', kind: 'category' }], children: { 'Job Board': ['Glassdoor'] } },
      'Internet Search': { rows: [{ text: 'Internet Search', kind: 'leaf' }] },
    });
    const r = await run(d, 'Indeed');
    assert.deepEqual(r, { ok: true, picked: 'Internet Search', rank: 2 });
    assert.deepEqual(d.clicks.slice(0, 2), [['category', 'Job Board'], ['category', 'Job Board']]);
  });
  test('two leaves equal to one candidate park (ambiguous); an extra pill after the click parks', async () => {
    const amb = await run(fakeMs({ Indeed: { rows: [{ text: 'Indeed', kind: 'leaf' }, { text: 'indeed.', kind: 'leaf' }] } }), 'Indeed');
    assert.equal(amb.ok, false);
    assert.equal(/** @type {any} */ (amb).reason, 'ambiguous_option');
    const extra = await run(fakeMs({ Indeed: { rows: [{ text: 'Indeed', kind: 'leaf' }] } }, { pills: ['Indeed', 'Other'] }), 'Indeed');
    assert.equal(/** @type {any} */ (extra).reason, 'multiselect_extra_pill');
    const wrong = await run(fakeMs({ Indeed: { rows: [{ text: 'Indeed', kind: 'leaf' }] } }, { pills: ['Something else'] }), 'Indeed');
    assert.equal(/** @type {any} */ (wrong).reason, 'readback_mismatch');
  });
});

describe('multiselect policy gate', () => {
  const field = { question: 'How Did You Hear About Us?*', kind: 'multiselect', required: true, filled: false };
  test('the workday profile lets a multiselect through to resolution; a profile without the flag still parks', () => {
    assert.equal(preResolvePolicy(field, { profile: WORKDAY_PROFILE, bank: BANK }).action, 'resolve');
    const off = preResolvePolicy(field, { profile: { ...WORKDAY_PROFILE, multiselectSearch: false }, bank: BANK });
    assert.deepEqual(off, { action: 'park', reason: 'unsupported_required_field', question: 'How Did You Hear About Us?' });
  });
  test('a prefilled non-sensitive multiselect is still left as it is', () => {
    assert.equal(preResolvePolicy({ ...field, filled: true }, { profile: WORKDAY_PROFILE, bank: BANK }).action, 'leave_prefilled');
  });
});
