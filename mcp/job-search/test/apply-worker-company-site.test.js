// @ts-check
/**
 * src/apply/worker.js, company_site through the REAL worker code path (assisted prelude): a company_site
 * application needs no URL registry entry, so a public careers host that is not in the registry reaches
 * navigation, while a private-address host never does. Browser, session and runner are stubbed; the
 * application row is real (isolated test DB). Regression for production applications 59 to 61, which failed
 * with "url refused: host_not_registered" because the prelude's guardUrl call used the plain registry.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgConnectionConfig, loadConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { createApplication, transition, getApplication } from '../src/core/applications.js';
import { clearBreakerForTests } from '../src/core/easy-apply-state.js';
import { runApplyWorker } from '../src/apply/worker.js';
import { ADAPTERS } from '../src/apply/adapters/index.js';

const CO = `ZZ-TEST-CSWORKER-${process.pid}`;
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
     VALUES ('CS Worker Test', $1, 'zz-csworker', $2, 'listing', $3, 'cs worker test', 'legacy-unknown', $4, now(), $5) RETURNING id`,
    [CO, `zz-csworker-${process.pid}:${n}`, `cs worker co ${n}`, `zz-csworker-hash-${n}`, url],
  );
  const listingId = Number(r.rows[0].id);
  listingIds.push(listingId);
  const app = await createApplication(c, { listingId, atsType: 'company_site', applyUrl: url, actor: 'mcp' });
  await c.query(`UPDATE ic_job_applications SET state = 'approved' WHERE id = $1`, [app.id]);
  return app.id;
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

before(async () => {
  c = await freshClient();
  await ensureAuxSchema(c);
  await cleanup();
});
after(async () => {
  await cleanup();
  await c.end();
});
beforeEach(cleanup);

async function alwaysEligible(/** @type {any} */ client, /** @type {any} */ app) {
  await transition(client, app.id, 'submitting', { actor: 'apply', note: 'worker started' });
  return { branch: 'eligible', reason: 'test bypass', evidence: {} };
}

const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];
const PRIVATE = async () => [{ address: '10.0.0.5', family: 4 }];

/** @param {{ lookup?: any }} [o] */
function harness(o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csworker-'));
  const marker = path.join(dir, 'apply-targets.json');
  const h = { gotos: /** @type {string[]} */ ([]), prepared: 0, anyHost: /** @type {any[]} */ ([]) };
  const page = { async goto(/** @type {string} */ u) { h.gotos.push(u); }, async screenshot() { return Buffer.from('png'); } };
  const session = {
    async reconcileTargets() { return { attempted: 0, closed: 0 }; },
    async reconcile() { return 0; },
    async attachPage(/** @type {any} */ opts) { h.anyHost.push(opts.anyHost); return page; },
    async writeTargetMarker(/** @type {string} */ f) { fs.writeFileSync(f, JSON.stringify({ target_ids: [] })); },
    openPages() { return 1; },
    async targetIdOf() { return 'CS-TAB'; },
    async detachLeaveOpen() { return { ok: true, failed: 0 }; },
    async closeAll() {},
    policyFor() { return undefined; },
  };
  const adapter = {
    ...ADAPTERS.company_site,
    // Stops right after navigation: the prepare stub parks, so the model runner is never reached.
    async prepare() {
      h.prepared++;
      return { outcome: 'needs_human', pendingQuestion: { kind: 'unrecognized_page', label: 'stub park after navigation', page_url: null } };
    },
  };
  const runner = { async run() { throw new Error('runner must not be reached'); } };
  return {
    h,
    deps: () => ({
      config: loadConfig(), lookup: o.lookup ?? PUBLIC, connectDedicated: freshClient,
      connectSession: async () => session, adapters: { ...ADAPTERS, company_site: adapter },
      log: () => {}, progress: () => {}, preSubmitExclusionRecheck: alwaysEligible, outputRoot: dir, targetMarkerFile: marker,
      credentials: { read: async () => null, write: async () => {}, generatePassword: () => 'x' },
      gmailVerify: async () => ({ ok: true, code: null, link: null }), sleep: async () => {},
      workday: { runner, now: () => new Date() },
    }),
  };
}

describe('company_site through the worker prelude', () => {
  test('a public careers host that is not in the registry is admitted and navigated', async () => {
    const url = 'https://careers.unregistered-employer.example.com/jobs/12345/apply';
    const id = await seedApproved(url);
    const { h, deps } = harness();
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, [url], 'navigation reached with the guarded URL');
    assert.equal(h.prepared, 1);
    assert.deepEqual(h.anyHost, [true], 'the prelude tab admits any host for company_site');
    const app = await getApplication(c, id);
    assert.equal(app.pending_question.label, 'stub park after navigation', JSON.stringify(app));
  });

  test('a company_site host that resolves to a private address is refused before navigation', async () => {
    const id = await seedApproved('https://careers.sneaky-employer.example.com/jobs/1/apply');
    const { h, deps } = harness({ lookup: PRIVATE });
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, []);
    assert.equal(h.prepared, 0);
    const app = await getApplication(c, id);
    assert.notEqual(app.pending_question?.label, 'stub park after navigation');
  });

  test('a company_site literal private IP host is parked before navigation', async () => {
    const id = await seedApproved('https://10.0.0.5/jobs/1/apply');
    const { h, deps } = harness();
    await runApplyWorker(id, deps());
    assert.deepEqual(h.gotos, []);
    assert.equal(h.prepared, 0);
    const app = await getApplication(c, id);
    assert.equal(app.state, 'needs_human');
  });
});
