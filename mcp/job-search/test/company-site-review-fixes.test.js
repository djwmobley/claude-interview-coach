// @ts-check
/**
 * PR #161 review fixes for the company_site filler. No DB, no browser: fakes only.
 * Covers: the start gate checks company_site's own breaker and slot; the pre-advance ledger recheck folds
 * case; Next needs a textual "step N of M" with N < M; company_site gets no submit step; talent-community
 * pages park; the morning driver selects an approved company_site row and the submit gate never submits it.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { workdayStartGate } from '../src/apply/assisted/gate.js';
import { stepTextProgress, checkNotLastStep } from '../src/apply/assisted/guard.js';
import { COMPANY_SITE_PROFILE } from '../src/apply/assisted/profiles/company-site.js';
import { PAGE_FUNCTION } from '../src/apply/easy-apply-driver.js';
import { isTalentCommunityPage, companySite } from '../src/apply/adapters/company-site.js';
import { classifyApproved } from '../src/apply/approved-driver.js';
import { classifyPreSubmit, UNATTENDED_ATS, unattendedSubmitConfig } from '../src/apply/submit-gate.js';
import { autoApplySchema } from '../src/core/config.js';
import { foldReadback } from '../src/apply/assisted/shared-policy.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (/** @type {string} */ rel) => fs.readFileSync(path.join(HERE, '..', rel), 'utf8');

/** Fake pg client: the breaker row and the in-flight row exist only for the ats named. */
function fakeClient(/** @type {{ breakerAts?: string, inFlightAts?: string }} */ o) {
  return {
    async query(/** @type {string} */ sql, /** @type {any[]} */ params) {
      if (/ic_easy_apply_breaker/.test(sql)) {
        return params[0] === o.breakerAts
          ? { rowCount: 1, rows: [{ tripped_until: new Date(Date.now() + 3600000), tripped_at: new Date(), reason: 'x' }] }
          : { rowCount: 0, rows: [] };
      }
      return { rowCount: params[0] === o.inFlightAts ? 1 : 0, rows: [] };
    },
  };
}
const NOW = new Date();

describe('finding 1: start gate uses the application ats', () => {
  test('company_site breaker tripped refuses; the same breaker does not refuse workday', async () => {
    const c = /** @type {any} */ (fakeClient({ breakerAts: 'company_site' }));
    assert.deepEqual(await workdayStartGate(c, { config: {}, now: NOW, ats: 'company_site' }), { ok: false, reason: 'breaker' });
    assert.equal((await workdayStartGate(c, { config: {}, now: NOW, ats: 'workday' })).ok, true);
  });
  test('company_site in-flight slot refuses; workday breaker does not refuse company_site', async () => {
    const c = /** @type {any} */ (fakeClient({ inFlightAts: 'company_site' }));
    assert.deepEqual(await workdayStartGate(c, { config: {}, now: NOW, ats: 'company_site' }), { ok: false, reason: 'assisted_in_flight' });
    const w = /** @type {any} */ (fakeClient({ breakerAts: 'workday' }));
    assert.equal((await workdayStartGate(w, { config: {}, now: NOW, ats: 'company_site' })).ok, true);
  });
  test('the worker passes the application ats to the gate', () => {
    assert.match(read('src/apply/worker.js'), /workdayStartGate\(client, \{ config, ats: app\.ats_type,/);
  });
});

describe('finding 2: pre-advance recheck folds read-back', () => {
  test('the recheck uses foldReadback when the profile asks for it; fold equates mixed case', () => {
    assert.equal(COMPANY_SITE_PROFILE.readbackFold, true);
    assert.equal(foldReadback('HOUSTON '), foldReadback('houston'));
    const src = read('src/tools/assisted_apply.js');
    const i = src.indexOf('const rb = await sess.driver.readField(cur.ref)');
    assert.ok(i > 0);
    assert.match(src.slice(i, i + 400), /readbackFold === true\s*\? foldReadback\(/);
  });
});

describe('finding 3: Next needs a textual step indicator with N < M', () => {
  const next = (/** @type {number[]} */ progressValues) => checkNotLastStep({ buttonKind: 'next', progressValues, submitVisible: false }).ok;
  test('profile uses stepText mode, so a progress bar never feeds progressValues', () => {
    assert.equal(/** @type {any} */ (COMPANY_SITE_PROFILE.rules).progress.mode, 'stepText');
    assert.match(PAGE_FUNCTION, /mode === 'stepText'/);
    assert.match(PAGE_FUNCTION, /function stepTextProgress/);
  });
  test('a progress bar with no step text: no progress values, Next refused', () => {
    assert.deepEqual(stepTextProgress(['Apply for Director  progress 40%  Next']), []);
    assert.equal(next(stepTextProgress(['Apply for Director'])), false);
  });
  test('"Step 2 of 3" allows Next; "Step 3 of 3" does not; "Step 1 of 1" does not', () => {
    assert.equal(next(stepTextProgress(['Your details. Step 2 of 3'])), true);
    assert.equal(next(stepTextProgress(['STEP 1 OF 4'])), true);
    assert.equal(next(stepTextProgress(['Step 3 of 3'])), false);
    assert.equal(next(stepTextProgress(['Step 1 of 1'])), false);
  });
  test('disagreeing indicators refuse; a visible Submit refuses even at Step 1 of 3', () => {
    assert.deepEqual(stepTextProgress(['Step 1 of 3 ... Step 2 of 5']), []);
    assert.equal(checkNotLastStep({ buttonKind: 'next', progressValues: stepTextProgress(['Step 1 of 3']), submitVisible: true }).ok, false);
  });
  test('total on junk input', () => {
    assert.deepEqual(stepTextProgress(/** @type {any} */ (null)), []);
    assert.deepEqual(stepTextProgress(/** @type {any} */ ([5, undefined])), []);
  });
});

describe('finding 4 (superseded 2026-12-06): company_site gets the scripted submit step behind the gate', () => {
  test('worker passes submitStep for workday and company_site only', () => {
    assert.match(read('src/apply/worker.js'), /submitStep: app\.ats_type === 'workday' \? \(m\) => workdaySubmitStep\([^)]*\)\s*: app\.ats_type === 'company_site' \? \(m\) => companySiteSubmitStep\([^)]*\)\s*: undefined/);
  });
  test('the submit gate submits company_site once every check holds and its flag is on', () => {
    const cfg = unattendedSubmitConfig({ autoApply: { atsAllow: ['company_site'], unattendedSubmit: { enabled: true, ats: { company_site: true }, dailySubmitCap: 5 } } });
    const r = classifyPreSubmit(/** @type {any} */ ({ ats: 'company_site', config: cfg, markerEver: false, exclusion: { branch: 'eligible' }, resume: { expected: 'h', actual: 'h' }, resumeContent: { ok: true }, review: { ok: true }, audit: { ok: true, problems: [] }, count: { used: 0, cap: 5 } }));
    assert.equal(r.action, 'submit');
  });
});

describe('finding 5: talent-community pages park', () => {
  test('headings and button text match, case-insensitively', () => {
    assert.equal(isTalentCommunityPage({ headings: ['Join Our TALENT Community'] }), true);
    assert.equal(isTalentCommunityPage({ headings: ['Talent Network'] }), true);
    assert.equal(isTalentCommunityPage({ headings: ['General Application'] }), true);
    assert.equal(isTalentCommunityPage({ headings: ['Create a job alert'] }), true);
    assert.equal(isTalentCommunityPage({ buttons: [{ name: 'Subscribe to Newsletter' }] }), true);
    assert.equal(isTalentCommunityPage({ headings: ['Director of Technology'], buttons: [{ name: 'Submit application' }] }), false);
    assert.equal(isTalentCommunityPage(/** @type {any} */ (null)), false);
  });
  test('prepare parks before choosing a form', async () => {
    const cap = {
      signal: new AbortController().signal, applicationId: 1,
      async pageState() { return { url: 'https://careers.acme.example/talent', text: 'Welcome', fields: [], headings: ['Join our Talent Community'], buttons: [] }; },
      async waitFor(/** @type {string} */ sel) { if (sel === 'form') throw new Error('must park before reading forms'); return null; },
    };
    const r = /** @type {any} */ (await companySite.prepare(/** @type {any} */ (cap), { applyUrl: 'https://careers.acme.example/talent', sleep: async () => {} }));
    assert.equal(r.outcome, 'needs_human');
    assert.equal(r.pendingQuestion.assisted_reason, 'talent_community');
  });
});

describe('finding 6: the morning driver processes company_site, never submitting', () => {
  const facts = (/** @type {any} */ o = {}) => ({
    ats_type: 'company_site', apply_easy_only: null, submitMarker: false, partialDraft: { marked: false, allowed: false },
    exclusionBranch: 'eligible', blockers: { blocked: false, blockedReason: null, siblingActive: false }, expired: false, resume_doc_id: 1, ...o,
  });
  test('company_site is in UNATTENDED_ATS and the config enum; the driver drives an allowed row, parks it when not allowed', () => {
    assert.ok(UNATTENDED_ATS.includes('company_site'));
    assert.ok(autoApplySchema.shape.atsAllow.safeParse(['company_site']).success);
    assert.deepEqual(classifyApproved(facts(), { atsAllow: ['workday', 'company_site'] }), { branch: 'drive', reason: null });
    assert.equal(classifyApproved(facts(), { atsAllow: ['workday'] }).reason, 'ats_not_drivable');
  });
  test('it stops at the final step: Submit visible or the last step number refuses Next', () => {
    assert.equal(checkNotLastStep({ buttonKind: 'next', progressValues: stepTextProgress(['Step 3 of 3']), submitVisible: false }).ok, false);
    assert.equal(checkNotLastStep({ buttonKind: 'next', progressValues: [], submitVisible: true }).ok, false);
  });
  test('the tracked config allows company_site', () => {
    const j = JSON.parse(read('config/auto-apply.json'));
    assert.ok(j.atsAllow.includes('company_site'));
  });
});
