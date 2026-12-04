// @ts-check
/**
 * company_site drivability: one predicate (isExactTarget) decides it at select, driver, and reroute.
 * DB-free: classifyCandidate and classifyApproved are pure; no DB, no browser.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCandidate } from '../src/core/auto-apply-select.js';
import { classifyApproved } from '../src/apply/approved-driver.js';
import { isExactTarget } from '../src/apply/apply-target.js';

const CTX = { fitFloor: 70, floors: { texas_or_remote: 225000, relocation: 275000 }, atsAllow: ['greenhouse', 'workday', 'company_site'] };
const row = (/** @type {any} */ o = {}) => /** @type {any} */ ({
  listingId: 1, fitScore: 80, fitActor: 'auto', duplicateOf: null, locationNorm: 'houston-tx', remoteMode: 'onsite',
  salaryMax: 300000, hasActiveApplication: false, description: 'A fine role with plenty of detail.',
  applyUrl: 'https://careers.acme.com/jobs/123', applyAts: 'company_site', applyConfidence: 'inferred', applyEasyOnly: false, ...o,
});

describe('select: company_site drivable', () => {
  test('company_site + inferred is eligible', () => assert.equal(classifyCandidate(row(), CTX), 'eligible'));
  test('company_site + exact is not accepted', () => assert.equal(classifyCandidate(row({ applyConfidence: 'exact' }), CTX), 'confidence_not_exact'));
  test('company_site + low excluded', () => assert.equal(classifyCandidate(row({ applyConfidence: 'low' }), CTX), 'confidence_not_exact'));
  test('workday + inferred still excluded', () => assert.equal(classifyCandidate(row({ applyAts: 'workday', applyConfidence: 'inferred', applyUrl: 'https://a.wd1.myworkdayjobs.com/en-US/x/job/Houston/Y_R1' }), CTX), 'confidence_not_exact'));
  test('greenhouse + inferred still excluded', () => assert.equal(classifyCandidate(row({ applyAts: 'greenhouse', applyConfidence: 'inferred' }), CTX), 'confidence_not_exact'));
  test('unknown ats + inferred excluded', () => assert.equal(classifyCandidate(row({ applyAts: 'mystery', applyConfidence: 'inferred' }), CTX), 'ats_not_allowed'));
  test('greenhouse + exact eligible', () => assert.equal(classifyCandidate(row({ applyAts: 'greenhouse', applyConfidence: 'exact', applyUrl: 'https://boards.greenhouse.io/acme/jobs/1' }), CTX), 'eligible'));
});

describe('driver: company_site drivable', () => {
  const f = (/** @type {string} */ ats) => /** @type {any} */ ({ ats_type: ats, apply_easy_only: false, submitMarker: false, partialDraft: { marked: false, allowed: false }, exclusionBranch: 'eligible',
    blockers: { blocked: false, siblingActive: false }, expired: false, resume_doc_id: 1, resumeReviewBlocked: false });
  test('company_site drives', () => assert.equal(classifyApproved(f('company_site'), { atsAllow: ['company_site'] }).branch, 'drive'));
  test('unknown ats parks', () => assert.equal(classifyApproved(f('mystery'), { atsAllow: ['mystery'] }).reason, 'ats_not_drivable'));
});

describe('predicate', () => {
  test('company_site inferred yes; low no; unknown inferred no', () => {
    assert.equal(isExactTarget({ ats: 'company_site', tenant: null, confidence: 'inferred' }, 'https://x.com/j'), true);
    assert.equal(isExactTarget({ ats: 'company_site', tenant: null, confidence: 'low' }, 'https://x.com/j'), false);
    assert.equal(isExactTarget({ ats: 'mystery', tenant: null, confidence: 'inferred' }, 'https://x.com/j'), false);
    assert.equal(isExactTarget(null, 'https://x.com/j'), false);
  });
});
