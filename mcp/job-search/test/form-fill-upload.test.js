// @ts-check
/**
 * uploadAndRecord (src/apply/adapters/form-fill.js): only Playwright timeout and element-not-attached
 * errors become a null upload with a reason; VALIDATION, abort, and any other error still throw.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { uploadAndRecord, uploadParkQuestion } from '../src/apply/adapters/form-fill.js';
import { JobSearchError } from '../src/core/errors.js';

const E = { key: 'resume', selector: '#r', label: 'Resume', relPath: 'resumes/a.docx' };

/** @param {() => Promise<any>} upload */
const capWith = (upload) => /** @type {any} */ ({ upload });

describe('uploadAndRecord', () => {
  test('success records the ledger and returns the name', async () => {
    const ledger = [];
    const r = await uploadAndRecord(capWith(async () => 'a.docx'), ledger, E);
    assert.deepEqual(r, { name: 'a.docx', reason: null });
    assert.equal(ledger.length, 1);
  });

  test('a Playwright TimeoutError returns null with a reason capped at 200 chars, no ledger entry', async () => {
    const ledger = [];
    const r = await uploadAndRecord(capWith(async () => { const e = new Error(`Timeout 30000ms exceeded ${'y'.repeat(500)}`); e.name = 'TimeoutError'; throw e; }), ledger, E);
    assert.equal(r.name, null);
    assert.ok(r.reason && r.reason.length <= 200);
    assert.equal(ledger.length, 0);
  });

  test('an element-not-attached error returns null with a reason', async () => {
    const r = await uploadAndRecord(capWith(async () => { throw new Error('Element is not attached to the DOM'); }), [], E);
    assert.equal(r.name, null);
    assert.match(String(r.reason), /not attached/i);
  });

  test('the reason never carries a file path', async () => {
    const r = await uploadAndRecord(capWith(async () => { const e = new Error('Timeout exceeded for C:\\Users\\x\\out\\resumes\\a.docx and /home/x/out/a.docx'); e.name = 'TimeoutError'; throw e; }), [], E);
    assert.doesNotMatch(String(r.reason), /Users|home|a\.docx/);
  });

  test('VALIDATION still throws', async () => {
    await assert.rejects(() => uploadAndRecord(capWith(async () => { throw new JobSearchError('VALIDATION', 'cannot upload: bad path'); }), [], E), (/** @type {any} */ e) => e.code === 'VALIDATION');
  });

  test('an abort error (INTERNAL run aborted) still throws', async () => {
    await assert.rejects(() => uploadAndRecord(capWith(async () => { throw new JobSearchError('INTERNAL', 'run aborted'); }), [], E), /run aborted/);
  });

  test('an unrelated error still throws', async () => {
    await assert.rejects(() => uploadAndRecord(capWith(async () => { throw new TypeError('boom'); }), [], E), /boom/);
  });
});

describe('uploadParkQuestion', () => {
  test('a reason yields upload_failed; no reason keeps the unconfirmed-upload unrecognized_page', () => {
    const a = uploadParkQuestion({ applyUrl: 'https://x/y' }, 'Timeout');
    assert.equal(a.kind, 'upload_failed');
    assert.equal(a.reason, 'Timeout');
    const b = uploadParkQuestion({ applyUrl: 'https://x/y' }, null);
    assert.equal(b.kind, 'unrecognized_page');
  });
});
