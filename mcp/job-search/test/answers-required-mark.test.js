// @ts-check
/**
 * Bank labels never stricter than the question: learned and alias labels go through the same required-mark
 * strip matchQuestion applies to a question, and appendLearnedLabel writes the stripped label.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAnswerBank, appendLearnedLabel, stripRequiredMark, oneTimeKey } from '../src/apply/answers.js';
import { resolveFieldAnswer } from '../src/apply/assisted/answers.js';
import { matchQuestion } from '../src/apply/assisted/field-policy.js';
import { WORKDAY_PROFILE } from '../src/apply/assisted/profiles/workday.js';

const BANK_TEXT = ['## worked_for_employer', 'type: enum', 'value: No', 'learned: Have you previously worked for SailPoint?*', ''].join('\n');

test('a learned label saved with a trailing "?*" still resolves for the stripped question', () => {
  const bank = parseAnswerBank(BANK_TEXT);
  const q = matchQuestion('Have you previously worked for SailPoint?*', WORKDAY_PROFILE);
  const d = resolveFieldAnswer({ question: q, kind: 'select', required: true, options: ['Yes', 'No'] }, { bank, accountEmail: null });
  assert.equal(d.action, 'fill');
  assert.equal(/** @type {any} */ (d).value, 'No');
});

test('an alias label with a trailing "*" is registered stripped; a starred and an unstarred duplicate collide', () => {
  const bank = parseAnswerBank(['## k', 'type: enum', 'value: No', 'aliases: Some question *', ''].join('\n'));
  assert.equal(bank.labels.has('some question'), true);
  // Same entry, same tier: a starred and an unstarred duplicate dedupe (K1). A different entry still collides.
  assert.equal(parseAnswerBank(['## k', 'type: enum', 'value: No', 'learned: Dup q*', 'learned: Dup q', ''].join('\n')).labels.size, 1);
  assert.throws(() => parseAnswerBank(['## k', 'type: enum', 'value: No', 'learned: Dup q*', '## j', 'type: enum', 'value: No', 'learned: Dup q', ''].join('\n')));
});

test('appendLearnedLabel strips the trailing "*" at the save site and is idempotent across starred and plain forms', () => {
  const base = ['## worked_for_employer', 'type: enum', 'value: No', ''].join('\n');
  const once = appendLearnedLabel(base, 'worked_for_employer', 'Have you previously worked for SailPoint?*');
  assert.match(once, /learned: Have you previously worked for SailPoint\?\n?/);
  assert.doesNotMatch(once, /\*/);
  const twice = appendLearnedLabel(once, 'worked_for_employer', 'Have you previously worked for SailPoint? *');
  assert.equal(twice, once);
});

test('appendLearnedLabel refuses a label that normalizes to empty instead of writing an unparseable line', () => {
  const base = ['## worked_for_employer', 'type: enum', 'value: No', ''].join('\n');
  for (const label of ['*', ' * ', '?', '', '  ']) {
    assert.deepEqual(appendLearnedLabel(base, 'worked_for_employer', label), { written: false, reason: 'empty_label' }, JSON.stringify(label));
  }
});

test('stripRequiredMark and oneTimeKey', () => {
  assert.equal(stripRequiredMark('Phone Number *'), 'Phone Number');
  assert.equal(stripRequiredMark(null), '');
  assert.equal(oneTimeKey('Have you worked here?*'), 'have you worked here');
});
