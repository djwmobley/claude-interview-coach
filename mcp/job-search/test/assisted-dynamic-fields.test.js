// @ts-check
/**
 * assisted_apply dynamic fields (PR-F): a field that appears after an earlier answer must not end the run as
 * unvisited_fields, and a run never ends with a required field skipped. Refs resolve by fingerprint when the
 * exact ref is gone; visited, ledger and parkContinues are keyed by the fingerprint (the ref when the
 * fingerprint repeats); a field first seen at advance is returned once (new_fields) before any click; an
 * advance succeeds only on a pageKey change or a disjoint non-empty fingerprint set with no alert.
 * Real test database for leases; a scripted fake driver with a mutable DOM stands in for the browser.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { withClient, closePool } from '../src/core/db.js';
import { createApplication } from '../src/core/applications.js';
import { issueLease, getLease, clearBreakerForTests } from '../src/core/easy-apply-state.js';
import { parseAnswerBank } from '../src/apply/answers.js';
import { makeAssistedApplyTool } from '../src/tools/assisted_apply.js';

const CO = `ZZ-TEST-DYNFIELDS-${process.pid}`;
/** @type {pg.Client} */
let client;
/** @type {number[]} */
const listingIds = [];
const BANK = parseAnswerBank(['## first_name', 'type: text', 'value: Damian', '## phone', 'type: text', 'value: 7135550100',
  '## sponsorship_needed', 'type: boolean', 'value: false', 'learned: Will you now or in the future require sponsorship?'].join('\n'));

async function cleanup() {
  await clearBreakerForTests(client);
  if (listingIds.length === 0) return;
  await client.query('DELETE FROM ic_easy_apply_leases WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
  await client.query('DELETE FROM ic_job_application_events WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
  await client.query('DELETE FROM ic_job_applications WHERE listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_events WHERE listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [listingIds]);
  listingIds.length = 0;
}
before(async () => {
  client = new pg.Client(pgConnectionConfig());
  await client.connect();
  await ensureAuxSchema(client);
  await cleanup();
});
after(async () => {
  await cleanup();
  await client.end();
  await closePool();
});
beforeEach(cleanup);

async function setup() {
  const n = Math.floor(Math.random() * 1e9);
  const r = await client.query(
    `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen, url)
     VALUES ('Dyn Fields Test', $1, 'linkedin', $2, 'listing', $3, 'dyn fields test', 'legacy-unknown', $4, now(), $5) RETURNING id`,
    [CO, `zz-dynfields-${process.pid}:${n}`, `dyn fields co ${n}`, `zz-dynfields-hash-${n}`, `https://www.linkedin.com/jobs/view/${n}/`],
  );
  const listingId = Number(r.rows[0].id);
  listingIds.push(listingId);
  const app = await createApplication(client, { listingId, atsType: 'linkedin_easy', applyUrl: `https://www.linkedin.com/jobs/view/${n}/`, floors: { texas_or_remote: 1, relocation: 1 } });
  await client.query(`UPDATE ic_job_applications SET state = 'submitting', account_email = 'owner@example.com' WHERE id = $1`, [app.id]);
  const lease = await issueLease(client, { applicationId: app.id, trigger: 'dashboard', targetId: 'TAB-X', ttlMs: 600000 });
  return { appId: app.id, ...lease };
}

const FA = { fp: 'a', kind: 'text', question: 'First name', options: [] };
const FB = { fp: 'b', kind: 'text', question: 'Mobile phone number', options: [] };
const FN = { fp: 'n', kind: 'radio', question: 'Will you now or in the future require sponsorship?', options: ['Yes', 'No'] };
const FC = { fp: 'c', kind: 'text', question: 'First name', options: [] };
const NEXT = { fp: 'nx', name: 'next' };

/**
 * Fake driver with a mutable DOM. Refs are e<index>-<fp> (fields, then buttons), as the real driver builds them;
 * values are keyed by fp. `onAdvance(d)` mutates the DOM when a click lands.
 * @param {{ fields: any[], pageKey?: string, kind?: string, onAdvance?: (d: any) => void }} o
 */
function dynDriver(o) {
  const d = {
    fields: o.fields, buttons: [NEXT], pageKey: o.pageKey ?? 'p1', kind: o.kind ?? 'form', alerts: /** @type {string[]} */ ([]), dialogText: '',
    values: /** @type {Record<string, string>} */ ({}), calls: /** @type {any[]} */ ([]),
    refs() { return d.fields.map((/** @type {any} */ f, /** @type {number} */ i) => `e${i}-${f.fp}`); },
    async snapshot() {
      const fields = d.fields.map((/** @type {any} */ f, /** @type {number} */ i) => {
        const v = d.values[f.fp] ?? '';
        return { ref: `e${i}-${f.fp}`, kind: f.kind, question: f.question, required: true, options: f.options, value: v, filled: v !== '' };
      });
      const buttons = d.kind === 'review' ? [] : d.buttons.map((/** @type {any} */ b, /** @type {number} */ i) => ({ ref: `e${fields.length + i}-${b.fp}`, name: b.name, allowed: true }));
      return {
        step: { kind: d.kind }, progressValues: [50], header: 'Apply', buttons, fields, alerts: [...d.alerts], resumeCards: [], uploadedFiles: [],
        dialogText: d.dialogText, stepKey: fields.map((/** @type {any} */ f) => f.question).join('|'), pageKey: d.pageKey,
      };
    },
    async readField(/** @type {string} */ ref) { return { ok: true, value: d.values[ref.slice(ref.indexOf('-') + 1)] ?? '' }; },
    async typeText(/** @type {string} */ ref, /** @type {string} */ v) { d.calls.push(['typeText', ref, v]); d.values[ref.slice(ref.indexOf('-') + 1)] = v; return { ok: true }; },
    async chooseRadio(/** @type {string} */ ref, /** @type {string} */ v) { d.calls.push(['chooseRadio', ref, v]); d.values[ref.slice(ref.indexOf('-') + 1)] = v; return { ok: true }; },
    async advance(/** @type {string} */ ref) { d.calls.push(['advance', ref]); if (o.onAdvance) o.onAdvance(d); return { clicked: true }; },
    async screenshot() { return Buffer.from('png'); },
  };
  return d;
}

/** @param {any} drv @param {{ token: string }} s */
function toolFor(drv, s) {
  return makeAssistedApplyTool({
    leaseToken: () => s.token, openDriver: async () => ({ driver: drv, close: async () => {} }), bank: BANK,
    outputRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'dynfields-out-')), sleep: async () => {}, log: { info: () => {} },
  });
}
const deps = /** @type {any} */ ({ withClient });
/** @param {any} t @param {any} a */
const call = (t, a) => /** @type {Promise<any>} */ (t.handler(a, deps));

describe('assisted_apply dynamic fields (PR-F)', () => {
  test('a field inserted at index 1 shifts the Next ref: answer and advance resolve by fingerprint and the run continues', async () => {
    const s = await setup();
    const drv = dynDriver({ fields: [FA, FB], onAdvance: (d) => { d.pageKey = 'p2'; d.fields = [FC]; } });
    const t = toolFor(drv, s);
    await call(t, { action: 'snapshot' });
    assert.equal((await call(t, { action: 'answer', ref: 'e0-a' })).result, 'filled');
    drv.fields = [FA, FN, FB]; // the sponsorship radio appears at index 1; every later ref shifts
    const rb = await call(t, { action: 'answer', ref: 'e1-b' }); // old ref, resolved by fp to e2-b
    assert.equal(rb.result, 'filled', JSON.stringify(rb));
    assert.deepEqual(drv.calls.filter((c) => c[0] === 'typeText').map((c) => c[1]), ['e0-a', 'e2-b']);
    const nf = await call(t, { action: 'advance', ref: 'e2-nx' });
    assert.equal(nf.result, 'new_fields', JSON.stringify(nf));
    assert.equal(drv.calls.some((c) => c[0] === 'advance'), false);
    assert.equal((await call(t, { action: 'answer', ref: 'e1-n' })).result, 'filled');
    const adv = await call(t, { action: 'advance', ref: 'e2-nx' }); // stale: the button is now e3-nx
    assert.equal(adv.ok, true, JSON.stringify(adv));
    assert.deepEqual(drv.calls.filter((c) => c[0] === 'advance'), [['advance', 'e3-nx']]);
    assert.equal((await getLease(client, s.leaseId)).stop_reason, null);
  });

  test('a field that appears on the last form page: new_fields once, then the advance lands on Review and finish succeeds', async () => {
    const s = await setup();
    const drv = dynDriver({ fields: [FA], onAdvance: (d) => { d.pageKey = 'rv'; d.kind = 'review'; d.fields = []; d.dialogText = 'Review your application Damian No'; } });
    const t = toolFor(drv, s);
    await call(t, { action: 'snapshot' });
    await call(t, { action: 'answer', ref: 'e0-a' });
    drv.fields = [FA, FN];
    const nf = await call(t, { action: 'advance', ref: 'e2-nx' });
    assert.equal(nf.result, 'new_fields', JSON.stringify(nf));
    assert.equal(nf.ok, true);
    await call(t, { action: 'answer', ref: 'e1-n' });
    const adv = await call(t, { action: 'advance', ref: 'e2-nx' });
    assert.equal(adv.step, 'review', JSON.stringify(adv));
    const fin = await call(t, { action: 'finish' });
    assert.equal(fin.result, 'finished', JSON.stringify(fin));
    assert.equal((await getLease(client, s.leaseId)).stop_reason, 'finished');
  });

  test('a fourth new-field round stops with unvisited_fields and never clicks', async () => {
    const s = await setup();
    const extra = (/** @type {string} */ fp) => ({ fp, kind: 'text', question: `Extra ${fp}`, options: [] });
    const drv = dynDriver({ fields: [FA] });
    const t = toolFor(drv, s);
    await call(t, { action: 'snapshot' });
    await call(t, { action: 'answer', ref: 'e0-a' });
    for (const fp of ['x1', 'x2', 'x3']) {
      drv.fields = [...drv.fields, extra(fp)];
      assert.equal((await call(t, { action: 'advance', ref: `e${drv.fields.length}-nx` })).result, 'new_fields', fp);
    }
    drv.fields = [...drv.fields, extra('x4')];
    const r = await call(t, { action: 'advance', ref: `e${drv.fields.length}-nx` });
    assert.equal(r.stop_reason, 'unvisited_fields', JSON.stringify(r));
    assert.equal(drv.calls.some((c) => c[0] === 'advance'), false);
  });

  test('a validation error that changes a label with an alert present is not an advance', async () => {
    const s = await setup();
    const drv = dynDriver({ fields: [FA], onAdvance: (d) => { d.fields = [{ ...FA, fp: 'a2', question: 'First name (required)' }]; d.alerts = ['Enter a valid answer']; } });
    const t = toolFor(drv, s);
    await call(t, { action: 'snapshot' });
    await call(t, { action: 'answer', ref: 'e0-a' });
    const r = await call(t, { action: 'advance', ref: 'e1-nx' });
    assert.equal(r.stop_reason, 'advance_no_change', JSON.stringify(r));
  });

  test('a disjoint non-empty fingerprint set with no alert and the same pageKey is an advance', async () => {
    const s = await setup();
    const drv = dynDriver({ fields: [FA], onAdvance: (d) => { d.fields = [FC]; } });
    const t = toolFor(drv, s);
    await call(t, { action: 'snapshot' });
    await call(t, { action: 'answer', ref: 'e0-a' });
    const r = await call(t, { action: 'advance', ref: 'e1-nx' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.fields[0].ref, 'e0-c');
    assert.equal(r.fields[0].visited, false);
  });

  test('a duplicated fingerprint keys by ref: visited does not bleed across the twins and an inexact ref is refused', async () => {
    const s = await setup();
    const drv = dynDriver({ fields: [{ ...FA, fp: 'd' }, { ...FB, fp: 'd' }] });
    const t = toolFor(drv, s);
    await call(t, { action: 'snapshot' });
    assert.equal((await call(t, { action: 'answer', ref: 'e0-d' })).result, 'filled');
    const snap = await call(t, { action: 'snapshot' });
    assert.deepEqual(snap.fields.map((/** @type {any} */ f) => f.visited), [true, false]);
    const bad = await call(t, { action: 'answer', ref: 'e7-d' }); // two fp matches: no resolution
    assert.equal(bad.code, 'VALIDATION');
  });

  test('a lease resume restores pageNo and landedPageKey', async () => {
    const s = await setup();
    const drv = dynDriver({ fields: [FA], onAdvance: (d) => { d.pageKey = 'p2'; d.fields = [FC]; } });
    const t1 = toolFor(drv, s);
    await call(t1, { action: 'snapshot' });
    await call(t1, { action: 'answer', ref: 'e0-a' });
    assert.equal((await call(t1, { action: 'advance', ref: 'e1-nx' })).ok, true);
    let st = (await getLease(client, s.leaseId)).state;
    assert.equal(st.pageNo, 1);
    assert.equal(st.landedPageKey, 'p2');
    const t2 = toolFor(drv, s); // a new process: empty session cache, state read from the lease
    assert.equal((await call(t2, { action: 'answer', ref: 'e0-c' })).result, 'filled');
    st = (await getLease(client, s.leaseId)).state;
    assert.equal(st.pageNo, 1);
    assert.equal(st.landedPageKey, 'p2');
  });

  test('finish after a resume compares the restored landedPageKey with the Review pageKey', async () => {
    const s = await setup();
    const drv = dynDriver({ fields: [FA], onAdvance: (d) => { d.pageKey = 'rv'; d.kind = 'review'; d.fields = []; d.dialogText = 'Review your application Damian'; } });
    const t1 = toolFor(drv, s);
    await call(t1, { action: 'snapshot' });
    await call(t1, { action: 'answer', ref: 'e0-a' });
    await call(t1, { action: 'advance', ref: 'e1-nx' });
    const fin = await call(toolFor(drv, s), { action: 'finish' });
    assert.equal(fin.result, 'finished', JSON.stringify(fin));
  });

  test('parkContinues is keyed by the fingerprint: a shifted ref does not reset the continue allowance', async () => {
    const s = await setup();
    const drv = dynDriver({ fields: [FA] });
    const t = toolFor(drv, s);
    await call(t, { action: 'snapshot' });
    assert.equal((await call(t, { action: 'park', ref: 'e0-a' })).result, 'continue');
    drv.fields = [FN, FA]; // the first name moves to index 1
    const r = await call(t, { action: 'park', ref: 'e1-a' });
    assert.equal(r.stop_reason, 'parked', JSON.stringify(r));
  });

  test('a ledger entry with zero matching fields stops with ledger_mismatch', async () => {
    const s = await setup();
    const drv = dynDriver({ fields: [FA, FB] });
    const t = toolFor(drv, s);
    await call(t, { action: 'snapshot' });
    await call(t, { action: 'answer', ref: 'e0-a' });
    await call(t, { action: 'answer', ref: 'e1-b' });
    drv.fields = [FB]; // the first-name field vanished; its ledger entry has no match
    const r = await call(t, { action: 'advance', ref: 'e1-nx' });
    assert.equal(r.stop_reason, 'ledger_mismatch', JSON.stringify(r));
    assert.equal(drv.calls.some((c) => c[0] === 'advance'), false);
  });
});
