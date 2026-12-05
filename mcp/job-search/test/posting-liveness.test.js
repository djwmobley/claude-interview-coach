// @ts-check
/**
 * src/core/posting-liveness.js (closed-posting check before drafting), with every network and fetch seam
 * stubbed: no real network, browser or PowerShell. classifyPosting() is a table of every signal (L1-L7);
 * guardedFetchOpen() is exercised with a stubbed fetch and DNS lookup; createLivenessChecker() runs against
 * the real test DB for the event note, expired_at, the check cap and the budget case.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { JobSearchError } from '../src/core/errors.js';
import { guardedFetchOpen } from '../src/core/urlguard.js';
import { classifyPosting, createLivenessChecker, hasClosedText, pickTarget, MAX_LIVENESS_CHECKS } from '../src/core/posting-liveness.js';

const GH = 'https://boards.greenhouse.io/acme/jobs/12345';
const WD = 'https://acme.wd5.myworkdayjobs.com/en-us/careers/job/houston/cto_r123';
const LONG = 'You will own technology strategy. Responsibilities include delivery and qualifications and experience. '.repeat(30);

/** @param {number|null} status @param {string|null} description */
const detail = (status, description) => async () => ({ description, detailSignals: status === null ? undefined : { httpStatus: status } });
/** @param {any} row @param {any} io */
const run = (row, io) => classifyPosting({ id: 1, source: 'x', url: null, url_normalized: null, apply_url: null, external_id: null, ...row }, { fetchDetail: async () => ({ description: null }), fetchOpen: async () => ({ status: 200, hops: 0 }), ...io });

describe('hasClosedText', () => {
  test('phrases fire on a short page, curly apostrophes and tags are normalized', () => {
    assert.equal(hasClosedText('<p>The page you are looking for doesn’t exist.</p>'), true);
    assert.equal(hasClosedText('We are no longer accepting applications.'), true);
    assert.equal(hasClosedText('This job posting has expired'), true);
    assert.equal(hasClosedText('This job posting is closed'), true);
    assert.equal(hasClosedText('great role'), false);
    assert.equal(hasClosedText(null), false);
  });
  test('a long description that mentions closed late stays open; an early match fires even when long', () => {
    assert.equal(hasClosedText(`${LONG} This job posting is closed.`), false);
    assert.equal(hasClosedText(`No longer accepting applications. ${LONG}`), true);
  });
});

describe('pickTarget', () => {
  test('apply_url wins when canonical greenhouse/workday; else url_normalized ?? url; else company site; linkedin/indeed/http never', () => {
    assert.equal(pickTarget({ apply_url: GH, url_normalized: WD, url: null })?.url, GH);
    assert.equal(pickTarget({ apply_url: 'https://careers.acme.com/j/1', url_normalized: WD, url: null })?.url, WD);
    assert.deepEqual(pickTarget({ apply_url: 'https://careers.acme.com/j/1', url_normalized: null, url: 'https://www.linkedin.com/jobs/view/123456789' }), { kind: 'open', url: 'https://careers.acme.com/j/1' });
    assert.equal(pickTarget({ apply_url: 'https://www.linkedin.com/jobs/view/123456789', url_normalized: null, url: null }), null);
    assert.equal(pickTarget({ apply_url: 'https://jobs.indeed.com/x', url_normalized: null, url: null }), null);
    assert.equal(pickTarget({ apply_url: 'http://careers.acme.com/j/1', url_normalized: null, url: null }), null);
    assert.equal(pickTarget({ apply_url: null, url_normalized: null, url: null }), null);
  });
});

describe('classifyPosting: greenhouse and workday', () => {
  test('404 and 410 close with expired_at', async () => {
    assert.deepEqual(await run({ apply_url: GH }, { fetchDetail: detail(404, null) }), { cls: 'closed', signal: 'http_404', expire: true });
    assert.deepEqual(await run({ apply_url: GH }, { fetchDetail: detail(410, null) }), { cls: 'closed', signal: 'http_410', expire: true });
  });
  test('200 with closed text closes; text on a non-200 is ignored', async () => {
    assert.deepEqual(await run({ apply_url: GH }, { fetchDetail: detail(200, 'This job posting has been closed.') }), { cls: 'closed', signal: 'text', expire: true });
    assert.equal((await run({ apply_url: GH }, { fetchDetail: detail(500, 'This job posting has been closed.') })).cls, 'unknown');
  });
  test('200, ordinary description: open; a long one that mentions "closed" stays open', async () => {
    assert.equal((await run({ apply_url: GH }, { fetchDetail: detail(200, LONG) })).cls, 'open');
    assert.equal((await run({ apply_url: GH }, { fetchDetail: detail(200, `${LONG} This job posting is closed.`) })).cls, 'open');
  });
  test('200 that classifyDetail does not call ok is unknown', async () => {
    const v = await run({ apply_url: GH }, { fetchDetail: detail(200, 'tiny') });
    assert.deepEqual([v.cls, v.signal], ['unknown', 'too_short']);
    assert.equal((await run({ apply_url: GH }, { fetchDetail: detail(200, null) })).signal, 'empty');
  });
  test('other statuses and a missing status are unknown', async () => {
    assert.equal((await run({ apply_url: GH }, { fetchDetail: detail(500, null) })).signal, 'http_500');
    assert.equal((await run({ apply_url: GH }, { fetchDetail: detail(429, null) })).signal, 'http_429');
    assert.equal((await run({ apply_url: GH }, { fetchDetail: detail(null, null) })).signal, 'no_status');
  });
  test('L2: fetchDetail gets a synthetic row from normalizeUrl(target), never the DB row source or external_id', async () => {
    /** @type {any} */
    let seen = null;
    await run({ apply_url: GH, source: 'linkedin', external_id: 'linkedin:999' }, { fetchDetail: async (/** @type {any} */ r) => { seen = r; return { description: null, detailSignals: { httpStatus: 404 } }; } });
    assert.deepEqual(seen, { source: 'greenhouse', url: GH, url_normalized: GH, external_id: 'greenhouse:acme/12345' });
  });
  test('L3: a Workday 404 closes only when the target equals the stored url_normalized', async () => {
    const same = await run({ url_normalized: WD, url: WD }, { fetchDetail: detail(404, null) });
    assert.deepEqual([same.cls, same.expire], ['closed', true]);
    const moved = await run({ apply_url: 'https://acme.wd5.myworkdayjobs.com/en-us/careers/job/houston/cto_r999', url_normalized: WD }, { fetchDetail: detail(404, null) });
    assert.deepEqual([moved.cls, moved.signal], ['unknown', 'http_404_unconfirmed']);
    assert.equal((await run({ apply_url: 'https://acme.wd5.myworkdayjobs.com/en-us/careers/job/houston/cto_r999', url_normalized: WD }, { fetchDetail: detail(410, null) })).cls, 'closed');
  });
  test('L4/L6: any thrown error, including URL_REJECTED, is unknown:<code>; BUDGET_EXHAUSTED is unknown:budget; a non-error throw is unknown', async () => {
    const thrower = (/** @type {any} */ e) => async () => { throw e; };
    assert.deepEqual((await run({ apply_url: GH }, { fetchDetail: thrower(new JobSearchError('URL_REJECTED', 'x')) })).signal, 'url_rejected');
    assert.equal((await run({ apply_url: GH }, { fetchDetail: thrower(new JobSearchError('ADAPTER_ABORTED', 'x')) })).signal, 'adapter_aborted');
    assert.equal((await run({ apply_url: GH }, { fetchDetail: thrower(new JobSearchError('BUDGET_EXHAUSTED', 'x')) })).signal, 'budget');
    assert.equal((await run({ apply_url: GH }, { fetchDetail: thrower('boom') })).cls, 'unknown');
  });
  test('no checkable target is unknown', async () => {
    const v = await run({ apply_url: 'https://www.linkedin.com/jobs/view/123456789', url: 'https://www.linkedin.com/jobs/view/123456789' }, {});
    assert.deepEqual([v.cls, v.signal], ['unknown', 'no_checkable_target']);
  });
});

describe('classifyPosting: company site (L1)', () => {
  const site = { apply_url: 'https://careers.trane.com/job/1', url: 'https://careers.trane.com/listing/1' };
  const open = (/** @type {number} */ status, hops = 0) => ({ fetchOpen: async () => ({ status, hops }) });
  test('410 closes and writes expired_at', async () => {
    assert.deepEqual(await run(site, open(410)), { cls: 'closed', signal: 'http_410', expire: true });
  });
  test('404 with no redirect on the listing own host closes but does NOT write expired_at', async () => {
    assert.deepEqual(await run(site, open(404)), { cls: 'closed', signal: 'http_404', expire: false });
  });
  test('404 after a redirect, or on a host other than the listing url host, is unknown', async () => {
    assert.equal((await run(site, open(404, 1))).cls, 'unknown');
    assert.equal((await run({ ...site, url: 'https://www.indeed.com/viewjob?jk=abcdef0123456789' }, open(404))).cls, 'unknown');
    assert.equal((await run({ ...site, url: null }, open(404))).cls, 'unknown');
  });
  test('200, 500 and a throw are unknown', async () => {
    assert.equal((await run(site, open(200))).signal, 'http_200');
    assert.equal((await run(site, open(500))).signal, 'http_500');
    assert.equal((await run(site, { fetchOpen: async () => { throw new JobSearchError('URL_REJECTED', 'x'); } })).signal, 'url_rejected');
  });
});

describe('guardedFetchOpen (stubbed fetch and DNS)', () => {
  const pub = async () => [{ address: '93.184.216.34', family: 4 }];
  /** @param {Array<{ status: number, location?: string }>} seq */
  const fakeFetch = (seq) => {
    const calls = /** @type {string[]} */ ([]);
    const f = async (/** @type {string} */ url) => {
      calls.push(url);
      const s = seq[Math.min(calls.length - 1, seq.length - 1)];
      return { status: s.status, headers: { get: (/** @type {string} */ k) => (k === 'location' ? (s.location ?? null) : null) }, body: null, text: async () => { throw new Error('body must not be read'); } };
    };
    return { f: /** @type {any} */ (f), calls };
  };
  test('returns status, final url and hops for a host in no registry (no host allow-list)', async () => {
    const { f, calls } = fakeFetch([{ status: 302, location: '/moved' }, { status: 410 }]);
    const r = await guardedFetchOpen('https://careers.somewhere-new.example/job/1', { fetch: f, lookup: pub });
    assert.deepEqual([r.status, r.hops, r.url], [410, 1, 'https://careers.somewhere-new.example/moved']);
    assert.equal(calls.length, 2);
  });
  test('a hop that resolves to a private address is refused and never fetched', async () => {
    const { f, calls } = fakeFetch([{ status: 302, location: 'https://internal.example/x' }]);
    const lookup = async (/** @type {string} */ h) => (h === 'internal.example' ? [{ address: '10.0.0.5', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);
    await assert.rejects(guardedFetchOpen('https://careers.example/j', { fetch: f, lookup }), (/** @type {any} */ e) => e.code === 'URL_REJECTED');
    assert.equal(calls.length, 1);
  });
  test('http, credentials, ip literals, odd ports and denied hosts are refused before any fetch', async () => {
    const { f, calls } = fakeFetch([{ status: 200 }]);
    for (const u of ['http://careers.example/j', 'https://u:p@careers.example/j', 'https://93.184.216.34/j', 'https://careers.example:8443/j', 'https://localhost/j']) {
      await assert.rejects(guardedFetchOpen(u, { fetch: f, lookup: pub }), (/** @type {any} */ e) => e.code === 'URL_REJECTED', u);
    }
    await assert.rejects(guardedFetchOpen('https://careers.example/j', { fetch: f, lookup: pub, denyHost: () => true }), (/** @type {any} */ e) => e.code === 'URL_REJECTED');
    assert.equal(calls.length, 0);
  });
  test('a redirect loop stops at the hop limit', async () => {
    const { f } = fakeFetch([{ status: 302, location: '/again' }]);
    await assert.rejects(guardedFetchOpen('https://careers.example/j', { fetch: f, lookup: pub }), (/** @type {any} */ e) => e.code === 'URL_REJECTED');
  });
});

describe('createLivenessChecker (test DB)', () => {
  const SRC = `zz-test-liveness-${process.pid}`;
  /** @type {pg.Client} */
  let client;
  /** @type {number[]} */
  const ids = [];
  before(async () => {
    client = new pg.Client(pgConnectionConfig());
    await client.connect();
  });
  after(async () => {
    if (ids.length) await client.query('DELETE FROM ic_job_events WHERE listing_id = ANY($1)', [ids]);
    await client.query('DELETE FROM ic_job_listings WHERE source = $1', [SRC]);
    await client.end();
  });
  /** @param {string|null} applyUrl */
  async function seed(applyUrl) {
    const n = Math.floor(Math.random() * 1e9);
    const r = await client.query(
      `INSERT INTO ic_job_listings (source, external_id, url, apply_url, title, company, description) VALUES ($1, $2, 'https://x.example.com/1', $3, 'CTO', 'Acme', 'x') RETURNING id`,
      [SRC, `${SRC}-${n}`, applyUrl],
    );
    ids.push(Number(r.rows[0].id));
    return Number(r.rows[0].id);
  }
  const base = () => ({
    withClient: (/** @type {any} */ fn) => fn(client), config: { adapters: { adapters: { greenhouse: { delayMs: [0, 0] } }, run: { backoff: { maxDelayMs: 1, retries: 1 } } } },
    sleep: async () => {}, now: () => new Date('2026-12-05T12:00:00Z'),
  });
  const notes = async (/** @type {number} */ id) => (await client.query(`SELECT note, actor FROM ic_job_events WHERE listing_id = $1 AND kind = 'note' ORDER BY id`, [id])).rows;
  const expired = async (/** @type {number} */ id) => (await client.query('SELECT expired_at FROM ic_job_listings WHERE id = $1', [id])).rows[0].expired_at;

  test('closed (greenhouse 404): skip, expired_at set, note liveness:closed:http_404:<date>', async () => {
    const id = await seed(GH);
    const c = createLivenessChecker({ ...base(), fetchDetail: detail(404, null) });
    assert.deepEqual(await c.classify(id), { cls: 'closed', signal: 'http_404', skip: true });
    assert.notEqual(await expired(id), null);
    assert.deepEqual((await notes(id)).map((n) => n.note), ['liveness:closed:http_404:2026-12-05']);
  });
  test('company_site 404 close skips and writes the note but not expired_at; 410 writes it', async () => {
    const id = await seed('https://x.example.com/apply');
    const c404 = createLivenessChecker({ ...base(), fetchOpen: async () => ({ status: 404, hops: 0 }) });
    assert.equal((await c404.classify(id)).skip, true);
    assert.equal(await expired(id), null);
    assert.deepEqual((await notes(id)).map((n) => n.note), ['liveness:closed:http_404:2026-12-05']);
    const c410 = createLivenessChecker({ ...base(), fetchOpen: async () => ({ status: 410, hops: 0 }) });
    assert.equal((await c410.classify(id)).skip, true);
    assert.notEqual(await expired(id), null);
  });
  test('unknown never skips and leaves expired_at alone; the note carries the reason', async () => {
    const id = await seed(GH);
    const c = createLivenessChecker({ ...base(), fetchDetail: async () => { throw new JobSearchError('BUDGET_EXHAUSTED', 'x'); } });
    assert.deepEqual(await c.classify(id), { cls: 'unknown', signal: 'budget', skip: false });
    assert.equal(await expired(id), null);
    assert.deepEqual((await notes(id)).map((n) => n.note), ['liveness:unknown:budget:2026-12-05']);
  });
  test('open writes no note and does not skip', async () => {
    const id = await seed(GH);
    const c = createLivenessChecker({ ...base(), fetchDetail: detail(200, LONG) });
    assert.deepEqual(await c.classify(id), { cls: 'open', signal: 'ok', skip: false });
    assert.deepEqual(await notes(id), []);
  });
  test('L5: past the per-batch cap a check is unknown:cap; a missing listing is unknown:no_row; a DB write failure is still unknown', async () => {
    const id = await seed(GH);
    const c = createLivenessChecker({ ...base(), maxChecks: 2, fetchDetail: detail(200, LONG) });
    await c.classify(id);
    await c.classify(id);
    assert.deepEqual(await c.classify(id), { cls: 'unknown', signal: 'cap', skip: false });
    assert.equal(MAX_LIVENESS_CHECKS, 30);
    const c2 = createLivenessChecker({ ...base(), fetchDetail: detail(200, LONG) });
    assert.equal((await c2.classify(2147483000)).signal, 'no_row');
    const c3 = createLivenessChecker({ ...base(), withClient: async () => { throw new Error('db down'); } });
    assert.deepEqual(await c3.classify(id), { cls: 'unknown', signal: 'error', skip: false });
  });
});
