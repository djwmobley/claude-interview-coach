// @ts-check
/**
 * src/apply/easy-apply-answers.js (assisted Easy Apply, spec G6): the SERVER resolves every value; the
 * model never supplies one. Exact normalized-key match against the answer bank's learned tier and the
 * contact facts only; any non-exact question parks; optional questions without an exact match stay blank;
 * select/radio values must exactly match one option; "Follow company" is never touched. Includes the
 * near-miss sponsorship phrasings the spec calls out.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseAnswerBank } from '../src/apply/answers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveFieldAnswer, CONTACT_LABELS, sanitizeValue } from '../src/apply/easy-apply-answers.js';
import { resolveFieldAnswer as resolveFull, normalizeCompany } from '../src/apply/assisted/answers.js';
import { loadDataFacts } from '../src/apply/assisted/data-facts.js';
import { sourceAllowed } from '../src/apply/submit-gate.js';

const BANK = parseAnswerBank([
  '## first_name', 'type: text', 'value: Damian',
  '## last_name', 'type: text', 'value: Mobley',
  '## phone', 'type: text', 'value: 7135550100',
  '## phone_country_code', 'type: text', 'value: United States (+1)',
  '## sponsorship_needed', 'type: boolean', 'value: false',
  'learned: Will you now or in the future require sponsorship for employment visa status?',
  'aliases: Do you require visa sponsorship',
  '## work_authorization', 'type: boolean', 'value: true',
  'learned: Are you legally authorized to work in the United States?',
  '## years_leadership', 'type: text', 'value: 20',
  'learned: How many years of technology leadership experience do you have?',
].join('\n'));

const ctx = { bank: BANK, accountEmail: 'owner@example.com' };

describe('resolveFieldAnswer: contact facts', () => {
  test('contact labels map exactly to contact fact keys', () => {
    assert.equal(CONTACT_LABELS['first name'], 'first_name');
    assert.equal(CONTACT_LABELS['mobile phone number'], 'phone');
  });
  test('first name fills from the bank', () => {
    const r = resolveFieldAnswer({ question: 'First name', kind: 'text', required: true, options: [] }, ctx);
    assert.deepEqual(r, { action: 'fill', value: 'Damian', bankKey: 'first_name', source: 'contact' });
  });
  test('email falls back to the application account email (a DB value, never the model)', () => {
    const r = resolveFieldAnswer({ question: 'Email address', kind: 'select', required: true, options: ['owner@example.com', 'other@example.com'] }, ctx);
    assert.deepEqual(r, { action: 'fill', value: 'owner@example.com', bankKey: 'email', source: 'contact' });
  });
  test('phone country code select must match an option exactly', () => {
    const ok = resolveFieldAnswer({ question: 'Phone country code', kind: 'select', required: true, options: ['United States (+1)', 'Canada (+1)'] }, ctx);
    assert.equal(ok.action, 'fill');
    const miss = resolveFieldAnswer({ question: 'Phone country code', kind: 'select', required: true, options: ['United States +1'] }, ctx);
    assert.deepEqual(miss, { action: 'park', reason: 'no_exact_option', bankKey: 'phone_country_code' });
  });
  test('a required contact field with no bank fact parks', () => {
    const empty = { bank: parseAnswerBank(''), accountEmail: null };
    assert.deepEqual(resolveFieldAnswer({ question: 'First name', kind: 'text', required: true, options: [] }, empty), { action: 'park', reason: 'no_bank_fact', bankKey: 'first_name' });
  });
  test('an optional contact field with no bank fact stays blank', () => {
    const empty = { bank: parseAnswerBank(''), accountEmail: null };
    assert.deepEqual(resolveFieldAnswer({ question: 'City', kind: 'text', required: false, options: [] }, empty), { action: 'skip_optional', reason: 'no_bank_fact' });
  });
});

describe('resolveFieldAnswer: learned tier only', () => {
  test('exact learned sponsorship label on a radio picks the one matching option', () => {
    const r = resolveFieldAnswer({ question: 'Will you now or in the future require sponsorship for employment visa status?', kind: 'radio', required: true, options: ['Yes', 'No'] }, ctx);
    assert.deepEqual(r, { action: 'fill', value: 'No', bankKey: 'sponsorship_needed', source: 'learned' });
  });
  const nearMisses = [
    'Will you now, or in the future, require sponsorship for employment visa status?',
    'Will you now or in the future require sponsorship for employment visa status (e.g. H-1B)?',
    'Will you in the future require sponsorship for employment visa status?',
    'Do you now or will you in the future require sponsorship?',
  ];
  for (const q of nearMisses) {
    test(`near-miss sponsorship question parks: "${q}"`, () => {
      const r = resolveFieldAnswer({ question: q, kind: 'radio', required: true, options: ['Yes', 'No'] }, ctx);
      assert.equal(r.action, 'park');
    });
  }
  test('an alias-tier hit fills and records the alias tier (a sensitive label accepts it)', () => {
    const r = resolveFieldAnswer({ question: 'Do you require visa sponsorship', kind: 'radio', required: true, options: ['Yes', 'No'] }, ctx);
    assert.deepEqual(r, { action: 'fill', value: 'No', bankKey: 'sponsorship_needed', source: 'alias' });
  });
  test('an optional question without an exact match stays blank', () => {
    assert.deepEqual(resolveFieldAnswer({ question: 'Website', kind: 'text', required: false, options: [] }, ctx), { action: 'skip_optional', reason: 'no_exact_match' });
  });
  test('a required question without an exact match parks', () => {
    assert.deepEqual(resolveFieldAnswer({ question: 'Website', kind: 'text', required: true, options: [] }, ctx), { action: 'park', reason: 'no_exact_match', bankKey: null });
  });
  test('select whose options do not contain the bank value exactly parks', () => {
    const r = resolveFieldAnswer({ question: 'Are you legally authorized to work in the United States?', kind: 'select', required: true, options: ['Yes, I am', 'No'] }, ctx);
    assert.equal(r.action, 'park');
    assert.equal(r.reason, 'no_exact_option');
  });
  test('select with two equally-normalized options parks (never picks one)', () => {
    const r = resolveFieldAnswer({ question: 'Are you legally authorized to work in the United States?', kind: 'select', required: true, options: ['Yes', 'yes.'] }, ctx);
    assert.equal(r.action, 'park');
  });
  test('learned text answer fills', () => {
    assert.deepEqual(resolveFieldAnswer({ question: 'How many years of technology leadership experience do you have?', kind: 'text', required: true, options: [] }, ctx), { action: 'fill', value: '20', bankKey: 'years_leadership', source: 'learned' });
  });
  test('compensation questions always park, even when required', () => {
    const r = resolveFieldAnswer({ question: 'What are your salary expectations?', kind: 'text', required: true, options: [] }, ctx);
    assert.deepEqual(r, { action: 'park', reason: 'compensation_question', bankKey: null });
  });
});

describe('resolveFieldAnswer: totality', () => {
  test('Follow company is left untouched', () => {
    assert.deepEqual(resolveFieldAnswer({ question: 'Follow Acme Corp to stay up to date with their page.', kind: 'checkbox', required: false, options: [] }, ctx), { action: 'leave', reason: 'follow_company' });
  });
  test('file inputs and unknown kinds park (resume goes through upload_resume, never answer)', () => {
    assert.equal(resolveFieldAnswer({ question: 'Resume', kind: 'file', required: true, options: [] }, ctx).action, 'park');
    assert.equal(resolveFieldAnswer({ question: 'x', kind: /** @type {any} */ ('weird'), required: true, options: [] }, ctx).action, 'park');
  });
  test('an empty question parks', () => {
    assert.equal(resolveFieldAnswer({ question: '', kind: 'text', required: true, options: [] }, ctx).action, 'park');
  });
  test('sanitizeValue strips CR and LF', () => {
    assert.equal(sanitizeValue('a\r\nb\nc\rd'), 'a b c d');
  });
});

// ---------------------------------------------------------------------------------------------------
// The total resolver: one_time, salary_floor, contact, bank (learned, alias, synonym), derived. Fixture banks
// only; the real bank is never read.
// ---------------------------------------------------------------------------------------------------
const FULL_BANK = parseAnswerBank([
  '## first_name', 'type: text', 'value: Damian',
  '## sponsorship_needed', 'type: boolean', 'value: false',
  'learned: Will you require sponsorship?',
  'aliases: Can you work here without sponsorship :: invert',
  '## work_authorization', 'type: boolean', 'value: true',
  '## eeo_veteran', 'type: enum', 'value: not_protected_veteran', 'aliases: Veteran status',
  '## remote_preference', 'type: multiselect', 'value: remote, hybrid', 'aliases: Work location preference',
  '## terms_consent', 'type: boolean', 'value: true',
  'aliases: I accept the terms and conditions',
  'aliases: I do not accept the terms and conditions :: invert',
  '## how_did_you_hear', 'type: enum', 'value: Job Board', 'fallback: 2 | Internet Search',
].join('\n'));
const full = (/** @type {any} */ over = {}) => ({ bank: FULL_BANK, accountEmail: null, ...over });
const Q = (/** @type {string} */ question, /** @type {string} */ kind, /** @type {string[]} */ options = [], required = true) => ({ question, kind, required, options });

describe('resolveFieldAnswer (total): tiers', () => {
  test('one_time fills, records source one_time, and serves a sensitive label', () => {
    const c = full({ oneTime: { website: 'example.com', 'are you a veteran': 'Yes' } });
    assert.deepEqual(resolveFull(Q('Website', 'text'), c), { action: 'fill', value: 'example.com', bankKey: 'one_time', source: 'one_time' });
    assert.equal(/** @type {any} */ (resolveFull(Q('Are you a veteran?', 'radio', ['Yes', 'No']), c)).source, 'one_time');
  });
  test('salary_floor fills only a plain base-annual text field from the resolved floor', () => {
    const c = full({ salaryFloor: 250000 });
    assert.deepEqual(resolveFull(Q('Desired annual salary', 'text'), c), { action: 'fill', value: '250000', bankKey: 'salary_floor', source: 'salary_floor' });
    for (const q of ['Current salary', 'What is your hourly rate?', 'Desired bonus', 'Desired equity grant', 'Salary range', 'Expected pay (per hour or per year)']) {
      assert.equal(resolveFull(Q(q, 'text'), c).action, 'park', q);
    }
    assert.equal(resolveFull(Q('Desired annual salary', 'select', ['100000']), c).action, 'park');
    assert.equal(resolveFull(Q('Desired annual salary', 'text'), full({ salaryFloor: null })).action, 'park');
  });
  test('learned and alias fill and record their own tier; polarity inverts on the alias tier', () => {
    assert.equal(/** @type {any} */ (resolveFull(Q('Will you require sponsorship?', 'radio', ['Yes', 'No']), full())).source, 'learned');
    const a = /** @type {any} */ (resolveFull(Q('Can you work here without sponsorship', 'radio', ['Yes', 'No']), full()));
    assert.deepEqual([a.source, a.value], ['alias', 'Yes']);
  });
  test('a synonym fills a non-sensitive label and parks a sensitive one', () => {
    const ok = /** @type {any} */ (resolveFull(Q('Are you eligible to work in this country?', 'radio', ['Yes', 'No']), full()));
    assert.deepEqual([ok.action, ok.source, ok.value], ['fill', 'synonym', 'Yes']);
    const vet = resolveFull(Q('Are you a protected veteran?', 'radio', ['Yes', 'No']), full());
    assert.equal(vet.action, 'park');
  });
  test('the gate allows every resolver source on a plain label and refuses synonym, contact and derived on a sensitive one', () => {
    for (const source of ['learned', 'alias', 'synonym', 'contact', 'account_email', 'one_time', 'salary_floor', 'derived']) assert.equal(sourceAllowed({ source }, 'City'), true, source);
    for (const source of ['learned', 'alias', 'one_time']) assert.equal(sourceAllowed({ source }, 'Veteran status'), true, source);
    for (const source of ['synonym', 'contact', 'derived', 'default', 'salary_floor']) assert.equal(sourceAllowed({ source }, 'Veteran status'), false, source);
    assert.equal(sourceAllowed({ source: 'derived' }, 'I agree to the terms'), false);
    assert.equal(sourceAllowed({ source: 'default' }, 'City'), false);
  });
});

describe('resolveFieldAnswer (total): consent, veteran, multiselect', () => {
  test('consent fills from an alias with polarity; an unknown consent label parks', () => {
    assert.deepEqual(resolveFull(Q('I accept the terms and conditions', 'checkbox'), full()), { action: 'fill', value: true, bankKey: 'terms_consent', source: 'alias' });
    assert.deepEqual(resolveFull(Q('I do not accept the terms and conditions', 'checkbox'), full()), { action: 'fill', value: false, bankKey: 'terms_consent', source: 'alias' });
    assert.deepEqual(resolveFull(Q('I consent to the processing of my data', 'checkbox'), full()), { action: 'park', reason: 'consent_requires_bank_key', bankKey: null });
  });
  test('veteran: both wordings present gives one fill (the first-listed); one present fills it; none parks', () => {
    const both = /** @type {any} */ (resolveFull(Q('Veteran status', 'select', ['I am not a veteran', 'not a protected veteran', 'Decline']), full()));
    assert.deepEqual([both.action, both.value], ['fill', 'I am not a veteran']);
    const one = /** @type {any} */ (resolveFull(Q('Veteran status', 'select', ['Not a protected veteran', 'Decline']), full()));
    assert.deepEqual([one.action, one.value], ['fill', 'Not a protected veteran']);
    assert.equal(resolveFull(Q('Veteran status', 'select', ['Yes', 'Decline']), full()).action, 'park');
  });
  test('a multiselect fact into a select takes the first value with exactly one option; none parks; a plain text field parks', () => {
    const r = /** @type {any} */ (resolveFull(Q('Work location preference', 'select', ['Hybrid', 'On-site']), full()));
    assert.deepEqual([r.action, r.value, r.fallbackRank], ['fill', 'Hybrid', 2]);
    const dup = /** @type {any} */ (resolveFull(Q('Work location preference', 'radio', ['Remote', 'remote.', 'Hybrid']), full()));
    assert.deepEqual([dup.action, dup.value], ['fill', 'Hybrid']);
    assert.equal(resolveFull(Q('Work location preference', 'select', ['On-site']), full()).action, 'park');
    assert.equal(resolveFull(Q('Work location preference', 'text'), full()).action, 'park');
    assert.equal(/** @type {any} */ (resolveFull({ ...Q('Work location preference', 'text'), probe: true }, full())).value, 'remote');
  });
});

describe('resolveFieldAnswer (total): derived "previously worked for"', () => {
  const facts = { files: {}, employerCorpus: ['# Projects\nAcme Corp, 2015 to 2019', 'Globex Inc, 2020'] };
  const base = { company: 'SailPoint, Inc.', facts };
  test('the normalizer strips legal suffixes, case, punctuation and unicode forms', () => {
    assert.equal(normalizeCompany('SailPoint, Inc.'), 'sailpoint');
    assert.equal(normalizeCompany('ＳａｉｌＰｏｉｎｔ LLC'), 'sailpoint');
    assert.equal(normalizeCompany('Acme Co'), 'acme');
  });
  test('the application company, absent from every employer file, fills No', () => {
    const r = /** @type {any} */ (resolveFull(Q('Have you previously worked for SailPoint?', 'radio', ['Yes', 'No']), full(base)));
    assert.deepEqual([r.action, r.value, r.source], ['fill', 'No', 'derived']);
    assert.equal(/** @type {any} */ (resolveFull(Q('Have you previously been employed by SailPoint, Inc.', 'text'), full(base))).value, 'No');
  });
  test('a partner/customer question, another company, a company named in the data, and empty data all park', () => {
    assert.equal(resolveFull(Q('Are you a partner or customer of SailPoint?', 'radio', ['Yes', 'No']), full(base)).action, 'park');
    assert.equal(resolveFull(Q('Have you previously worked for or been a partner of SailPoint?', 'radio', ['Yes', 'No']), full(base)).action, 'park');
    assert.equal(resolveFull(Q('Have you previously worked for Globex?', 'radio', ['Yes', 'No']), full(base)).action, 'park');
    const named = /** @type {any} */ (resolveFull(Q('Have you previously worked for SailPoint?', 'radio', ['Yes', 'No']), full({ ...base, facts: { files: {}, employerCorpus: ['Consultant at sailpoint, 2012'] } })));
    assert.deepEqual([named.action, named.reason], ['park', 'employer_named_in_data']);
    assert.equal(resolveFull(Q('Have you previously worked for SailPoint?', 'radio', ['Yes', 'No']), full({ ...base, facts: { files: {}, employerCorpus: [] } })).action, 'park');
  });
});

describe('data facts', () => {
  test('reads the allow-list, never project-background, and never throws on missing files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'datafacts-'));
    fs.mkdirSync(path.join(dir, 'projects'));
    fs.mkdirSync(path.join(dir, 'project-background'));
    fs.writeFileSync(path.join(dir, 'project-index.md'), 'INDEX Acme');
    fs.writeFileSync(path.join(dir, 'projects', 'one.md'), 'PROJECT one');
    fs.writeFileSync(path.join(dir, 'project-background', 'secret.md'), 'BACKGROUND secret');
    const f = loadDataFacts(dir);
    assert.deepEqual(f.employerCorpus, ['INDEX Acme', 'PROJECT one']);
    assert.equal(f.files['profile.md'], '');
    assert.ok(!JSON.stringify(f).includes('BACKGROUND'));
    assert.deepEqual(loadDataFacts(path.join(dir, 'nope')), { files: {}, employerCorpus: [] });
  });
});
