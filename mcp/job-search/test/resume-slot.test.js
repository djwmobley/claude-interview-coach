// @ts-check
/**
 * PR-R: the resume goes to the resume slot. pickResumeFileInput is a total classification of every visible file
 * input (other, resume, unknown; unknown is the default). Pure: no browser, no network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pickResumeFileInput, PAGE_GUARD_FUNCTIONS } from '../src/apply/assisted/guard.js';
import { PAGE_FUNCTION } from '../src/apply/easy-apply-driver.js';
import { COMPANY_SITE_RULES } from '../src/apply/assisted/profiles/company-site.js';
import { WORKDAY_RULES } from '../src/apply/assisted/profiles/workday.js';
import { LINKEDIN_PROFILE } from '../src/apply/assisted/profiles/linkedin.js';

/** @param {string} own @param {string} [heading] @param {string} [parent] */
const c = (own, heading = '', parent = '') => ({ own, parent, heading });
const classes = (/** @type {any[]} */ list) => pickResumeFileInput(list, true).classes;

describe('classification', () => {
  test('app 58: "Upload CV" under an "Additional Attachments" heading is other', () => {
    assert.deepEqual(classes([c('Upload CV', 'Additional Attachments')]), ['other']);
  });
  test('own label naming resume, cv or curriculum vitae is resume', () => {
    assert.deepEqual(classes([c('Resume'), c('Upload your CV'), c('Curriculum Vitae')]), ['resume', 'resume', 'resume']);
  });
  test('other words in the own text beat resume', () => {
    assert.deepEqual(classes([c('Resume or cover letter'), c('Resume attachments'), c('Portfolio / CV'), c('Transcript')]), ['other', 'other', 'other', 'other']);
  });
  test('a bare "attachments" counts for own text but not for the heading', () => {
    assert.deepEqual(classes([c('Attachments')]), ['other']);
    assert.deepEqual(classes([c('Upload', 'Attachments')]), ['unknown']);
    assert.deepEqual(classes([c('Upload', 'Resume Attachments')]), ['resume']);
  });
  test('heading other words make the input other; a resume heading never overrides', () => {
    assert.deepEqual(classes([c('', 'Cover Letter'), c('Resume', 'Supporting documents'), c('Upload', 'Portfolio'), c('Upload', 'Transcript'), c('Upload', 'Resume and Cover Letter')]), ['other', 'other', 'other', 'other', 'other']);
  });
  test('the heading supplies resume only when the own label is empty or generic', () => {
    assert.deepEqual(classes([c('', 'Resume'), c('Upload', 'Your CV'), c('Choose file', 'Resume'), c('Drag and drop your files here or browse', 'Curriculum Vitae')]), ['resume', 'resume', 'resume', 'resume']);
    assert.deepEqual(classes([c('Photo', 'Resume')]), ['unknown']);
  });
  test('the parent text is used only when the own label is empty or generic', () => {
    assert.deepEqual(classes([c('', '', 'Upload your resume')]), ['resume']);
    assert.deepEqual(classes([c('Upload', '', 'Drop your CV here')]), ['resume']);
    assert.deepEqual(classes([c('Photo', '', 'Upload your resume')]), ['unknown']);
    assert.deepEqual(classes([c('', '', 'Upload additional documents')]), ['other']);
  });
  test('non-Latin and non-generic labels are never generic, so the heading is not consulted', () => {
    assert.deepEqual(classes([c('简历', 'Resume')]), ['unknown']);
  });
  test('case-insensitive, whole words only', () => {
    assert.deepEqual(classes([c('RESUME'), c('Cvs'), c('Resumes')]), ['resume', 'unknown', 'unknown']);
  });
  test('R7: a bare "additional" in a heading is not other; additional + attachments/documents/files is', () => {
    assert.deepEqual(classes([c('Upload Resume', 'Additional Information')]), ['resume']);
    assert.deepEqual(classes([c('Upload CV', 'Additional Attachments')]), ['other']);
    assert.deepEqual(classes([c('Upload', 'Additional   Documents'), c('Upload', 'Additional file'), c('Upload', 'Additional Files'), c('Upload', 'Additional attachment')]), ['other', 'other', 'other', 'other']);
    assert.deepEqual(classes([c('Upload', 'Additional Information')]), ['unknown']);
  });
  test('R8: accented resume spellings are resume; cvs and resumed are not', () => {
    assert.deepEqual(classes([c('Résumé'), c('RÉSUMÉ'), c('Resumé'), c('Résume'), c('Upload your résumé here')]), ['resume', 'resume', 'resume', 'resume', 'resume']);
    assert.deepEqual(classes([c('cvs'), c('resumed'), c('résumés'), c('xcv')]), ['unknown', 'unknown', 'unknown', 'unknown']);
  });
  test('total: malformed input classifies as unknown, never throws', () => {
    // @ts-expect-error deliberately wrong
    assert.deepEqual(classes([null, undefined, 5, {}, { own: 7, parent: null, heading: [] }]), ['unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
    assert.deepEqual(pickResumeFileInput(/** @type {any} */ (null), true), { index: -1, reason: 'no_resume_upload', classes: [] });
    assert.deepEqual(pickResumeFileInput(/** @type {any} */ ('x'), false), { index: -1, reason: 'no_resume_upload', classes: [] });
  });
});

describe('L-C: the heading never reaches past another visible file input', () => {
  /** @param {string} own @param {string} heading @param {boolean} adj */
  const k = (own, heading, adj) => ({ own, parent: '', heading, headingAdjacent: adj });
  test('a generic "Upload" dropzone with a non-adjacent Resume heading is not resume, and nothing is uploaded', () => {
    // Document order: <h3>Resume</h3>, a visible photo input, then the cover-letter dropzone "Upload".
    const r = pickResumeFileInput([k('Photo', 'Resume', true), k('Upload', 'Resume', false)], true);
    assert.deepEqual(r.classes, ['unknown', 'unknown']);
    assert.equal(r.index, -1);
    assert.equal(r.reason, 'no_resume_upload');
  });
  test('headingAdjacent true or absent keeps the heading rule', () => {
    assert.deepEqual(classes([k('Upload', 'Resume', true), c('Upload', 'Resume')]), ['resume', 'resume']);
  });
  test('a non-adjacent heading still marks other', () => {
    assert.deepEqual(classes([k('Upload', 'Cover Letter', false)]), ['other']);
  });
  test('the page gather computes headingAdjacent', () => {
    assert.match(PAGE_FUNCTION, /headingAdjacent/);
  });
  test('a hidden resume input under the heading makes the later generic dropzone non-adjacent: nothing is uploaded', () => {
    // <h3>Resume</h3>, a hidden real resume input (not a candidate), then a visible "Upload" dropzone whose parent holds several inputs.
    const r = pickResumeFileInput([k('Upload', 'Resume', false)], true);
    assert.deepEqual(r.classes, ['unknown']);
    assert.equal(r.index, -1);
    assert.equal(r.reason, 'no_resume_upload');
  });
  test('the gather counts every file input in scope, visible or hidden, between the heading and the candidate', () => {
    const src = PAGE_FUNCTION.slice(PAGE_FUNCTION.indexOf('const headingAdjacent'));
    const line = src.slice(0, src.indexOf('\n'));
    assert.match(PAGE_FUNCTION, /allFiles = dialog \? Array\.from\(dialog\.querySelectorAll\('input\[type="file"\]'\)\)/);
    assert.match(line, /allFiles\.some\(/);
    assert.doesNotMatch(line, /\bfiles\.some\(/);
  });
});

describe('company_site (strict): exactly one resume candidate', () => {
  test('one resume among others uploads to it', () => {
    const r = pickResumeFileInput([c('Upload CV', 'Additional Attachments'), c('Resume'), c('Photo')], true);
    assert.equal(r.index, 1);
    assert.equal(r.reason, null);
  });
  test('zero resume candidates stops with no_resume_upload', () => {
    assert.deepEqual(pickResumeFileInput([c('Upload CV', 'Additional Attachments')], true).index, -1);
    assert.equal(pickResumeFileInput([c('Upload CV', 'Additional Attachments')], true).reason, 'no_resume_upload');
    assert.equal(pickResumeFileInput([c('Upload')], true).reason, 'no_resume_upload');
    assert.equal(pickResumeFileInput([], true).reason, 'no_resume_upload');
  });
  test('several resume candidates stop; nothing is chosen', () => {
    const r = pickResumeFileInput([c('Resume'), c('Upload your CV')], true);
    assert.equal(r.index, -1);
    assert.equal(r.reason, 'no_resume_upload');
  });
  test('a lone unknown input never uploads in strict mode', () => {
    assert.equal(pickResumeFileInput([c('')], true).index, -1);
  });
});

describe('other profiles (not strict): the single-input rule, never onto an other input', () => {
  test('a single unknown or resume input is taken', () => {
    assert.equal(pickResumeFileInput([c('')], false).index, 0);
    assert.equal(pickResumeFileInput([c('Resume')], false).index, 0);
  });
  test('a single other input is refused', () => {
    assert.equal(pickResumeFileInput([c('Upload CV', 'Additional Attachments')], false).index, -1);
    assert.equal(pickResumeFileInput([c('Cover letter')], false).index, -1);
  });
  test('zero or two-plus inputs are refused, as today', () => {
    assert.equal(pickResumeFileInput([], false).index, -1);
    assert.equal(pickResumeFileInput([c('Resume'), c('Photo')], false).index, -1);
  });
});

describe('wiring', () => {
  test('the function is injected into the page, self-contained, and the page function still parses', () => {
    assert.ok(PAGE_GUARD_FUNCTIONS.some((f) => f.name === 'pickResumeFileInput'));
    assert.match(PAGE_FUNCTION, /function pickResumeFileInput\(/);
    assert.doesNotMatch(pickResumeFileInput.toString(), /\bimport\b|\brequire\(/);
    assert.doesNotThrow(() => new Function(`return (${PAGE_FUNCTION});`));
  });
  test('only the company_site profile asks for the strict resume slot', () => {
    assert.equal(/** @type {any} */ (COMPANY_SITE_RULES).resumeSlot, 'strict');
    assert.notEqual(/** @type {any} */ (WORKDAY_RULES).resumeSlot, 'strict');
    assert.notEqual(/** @type {any} */ (LINKEDIN_PROFILE.rules).resumeSlot, 'strict');
  });
});
