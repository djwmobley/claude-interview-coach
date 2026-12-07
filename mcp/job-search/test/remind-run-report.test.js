// @ts-check
/**
 * Digest run report: every app from every auto-apply run JSON written since the last digest is listed, one
 * row per app with exactly one outcome. The run JSONs are written by bin/auto-apply.js's createFinish (the
 * same code path production uses), so the fixtures cannot drift from the real shape. Fixtures are synthetic.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { createApplication } from '../src/core/applications.js';
import { runRemind } from '../src/core/remind.js';
import { classifyRunEntry } from '../src/core/report.js';
import { recordRunReasons } from '../src/core/run-reasons.js';
import { createFinish } from '../bin/auto-apply.js';

const CO = `ZZ-TEST-RUNREPORT-${process.pid}`;
/** @type {pg.Client} */
let client;
let tmp = '';
/** @type {number[]} */
const listingIds = [];
let minute = 0;

before(async () => {
  client = new pg.Client(pgConnectionConfig());
  await client.connect();
  await ensureAuxSchema(client);
});
after(async () => {
  if (listingIds.length) {
    await client.query('DELETE FROM ic_job_application_events WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
    await client.query('DELETE FROM ic_job_applications WHERE listing_id = ANY($1::int[])', [listingIds]);
    await client.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [listingIds]);
  }
  await client.end();
});

/** A fresh log dir per test so one test's run files never leak into another's digest. */
function freshDir() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remind-runreport-'));
  return tmp;
}

async function listingAndApp(title) {
  const n = Math.floor(Math.random() * 1e9);
  const r = await client.query(
    `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen)
     VALUES ($1, $2, $3, $4, 'listing', $5, $6, 'legacy-unknown', $7, now()) RETURNING id`,
    [title, CO, `zz-test-runreport-${process.pid}`, `zz-test-runreport-${process.pid}:${n}`, `zz runreport co ${n}`, `zz runreport title ${n}`, `zz-runreport-hash-${n}`],
  );
  const listingId = Number(r.rows[0].id);
  listingIds.push(listingId);
  const app = await createApplication(client, { listingId, actor: 'mcp' });
  return { listingId, applicationId: app.id };
}

/**
 * Write one run JSON through the real createFinish. Distinct minutes keep the dated names apart.
 * @param {string} dir
 * @param {any} summary
 */
async function writeRun(dir, summary, record = true) {
  const origLog = console.log;
  console.log = () => {};
  try {
    const finish = createFinish({
      summary, summaryFile: path.join(dir, 'auto-apply-latest.json'), logDir: dir,
      now: new Date(Date.UTC(2026, 11, 7, 15, minute++, 0)), timezone: 'UTC', jsonArg: undefined, log: () => {},
      closePoolFn: async () => {}, exitFn: () => {},
      ...(record ? { recordReasonsFn: (s) => recordRunReasons(client, s) } : {}),
    });
    await finish(0);
  } finally {
    console.log = origLog;
  }
}

const fakeGoogle = (/** @type {any} */ fetchImpl) => async () => ({
  deps: { fetch: fetchImpl, accessToken: 'fake-token' },
  info: { has_refresh_token: true, gmail_send_ok: true, calendar_ok: true, expiry: null, scope_count: 2 },
  expiry: '2026-12-08T00:00:00.000Z',
});

/** @param {string} dir @param {boolean} [dryRun] */
async function digest(dir, dryRun = false) {
  const f = async () => ({ ok: true, status: 200, json: async () => ({ id: 'msg-1' }) });
  return runRemind({
    client, tokenFile: 'unused', to: 'x@example.com', now: new Date(), dryRun, skipReportFile: true,
    fetch: /** @type {any} */ (f), googleHttp: /** @type {any} */ (fakeGoogle(f)),
    reportSinceOverride: new Date('2026-01-01T00:00:00Z'),
    autoApplySummaryFile: path.join(dir, 'auto-apply-latest.json'),
  });
}

describe('digest run report', () => {
  test('a failed (navigation timeout) and a parked (upload_failed) app are both listed with their reasons', async () => {
    const dir = freshDir();
    const a = await listingAndApp('Report Failed Role');
    const b = await listingAndApp('Report Parked Role');
    await client.query(`UPDATE ic_job_applications SET state = 'failed', error = $2 WHERE id = $1`, [a.applicationId, 'page.goto: Timeout 30000ms exceeded.']);
    await client.query(`UPDATE ic_job_applications SET state = 'needs_human', pending_question = $2::jsonb WHERE id = $1`, [b.applicationId, JSON.stringify({ kind: 'upload_failed', reason: 'The file input timed out registering the upload', label: 'The resume upload failed.' })]);
    await writeRun(dir, {
      phase: 'running', ok: true, outcome: 'ok', select: { results: [] },
      applied: [
        { outcome: 'apply_failed', listingId: a.listingId, applicationId: a.applicationId, workerStatus: 'failed', review_verdict: null, review_reason: null },
        { outcome: 'apply_failed', listingId: b.listingId, applicationId: b.applicationId, workerStatus: 'needs_human', review_verdict: null, review_reason: null },
      ],
    });
    const r = await digest(dir, true);
    assert.ok(r.body);
    assert.match(r.body, new RegExp(`app ${a.applicationId} \\|.*Report Failed Role.*\\| failed \\(page\\.goto: Timeout 30000ms exceeded\\.\\)`));
    assert.match(r.body, new RegExp(`app ${b.applicationId} \\|.*Report Parked Role.*\\| parked \\(upload_failed: The file input timed out registering the upload\\)`));
  });

  test('a zero-app run is listed, and a non-dry digest is sent for it', async () => {
    const dir = freshDir();
    await writeRun(dir, { phase: 'running', ok: true, outcome: 'ok', select: { results: [] }, applied: [] });
    const r = await digest(dir, false);
    assert.equal(r.sent, true);
    assert.notEqual(r.reason, 'nothing_to_report');
    assert.match(String(r.body), /run 2026-12-07-15\d\d: 0 apps/);
  });

  test('a locked run is listed', async () => {
    const dir = freshDir();
    await writeRun(dir, { phase: 'running', ok: false, outcome: 'locked' });
    const r = await digest(dir, true);
    assert.match(String(r.body), /run 2026-12-07-15\d\d: LOCKED/);
  });

  test('an errored run is listed with its message', async () => {
    const dir = freshDir();
    await writeRun(dir, { phase: 'running', ok: false, outcome: 'error', error: { message: 'select blew up', code: 'INTERNAL' } });
    const r = await digest(dir, true);
    assert.match(String(r.body), /ERROR, select blew up/);
  });

  test('an unknown outcome appears as other with its raw value', async () => {
    const dir = freshDir();
    const a = await listingAndApp('Report Other Role');
    await writeRun(dir, {
      phase: 'running', ok: true, outcome: 'ok', select: { results: [] },
      applied: [{ outcome: 'quantum_state', listingId: a.listingId, applicationId: a.applicationId }],
    });
    const r = await digest(dir, true);
    assert.match(String(r.body), new RegExp(`app ${a.applicationId} \\|.*\\| other \\(quantum_state\\)`));
  });

  test('an easy_apply result and an approved_driver result are listed', async () => {
    const dir = freshDir();
    const a = await listingAndApp('Report Easy Role');
    const b = await listingAndApp('Report Driver Role');
    await writeRun(dir, {
      phase: 'running', ok: true, outcome: 'ok', select: { results: [] }, applied: [],
      easy_apply: { results: [{ listingId: a.listingId, applicationId: a.applicationId, outcome: 'submitted' }], stopReason: null },
      approved_driver: { counts: {}, results: [{ applicationId: b.applicationId, branch: 'park', outcome: 'parked', reason: 'apply_exclusion' }], dry_run: false },
    });
    const r = await digest(dir, true);
    assert.match(String(r.body), new RegExp(`app ${a.applicationId} \\|.*Report Easy Role.*\\| submitted$`, 'm'));
    assert.match(String(r.body), new RegExp(`app ${b.applicationId} \\|.*Report Driver Role.*\\| parked \\(apply_exclusion\\)`));
  });

  test('two runs since the last digest are both listed; the same app twice in one run is one row', async () => {
    const dir = freshDir();
    const a = await listingAndApp('Report Twice Role');
    const e = { outcome: 'applied', listingId: a.listingId, applicationId: a.applicationId };
    await writeRun(dir, { phase: 'running', ok: true, outcome: 'ok', select: { results: [] }, applied: [e], approved_driver: { counts: {}, results: [{ applicationId: a.applicationId, branch: 'drive', outcome: 'drove_ok', reason: null }] } });
    await writeRun(dir, { phase: 'running', ok: true, outcome: 'ok', select: { results: [] }, applied: [] });
    const r = await digest(dir, true);
    const body = String(r.body);
    assert.equal((body.match(new RegExp(`app ${a.applicationId} \\|`, 'g')) ?? []).length, 1);
    assert.match(body, /: 0 apps/);
  });

  test('an app parked in the run but submitted later still shows as parked, with its run-time reason', async () => {
    const dir = freshDir();
    const a = await listingAndApp('Report Later Role');
    await client.query(`UPDATE ic_job_applications SET state = 'needs_human', pending_question = $2::jsonb WHERE id = $1`, [a.applicationId, JSON.stringify({ kind: 'upload_failed', reason: 'The file input timed out registering the upload' })]);
    await writeRun(dir, {
      phase: 'running', ok: true, outcome: 'ok', select: { results: [] },
      applied: [{ outcome: 'apply_failed', listingId: a.listingId, applicationId: a.applicationId, workerStatus: 'needs_human' }],
    });
    // After the run: a human applies by hand. The database no longer says parked.
    await client.query(`UPDATE ic_job_applications SET state = 'submitted', pending_question = NULL WHERE id = $1`, [a.applicationId]);
    const r = await digest(dir, true);
    assert.match(String(r.body), new RegExp(`app ${a.applicationId} \\|.*Report Later Role.*\\| parked \\(upload_failed: The file input timed out registering the upload\\)`));
    assert.doesNotMatch(String(r.body), new RegExp(`app ${a.applicationId} \\|[^\\n]*\\(current\\)`));
  });

  test('a run JSON with no recorded reason falls back to the current database reason, labeled (current)', async () => {
    const dir = freshDir();
    const a = await listingAndApp('Report Fallback Role');
    await client.query(`UPDATE ic_job_applications SET state = 'needs_human', pending_question = $2::jsonb WHERE id = $1`, [a.applicationId, JSON.stringify({ kind: 'upload_failed', reason: 'timed out' })]);
    await writeRun(dir, {
      phase: 'running', ok: true, outcome: 'ok', select: { results: [] },
      applied: [{ outcome: 'apply_failed', listingId: a.listingId, applicationId: a.applicationId, workerStatus: 'needs_human' }],
    }, false);
    const r = await digest(dir, true);
    assert.match(String(r.body), new RegExp(`app ${a.applicationId} \\|.*\\| parked \\(upload_failed: timed out \\(current\\)\\)`));
  });

  test('classifyRunEntry gives every entry exactly one outcome', () => {
    assert.equal(classifyRunEntry({ outcome: 'applied' }, 'applied').outcome, 'submitted');
    assert.equal(classifyRunEntry({ outcome: 'refused', reason: 'exclusion_applied_url_variant' }, 'applied').outcome, 'skipped-needs-human');
    assert.equal(classifyRunEntry({ outcome: 'drove_failed', reason: 'worker_threw' }, 'approved_driver').outcome, 'failed');
    assert.deepEqual(classifyRunEntry({ outcome: 'weird' }, 'easy_apply'), { outcome: 'other', detail: 'weird' });
  });
});
