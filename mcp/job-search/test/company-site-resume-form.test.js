// @ts-check
/**
 * PR-M: a company_site run records the form URL it reached and the next run resumes there instead of at the
 * posting. The resume attempt never clicks, never calls the model and never reroutes; any doubt falls back
 * ONCE to today's path from apply_url. Stubs only: no browser, no network, no powershell. The application
 * row is real (isolated test DB, run through bin/run-tests.js).
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgConnectionConfig, loadConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { createApplication, transition, recordApplicationEvent, SUBMIT_REQUEST_SENT_NOTE } from '../src/core/applications.js';
import { clearBreakerForTests } from '../src/core/easy-apply-state.js';
import { runApplyWorker } from '../src/apply/worker.js';
import { ADAPTERS } from '../src/apply/adapters/index.js';
import { companySite } from '../src/apply/adapters/company-site.js';

const CO = `ZZ-TEST-CSRESUME-${process.pid}`;
const APPLY = 'https://careers.unregistered-employer.example.com/jobs/12345';
const FORM = 'https://careers.unregistered-employer.example.com/jobs/12345/apply/form';
const NOTE = 'company_site_form_reached';
/** @type {pg.Client} */
let c;
/** @type {number[]} */
const listingIds = [];

async function freshClient() {
  const x = new pg.Client(pgConnectionConfig());
  await x.connect();
  return x;
}

/** @param {string} url */
async function seedApproved(url) {
  const n = Math.floor(Math.random() * 1e9);
  const r = await c.query(
    `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen, url)
     VALUES ('Chief Widget Officer', $1, 'zz-csresume', $2, 'listing', $3, 'chief widget officer', 'legacy-unknown', $4, now(), $5) RETURNING id`,
    [CO, `zz-csresume-${process.pid}:${n}`, `cs resume co ${n}`, `zz-csresume-hash-${n}`, url],
  );
  const listingId = Number(r.rows[0].id);
  listingIds.push(listingId);
  const app = await createApplication(c, { listingId, atsType: 'company_site', applyUrl: url, actor: 'mcp' });
  await c.query(`UPDATE ic_job_applications SET state = 'approved' WHERE id = $1`, [app.id]);
  return app.id;
}
/** @param {number} id */
async function reapprove(id) {
  await c.query(`UPDATE ic_job_applications SET state = 'approved', pending_question = NULL WHERE id = $1`, [id]);
}
/** @param {number} id */
async function formEvents(id) {
  const r = await c.query(`SELECT meta FROM ic_job_application_events WHERE application_id = $1 AND kind = 'progress' AND note = $2 ORDER BY id`, [id, NOTE]);
  return r.rows.map((x) => x.meta);
}

async function cleanup() {
  await clearBreakerForTests(c);
  if (listingIds.length === 0) return;
  await c.query('DELETE FROM ic_easy_apply_leases WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
  await c.query('DELETE FROM ic_followups WHERE listing_id = ANY($1::int[])', [listingIds]);
  await c.query('DELETE FROM ic_job_application_events WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
  await c.query('DELETE FROM ic_job_applications WHERE listing_id = ANY($1::int[])', [listingIds]);
  await c.query('DELETE FROM ic_job_events WHERE listing_id = ANY($1::int[])', [listingIds]);
  await c.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [listingIds]);
  listingIds.length = 0;
}

before(async () => { c = await freshClient(); await ensureAuxSchema(c); await cleanup(); });
after(async () => { await cleanup(); await c.end(); });
beforeEach(cleanup);

async function alwaysEligible(/** @type {any} */ client, /** @type {any} */ app) {
  await transition(client, app.id, 'submitting', { actor: 'apply', note: 'worker started' });
  return { branch: 'eligible', reason: 'test bypass', evidence: {} };
}
const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];

const OK_TEXT = 'Chief Widget Officer apply now';
/** @param {string} url @param {string} [text] */
const okAt = (url, text = OK_TEXT) => ({ outcome: /** @type {const} */ ('ok'), landedUrl: url, landedText: text });
/** @param {string} reason */
const parkWith = (reason) => ({ outcome: /** @type {const} */ ('needs_human'), pendingQuestion: { kind: 'unrecognized_page', label: `stub park ${reason}`, page_url: null, assisted_reason: reason } });

/**
 * @param {Array<(ctx: any) => any>} prepares one per prepare() call, in order
 */
function harness(prepares) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csresume-'));
  const marker = path.join(dir, 'apply-targets.json');
  const h = { gotos: /** @type {string[]} */ ([]), ctxs: /** @type {any[]} */ ([]), classify: 0, rescopes: /** @type {string[]} */ ([]) };
  const page = { async goto(/** @type {string} */ u) { h.gotos.push(u); }, async screenshot() { return Buffer.from('png'); } };
  const session = {
    async reconcileTargets() { return { attempted: 0, closed: 0 }; },
    async reconcile() { return 0; },
    async attachPage() { return page; },
    async writeTargetMarker(/** @type {string} */ f) { fs.writeFileSync(f, JSON.stringify({ target_ids: [] })); },
    openPages() { return 1; },
    async targetIdOf() { return 'CS-TAB'; },
    async detachLeaveOpen() { return { ok: true, failed: 0 }; },
    async closeAll() {},
    policyFor() { return { set tenantHost(/** @type {string} */ v) { h.rescopes.push(v); } }; },
  };
  const adapter = {
    ...ADAPTERS.company_site,
    async prepare(/** @type {any} */ _cap, /** @type {any} */ ctx) {
      h.ctxs.push(ctx);
      const fn = prepares[h.ctxs.length - 1];
      if (!fn) throw new Error('unexpected extra prepare call');
      return fn(ctx);
    },
  };
  const runner = { async run() { throw new Error('runner reached'); } };
  return {
    h,
    deps: () => ({
      config: loadConfig(), lookup: PUBLIC, connectDedicated: freshClient,
      connectSession: async () => session, adapters: { ...ADAPTERS, company_site: adapter },
      classifyPage: async () => { h.classify++; return { class: 'other', idx: null, reason: 'stub' }; },
      log: () => {}, progress: () => {}, preSubmitExclusionRecheck: alwaysEligible, outputRoot: dir, targetMarkerFile: marker,
      credentials: { read: async () => null, write: async () => {}, generatePassword: () => 'x' },
      gmailVerify: async () => ({ ok: true, code: null, link: null }), sleep: async () => {},
      workday: { runner, now: () => new Date() },
    }),
  };
}

/** @param {number} id @param {string} formUrl @param {string} [applyUrl] */
const seedFormEvent = (id, formUrl, applyUrl = APPLY) => recordApplicationEvent(c, { applicationId: id, kind: 'progress', actor: 'apply', note: NOTE, meta: { form_url: formUrl, apply_url: applyUrl } });

describe('PR-M record', () => {
  test('a landing on a different URL records the form URL (fragment stripped)', async () => {
    const id = await seedApproved(APPLY);
    const { h, deps } = harness([() => okAt(`${FORM}#step-1`)]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [APPLY]);
    assert.deepEqual(await formEvents(id), [{ form_url: FORM, apply_url: APPLY }]);
  });

  test('a landing on the apply URL (fragment aside) records nothing', async () => {
    const id = await seedApproved(APPLY);
    const { deps } = harness([() => okAt(`${APPLY}#top`)]);
    await runApplyWorker(id, deps());
    assert.deepEqual(await formEvents(id), []);
  });

  test('a landed URL over 2000 characters or off the company_site gate records nothing', async () => {
    const id = await seedApproved(APPLY);
    const { deps } = harness([() => okAt(`${FORM}?x=${'a'.repeat(2100)}`)]);
    await runApplyWorker(id, deps());
    assert.deepEqual(await formEvents(id), []);
    const id2 = await seedApproved(`${APPLY}2`);
    const h2 = harness([() => okAt('https://boards.greenhouse.io/acme/jobs/123')]);
    await runApplyWorker(id2, h2.deps());
    assert.deepEqual(await formEvents(id2), []);
  });
});

describe('PR-M resume', () => {
  test('the next run resumes at the form URL: no model, no reroute, no verify, one prepare', async () => {
    const id = await seedApproved(APPLY);
    const first = harness([() => okAt(FORM)]);
    await runApplyWorker(id, first.deps());
    await reapprove(id);
    const { h, deps } = harness([() => okAt(FORM)]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [FORM]);
    assert.equal(h.ctxs.length, 1);
    assert.equal(h.ctxs[0].classifyPage, undefined);
    assert.equal(h.ctxs[0].reroute, null);
    assert.equal(h.ctxs[0].verify, null);
    assert.equal(h.classify, 0);
    assert.equal((await formEvents(id)).length, 1, 'a clean resume adds no duplicate event');
  });

  test('a stale form URL that parks falls back once to the apply URL with the full ctx; the fallback result is reported', async () => {
    const id = await seedApproved(APPLY);
    await seedFormEvent(id, FORM);
    const { h, deps } = harness([() => parkWith('login_wall'), () => parkWith('no_form')]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [FORM, APPLY]);
    assert.equal(h.ctxs.length, 2);
    assert.equal(typeof h.ctxs[1].classifyPage, 'function');
    assert.equal(h.ctxs[1].applyUrl, APPLY);
    const r = await c.query('SELECT pending_question FROM ic_job_applications WHERE id = $1', [id]);
    assert.equal(r.rows[0].pending_question.label, 'stub park no_form');
    assert.equal((await formEvents(id)).length, 1, 'a form_url failure records no new event');
  });

  test('a form_title_mismatch on the resume falls back', async () => {
    const id = await seedApproved(APPLY);
    await seedFormEvent(id, FORM);
    const { h, deps } = harness([() => okAt(FORM, 'Some other job entirely'), () => parkWith('no_form')]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [FORM, APPLY]);
    assert.equal(h.ctxs.length, 2);
    assert.equal((await formEvents(id)).length, 1);
  });

  test('a throw on the resume falls back', async () => {
    const id = await seedApproved(APPLY);
    await seedFormEvent(id, FORM);
    const { h, deps } = harness([() => { throw new Error('net::ERR_ABORTED'); }, () => parkWith('no_form')]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [FORM, APPLY]);
    assert.equal(h.ctxs.length, 2);
  });

  test('a guard park on the form URL falls back; the form URL is never navigated', async () => {
    const id = await seedApproved(APPLY);
    await seedFormEvent(id, 'https://10.0.0.5/jobs/12345/apply/form');
    const { h, deps } = harness([() => parkWith('no_form')]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [APPLY]);
    assert.equal(h.ctxs.length, 1);
    assert.equal(typeof h.ctxs[0].classifyPage, 'function');
  });

  test('a failed fallback after a failed resume does not run a third navigation', async () => {
    const id = await seedApproved(APPLY);
    await seedFormEvent(id, FORM);
    const { h, deps } = harness([() => parkWith('no_form'), () => parkWith('no_form')]);
    await runApplyWorker(id, deps());
    assert.equal(h.gotos.length, 2);
  });

  test('a run from the apply URL never falls back', async () => {
    const id = await seedApproved(APPLY);
    const { h, deps } = harness([() => parkWith('no_form')]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [APPLY]);
    assert.equal(h.ctxs.length, 1);
  });

  test('a submit request sent from any attempt blocks the resume', async () => {
    const id = await seedApproved(APPLY);
    await seedFormEvent(id, FORM);
    await recordApplicationEvent(c, { applicationId: id, kind: 'progress', actor: 'apply', note: SUBMIT_REQUEST_SENT_NOTE });
    const { h, deps } = harness([() => parkWith('no_form')]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [APPLY]);
  });

  test('an event written for an older apply URL is ignored', async () => {
    const id = await seedApproved(APPLY);
    await seedFormEvent(id, FORM, 'https://careers.unregistered-employer.example.com/jobs/OLD');
    const { h, deps } = harness([() => parkWith('no_form')]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [APPLY]);
  });

  test('the newest matching event wins', async () => {
    const id = await seedApproved(APPLY);
    await seedFormEvent(id, `${FORM}-old`);
    await seedFormEvent(id, FORM);
    const { h, deps } = harness([() => okAt(FORM)]);
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [FORM]);
  });
});

describe('PR-M prepare in the no-click mode (real adapter, fake capability)', () => {
  test('without a classifier a page with no form parks and never clicks', async () => {
    const calls = { click: 0, list: 0 };
    const cap = {
      applicationId: 1,
      signal: undefined,
      async pageState() { return { url: FORM, title: 'x', text: 'nothing here', passwordFields: 0, headings: [], buttons: [], fields: [] }; },
      async waitFor(/** @type {string} */ sel, /** @type {any} */ o) { if (o && o.all) return []; return null; },
      async clickSingle() { calls.click++; return { clicked: true }; },
      async listControls() { calls.list++; return { nonce: 'n', controls: [{ idx: 0, role: 'button', name: 'Apply', host: 'x' }] }; },
      async settle() {},
      async screenshot() { return Buffer.from(''); },
    };
    const ctx = { applicationId: 1, applyUrl: APPLY, classifyPage: undefined, reroute: null, verify: null, log() {}, sleep: async () => {}, listing: { title: 'Chief Widget Officer', company: 'x' } };
    const r = await companySite.prepare(/** @type {any} */ (cap), ctx);
    assert.equal(r.outcome, 'needs_human');
    assert.equal(calls.click, 0);
    assert.equal(calls.list, 0);
  });
});
