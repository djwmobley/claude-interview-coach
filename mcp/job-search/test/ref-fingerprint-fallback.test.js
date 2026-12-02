// @ts-check
/**
 * Fingerprint fallback for value-setting refs (fill_text, select, radio, checkbox). Fakes only: the pure
 * selector (pickFingerprintMatch) is exercised with synthetic scope lists, and the injected page function's
 * source is checked for which ops resolve through the fallback and which stay strict. No browser.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pickFingerprintMatch, PAGE_GUARD_FUNCTIONS } from '../src/apply/assisted/guard.js';
import { PAGE_FUNCTION } from '../src/apply/easy-apply-driver.js';

/** @param {string} fp @param {boolean} visible */
const e = (fp, visible) => ({ fp, visible });

describe('pickFingerprintMatch', () => {
  test('an index shift is resolved by a unique fingerprint (hidden controls came and went)', () => {
    // The ref said index 19, the scope now has the phone field at 21.
    const scope = [e('aaa', true), e('bbb', false), e('ccc', false), e('11gojtw', true), e('ddd', true)];
    assert.equal(pickFingerprintMatch(scope, '11gojtw'), 3);
  });
  test('a unique fingerprint resolves even when that element is hidden (the op then refuses not_visible itself)', () => {
    assert.equal(pickFingerprintMatch([e('x', true), e('y', false)], 'y'), 1);
  });
  test('two same-fingerprint elements, one visible: the visible one', () => {
    assert.equal(pickFingerprintMatch([e('same', false), e('other', true), e('same', true)], 'same'), 2);
  });
  test('two visible same-fingerprint elements: refused (-1, stale_ref)', () => {
    assert.equal(pickFingerprintMatch([e('same', true), e('same', true)], 'same'), -1);
  });
  test('several same-fingerprint elements, none visible: refused', () => {
    assert.equal(pickFingerprintMatch([e('same', false), e('same', false)], 'same'), -1);
  });
  test('no match, and malformed input, refuse', () => {
    assert.equal(pickFingerprintMatch([e('a', true)], 'zzz'), -1);
    assert.equal(pickFingerprintMatch(null, 'a'), -1);
    assert.equal(pickFingerprintMatch([null, 5, { fp: 'a' }], 'a'), 2);
    assert.equal(pickFingerprintMatch([e('a', true)], ''), -1);
    assert.equal(pickFingerprintMatch([e('a', true)], undefined), -1);
  });
  test('is injected into the page and is self-contained', () => {
    assert.ok(PAGE_GUARD_FUNCTIONS.some((f) => f.name === 'pickFingerprintMatch'));
    assert.doesNotMatch(pickFingerprintMatch.toString(), /\bimport\b|\brequire\(/);
    assert.match(PAGE_FUNCTION, /function pickFingerprintMatch\(/);
  });
});

/** @param {string} from @param {string} to */
const block = (from, to) => PAGE_FUNCTION.slice(PAGE_FUNCTION.indexOf(from), PAGE_FUNCTION.indexOf(to));

describe('which ops use the fallback', () => {
  test('fill_text, select, radio, checkbox resolve through resolveFieldRef', () => {
    assert.match(block("case 'fill_text':", "case 'select':"), /resolveFieldRef\(dialog, req\.ref/);
    assert.match(block("case 'select':", "case 'radio':"), /resolveFieldRef\(dialog, req\.ref/);
    assert.match(block("case 'radio':", "case 'checkbox':"), /resolveFieldRef\(dialog, req\.ref/);
    assert.match(block("case 'checkbox':", "case 'read_field':"), /resolveFieldRef\(dialog, req\.ref/);
  });
  test('advance (with its A4 re-check) stays on strict resolveRef: a shifted index stays stale_ref', () => {
    const adv = block("case 'advance':", "case 'fill_text':");
    assert.doesNotMatch(adv, /resolveFieldRef/);
    assert.equal((adv.match(/resolveRef\(/g) || []).length, 2);
  });
  test('every other op (clicks, listbox, reads, navigation) never calls resolveFieldRef', () => {
    const rest = PAGE_FUNCTION.slice(PAGE_FUNCTION.indexOf("case 'read_field':"));
    assert.doesNotMatch(rest, /resolveFieldRef\(/);
    // Only the four value ops plus the definition itself.
    assert.equal((PAGE_FUNCTION.match(/resolveFieldRef\(/g) || []).length, 5);
  });
  test('the fallback is reached only on a stale_ref, never on bad_ref', () => {
    assert.match(PAGE_FUNCTION, /strict\.el \|\| strict\.reason !== 'stale_ref'\) return strict/);
  });
});
