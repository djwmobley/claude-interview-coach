// @ts-check
/**
 * PR-K: one label key for every tier. normalizeLabel is the single key; no fuzzy matching.
 * Pure tests: no browser, no network, no powershell.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLabel, stripRequiredMark, parseAnswerBank, appendLearnedLabel, rekeyOneTime, isFollowLabel, SYNONYM_TABLE,
} from '../src/apply/answers.js';
import { resolveFieldAnswer } from '../src/apply/assisted/answers.js';
import { matchQuestion } from '../src/apply/assisted/field-policy.js';
import { COMPANY_SITE_CONTACT_LABELS } from '../src/apply/assisted/profiles/company-site.js';
import { LINKEDIN_CONTACT_LABELS } from '../src/apply/assisted/profiles/linkedin.js';
import { WORKDAY_CONTACT_LABELS } from '../src/apply/assisted/profiles/workday.js';
import { COMPANY_SITE_PROFILE } from '../src/apply/assisted/profiles/company-site.js';
import { hasLeadingRequiredStar, PAGE_GUARD_FUNCTIONS } from '../src/apply/assisted/guard.js';

test('normalizeLabel: pinned steps', () => {
  assert.equal(normalizeLabel('*By checking the box'), 'by checking the box');
  assert.equal(normalizeLabel('Name *:'), 'name');
  assert.equal(normalizeLabel('  * * Name   Here ?! '), 'name here');
  assert.equal(normalizeLabel('﻿Name﻿'), 'name'); // U+FEFF is JS \s: trimmed
  assert.equal(normalizeLabel('A  \t\nB'), 'a b');
  assert.equal(normalizeLabel('White (Not Hispanic)'), 'white (not hispanic)'); // parens kept
  assert.equal(normalizeLabel('First * name'), 'first * name'); // interior * kept
  assert.equal(normalizeLabel('Name＊'), 'name＊'); // fullwidth star kept
  assert.equal(normalizeLabel('Why…'), 'why…'); // ellipsis kept
  assert.equal(normalizeLabel('A​b'), 'a​b'); // zero-width kept
  assert.equal(normalizeLabel('É'), 'é'); // plain toLowerCase
  assert.notEqual(normalizeLabel('é'), normalizeLabel('é')); // no NFC
});

test('normalizeLabel: non-string and empty never match', () => {
  for (const v of [null, undefined, 5, {}, [], '', '   ', '*', ' * ? ']) assert.equal(normalizeLabel(v), '');
});

test('normalizeLabel is idempotent (re-normalizing an old key gives the new key)', () => {
  for (const old of ['have you worked here', 'name', 'by checking the box', 'a b (c)']) assert.equal(normalizeLabel(old), old);
  const once = normalizeLabel('*  Foo * Bar ?* ');
  assert.equal(normalizeLabel(once), once);
});

test('stripRequiredMark strips both ends', () => {
  assert.equal(stripRequiredMark('* Phone Number *'), 'Phone Number');
  assert.equal(stripRequiredMark('*By checking'), 'By checking');
  assert.equal(stripRequiredMark(null), '');
  assert.equal(matchQuestion('*First Name *', COMPANY_SITE_PROFILE), 'First Name');
});

test('every contact-label key and SYNONYM_TABLE key is unchanged by normalizeLabel', () => {
  for (const tbl of [COMPANY_SITE_CONTACT_LABELS, LINKEDIN_CONTACT_LABELS, WORKDAY_CONTACT_LABELS, SYNONYM_TABLE]) {
    for (const k of Object.keys(tbl)) assert.equal(normalizeLabel(k), k, `key moved: ${k}`);
  }
});

test('contact labels and synonyms resolve to the same fact key as before', () => {
  for (const tbl of [COMPANY_SITE_CONTACT_LABELS, LINKEDIN_CONTACT_LABELS, WORKDAY_CONTACT_LABELS]) {
    for (const [label, factKey] of Object.entries(tbl)) {
      const bank = parseAnswerBank(`## ${factKey}\ntype: text\nvalue: v1\n`);
      const d = /** @type {any} */ (resolveFieldAnswer({ question: label, kind: 'text', required: true, options: [] }, { bank, accountEmail: null, contactLabels: tbl }));
      assert.equal(d.action, 'fill', label);
      assert.equal(d.bankKey, factKey, label);
    }
  }
  for (const [label, factKey] of Object.entries(SYNONYM_TABLE)) {
    const bank = parseAnswerBank(`## ${factKey}\ntype: text\nvalue: v1\n`);
    const d = /** @type {any} */ (resolveFieldAnswer({ question: label, kind: 'text', required: true, options: [] }, { bank, accountEmail: null }));
    if (d.bankKey) assert.equal(d.bankKey, factKey, label);
  }
});

test('`First Name *` and `*First Name` fill from the contact tier', () => {
  const bank = parseAnswerBank('## first_name\ntype: text\nvalue: Pat\n');
  for (const q of ['First Name *', '*First Name', 'First Name *:', 'FIRST NAME']) {
    const d = /** @type {any} */ (resolveFieldAnswer({ question: q, kind: 'text', required: true, options: [] }, { bank, accountEmail: null, contactLabels: COMPANY_SITE_CONTACT_LABELS }));
    assert.equal(d.action, 'fill', q);
    assert.equal(d.value, 'Pat');
    assert.equal(d.source, 'contact');
  }
});

test('one-time tier matches `*By checking...` and `Name *:`', () => {
  const bank = parseAnswerBank('');
  const oneTime = { 'by checking the box': 'Yes', name: 'Pat' };
  const a = /** @type {any} */ (resolveFieldAnswer({ question: '*By checking the box', kind: 'text', required: true, options: [] }, { bank, accountEmail: null, oneTime }));
  assert.equal(a.value, 'Yes');
  const b = /** @type {any} */ (resolveFieldAnswer({ question: 'Name *:', kind: 'text', required: true, options: [] }, { bank, accountEmail: null, oneTime }));
  assert.equal(b.value, 'Pat');
});

test('follow check and empty check use the same key', () => {
  assert.equal(isFollowLabel('*Follow Acme'), true);
  assert.equal(isFollowLabel('  Follow Acme for updates *'), true);
  assert.equal(isFollowLabel('Followup'), false);
  const bank = parseAnswerBank('');
  const f = /** @type {any} */ (resolveFieldAnswer({ question: '* Follow Acme', kind: 'checkbox', required: false, options: [] }, { bank, accountEmail: null }));
  assert.equal(f.reason, 'follow_company');
  const e = /** @type {any} */ (resolveFieldAnswer({ question: ' * ', kind: 'text', required: true, options: [] }, { bank, accountEmail: null }));
  assert.equal(e.reason, 'empty_question');
});

test('rekeyOneTime: old keys re-keyed; equal collisions keep one; differing collisions drop both', () => {
  const human = (/** @type {string} */ v) => ({ source: 'human', value: v });
  const r = rekeyOneTime({
    'name *:': human('Pat'), // old key shape that the new key shortens
    'why?': human('A'), why: human('A '), // equal after trim -> keep one
    'x *': human('1'), 'x': human('2'), // differ -> drop
    other: { source: 'bot', value: 'z' }, // not human -> ignored
  });
  assert.deepEqual(r, { name: 'Pat', why: 'A' });
  // order independence of the drop: a third colliding key does not resurrect the dropped one
  const r2 = rekeyOneTime({ 'x *': human('1'), x: human('2'), 'x:': human('1') });
  assert.deepEqual(r2, {});
  assert.deepEqual(rekeyOneTime(null), {});
});

test('same-entry duplicate labels dedupe; cross-entry, cross-tier and cross-polarity stay fatal', () => {
  const ok = parseAnswerBank('## k\ntype: boolean\nvalue: true\naliases: Foo bar?\naliases: *foo bar *\nlearned: Baz\nlearned: baz:\n');
  assert.equal(ok.labels.size, 2);
  assert.throws(() => parseAnswerBank('## a\ntype: text\nvalue: x\naliases: Foo\n## b\ntype: text\nvalue: y\naliases: foo?\n'));
  assert.throws(() => parseAnswerBank('## a\ntype: text\nvalue: x\naliases: Foo\nlearned: foo\n'));
  assert.throws(() => parseAnswerBank('## a\ntype: boolean\nvalue: true\naliases: Foo\naliases: foo :: invert\n'));
  assert.throws(() => parseAnswerBank('## a\ntype: text\nvalue: x\naliases: *\n'), /empty/);
});

test('appendLearnedLabel refuses a label whose key collides with a different entry', () => {
  const base = '## a\ntype: text\nvalue: x\naliases: Foo bar\n## b\ntype: text\nvalue: y\n';
  const r = /** @type {any} */ (appendLearnedLabel(base, 'b', '*Foo bar?'));
  assert.deepEqual(r, { written: false, reason: 'label_collision' });
  // same entry: idempotent unchanged text
  assert.equal(appendLearnedLabel(base, 'a', 'foo bar:'), base);
  // no collision: written
  assert.equal(typeof appendLearnedLabel(base, 'b', 'Something new'), 'string');
});

test('hasLeadingRequiredStar: pure guard, injected into the page', () => {
  assert.equal(hasLeadingRequiredStar('*First name'), true);
  assert.equal(hasLeadingRequiredStar('  * First name'), true);
  assert.equal(hasLeadingRequiredStar('First * name'), false);
  assert.equal(hasLeadingRequiredStar('＊First'), false);
  assert.equal(hasLeadingRequiredStar(null), false);
  assert.ok(PAGE_GUARD_FUNCTIONS.includes(hasLeadingRequiredStar));
  assert.doesNotMatch(hasLeadingRequiredStar.toString(), /\bimport\b|\brequire\(/);
});
