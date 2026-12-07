// @ts-check
/**
 * Repost dedup (already_applied_same_role): classifyExclusion's applied-set check, shared by selection,
 * checkApplicationBlockers, retry() and the approved driver. Runs against the test DB; every row carries
 * a pid-scoped source so cleanup finds it. Fixtures are synthetic.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { createApplication, checkApplicationBlockers, retry } from '../src/core/applications.js';
import { normalizeCompany, normalizeTitle } from '../src/core/normalize.js';
import { loadApplicationTargetUrls } from '../src/core/auto-apply-select.js';
import { BUILT_IN_BLOCKED, classifyExclusion, repostTitleKey, matchAppliedSet } from '../src/apply/exclusions.js';

const PID = process.pid;
const CONFIG = { blockedCompanies: [...BUILT_IN_BLOCKED], appliedHistory: [] };
/** @type {pg.Client} */
let client;
/** @type {number[]} */
const ids = [];
let seq = 0;

/** @param {{ company: string, title: string, applyUrl?: string|null, status?: string }} o */
async function listing(o) {
  const n = `${PID}-${Date.now()}-${seq++}`;
  const r = await client.query(
    `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen, apply_url, status)
     VALUES ($1, $2, $3, $4, 'listing', $5, $6, 'legacy-unknown', $7, now(), $8, $9) RETURNING id`,
    [o.title, o.company, `zz-test-repost-${PID}`, `zz-test-repost-${n}`, normalizeCompany(o.company).company_norm, normalizeTitle(o.title).title_norm,`zz-repost-hash-${n}`, o.applyUrl ?? null, o.status ?? 'new'],
  );
  const id = Number(r.rows[0].id);
  ids.push(id);
  return id;
}

/** @param {{ id: number, company: string, title: string, applyUrl?: string|null }} l */
function cand(l) {
  return { id: l.id, company: l.company, title: l.title, applyUrl: l.applyUrl ?? null };
}

async function cleanup() {
  if (ids.length === 0) return;
  await client.query('DELETE FROM ic_job_application_events WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [ids]);
  await client.query('DELETE FROM ic_job_applications WHERE listing_id = ANY($1::int[])', [ids]);
  await client.query('DELETE FROM ic_job_events WHERE listing_id = ANY($1::int[])', [ids]);
  await client.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [ids]);
  ids.length = 0;
}

before(async () => {
  client = new pg.Client(pgConnectionConfig());
  await client.connect();
  await ensureAuxSchema(client);
});
after(async () => {
  await cleanup();
  await client.end();
});


describe('already_applied_same_role: URL identity', () => {
  const base = `https://jobs.breezy.hr/p/zz${PID}-role`;
  for (const [name, url] of [
    ['tracking query', `${base}?source=linkedin`],
    ['uppercase host', `https://JOBS.Breezy.HR/p/zz${PID}-role`],
    ['trailing slash', `${base}/`],
  ]) {
    test(`applied listing, no app row, same URL with ${name}: blocked`, async () => {
      const slug = `${PID}-${seq}`;
      const u = (/** @type {string} */ x) => x.replace(`zz${PID}-role`, `zz${slug}-role`);
      await listing({ company: 'ZZ Url Co One', title: 'Role One', applyUrl: u(base), status: 'applied' });
      const c = await listing({ company: 'ZZ Url Co Two', title: 'Totally Other Title', applyUrl: u(url) });
      const v = await classifyExclusion(cand({ id: c, company: 'ZZ Url Co Two', title: 'Totally Other Title', applyUrl: u(url) }), { client, config: CONFIG });
      assert.equal(v.branch, 'already_applied_same_role');
    });
  }

  test('taleo ?job=111 vs ?job=222 on one path: needs_human, not blocked as same role', async () => {
    const p = `https://zz${PID}${seq}.taleo.net/careersection/ex/jobdetail.ftl`;
    await listing({ company: 'ZZ Taleo One', title: 'Taleo Role One', applyUrl: `${p}?job=111`, status: 'applied' });
    const c = await listing({ company: 'ZZ Taleo Two', title: 'Taleo Role Two', applyUrl: `${p}?job=222` });
    const v = await classifyExclusion(cand({ id: c, company: 'ZZ Taleo Two', title: 'Taleo Role Two', applyUrl: `${p}?job=222` }), { client, config: CONFIG });
    assert.equal(v.branch, 'applied_url_variant');
  });

  test('an application row (not withdrawn) puts its apply_url in the applied set', async () => {
    const u = `https://boards.example.com/zz${PID}${seq}/job`;
    const a = await listing({ company: 'ZZ App Co', title: 'App Role' });
    const app = await createApplication(client, { listingId: a, actor: 'mcp' });
    await client.query('UPDATE ic_job_applications SET apply_url = $2 WHERE id = $1', [app.id, u]);
    const c = await listing({ company: 'ZZ Other Co', title: 'Other Title', applyUrl: u });
    const v = await classifyExclusion(cand({ id: c, company: 'ZZ Other Co', title: 'Other Title', applyUrl: u }), { client, config: CONFIG });
    assert.equal(v.branch, 'already_applied_same_role');
    const urls = await loadApplicationTargetUrls(client);
    assert.ok(urls.includes(u));
  });
});

describe('already_applied_same_role: company and title', () => {
  test('"Name" vs "Name Inc" with the same title: blocked', async () => {
    const n = `ZZFairSquare${PID}${seq}`;
    await listing({ company: n, title: 'VP Information Technology', status: 'applied' });
    const c = await listing({ company: `${n} Inc`, title: 'VP Information Technology' });
    const v = await classifyExclusion(cand({ id: c, company: `${n} Inc`, title: 'VP Information Technology' }), { client, config: CONFIG });
    assert.equal(v.branch, 'already_applied_same_role');
  });

  test('zero-width characters and compatibility forms in the title do not defeat the match', async () => {
    const n = `ZZZeroWidth${PID}${seq}`;
    await listing({ company: n, title: 'Chief Technology Officer', status: 'applied' });
    const t = 'Chief​ Technology Officer';
    const c = await listing({ company: n, title: t });
    const v = await classifyExclusion(cand({ id: c, company: n, title: t }), { client, config: CONFIG });
    assert.equal(v.branch, 'already_applied_same_role');
  });

  test('"Square" vs "Fair Square" with the same title: NOT blocked (no token-subset matching)', async () => {
    const n = `ZZsq${PID}${seq}`;
    await listing({ company: `Fair ${n}`, title: 'Head of Platform', status: 'applied' });
    const c = await listing({ company: n, title: 'Head of Platform' });
    const v = await classifyExclusion(cand({ id: c, company: n, title: 'Head of Platform' }), { client, config: CONFIG });
    assert.equal(v.branch, 'eligible');
  });

  test('a repost of a lost listing: blocked', async () => {
    const n = `ZZLost${PID}${seq}`;
    await listing({ company: n, title: 'Director of Engineering', status: 'lost' });
    const c = await listing({ company: n, title: 'Director of Engineering' });
    const v = await classifyExclusion(cand({ id: c, company: n, title: 'Director of Engineering' }), { client, config: CONFIG });
    assert.equal(v.branch, 'already_applied_same_role');
  });

  test('a passed listing is not applied: not blocked', async () => {
    const n = `ZZPassed${PID}${seq}`;
    await listing({ company: n, title: 'Director of Engineering', status: 'passed' });
    const c = await listing({ company: n, title: 'Director of Engineering' });
    const v = await classifyExclusion(cand({ id: c, company: n, title: 'Director of Engineering' }), { client, config: CONFIG });
    assert.equal(v.branch, 'eligible');
  });

  test('a reworded title at a new URL passes (documented blind spot)', async () => {
    const n = `ZZReword${PID}${seq}`;
    await listing({ company: n, title: 'VP of Information Technology', applyUrl: `https://a.example.com/zz${PID}${seq}/1`, status: 'applied' });
    const c = await listing({ company: n, title: 'Vice President, IT Operations', applyUrl: `https://a.example.com/zz${PID}${seq}/2` });
    const v = await classifyExclusion(cand({ id: c, company: n, title: 'Vice President, IT Operations', applyUrl: `https://a.example.com/zz${PID}${seq}/2` }), { client, config: CONFIG });
    assert.equal(v.branch, 'eligible');
  });
});

describe('already_applied_same_role: fail closed and shared callers', () => {
  test('a throwing check blocks as exclusion_check_failed', async () => {
    const failing = /** @type {any} */ ({
      query: async (/** @type {string} */ sql, /** @type {any[]} */ params) => {
        if (/manual_apply_url/.test(sql)) throw new Error('boom');
        return client.query(sql, params);
      },
    });
    const c = await listing({ company: `ZZThrow${PID}${seq}`, title: 'Any Title' });
    const v = await classifyExclusion(cand({ id: c, company: 'ZZThrow', title: 'Any Title' }), { client: failing, config: CONFIG });
    assert.equal(v.branch, 'exclusion_check_failed');
  });

  test('checkApplicationBlockers blocks a repost application and retry() refuses it', async () => {
    const n = `ZZRetry${PID}${seq}`;
    await listing({ company: n, title: 'Chief Data Officer', status: 'applied' });
    const b = await listing({ company: n, title: 'Chief Data Officer' });
    const app = await createApplication(client, { listingId: b, actor: 'mcp' });
    await client.query(`UPDATE ic_job_applications SET state = 'failed' WHERE id = $1`, [app.id]);
    const blockers = await checkApplicationBlockers(client, { id: app.id, listing_id: b }, { config: CONFIG });
    assert.equal(blockers.blocked, true);
    await assert.rejects(() => retry(client, app.id, { actor: 'cli', exclusionConfig: CONFIG }), /retry\(\) blocked/);
    const after = await client.query('SELECT state FROM ic_job_applications WHERE id = $1', [app.id]);
    assert.equal(after.rows[0].state, 'failed');
  });

  test('retry() still works for an unblocked failed application', async () => {
    const b = await listing({ company: `ZZOk${PID}${seq}`, title: 'Unique Title Zeta' });
    const app = await createApplication(client, { listingId: b, actor: 'mcp' });
    await client.query(`UPDATE ic_job_applications SET state = 'failed' WHERE id = $1`, [app.id]);
    const row = await retry(client, app.id, { actor: 'cli', exclusionConfig: CONFIG });
    assert.equal(row.state, 'approved');
  });
});

describe('matchAppliedSet / repostTitleKey (pure)', () => {
  test('title key folds case, NFKC and zero-width', () => {
    assert.equal(repostTitleKey('VP​  Technology'), repostTitleKey('vp technology'));
  });
  test('an applied entry with no URL and a different company never matches', () => {
    assert.equal(matchAppliedSet({ urls: [], company: 'Acme', title: 'CTO' }, [{ urls: [], company: 'Acme Labs', title: 'CTO' }]), null);
  });
});
