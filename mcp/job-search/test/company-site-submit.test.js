// @ts-check
/**
 * company_site unattended submit (owner ruling 2026-12-06): the gate mode in runGuardedSubmit, the structure
 * check, the ledger audit, the sent-text confirmation, the marker retry and the pre-click captcha park.
 * Pure pieces first; the click path runs against the real isolated test DB with a FAKE capability (no browser),
 * so every click is counted by the fake, not inferred.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { createApplication, hasSubmitRequestSentEver } from '../src/core/applications.js';
import {
  NEVER_SUBMIT_ATS, classifyPreSubmit, reviewCompanySite, auditCompanySite, classifyConfirmation, confirmationSignal, SENT_TEXT,
} from '../src/apply/submit-gate.js';
import { runGuardedSubmit } from '../src/apply/unattended-submit.js';

const CO = `ZZ-TEST-CSITE-SUBMIT-${process.pid}`;

/** @param {Record<string, any>} [o] */
const field = (o = {}) => ({
  idx: 0, tag: 'input', type: 'text', name: 'first', label: 'First name', required: true, ariaRequired: null, asterisk: false, optionalMarker: false,
  value: 'Jordan', checked: false, selectedText: '', fileName: '', visible: true, disabled: false, automationId: '', ...o,
});
/** @param {Record<string, any>} [o] */
const button = (o = {}) => ({ tag: 'button', type: 'submit', name: 'Submit application', visible: true, enabled: true, ...o });
/** @param {Record<string, any>} [o] */
const snap = (o = {}) => ({
  url: 'https://careers.acme.example/apply/123', text: 'Apply to Acme', scopeText: 'Apply', scopeFound: true,
  fields: [field(), field({ idx: 1, type: 'email', name: 'email', label: 'Email', value: 'jordan@example.com' })],
  buttons: [button()], errors: [], ...o,
});
const LEDGER = [
  { question: 'First name', value: 'Jordan', kind: 'text', source: 'contact', bank_key: 'first_name' },
  { question: 'Email', value: 'jordan@example.com', kind: 'text', source: 'account_email', bank_key: 'email' },
];

describe('company_site gate mode (pure)', () => {
  test('company_site is not on the never-submit list and no longer parks as never submits', () => {
    assert.deepEqual([...NEVER_SUBMIT_ATS], []);
    const r = /** @type {any} */ (classifyPreSubmit(/** @type {any} */ ({ ats: 'company_site' })));
    assert.doesNotMatch(String(r.detail), /never submits unattended/);
  });

  test('structure check: exactly one visible, enabled, submit-named control', () => {
    assert.deepEqual(reviewCompanySite(snap()), { ok: true, reason: null });
    assert.equal(reviewCompanySite(snap({ buttons: [button(), button({ name: 'Send application' })] })).ok, false);
    assert.equal(reviewCompanySite(snap({ buttons: [button({ enabled: false })] })).ok, false);
    assert.equal(reviewCompanySite(snap({ buttons: [button({ name: 'Apply now' })] })).ok, false);
    assert.equal(reviewCompanySite(snap({ buttons: [button(), button({ name: 'Next', type: 'button' })] })).reason, 'not_final_step');
    assert.equal(reviewCompanySite(snap({ buttons: [button({ visible: false })] })).ok, false);
    assert.equal(reviewCompanySite(null).reason, 'snapshot_unreadable');
  });

  test('structure check: an unchecked consent box or a signature field parks', () => {
    const consent = field({ idx: 2, type: 'checkbox', name: 'c', label: 'I agree to the terms', checked: false, value: 'on' });
    assert.equal(reviewCompanySite(snap({ fields: [...snap().fields, consent] })).reason, 'consent_unchecked');
    assert.equal(reviewCompanySite(snap({ fields: [...snap().fields, { ...consent, checked: true }] })).ok, true);
    const sig = field({ idx: 3, label: 'Type your full name as your signature', name: 'sig' });
    assert.equal(reviewCompanySite(snap({ fields: [...snap().fields, sig] })).reason, 'signature_field');
  });

  test('audit: a filled form matching its ledger passes; drift, a prefilled value and a missing value park', () => {
    assert.deepEqual(auditCompanySite(snap(), LEDGER), { ok: true, problems: [] });
    const drift = snap({ fields: [field({ value: 'Someone Else' }), snap().fields[1]] });
    const a = auditCompanySite(drift, LEDGER);
    assert.equal(a.ok, false);
    assert.ok(a.problems.some((p) => p.startsWith('field_missing_value:First name')));
    assert.ok(a.problems.some((p) => p.startsWith('unledgered_value:')));
    const prefilled = snap({ fields: [...snap().fields, field({ idx: 2, name: 'city', label: 'City', required: false, value: 'Austin' })] });
    assert.ok(auditCompanySite(prefilled, LEDGER).problems.some((p) => p.startsWith('unledgered_value:City')));
    assert.ok(auditCompanySite(snap({ errors: ['Email is invalid'] }), LEDGER).problems.includes('validation_error_visible'));
    assert.ok(auditCompanySite(snap({ fields: [field({ value: '' }), snap().fields[1]] }), LEDGER).problems.some((p) => p.startsWith('required_empty:')));
    assert.equal(auditCompanySite(snap(), null).ok, false);
    assert.equal(auditCompanySite(snap(), [{ ...LEDGER[0], source: 'made_up' }, LEDGER[1]]).ok, false);
  });
});

describe('company_site confirmation text', () => {
  const baseline = { text: 'Apply to Acme', url: 'https://careers.acme.example/apply/123' };
  /** @param {string} text */
  const after = (text) => ({ text, url: baseline.url, errors: [] });

  test('"application received" and "thank you for applying" confirm; the bare "complete" header does not', () => {
    for (const t of ['Thank you for applying to Acme', 'Your application has been received', 'We have received your application', 'Successfully submitted']) {
      assert.equal(classifyConfirmation({ ats: 'company_site', baseline, after: after(t), settled: after(t) }), 'confirmed', t);
    }
    for (const t of ['Application complete', 'Your application is complete', 'Application Completed', 'Step 4: Application complete']) {
      assert.equal(classifyConfirmation({ ats: 'company_site', baseline, after: after(t), settled: after(t) }), 'unconfirmed', t);
      assert.equal(confirmationSignal('company_site', baseline, after(t)), 'none', t);
    }
    // the other ATS rule is unchanged: its default rule still counts "application complete".
    assert.ok(SENT_TEXT.default.test('Your application complete'));
  });

  test('form gone with no error is not a signal; an error element is an error', () => {
    assert.equal(classifyConfirmation({ ats: 'company_site', baseline, after: after('Careers home'), settled: after('Careers home') }), 'unconfirmed');
    assert.equal(classifyConfirmation({ ats: 'company_site', baseline, after: { ...after('x'), errors: ['Required'] }, settled: after('x') }), 'error');
  });
});

describe('runGuardedSubmit company_site (real DB, fake capability)', () => {
  /** @type {pg.Client} */
  let db;
  /** @type {number[]} */
  const listingIds = [];
  before(async () => {
    db = new pg.Client(pgConnectionConfig());
    await db.connect();
    await ensureAuxSchema(db);
  });
  after(async () => {
    if (listingIds.length) {
      await db.query('DELETE FROM ic_job_application_events WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
      await db.query('DELETE FROM ic_job_applications WHERE listing_id = ANY($1::int[])', [listingIds]);
      await db.query('DELETE FROM ic_job_events WHERE listing_id = ANY($1::int[])', [listingIds]);
      await db.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [listingIds]);
    }
    await db.end();
  });

  async function seedApp() {
    const n = crypto.randomBytes(6).toString('hex');
    const company = `${CO}-${n}`;
    const r = await db.query(
      `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen, status)
       VALUES ('Chief Technology Officer', $1, $2, $3, 'listing', $4, 'chief technology officer', 'legacy-unknown', $5, now(), 'shortlisted') RETURNING id`,
      [company, `zz-test-csite-${process.pid}`, `zz-test-csite-${process.pid}:${n}`, company.toLowerCase(), `zz-csite-${n}`],
    );
    const listingId = Number(r.rows[0].id);
    listingIds.push(listingId);
    const applyUrl = 'https://careers.acme.example/apply/123';
    const created = await createApplication(db, { listingId, atsType: 'company_site', applyUrl, accountEmail: 'jordan@example.com', actor: 'mcp', floors: { texas_or_remote: 225000, relocation: 275000 } });
    await db.query(`UPDATE ic_job_applications SET state = 'needs_human', resume_hash = 'h1' WHERE id = $1`, [created.id]);
    return { id: Number(created.id), listing_id: listingId, apply_url: applyUrl, ats_type: 'company_site', resume_hash: 'h1' };
  }

  const config = (/** @type {boolean} */ on = true) => ({ autoApply: { atsAllow: ['company_site'], unattendedSubmit: { enabled: true, ats: { company_site: on }, dailySubmitCap: 1000 } } });

  /**
   * @param {{ captcha?: boolean, formSnap?: any, thanks?: string }} [o]
   */
  function fakeCap(o = {}) {
    const state = { clicks: 0, screenshots: 0 };
    const form = o.formSnap ?? snap();
    return {
      state,
      cap: {
        pageState: async () => (state.clicks > 0 ? { url: form.url, text: o.thanks ?? 'Apply to Acme', errors: [], fields: form.fields, buttons: [] } : form),
        waitFor: async () => (o.captcha ? { tag: 'div' } : null),
        screenshot: async () => { state.screenshots++; return { relPath: 'shot.png', absPath: '/x/shot.png' }; },
        clickSingle: async () => { state.clicks++; return { clicked: true, count: 1 }; },
      },
    };
  }

  /** @param {any} app @param {any} cap @param {Record<string, any>} [o] */
  const run = (app, cap, o = {}) => runGuardedSubmit({
    client: db, app, cap, mode: 'company_site', ledger: LEDGER,
    loadConfig: () => config(o.on ?? true), exclusionCheck: async () => ({ branch: 'eligible' }),
    resumeHash: () => 'h1', resumeContent: () => ({ ok: true }),
    sleep: async () => {}, log: () => {}, pollMs: 0, maxPolls: 2, settleMs: 0,
  });

  test('a clean form submits once and the sent text confirms', async () => {
    const app = await seedApp();
    const { cap, state } = fakeCap({ thanks: 'Thank you for applying to Acme' });
    const r = await run(app, cap);
    assert.equal(r.outcome, 'submitted');
    assert.equal(state.clicks, 1);
    assert.equal(await hasSubmitRequestSentEver(db, app.id), true);
  });

  test('a page showing only "Application complete" after the click parks submit_unconfirmed', async () => {
    const app = await seedApp();
    const { cap, state } = fakeCap({ thanks: 'Application complete' });
    const r = /** @type {any} */ (await run(app, cap));
    assert.equal(r.outcome, 'needs_human');
    assert.equal(state.clicks, 1);
    assert.equal(r.pendingQuestion.kind, 'submit_unconfirmed');
  });

  test('the marker survives: a second attempt parks marker_exists and never clicks again', async () => {
    const app = await seedApp();
    const first = fakeCap({ thanks: 'Application complete' });
    await run(app, first.cap);
    assert.equal(first.state.clicks, 1);
    const second = fakeCap({ thanks: 'Thank you for applying to Acme' });
    const r = /** @type {any} */ (await run(app, second.cap));
    assert.equal(r.outcome, 'needs_human');
    assert.equal(r.gate.reason, 'marker_exists');
    assert.equal(r.clicked, false);
    assert.equal(second.state.clicks, 0);
  });

  test('a captcha before the click parks needs_human with no marker and no click', async () => {
    const app = await seedApp();
    const { cap, state } = fakeCap({ captcha: true });
    const r = /** @type {any} */ (await run(app, cap));
    assert.equal(r.outcome, 'needs_human');
    assert.equal(r.clicked, false);
    assert.equal(r.pendingQuestion.kind, 'captcha');
    assert.equal(state.clicks, 0);
    assert.equal(await hasSubmitRequestSentEver(db, app.id), false);
  });

  test('a captcha probe that throws parks the same way', async () => {
    const app = await seedApp();
    const { cap, state } = fakeCap();
    cap.waitFor = async () => { throw new Error('probe broke'); };
    const r = /** @type {any} */ (await run(app, cap));
    assert.equal(r.pendingQuestion.kind, 'captcha');
    assert.equal(state.clicks, 0);
  });

  test('a failing structure check (two submit controls) parks with no click and no marker; the ATS flag off is a soft park', async () => {
    const app = await seedApp();
    const two = fakeCap({ formSnap: snap({ buttons: [button(), button({ name: 'Send application' })] }) });
    const r = /** @type {any} */ (await run(app, two.cap));
    assert.equal(r.gate.reason, 'review_unverified');
    assert.equal(two.state.clicks, 0);
    assert.equal(await hasSubmitRequestSentEver(db, app.id), false);
    const off = fakeCap();
    const s = /** @type {any} */ (await run(app, off.cap, { on: false }));
    assert.equal(s.gate.reason, 'ats_disabled');
    assert.equal(s.gate.soft, true);
    assert.equal(off.state.clicks, 0);
  });
});
