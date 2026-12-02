// @ts-check
/**
 * One label normalizer (normalizeLabel) for every bank-label comparison, with no profile flag involved.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAnswerBank, matchQuestion, normalizeLabel } from '../src/apply/answers.js';
import { applyChoiceAnswer } from '../src/apply/bank-writer.js';
import { resolveFieldAnswer } from '../src/apply/easy-apply-answers.js';

const Q = 'Have you worked here?';

test('a raw "?*" question matches a learned "?*" line and a learned "?" line', () => {
  for (const learned of [`${Q}*`, Q]) {
    const bank = parseAnswerBank(['## worked_here', 'type: enum', 'value: No', `learned: ${learned}`, ''].join('\n'));
    const r = matchQuestion(bank, { label: `${Q}*`, controlType: 'radio', options: ['Yes', 'No'] });
    assert.equal(/** @type {any} */ (r).tier, 'learned', `learned line: ${learned}`);
  }
});

test('applyChoiceAnswer with a "?*" label succeeds and writes a stripped learned line', () => {
  const base = ['## worked_here', 'type: enum', 'value: No', ''].join('\n');
  const created = applyChoiceAnswer(base, { label: `${Q}*`, option: 'No' });
  assert.match(created.text, /learned: Have you worked here\?\n/);
  assert.doesNotMatch(created.text, /\*/);
  const fresh = applyChoiceAnswer('', { label: 'Are you a veteran? *', option: 'No' });
  assert.match(fresh.text, /learned: Are you a veteran\?(\n|$)/);
  assert.doesNotMatch(fresh.text, /\*/);
});

test('the LinkedIn Easy Apply path matches a starred question with no flag', () => {
  const bank = parseAnswerBank(['## worked_here', 'type: enum', 'value: No', `learned: ${Q}`, ''].join('\n'));
  const d = resolveFieldAnswer({ question: `${Q}*`, kind: 'radio', required: true, options: ['Yes', 'No'] }, { bank, accountEmail: null });
  assert.equal(d.action, 'fill');
  assert.equal(/** @type {any} */ (d).value, 'No');
});

test('normalizeLabel merges a trailing-star variant with its plain form (documented merge)', () => {
  assert.equal(normalizeLabel('Rate us 5*'), normalizeLabel('Rate us 5'));
});
