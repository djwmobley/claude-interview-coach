// @ts-check
/**
 * assisted_apply (Workday profile) with scripted fake drivers, real test database for the lease: a stale_ref
 * on a field operation re-locates the field once by exact normalized label plus kind and retries once;
 * a second stale_ref, zero matches, or several matches park as before. A one-time answer stored on the
 * application (ic_job_applications.answers) reaches the fill for that exact label only. No browser is started.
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
import { issueLease, clearBreakerForTests } from '../src/core/easy-apply-state.js';
import { parseAnswerBank, oneTimeKey } from '../src/apply/answers.js';
import { makeAssistedApplyTool, chicagoDay } from '../src/tools/assisted_apply.js';

const CO = `ZZ-TEST-WDSTALE-${process.pid}`;
/** @type {pg.Client} */
let client;
/** @type {number[]} */
const listingIds = [];
const BANK = parseAnswerBank(['## phone', 'type: text', 'value: 7135550100', ''].join('\n'));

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

/** @param {Record<string, any>} [answers] */
async function setup(answers) {
  if (listingIds.length) await client.query(`UPDATE ic_job_applications SET state = 'withdrawn' WHERE listing_id = ANY($1::int[]) AND state = 'submitting'`, [listingIds]);
  const n = Math.floor(Math.random() * 1e9);
  const url = `https://acme.wd5.myworkdayjobs.com/careers/job/${n}`;
  const r = await client.query(
    `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen, url)
     VALUES ('WD Stale Test', $1, 'workday', $2, 'listing', $3, 'wd stale test', 'legacy-unknown', $4, now(), $5) RETURNING id`,
    [CO, `zz-wdstale-${process.pid}:${n}`, `wd stale co ${n}`, `zz-wdstale-hash-${n}`, url],
  );
  const listingId = Number(r.rows[0].id);
  listingIds.push(listingId);
  const app = await createApplication(client, { listingId, atsType: 'workday', applyUrl: url, floors: { texas_or_remote: 1, relocation: 1 } });
  await client.query(`UPDATE ic_job_applications SET state = 'submitting', account_email = 'owner@example.com', answers = $2::jsonb WHERE id = $1`, [app.id, JSON.stringify(answers ?? {})]);
  const lease = await issueLease(client, { applicationId: app.id, trigger: 'dashboard', targetId: 'TAB-WD', ttlMs: 600000, ats: 'workday' });
  return { appId: app.id, ...lease };
}

const field = (/** @type {any} */ o) => ({ kind: 'text', required: true, options: [], value: '', filled: false, ...o });
const step = (/** @type {any[]} */ fields) => ({ step: { kind: 'form' }, progressValues: [50], header: 'My Information', buttons: [], fields, alerts: [], resumeCards: [], uploadedFiles: [], dialogText: '', stepKey: 'k0', pageKey: 'k0' });

/**
 * Fake driver. `liveFields` is what a (re-)snapshot returns; the first snapshot returns `firstFields`.
 * typeText fails with stale_ref for every ref in `staleRefs`.
 * @param {any[]} firstFields @param {any[]} liveFields @param {string[]} staleRefs
 */
function fakeDriver(firstFields, liveFields, staleRefs) {
  const d = {
    snaps: 0, calls: /** @type {any[]} */ ([]), values: /** @type {Record<string, string>} */ ({}),
    async snapshot() {
      const src = d.snaps++ === 0 ? firstFields : liveFields;
      const s = JSON.parse(JSON.stringify(step(src)));
      for (const f of s.fields) if (d.values[f.ref] !== undefined) { f.value = d.values[f.ref]; f.filled = true; }
      return s;
    },
    async readField(/** @type {string} */ ref) { return { ok: true, value: d.values[ref] ?? '' }; },
    async typeText(/** @type {string} */ ref, /** @type {string} */ v) {
      d.calls.push(['typeText', ref, v]);
      if (staleRefs.includes(ref)) return { ok: false, reason: 'stale_ref' };
      d.values[ref] = v;
      return { ok: true };
    },
    async screenshot() { return Buffer.from('png'); },
    async currentTargetId() { return 'TAB-WD'; },
  };
  return d;
}

/** Settle waits are recorded, never slept. */
const sleeps = /** @type {number[]} */ ([]);
/** @param {any} drv @param {{ token: string }} s @param {any[]} logs @param {string} [logDir] when given, the real tee logger writes there */
function toolFor(drv, s, logs, logDir) {
  sleeps.length = 0;
  return makeAssistedApplyTool({
    leaseToken: () => s.token, openDriver: async () => ({ driver: drv, close: async () => {} }), bank: BANK,
    outputRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'wdstale-out-')),
    sleep: async (ms) => { sleeps.push(ms); },
    ...(logDir ? { logDir } : { log: { info: (/** @type {any} */ x) => logs.push(x) } }),
  });
}
const deps = /** @type {any} */ ({ withClient });

describe('assisted_apply stale_ref re-locate and retry', () => {
  test('a stale_ref is re-located once by label and kind and the retry fills the field', async () => {
    const s = await setup();
    const drv = fakeDriver([field({ ref: 'e1-old', question: 'Phone Number*' })], [field({ ref: 'e1-new', question: 'Phone Number*' })], ['e1-old']);
    const logs = /** @type {any[]} */ ([]);
    const r = await toolFor(drv, s, logs).handler({ action: 'answer', ref: 'e1-old' }, deps);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.result, 'filled');
    assert.deepEqual(drv.calls.map((c) => c[1]), ['e1-old', 'e1-new']);
    assert.equal(drv.values['e1-new'], '7135550100');
    const ev = logs.find((l) => l.evt === 'assisted_stale_retry');
    assert.equal(ev.outcome, 'ok');
    assert.equal(ev.attempt, 1);
    assert.equal(ev.hits, 1);
    assert.equal(ev.new_ref, 'e1-new');
  });

  test('the DOM settles before the re-snapshot: two reads 300 ms apart with the same field count and the label', async () => {
    const s = await setup();
    const drv = fakeDriver([field({ ref: 'e1-old', question: 'Phone Number*' })], [field({ ref: 'e1-new', question: 'Phone Number*' })], ['e1-old']);
    const logs = /** @type {any[]} */ ([]);
    const r = await toolFor(drv, s, logs).handler({ action: 'answer', ref: 'e1-old' }, deps);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(sleeps, [300]);
    const ev = logs.find((l) => l.evt === 'assisted_stale_retry');
    assert.equal(ev.settled, true);
  });

  test('a still-changing DOM is waited on, capped at 3 s, and the retry then proceeds', async () => {
    const s = await setup();
    let n = 0;
    const drv = fakeDriver([field({ ref: 'e1-old', question: 'Phone Number*' })], [], ['e1-old']);
    // Every re-snapshot adds one more field, so two reads never agree.
    drv.snapshot = async () => {
      const k = n++;
      const fields = k === 0 ? [field({ ref: 'e1-old', question: 'Phone Number*' })] : [field({ ref: 'e1-new', question: 'Phone Number*' }), ...Array.from({ length: k }, (_, i) => field({ ref: `e9${i}-x`, question: `Extra ${i}` }))];
      return JSON.parse(JSON.stringify(step(fields)));
    };
    const logs = /** @type {any[]} */ ([]);
    const r = await toolFor(drv, s, logs).handler({ action: 'answer', ref: 'e1-old' }, deps);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(sleeps.reduce((a, b) => a + b, 0), 3000);
    assert.equal(logs.find((l) => l.evt === 'assisted_stale_retry').settled, false);
  });

  test('a second retry succeeds when the first retried ref is stale too', async () => {
    const s = await setup();
    const drv = fakeDriver([field({ ref: 'e1-old', question: 'Phone Number*' })], [field({ ref: 'e1-mid', question: 'Phone Number*' })], ['e1-old', 'e1-mid']);
    let reads = 0;
    const baseSnap = drv.snapshot;
    // After the first retry the page re-renders again and the field gets its final ref.
    drv.snapshot = async () => {
      const s2 = await baseSnap();
      if (drv.calls.length >= 2) for (const x of s2.fields) x.ref = 'e1-final';
      reads++;
      return s2;
    };
    const logs = /** @type {any[]} */ ([]);
    const r = await toolFor(drv, s, logs).handler({ action: 'answer', ref: 'e1-old' }, deps);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(drv.calls.map((c) => c[1]), ['e1-old', 'e1-mid', 'e1-final']);
    const evs = logs.filter((l) => l.evt === 'assisted_stale_retry');
    assert.deepEqual(evs.map((e) => [e.attempt, e.outcome]), [[1, 'failed_again'], [2, 'ok']]);
    assert.ok(reads > 0);
  });

  test('a stale_ref after the second retry parks (fill_refused), with exactly two retries', async () => {
    const s = await setup();
    const drv = fakeDriver([field({ ref: 'e1-old', question: 'Phone Number*' })], [field({ ref: 'e1-new', question: 'Phone Number*' })], ['e1-old', 'e1-new']);
    const logs = /** @type {any[]} */ ([]);
    const r = await toolFor(drv, s, logs).handler({ action: 'answer', ref: 'e1-old' }, deps);
    assert.equal(r.stopped, true);
    assert.equal(r.stop_reason, 'fill_refused');
    assert.equal(drv.calls.length, 3);
    assert.deepEqual(logs.filter((l) => l.evt === 'assisted_stale_retry').map((e) => e.outcome), ['failed_again', 'failed_again']);
  });

  test('the first typeText after a select settles the DOM before typing, with no stale_ref needed', async () => {
    const Q0 = 'Have you previously worked for SailPoint?*';
    const s = await setup({ [oneTimeKey(Q0)]: { value: 'No', source: 'human', answered_at: '2026-12-02T00:00:00Z' } });
    const drv = fakeDriver([field({ ref: 'e1-c', question: Q0, kind: 'select', options: ['No', 'Yes'] }), field({ ref: 'e2-p', question: 'Phone Number*' })], [field({ ref: 'e2-p', question: 'Phone Number*' })], []);
    drv.chooseOption = async (/** @type {string} */ ref, /** @type {string} */ v) => { drv.values[ref] = v; return { ok: true }; };
    const logs = /** @type {any[]} */ ([]);
    const t = toolFor(drv, s, logs);
    const pick = await t.handler({ action: 'answer', ref: 'e1-c' }, deps);
    assert.equal(pick.ok, true, JSON.stringify(pick));
    assert.equal(sleeps.length, 0, 'a select itself does not settle');
    sleeps.length = 0;
    const r = await t.handler({ action: 'answer', ref: 'e2-p' }, deps);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(sleeps.length >= 1, 'settle slept before typing');
    assert.ok(logs.some((l) => l.evt === 'assisted_settle'));
  });

  test('the log file is written under logs/assisted-YYYY-MM-DD.log (Chicago day) and never holds a field value', async () => {
    const s = await setup();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdstale-log-'));
    const drv = fakeDriver([field({ ref: 'e1-old', question: 'Phone Number*' })], [field({ ref: 'e1-new', question: 'Phone Number*' })], ['e1-old']);
    const r = await toolFor(drv, s, [], dir).handler({ action: 'answer', ref: 'e1-old' }, deps);
    assert.equal(r.ok, true, JSON.stringify(r));
    const names = fs.readdirSync(dir);
    assert.equal(names.length, 1);
    assert.match(names[0], /^assisted-\d{4}-\d{2}-\d{2}\.log$/);
    assert.equal(names[0], `assisted-${chicagoDay(new Date())}.log`);
    const text = fs.readFileSync(path.join(dir, names[0]), 'utf8');
    assert.match(text, /assisted_stale_retry/);
    assert.doesNotMatch(text, /7135550100|owner@example\.com/);
  });

  test('zero matches and several matches park without a retry', async () => {
    for (const [live, outcome] of /** @type {const} */ ([
      [[field({ ref: 'e5-x', question: 'Fax Number' })], 'no_match'],
      [[field({ ref: 'e1-a', question: 'Phone Number*' }), field({ ref: 'e2-b', question: 'Phone Number' })], 'ambiguous'],
    ])) {
      const s = await setup();
      const drv = fakeDriver([field({ ref: 'e1-old', question: 'Phone Number*' })], live, ['e1-old']);
      const logs = /** @type {any[]} */ ([]);
      const r = await toolFor(drv, s, logs).handler({ action: 'answer', ref: 'e1-old' }, deps);
      assert.equal(r.stop_reason, 'fill_refused');
      assert.equal(drv.calls.length, 1);
      assert.equal(logs.find((l) => l.evt === 'assisted_stale_retry').outcome, outcome);
    }
  });

  test('a same-label field of a different kind is not a match', async () => {
    const s = await setup();
    const drv = fakeDriver([field({ ref: 'e1-old', question: 'Phone Number*' })], [field({ ref: 'e1-new', question: 'Phone Number*', kind: 'textarea' })], ['e1-old']);
    const r = await toolFor(drv, s, []).handler({ action: 'answer', ref: 'e1-old' }, deps);
    assert.equal(r.stop_reason, 'fill_refused');
    assert.equal(drv.calls.length, 1);
  });
});

describe('assisted_apply one-time answers stored on the application', () => {
  const Q = 'Have you previously worked for SailPoint?*';
  const entry = { [oneTimeKey(Q)]: { value: 'No', source: 'human', answered_at: '2026-12-02T00:00:00Z' } };

  test('a one-time answer fills a field the bank cannot answer', async () => {
    const s = await setup(entry);
    const drv = fakeDriver([field({ ref: 'e3-q', question: Q })], [], []);
    const r = await toolFor(drv, s, []).handler({ action: 'answer', ref: 'e3-q' }, deps);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(drv.values['e3-q'], 'No');
  });

  test('without the stored answer the same field parks no_exact_match; a different label is not affected', async () => {
    const s = await setup();
    const drv = fakeDriver([field({ ref: 'e3-q', question: Q })], [], []);
    const r = await toolFor(drv, s, []).handler({ action: 'answer', ref: 'e3-q' }, deps);
    assert.equal(r.stop_reason, 'parked');
    const s2 = await setup(entry);
    const drv2 = fakeDriver([field({ ref: 'e4-q', question: 'Have you previously worked for Acme?*' })], [], []);
    const r2 = await toolFor(drv2, s2, []).handler({ action: 'answer', ref: 'e4-q' }, deps);
    assert.equal(r2.stop_reason, 'parked');
  });
});
