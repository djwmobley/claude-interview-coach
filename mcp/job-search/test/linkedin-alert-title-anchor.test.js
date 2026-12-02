// @ts-check
/**
 * LinkedIn alert parsing: when the HTML part gives anchor texts for a job id, the title is the first block
 * line matching an anchor (exact first, then word-prefix), so long preamble lines before the title no longer
 * drop the card as card_misaligned. Without anchors the first block line stays the title.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeLinkedin } from '../src/adapters/gmail-parsers.js';

const LONG = (/** @type {number} */ n) => `Preamble line ${n} that is long enough to be a sentence and never a job title at all, ok.`;
const href = (/** @type {string} */ id, /** @type {string} */ text) => `<a href="https://www.linkedin.com/comm/jobs/view/${id}/?x=1&amp;trk=abc">${text}</a>`;
const view = (/** @type {string} */ id) => `View job: https://www.linkedin.com/comm/jobs/view/${id}/?x=1`;
const card = (/** @type {string[]} */ lines, /** @type {string} */ id) => ['----------------------', ...lines, view(id)].join('\n');
const now = new Date('2026-11-01T00:00:00Z');

describe('LinkedIn title anchor', () => {
  for (const n of [1, 2, 3]) {
    test(`${n} long preamble line(s) before the title keep the card`, () => {
      const pre = Array.from({ length: n }, (_v, i) => LONG(i + 1));
      const text = card([...pre, 'Chief Technology Officer', 'Acme', 'Austin, TX', 'Actively recruiting'], '1234567');
      const r = analyzeLinkedin(text, now, { html: href('1234567', 'Chief Technology Officer') });
      assert.equal(r.listings.length, 1);
      assert.deepEqual([r.listings[0].title, r.listings[0].company, r.listings[0].location], ['Chief Technology Officer', 'Acme', 'Austin, TX']);
      assert.equal(r.dropped.card_misaligned ?? 0, 0);
    });
  }

  test('a short preamble line that is a word-prefix of the anchor loses to the exact title', () => {
    const text = card(['Chief Technology', 'Chief Technology Officer', 'Acme', 'Austin, TX'], '1234567');
    const r = analyzeLinkedin(text, now, { html: href('1234567', 'Chief Technology Officer') });
    assert.equal(r.listings.length, 1);
    assert.deepEqual([r.listings[0].title, r.listings[0].company, r.listings[0].location], ['Chief Technology Officer', 'Acme', 'Austin, TX']);
  });

  test('prefix match is used when no line matches exactly (anchor carries a trailing mode suffix)', () => {
    const text = card([LONG(1), 'VP Engineering', 'Acme', 'Remote'], '2345678');
    const r = analyzeLinkedin(text, now, { html: href('2345678', 'VP Engineering  (Remote)') });
    assert.equal(r.listings.length, 1);
    assert.equal(r.listings[0].title, 'VP Engineering');
  });

  test('a title at the second-to-last block line is incomplete', () => {
    const text = card([LONG(1), 'Chief Technology Officer', 'Acme'], '1234567');
    const r = analyzeLinkedin(text, now, { html: href('1234567', 'Chief Technology Officer') });
    assert.equal(r.listings.length, 0);
    assert.equal(r.incomplete, 1);
    assert.equal(r.dropped.card_misaligned ?? 0, 0);
  });

  test('a card whose anchor matches no line is card_misaligned', () => {
    const text = card([LONG(1), 'Some Other Title', 'Acme', 'Austin, TX'], '1234567');
    const r = analyzeLinkedin(text, now, { html: href('1234567', 'Chief Technology Officer') });
    assert.equal(r.listings.length, 0);
    assert.equal(r.dropped.card_misaligned, 1);
  });

  test('preamble in the same blank-separated group as the first card (no boundary line)', () => {
    const text = ['Intro paragraph above.', '', LONG(1), 'Chief Technology Officer', 'Acme', 'Austin, TX', view('1234567')].join('\n');
    const r = analyzeLinkedin(text, now, { html: href('1234567', 'Chief Technology Officer') });
    assert.equal(r.listings.length, 1);
    assert.deepEqual([r.listings[0].title, r.listings[0].company], ['Chief Technology Officer', 'Acme']);
  });

  test('no anchors: the first block line stays the title (preamble shifts fields, accepted)', () => {
    const text = card([LONG(1), 'Chief Technology Officer', 'Acme', 'Austin, TX'], '1234567');
    const r = analyzeLinkedin(text, now);
    assert.equal(r.listings.length, 1);
    assert.equal(r.listings[0].title, LONG(1));
    const other = analyzeLinkedin(text, now, { html: href('9999999', 'Unrelated') });
    assert.equal(other.listings[0].title, LONG(1));
  });

  for (const sender of ['jobalerts-noreply', 'jobs-noreply']) {
    test(`realistic ${sender} email: repeated preamble, &amp; and inner whitespace in anchors, mode suffix, card without location`, () => {
      const rep = LONG(9);
      const text = [
        `${sender}@linkedin.com alert`,
        '3 new jobs match your preferences.',
        '',
        card([rep, 'Head of Platform & Data', 'Beta Corp', 'Dallas, TX'], '1111111'),
        card([rep, LONG(2), 'Senior Director, R&D', 'Gamma LLC', 'Remote', 'Easy Apply'], '2222222'),
        card([rep, 'Director of IT', 'Delta Inc'], '3333333'),
        card(['Plain Title', 'Epsilon Co', 'Houston, TX'], '4444444'),
      ].join('\n');
      const html = [
        href('1111111', 'Head of  Platform &amp; Data'),
        href('2222222', 'Senior Director,   R&amp;D (Hybrid)'),
        href('3333333', 'Director of IT'),
        href('4444444', 'Plain Title'),
      ].join('\n');
      const r = analyzeLinkedin(text, now, { html });
      assert.deepEqual(r.listings.map((l) => l.title), ['Head of Platform & Data', 'Senior Director, R&D', 'Plain Title']);
      assert.deepEqual(r.listings.map((l) => l.location), ['Dallas, TX', 'Remote', 'Houston, TX']);
      assert.equal(r.incomplete, 1);
      assert.equal(r.dropped.card_misaligned ?? 0, 0);
      assert.equal(r.markers, 4);
    });
  }
});
