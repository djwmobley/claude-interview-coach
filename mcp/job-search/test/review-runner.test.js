// @ts-check
/**
 * src/dashboard/review-runner.js (one-click apply PR A spec item 6): the independent headless review's
 * machine-block parsing (parseReviewResult, a pure function tested directly), the runner's own
 * single-flight/timeout shape, and how a parsed PASS/FAIL/unparseable result flows into review_verdict/
 * review_findings and the runner's return value. Fake EventEmitter child process, matching
 * test/resume-runner.test.js's own pattern; real test DB for the application row.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { withClient, closePool } from '../src/core/db.js';
import { createApplication, getApplication, listApplicationEvents } from '../src/core/applications.js';
import { createReviewRunner, parseReviewResult } from '../src/dashboard/review-runner.js';

const CO = `ZZ-TEST-REVIEWRUNNER-${process.pid}`;
/** @type {pg.Client} */
let client;
/** @type {string} */
let repoRoot;
/** @type {string} */
let logDir;
/** @type {number[]} */
const listingIds = [];

async function insertListing() {
  const n = Math.floor(Math.random() * 1e9);
  const r = await client.query(
    `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen)
     VALUES ('Review Runner Test', $1, $2, $3, 'listing', 'review runner test co', 'review runner test', 'legacy-unknown', $4, now()) RETURNING id`,
    [CO, `zz-test-reviewrunner-${process.pid}`, `zz-test-reviewrunner-${process.pid}:${n}`, `zz-reviewrunner-hash-${n}`],
  );
  const id = Number(r.rows[0].id);
  listingIds.push(id);
  return id;
}

/** Inserts a resume document for the listing and links it to the application; returns the document id. */
async function linkDoc(/** @type {number} */ appId, /** @type {number} */ listingId) {
  const n = Math.floor(Math.random() * 1e9);
  const d = await client.query(`INSERT INTO ic_job_documents (listing_id, kind, rel_path, actor) VALUES ($1, 'resume', $2, 'mcp') RETURNING id`, [listingId, `resumes/zz-reviewrunner-${n}.docx`]);
  const docId = Number(d.rows[0].id);
  await client.query('UPDATE ic_job_applications SET resume_doc_id = $2 WHERE id = $1', [appId, docId]);
  return docId;
}

async function cleanup() {
  if (listingIds.length > 0) await client.query('UPDATE ic_job_applications SET resume_doc_id = NULL, coverletter_doc_id = NULL WHERE listing_id = ANY($1::int[])', [listingIds]);
  if (listingIds.length > 0) await client.query('DELETE FROM ic_job_documents WHERE listing_id = ANY($1::int[])', [listingIds]);
  if (listingIds.length === 0) return;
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

beforeEach(() => {
  repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsearch-reviewrunner-repo-'));
  fs.writeFileSync(path.join(repoRoot, '.mcp.json'), JSON.stringify({ mcpServers: { 'job-search': { command: 'node', args: ['x'] } } }));
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsearch-reviewrunner-log-'));
});

/** @param {{ onSpawn?: (child: any) => void, delayMs?: number }} [opts] */
function makeFakeSpawn(opts = {}) {
  const delayMs = opts.delayMs ?? 20;
  return () => {
    const child = /** @type {any} */ (new EventEmitter());
    child.pid = 5151;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.unref = () => {};
    const t = setTimeout(() => { if (opts.onSpawn) opts.onSpawn(child); }, delayMs);
    t.unref?.();
    return child;
  };
}

/** @param {any} child @param {{ result?: string, exitCode?: number }} [o] */
function finishChild(child, o = {}) {
  if (o.result !== undefined) child.stdout.emit('data', Buffer.from(JSON.stringify({ result: o.result, total_cost_usd: 0.05, num_turns: 3, is_error: false, session_id: 'sess-2' })));
  child.emit('exit', o.exitCode ?? 0);
}

function baseDeps(extra = {}) {
  return {
    env: /** @type {any} */ ({}),
    logDir,
    repoRoot,
    withClient,
    claudeBin: 'fake-claude',
    model: 'sonnet',
    maxTurns: 80,
    budgetUsd: 5,
    timeoutMs: 60000,
    execFile: (cmd, args, cb) => cb(null, '', ''),
    log: () => {},
    ...extra,
  };
}

const PASS_JSON = { verdict: 'PASS', critical_count: 0, important_count: 1, minor_count: 0, findings: [{ severity: 'IMPORTANT', text: 'x' }] };
const FAIL_JSON = { verdict: 'FAIL', critical_count: 1, important_count: 0, minor_count: 0, findings: [{ severity: 'CRITICAL', text: 'missing keyword' }] };
const PASS_BLOCK = `## CV Quality Gate report\n\nOverall: PASS\n\nVERDICT: PASS\n\`\`\`json\n${JSON.stringify(PASS_JSON)}\n\`\`\`\n`;
const FAIL_BLOCK = `## CV Quality Gate report\n\nOverall: FAIL\n\nVERDICT: FAIL\n\`\`\`json\n${JSON.stringify(FAIL_JSON)}\n\`\`\`\n`;

describe('parseReviewResult: total classification over the machine block (pure function)', () => {
  test('a well-formed VERDICT: PASS block parses', () => {
    const r = parseReviewResult(PASS_BLOCK);
    assert.equal(r.ok, true);
    assert.equal(/** @type {any} */ (r).verdict, 'PASS');
    assert.equal(/** @type {any} */ (r).findings.critical_count, 0);
  });

  test('a well-formed VERDICT: FAIL block parses', () => {
    const r = parseReviewResult(FAIL_BLOCK);
    assert.equal(r.ok, true);
    assert.equal(/** @type {any} */ (r).verdict, 'FAIL');
  });

  test('no VERDICT line at all -> no_verdict', () => {
    const r = parseReviewResult('Just a report, no machine block.');
    assert.deepEqual(r, { ok: false, reason: 'no_verdict' });
  });

  test('a VERDICT line with no following json block -> review_unparseable', () => {
    const r = parseReviewResult('Report\n\nVERDICT: PASS\n\nNo json here.');
    assert.deepEqual(r, { ok: false, reason: 'review_unparseable' });
  });

  test('a VERDICT line followed by malformed json -> review_unparseable (never "trust the VERDICT line alone")', () => {
    const r = parseReviewResult('VERDICT: PASS\n```json\n{not valid json\n```\n');
    assert.deepEqual(r, { ok: false, reason: 'review_unparseable' });
  });

  test('a json block whose top level is an array, not an object -> review_unparseable', () => {
    const r = parseReviewResult('VERDICT: PASS\n```json\n[1,2,3]\n```\n');
    assert.deepEqual(r, { ok: false, reason: 'review_unparseable' });
  });

  test('VERDICT is case-sensitive -- lowercase "verdict: pass" never matches (no "i" flag)', () => {
    const r = parseReviewResult('verdict: pass\n```json\n{"verdict":"PASS"}\n```\n');
    assert.deepEqual(r, { ok: false, reason: 'no_verdict' });
  });

  test('PASS then a later real FAIL -> the LAST surviving verdict (FAIL) wins', () => {
    const text = `VERDICT: PASS\n\`\`\`json\n${JSON.stringify(PASS_JSON)}\n\`\`\`\n\nSome more prose.\n\nVERDICT: FAIL\n\`\`\`json\n${JSON.stringify(FAIL_JSON)}\n\`\`\`\n`;
    const r = parseReviewResult(text);
    assert.equal(r.ok, true);
    assert.equal(/** @type {any} */ (r).verdict, 'FAIL');
    assert.equal(/** @type {any} */ (r).findings.critical_count, 1);
  });

  test('FAIL then a later real PASS -> the LAST surviving verdict (PASS) wins', () => {
    const text = `VERDICT: FAIL\n\`\`\`json\n${JSON.stringify(FAIL_JSON)}\n\`\`\`\n\nSome more prose.\n\nVERDICT: PASS\n\`\`\`json\n${JSON.stringify(PASS_JSON)}\n\`\`\`\n`;
    const r = parseReviewResult(text);
    assert.equal(r.ok, true);
    assert.equal(/** @type {any} */ (r).verdict, 'PASS');
    assert.equal(/** @type {any} */ (r).findings.critical_count, 0);
  });

  test('a VERDICT: PASS quoted inside a fenced example block is ignored; the real VERDICT: FAIL after it wins', () => {
    const text = `Here is the expected shape:\n\`\`\`\nVERDICT: PASS\n\`\`\`\n\nVERDICT: FAIL\n\`\`\`json\n${JSON.stringify(FAIL_JSON)}\n\`\`\`\n`;
    const r = parseReviewResult(text);
    assert.equal(r.ok, true);
    assert.equal(/** @type {any} */ (r).verdict, 'FAIL');
  });

  test('a quoted lowercase "verdict: pass" in prose is never a candidate; the real VERDICT: FAIL wins', () => {
    const text = `The report should say something like \`verdict: pass\` in prose.\n\nVERDICT: FAIL\n\`\`\`json\n${JSON.stringify(FAIL_JSON)}\n\`\`\`\n`;
    const r = parseReviewResult(text);
    assert.equal(r.ok, true);
    assert.equal(/** @type {any} */ (r).verdict, 'FAIL');
  });

  test('"VERDICT:PASSED" is not a match (not exactly PASS or FAIL) -> no_verdict', () => {
    const r = parseReviewResult('VERDICT:PASSED\n```json\n{}\n```\n');
    assert.deepEqual(r, { ok: false, reason: 'no_verdict' });
  });

  test('CRLF line endings are tolerated', () => {
    const text = `Report\r\n\r\nVERDICT: PASS\r\n\`\`\`json\r\n${JSON.stringify(PASS_JSON)}\r\n\`\`\`\r\n`;
    const r = parseReviewResult(text);
    assert.equal(r.ok, true);
    assert.equal(/** @type {any} */ (r).verdict, 'PASS');
  });

  test('leading whitespace before VERDICT is not tolerated (must be at column 0) -> no_verdict', () => {
    const r = parseReviewResult('  VERDICT: PASS\n```json\n{}\n```\n');
    assert.deepEqual(r, { ok: false, reason: 'no_verdict' });
  });

  test('two verdict+json pairs: the findings json is attached to the correct (last) verdict', () => {
    const firstJson = { verdict: 'PASS', tag: 'first' };
    const lastJson = { verdict: 'FAIL', tag: 'second' };
    const text = `VERDICT: PASS\n\`\`\`json\n${JSON.stringify(firstJson)}\n\`\`\`\n\nVERDICT: FAIL\n\`\`\`json\n${JSON.stringify(lastJson)}\n\`\`\`\n`;
    const r = parseReviewResult(text);
    assert.equal(r.ok, true);
    assert.equal(/** @type {any} */ (r).verdict, 'FAIL');
    assert.equal(/** @type {any} */ (r).findings.tag, 'second');
  });
});

describe('createReviewRunner: least privilege (src/core/claude-spawn.js)', () => {
  test('spawns dontAsk with the review-cv profile, shell/web/render denied, and an allowlisted env without the sentinel secret', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    /** @type {any} */
    let seen = null;
    const spawnFn = makeFakeSpawn({ onSpawn: (child) => finishChild(child, { result: PASS_BLOCK, exitCode: 0 }) });
    process.env.JOBSEARCH_SENTINEL_SECRET = 'leak';
    try {
      const runner = createReviewRunner(baseDeps({
        env: /** @type {any} */ ({ GOOGLE_TOKEN_FILE: 'C:/t.json', LOG_LEVEL: 'info' }),
        spawn: (/** @type {any} */ cmd, /** @type {string[]} */ argv, /** @type {any} */ opts) => { seen = { argv, opts }; return spawnFn(); },
      }));
      await runner.run(app.id, 'output/markdown/x.md', listingId);
    } finally {
      delete process.env.JOBSEARCH_SENTINEL_SECRET;
    }
    assert.ok(!seen.argv.some((/** @type {string} */ a) => /bypass/i.test(a)));
    assert.equal(seen.argv[seen.argv.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.ok(seen.argv.includes('Skill(review-cv)'));
    const d = seen.argv.indexOf('--disallowedTools');
    for (const t of ['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'Agent', 'mcp__job-search__render_doc', 'mcp__job-search__mark_jobs']) assert.ok(seen.argv.indexOf(t) > d, `${t} denied`);
    assert.equal(seen.opts.env.JOBSEARCH_SENTINEL_SECRET, undefined);
    assert.equal(seen.opts.env.GOOGLE_TOKEN_FILE, undefined);
    assert.equal(seen.opts.env.CLAUDECODE, undefined);
    assert.equal(seen.opts.env.LOG_LEVEL, 'info');
  });
});

describe('createReviewRunner: DB storage and runner return value', () => {
  test('VERDICT: PASS stores review_verdict=PASS and review_findings, returns ok:true', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    await linkDoc(app.id, listingId);
    const spawnFn = makeFakeSpawn({ onSpawn: (child) => finishChild(child, { result: PASS_BLOCK, exitCode: 0 }) });
    const runner = createReviewRunner(baseDeps({ spawn: spawnFn }));
    const result = await runner.run(app.id, 'output/markdown/x.md', listingId);
    assert.deepEqual(result, { ok: true, verdict: 'PASS' });
    const row = await getApplication(client, app.id);
    assert.equal(row.review_verdict, 'PASS');
    assert.equal(row.review_findings.critical_count, 0);
  });

  test('a relink between review start and storeReview leaves review_verdict null and the run not PASS', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    await linkDoc(app.id, listingId);
    const spawnFn = makeFakeSpawn({
      onSpawn: (child) => {
        linkDoc(app.id, listingId).then(() => finishChild(child, { result: PASS_BLOCK, exitCode: 0 }));
      },
    });
    const runner = createReviewRunner(baseDeps({ spawn: spawnFn }));
    const result = await runner.run(app.id, 'output/markdown/x.md', listingId);
    assert.equal(result.ok, false);
    assert.notEqual(result.verdict, 'PASS');
    assert.equal(result.reason, 'resume_changed_during_review');
    const row = await getApplication(client, app.id);
    assert.equal(row.review_verdict, null);
    assert.equal(row.review_findings, null);
  });

  test('VERDICT: FAIL stores review_verdict=FAIL and review_findings, returns ok:false with reason review_failed -- never approved', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    await linkDoc(app.id, listingId);
    const spawnFn = makeFakeSpawn({ onSpawn: (child) => finishChild(child, { result: FAIL_BLOCK, exitCode: 0 }) });
    const runner = createReviewRunner(baseDeps({ spawn: spawnFn }));
    const result = await runner.run(app.id, 'output/markdown/x.md', listingId);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'review_failed');
    const row = await getApplication(client, app.id);
    assert.equal(row.review_verdict, 'FAIL');
    assert.equal(row.review_findings.findings[0].severity, 'CRITICAL');
  });

  test('a missing machine block parks with no_verdict, review_verdict left NULL', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    const spawnFn = makeFakeSpawn({ onSpawn: (child) => finishChild(child, { result: 'No machine block here.', exitCode: 0 }) });
    const runner = createReviewRunner(baseDeps({ spawn: spawnFn }));
    const result = await runner.run(app.id, 'output/markdown/x.md', listingId);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_verdict');
    const row = await getApplication(client, app.id);
    assert.equal(row.review_verdict, null);
    const events = await listApplicationEvents(client, app.id);
    assert.ok(events.some((e) => e.kind === 'error' && /no_verdict/.test(e.note ?? '')));
  });

  test('an unparseable --output-format json wrapper never falls back to raw stdout -- distinct reason json_wrapper_unparseable', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    // Raw stdout that is NOT the expected {result: "..."} JSON wrapper -- e.g. truncated/corrupted CLI
    // output. It happens to contain a VERDICT-shaped line; if the runner ever fell back to raw stdout for
    // verdict matching, this would incorrectly parse as PASS instead of failing on the broken wrapper.
    const spawnFn = makeFakeSpawn({
      onSpawn: (child) => {
        child.stdout.emit('data', Buffer.from('not valid json at all\nVERDICT: PASS\n```json\n{}\n```\n'));
        child.emit('exit', 0);
      },
    });
    const runner = createReviewRunner(baseDeps({ spawn: spawnFn }));
    const result = await runner.run(app.id, 'output/markdown/x.md', listingId);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'json_wrapper_unparseable');
    const row = await getApplication(client, app.id);
    assert.equal(row.review_verdict, null);
    const events = await listApplicationEvents(client, app.id);
    assert.ok(events.some((e) => e.kind === 'error' && /json_wrapper_unparseable/.test(e.note ?? '')));
  });
});

describe('createReviewRunner: single-flight and hard-timeout backstop', () => {
  test('a second run() while one is in progress is refused LOCKED', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    const spawnFn = makeFakeSpawn({ delayMs: 200, onSpawn: (child) => finishChild(child, { result: PASS_BLOCK, exitCode: 0 }) });
    const runner = createReviewRunner(baseDeps({ spawn: spawnFn }));
    const first = runner.run(app.id, 'output/markdown/x.md', listingId);
    await assert.rejects(() => runner.run(app.id, 'output/markdown/x.md', listingId), (err) => /** @type {any} */ (err).code === 'LOCKED');
    await first;
  });

  test('hard timeout kills the process and fails with reason "timeout"', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    /** @type {any[]} */
    const killCalls = [];
    const spawnFn = makeFakeSpawn({ delayMs: 999999 });
    const runner = createReviewRunner(baseDeps({
      spawn: spawnFn, timeoutMs: 40,
      execFile: (cmd, args, cb) => { killCalls.push({ cmd, args }); cb(null, '', ''); },
    }));
    const result = await runner.run(app.id, 'output/markdown/x.md', listingId);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'timeout');
    assert.ok(killCalls.some((k) => k.cmd === 'taskkill'));
  });
});

describe('createReviewRunner: event-loop keep-alive (loop-drain bug regression)', () => {
  test('run() awaits a REAL child process to its actual exit and never calls child.unref() on it', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    const fixture = fileURLToPath(new URL('./fixtures/sleep-then-exit.js', import.meta.url));
    let unrefCalls = 0;
    // A REAL node:child_process.spawn'd process (never the fake EventEmitter double every other test in
    // this file uses) -- see resume-runner.test.js's matching test for the full rationale. The fixture's
    // own `result` text is not VERDICT-shaped, so this resolves ok:false/no_verdict; that is fine, the
    // point of this test is only that the run resolves from the real child's actual exit (never a
    // premature drain) and that the child is never unref()'d.
    const realSpawn = () => {
      const child = nodeSpawn(process.execPath, [fixture], { stdio: ['ignore', 'pipe', 'pipe'] });
      const originalUnref = child.unref.bind(child);
      child.unref = (...a) => { unrefCalls++; return originalUnref(...a); };
      return child;
    };
    const runner = createReviewRunner(baseDeps({ spawn: realSpawn, timeoutMs: 15000 }));
    const result = await runner.run(app.id, 'output/markdown/x.md', listingId);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_verdict', 'the real child\'s actual stdout was parsed, not a timeout/drain');
    assert.equal(unrefCalls, 0, 'review-runner must never unref() the child it is awaiting (loop-drain regression)');
  });

  test('does not unref the hard-timeout timer (it must stay ref-counted for the full await)', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    const timeoutMs = 76543; // distinctive delay unlikely to collide with any other timer this test creates
    const originalSetTimeout = global.setTimeout;
    /** @type {any[]} */
    const captured = [];
    // @ts-ignore -- test-only global monkey-patch, restored in `finally` below.
    global.setTimeout = (fn, ms, ...rest) => {
      const t = originalSetTimeout(fn, ms, ...rest);
      if (ms === timeoutMs) {
        const originalUnref = t.unref.bind(t);
        t.unref = (...a) => { t.__unreffed = true; return originalUnref(...a); };
        captured.push(t);
      }
      return t;
    };
    try {
      const spawnFn = makeFakeSpawn({ onSpawn: (child) => finishChild(child, { result: PASS_BLOCK, exitCode: 0 }) });
      const runner = createReviewRunner(baseDeps({ spawn: spawnFn, timeoutMs }));
      await runner.run(app.id, 'output/markdown/x.md', listingId);
    } finally {
      global.setTimeout = originalSetTimeout;
    }
    assert.equal(captured.length, 1, 'the hard timer must be created with this run\'s configured timeoutMs');
    assert.equal(Boolean(captured[0].__unreffed), false, 'the hard-timeout timer must never be unref()\'d');
  });
});
