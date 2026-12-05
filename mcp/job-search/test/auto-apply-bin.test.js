// @ts-check
/**
 * bin/auto-apply.js (auto-apply PR B): argument parsing, lock-poll contention, the apply-phase chain's
 * advisory-review behavior, and runPrepare's dry-run no-write guarantee -- against fakes, no real
 * database, no real Chrome, no real claude CLI.
 *
 * runSingleApplication (submit-on-resume spec section 4) is the one exception: its gate reuses the real
 * applications.js state machine (getApplication/transition/approve/checkApplicationBlockers) and the real
 * auto-apply-select.js classification, so its own describe block below uses a real test database
 * (matching test/resume-runner.test.js's own convention) while still faking resumeRunner/reviewRunner/
 * runWorker -- no real claude CLI, no real Chrome, exactly like the rest of this file.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { JobSearchError, errFields } from '../src/core/errors.js';
import { pgConnectionConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { withClient, closePool } from '../src/core/db.js';
import { getApplication, recordAssistedNextClick, onDocumentLinkedForApplication } from '../src/core/applications.js';
import { countAutoApprovedToday } from '../src/core/auto-apply-select.js';
import { BUILT_IN_BLOCKED } from '../src/apply/exclusions.js';
import { EventEmitter } from 'node:events';
import {
  parseArgs, acquireLockWithPoll, applyOneCandidate, runPrepare, datedRunJsonPath, writeRunJsonNoOverwrite,
  AutoApplyLockedError, createFinish, runLifecycle, runSingleApplication, installLoopDrainedGuard, linkedInHaltWarning,
} from '../bin/auto-apply.js';

describe('linkedInHaltWarning: the run report names a LinkedIn halt (spec v2 B8)', () => {
  test('each halt maps to its own warning code; no halt is no warning', () => {
    assert.equal(linkedInHaltWarning(null), null);
    assert.equal(linkedInHaltWarning('challenge')?.code, 'LINKEDIN_PROBE_CHALLENGE');
    assert.equal(linkedInHaltWarning('auth_wall')?.code, 'LINKEDIN_AUTH_EXPIRED');
    assert.equal(linkedInHaltWarning('breaker')?.code, 'LINKEDIN_PROBE_BREAKER');
    assert.equal(linkedInHaltWarning('breaker_check_failed')?.code, 'LINKEDIN_PROBE_BREAKER');
    assert.equal(linkedInHaltWarning('something_else')?.code, 'LINKEDIN_PROBE_HALTED');
    assert.equal(linkedInHaltWarning('challenge')?.severity, 'warning');
  });
});

/** A candidate row from runPrepare's own SELECT, with every field the new pre-filters/caps need. */
function prepareRow(overrides = {}) {
  return {
    id: 1, url: null, url_normalized: 'https://boards.greenhouse.io/acme/jobs/1', apply_probed_at: null,
    probe_attempts: 0, fit_score: 80, location_norm: 'country-us', source: 'exec:board',
    company: 'Acme', company_norm: 'acme', title: 'CTO', title_norm: 'cto', description: 'A role.',
    salary_period: null, salary_raw: null, source_url: 'https://execboard.example.com/jobs/1',
    ...overrides,
  };
}

describe('parseArgs', () => {
  test('defaults', () => {
    const out = parseArgs([]);
    assert.equal(out.dryRun, false);
    assert.equal(out.json, undefined);
    assert.equal(out.help, false);
  });
  test('--dry-run sets dryRun', () => assert.equal(parseArgs(['--dry-run']).dryRun, true));
  test('bare --json sets json to null', () => assert.equal(parseArgs(['--json']).json, null));
  test('--json <file>', () => assert.equal(parseArgs(['--json', 'out.json']).json, 'out.json'));
  test('--help sets help', () => assert.equal(parseArgs(['--help']).help, true));
  test('--application <n> sets applicationId', () => assert.equal(parseArgs(['--application', '42']).applicationId, 42));
  test('--application with no value throws', () => assert.throws(() => parseArgs(['--application']), /positive integer/));
  test('--application with a non-numeric value throws', () => assert.throws(() => parseArgs(['--application', 'abc']), /positive integer/));
  test('--application with zero or a negative value throws', () => {
    assert.throws(() => parseArgs(['--application', '0']), /positive integer/);
    assert.throws(() => parseArgs(['--application', '-5']), /positive integer/);
  });
  test('--application combines with other flags', () => {
    const out = parseArgs(['--application', '7', '--dry-run']);
    assert.equal(out.applicationId, 7);
    assert.equal(out.dryRun, true);
  });
});

describe('acquireLockWithPoll: contention', () => {
  test('acquires immediately when the lock is free', async () => {
    const client = { query: async () => ({ rows: [{ ok: true }] }) };
    const got = await acquireLockWithPoll(client, { lockMinutes: 40, pollSeconds: 30, log: () => {} });
    assert.equal(got, true);
  });

  test('polls and eventually acquires', async () => {
    let calls = 0;
    const client = { query: async () => { calls++; return { rows: [{ ok: calls >= 3 }] }; } };
    const sleeps = [];
    const got = await acquireLockWithPoll(client, {
      lockMinutes: 40, pollSeconds: 30, log: () => {}, sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(got, true);
    assert.equal(calls, 3);
    assert.equal(sleeps.length, 2);
    assert.equal(sleeps[0], 30000);
  });

  test('exits the poll loop (LOCKED) once the deadline passes, never acquiring', async () => {
    const client = { query: async () => ({ rows: [{ ok: false }] }) };
    let now = 0;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const got = await acquireLockWithPoll(client, {
        lockMinutes: 1, pollSeconds: 30, log: () => {},
        sleep: async (ms) => { now += ms; },
      });
      assert.equal(got, false);
    } finally {
      Date.now = realNow;
    }
  });
});

describe('runPrepare: dry-run makes zero writes', () => {
  test('a dry run never issues an UPDATE, even for a resolvable candidate', async () => {
    /** @type {any[]} */
    const queries = [];
    const client = {
      async query(text, params) {
        queries.push({ text, params });
        if (/SELECT id, url, url_normalized/.test(text)) {
          return {
            rows: [{
              id: 1, url: null, url_normalized: 'https://boards.greenhouse.io/acme/jobs/1', apply_probed_at: null,
              probe_attempts: 0, fit_score: 80, location_norm: 'country-us', source: 'exec:board',
            }],
          };
        }
        return { rows: [] };
      },
    };
    const config = {
      atsApply: {
        greenhouse: { hosts: ['boards.greenhouse.io'] }, lever: { hosts: [] }, smartrecruiters: { hosts: [] },
        icims: { hostSuffix: 'icims.com' }, dayforce: { hostSuffix: 'dayforcehcm.com' },
      },
      autoApply: { reprobeAfterHours: 48, probeRowCap: 3, probeRowCapWithBrowser: 40, probeFitFloor: 0 },
    };
    // classifyExclusion is stubbed here (spec amendment A4's pre-filter) so this test never touches
    // config/apply-exclusions.json or issues an extra DB query -- it is exercising runPrepare's dry-run
    // write guarantee only, not the exclusion gate.
    const stats = await runPrepare(client, config, {
      now: new Date(), dryRun: true, log: () => {}, classifyExclusion: async () => ({ branch: 'eligible' }),
    });
    assert.equal(stats.attempted, 1);
    assert.equal(stats.skipped, 1); // persistApplyTargetForListing's own dryRun-first check, before any write
    // The only query issued is the candidate SELECT itself -- no UPDATE.
    assert.equal(queries.length, 1);
    assert.match(queries[0].text, /^\s*SELECT/);
  });
});

describe('applyOneCandidate: advisory review (submit-on-resume spec section 1) -- any produced resume is submitted', () => {
  function makeRow(overrides = {}) {
    return { listingId: 1, applyAts: 'greenhouse', applyUrl: 'https://boards.greenhouse.io/acme/jobs/1', ...overrides };
  }

  /** Stands in for withClient: call 1 is createApplication's row; call 2 is approve(), which throws what the real
   * approve() throws when its reviewGate returns false (after every other refusal passed). */
  function parkingWithClient(counter, appId, thrown) {
    return async () => {
      counter.n++;
      if (counter.n === 1) return { id: appId, listing_id: 1 };
      throw thrown ?? new JobSearchError('VALIDATION', 'approve() parked', { details: { application_id: appId, reason: 'review_parked' } });
    };
  }

  test('review gate: only the exact string PASS approves; FAIL, null, lowercase, padded, and unknown report review_parked, never approve_failed, and never reach the worker', async () => {
    for (const verdict of ['FAIL', null, undefined, 'pass', 'PASS ', 'Pass', 'MAYBE', '']) {
      /** @type {string[]} */
      const calls = [];
      const counter = { n: 0 };
      const deps = {
        withClientFn: parkingWithClient(counter, 61),
        resumeRunner: { run: async () => ({ ok: true, markdownPath: 'output/markdown/x.md' }) },
        reviewRunner: { run: async () => ({ ok: true, verdict, reason: 'why' }) },
        runWorker: async () => { calls.push('worker'); return { ok: true, status: 'submitted' }; },
        outputRoot: '/tmp/output',
        env: {},
        log: () => {},
      };
      const r = await applyOneCandidate(makeRow(), deps);
      assert.equal(r.outcome, 'review_parked', String(verdict));
      assert.equal(r.applicationId, 61);
      assert.equal(r.review_verdict, verdict ?? null);
      assert.equal(r.review_reason, 'why');
      assert.deepEqual(calls, [], 'worker never runs');
      assert.equal(counter.n, 2, `createApplication, then approve() threw review_parked (stays docs_ready, no cap slot) (${String(verdict)})`);
    }
  });

  test('legacy: a FAIL verdict used to approve (advisory); now it parks and consumes no cap slot', async () => {
    /** @type {string[]} */
    const calls = [];
    const deps = {
      resumeRunner: { run: async () => { calls.push('resume'); return { ok: true, markdownPath: 'output/markdown/x.md' }; } },
      reviewRunner: { run: async () => { calls.push('review'); return { ok: true, verdict: 'FAIL', reason: 'review_failed' }; } },
      runWorker: async () => { calls.push('worker'); return { ok: true, status: 'submitted' }; },
      outputRoot: '/tmp/output',
      env: {},
      log: () => {},
    };
    const counter = { n: 0 };
    deps.withClientFn = parkingWithClient(counter, 99);
    const r = await applyOneCandidate(makeRow(), deps);
    assert.equal(r.outcome, 'review_parked');
    assert.equal(r.applicationId, 99);
    assert.equal(r.review_verdict, 'FAIL');
    assert.equal(r.review_reason, 'review_failed');
    assert.deepEqual(calls, ['resume', 'review']);
    assert.equal(counter.n, 2); // createApplication + the approve() that threw review_parked: no cap slot
  });

  test('a review-runner throw is not a review_failed outcome -- it parks (no verdict is not a PASS) with review_verdict null', async () => {
    /** @type {string[]} */
    const calls = [];
    const counter = { n: 0 };
    const deps = {
      withClientFn: parkingWithClient(counter, 7),
      resumeRunner: { run: async () => { calls.push('resume'); return { ok: true, markdownPath: 'output/markdown/x.md' }; } },
      reviewRunner: { run: async () => { calls.push('review'); throw new Error('review-cv skill crashed'); } },
      runWorker: async () => { calls.push('worker'); return { ok: true, status: 'submitted' }; },
      outputRoot: '/tmp/output',
      env: {},
      log: () => {},
    };
    const r = await applyOneCandidate(makeRow(), deps);
    assert.equal(r.outcome, 'review_parked');
    assert.equal(r.review_verdict, null);
    assert.equal(r.review_reason, null);
    assert.deepEqual(calls, ['resume', 'review']);
  });

  test('a refusal reason beats a non-PASS verdict: approve() refusals report approve_failed with their own reason, not review_parked', async () => {
    const counter = { n: 0 };
    const deps = {
      withClientFn: parkingWithClient(counter, 12, new JobSearchError('STALE_RESUME', 'approve() refused: stale resume')),
      resumeRunner: { run: async () => ({ ok: true, markdownPath: 'output/markdown/x.md' }) },
      reviewRunner: { run: async () => ({ ok: true, verdict: 'FAIL', reason: 'why' }) },
      runWorker: async () => ({ ok: true, status: 'submitted' }),
      outputRoot: '/tmp/output',
      env: {},
      log: () => {},
    };
    const r = await applyOneCandidate(makeRow(), deps);
    assert.equal(r.outcome, 'approve_failed');
    assert.equal(r.reason, 'STALE_RESUME');
    assert.equal(r.review_verdict, 'FAIL');
  });

  test('an ok:false resume result parks with resume_failed, never reaches review or approve', async () => {
    /** @type {string[]} */
    const calls = [];
    let withClientCalls = 0;
    const deps = {
      withClientFn: async () => { withClientCalls++; return { id: 5, listing_id: 1 }; },
      resumeRunner: { run: async () => { calls.push('resume'); return { ok: false, reason: 'no_description' }; } },
      reviewRunner: { run: async () => { calls.push('review'); return { ok: true, verdict: 'PASS' }; } },
      runWorker: async () => { calls.push('worker'); return { ok: true, status: 'submitted' }; },
      outputRoot: '/tmp/output',
      env: {},
      log: () => {},
    };
    const r = await applyOneCandidate(makeRow(), deps);
    assert.equal(r.outcome, 'resume_failed');
    assert.equal(r.reason, 'no_description');
    assert.equal(r.review_verdict, null);
    assert.equal(r.review_reason, null);
    assert.deepEqual(calls, ['resume']);
    assert.equal(withClientCalls, 1);
  });

  test('a PASS verdict proceeds through approve and the worker, review_verdict/review_reason recorded', async () => {
    /** @type {string[]} */
    const calls = [];
    let withClientCalls = 0;
    const deps = {
      withClientFn: async () => { withClientCalls++; return { id: 5, listing_id: 1 }; },
      resumeRunner: { run: async () => { calls.push('resume'); return { ok: true, markdownPath: 'output/markdown/x.md' }; } },
      reviewRunner: { run: async () => { calls.push('review'); return { ok: true, verdict: 'PASS' }; } },
      runWorker: async () => { calls.push('worker'); return { ok: true, status: 'submitted' }; },
      outputRoot: '/tmp/output',
      env: {},
      log: () => {},
    };
    const r = await applyOneCandidate(makeRow(), deps);
    assert.equal(r.outcome, 'applied');
    assert.equal(r.review_verdict, 'PASS');
    assert.equal(r.review_reason, null);
    assert.deepEqual(calls, ['resume', 'review', 'worker']);
    assert.equal(withClientCalls, 2); // createApplication + approve
  });

  test('createApplication throwing never reaches resume/review/approve/worker', async () => {
    /** @type {string[]} */
    const calls = [];
    const deps = {
      withClientFn: async () => { throw new Error('duplicate application'); },
      resumeRunner: { run: async () => { calls.push('resume'); return { ok: true, markdownPath: 'x.md' }; } },
      reviewRunner: { run: async () => { calls.push('review'); return { ok: true, verdict: 'PASS' }; } },
      runWorker: async () => { calls.push('worker'); return { ok: true, status: 'submitted' }; },
      outputRoot: '/tmp/output',
      env: {},
      log: () => {},
    };
    const r = await applyOneCandidate(makeRow(), deps);
    assert.equal(r.outcome, 'create_failed');
    assert.equal(r.review_verdict, null);
    assert.equal(r.review_reason, null);
    assert.deepEqual(calls, []);
  });

  test('approve() throwing after an advisory review still reports the review verdict on approve_failed', async () => {
    let withClientCalls = 0;
    const deps = {
      withClientFn: async () => {
        withClientCalls++;
        if (withClientCalls === 1) return { id: 11, listing_id: 1 }; // createApplication's row
        throw new Error('approve boom'); // second call is approve()
      },
      resumeRunner: { run: async () => ({ ok: true, markdownPath: 'output/markdown/x.md' }) },
      reviewRunner: { run: async () => ({ ok: true, verdict: 'PASS', reason: 'ok_reason' }) },
      runWorker: async () => ({ ok: true, status: 'submitted' }),
      outputRoot: '/tmp/output',
      env: {},
      log: () => {},
    };
    const r = await applyOneCandidate(makeRow(), deps);
    assert.equal(r.outcome, 'approve_failed');
    assert.equal(r.review_verdict, 'PASS');
    assert.equal(r.review_reason, 'ok_reason');
    assert.equal(withClientCalls, 2);
  });

  test('reports the new application id via onApplicationStarted right after createApplication, before resume runs', async () => {
    /** @type {number[]} */
    const reported = [];
    /** @type {string[]} */
    const calls = [];
    const deps = {
      withClientFn: async () => ({ id: 42, listing_id: 1 }),
      resumeRunner: { run: async () => { calls.push('resume'); return { ok: false, reason: 'no_description' }; } },
      reviewRunner: { run: async () => { calls.push('review'); return { ok: true, verdict: 'PASS' }; } },
      runWorker: async () => { calls.push('worker'); return { ok: true, status: 'submitted' }; },
      outputRoot: '/tmp/output',
      env: {},
      log: () => {},
      onApplicationStarted: (id) => reported.push(id),
    };
    const r = await applyOneCandidate(makeRow(), deps);
    assert.equal(r.outcome, 'resume_failed');
    assert.deepEqual(reported, [42], 'the application id must be reported exactly once, as soon as it exists');
    assert.deepEqual(calls, ['resume']);
  });

  test('omitting onApplicationStarted is a no-op -- existing callers are unaffected', async () => {
    const deps = {
      withClientFn: async () => ({ id: 43, listing_id: 1 }),
      resumeRunner: { run: async () => ({ ok: true, markdownPath: 'output/markdown/x.md' }) },
      reviewRunner: { run: async () => ({ ok: true, verdict: 'PASS' }) },
      runWorker: async () => ({ ok: true, status: 'submitted' }),
      outputRoot: '/tmp/output',
      env: {},
      log: () => {},
    };
    const r = await applyOneCandidate(makeRow(), deps);
    assert.equal(r.outcome, 'applied');
  });
});

describe('installLoopDrainedGuard: catches a mid-run event-loop drain (resume-runner/review-runner keep-alive bug, second line of defense)', () => {
  /** A fake process -- a plain EventEmitter, never the real `process` object (spec requirement: unit-test
   * the guard with an injected process emitter, not real process exit). */
  function fakeProc() {
    return new EventEmitter();
  }

  test('a beforeExit before finish() logs auto_apply_loop_drained, marks the summary failed, parks a drafting application, and exits 1', async () => {
    const proc = fakeProc();
    /** @type {any[]} */
    const logs = [];
    const summary = { phase: 'applying', ok: null, outcome: null };
    let summaryWritten = null;
    /** @type {number[]} */
    const exitCodes = [];
    let getApplicationCalls = 0;
    let transitionArgs = null;
    const uninstall = installLoopDrainedGuard(proc, {
      isFinished: () => false,
      getInFlight: () => ({ applicationId: 99, phase: 'applying' }),
      log: (f) => logs.push(f),
      summary,
      summaryFile: '/fake/auto-apply-latest.json',
      writeSummaryFn: (file, s) => { summaryWritten = { file, s: { ...s } }; },
      withClientFn: async (fn) => fn({}),
      getApplicationFn: async () => { getApplicationCalls++; return { id: 99, state: 'drafting' }; },
      transitionFn: async (c, id, state, opts) => { transitionArgs = { id, state, opts }; },
      exitFn: (code) => exitCodes.push(code),
    });
    proc.emit('beforeExit');
    // The handler's own park-and-exit work is async (it awaits withClientFn/getApplicationFn/transitionFn)
    // -- give the microtask/macrotask queue a turn to let it settle before asserting.
    await new Promise((resolve) => setTimeout(resolve, 20));
    uninstall();

    assert.ok(logs.some((l) => l.evt === 'auto_apply_loop_drained' && l.phase === 'applying' && l.application_id === 99));
    assert.equal(summary.phase, 'failed');
    assert.equal(summary.ok, false);
    assert.equal(summary.outcome, 'loop_drained');
    assert.ok(summaryWritten, 'the latest.json summary must be persisted before parking/exiting');
    assert.equal(summaryWritten.s.outcome, 'loop_drained');
    assert.equal(getApplicationCalls, 1);
    assert.equal(transitionArgs.id, 99);
    assert.equal(transitionArgs.state, 'needs_human');
    assert.equal(transitionArgs.opts.pending_question.kind, 'resume_failed');
    assert.match(transitionArgs.opts.pending_question.label, /process loop drained/);
    assert.deepEqual(exitCodes, [1]);
  });

  test('no application in flight: still logs and exits 1, but never calls getApplication/transition', async () => {
    const proc = fakeProc();
    const summary = { phase: 'preparing', ok: null, outcome: null };
    /** @type {number[]} */
    const exitCodes = [];
    let dbCalls = 0;
    const uninstall = installLoopDrainedGuard(proc, {
      isFinished: () => false,
      getInFlight: () => null,
      log: () => {},
      summary,
      summaryFile: '/fake/auto-apply-latest.json',
      writeSummaryFn: () => {},
      withClientFn: async (fn) => { dbCalls++; return fn({}); },
      exitFn: (code) => exitCodes.push(code),
    });
    proc.emit('beforeExit');
    await new Promise((resolve) => setTimeout(resolve, 20));
    uninstall();
    assert.equal(dbCalls, 0, 'never touches the DB when nothing is in flight');
    assert.deepEqual(exitCodes, [1]);
  });

  test('an application already past drafting (a race with a normal finish) is left untouched, never parked', async () => {
    const proc = fakeProc();
    const summary = { phase: 'applying', ok: null, outcome: null };
    let transitionCalled = false;
    const uninstall = installLoopDrainedGuard(proc, {
      isFinished: () => false,
      getInFlight: () => ({ applicationId: 7, phase: 'applying' }),
      log: () => {},
      summary,
      summaryFile: '/fake/auto-apply-latest.json',
      writeSummaryFn: () => {},
      withClientFn: async (fn) => fn({}),
      getApplicationFn: async () => ({ id: 7, state: 'docs_ready' }),
      transitionFn: async () => { transitionCalled = true; },
      exitFn: () => {},
    });
    proc.emit('beforeExit');
    await new Promise((resolve) => setTimeout(resolve, 20));
    uninstall();
    assert.equal(transitionCalled, false, 'a state other than drafting must never be force-parked');
  });

  test('isFinished() true means a normal exit already happened -- beforeExit is a no-op, nothing fires', () => {
    const proc = fakeProc();
    /** @type {any[]} */
    const logs = [];
    const exitCodes = [];
    const uninstall = installLoopDrainedGuard(proc, {
      isFinished: () => true,
      getInFlight: () => ({ applicationId: 1, phase: 'applying' }),
      log: (f) => logs.push(f),
      summary: { phase: 'done', ok: true, outcome: 'ok' },
      summaryFile: '/fake/auto-apply-latest.json',
      withClientFn: async (fn) => fn({}),
      exitFn: (code) => exitCodes.push(code),
    });
    proc.emit('beforeExit');
    uninstall();
    assert.deepEqual(logs, []);
    assert.deepEqual(exitCodes, []);
  });

  test('a second beforeExit emission while the first is still parking is a no-op (fired guard)', async () => {
    const proc = fakeProc();
    /** @type {any[]} */
    const logs = [];
    const exitCodes = [];
    let getApplicationCalls = 0;
    const uninstall = installLoopDrainedGuard(proc, {
      isFinished: () => false,
      getInFlight: () => ({ applicationId: 5, phase: 'applying' }),
      log: (f) => logs.push(f),
      summary: { phase: 'applying', ok: null, outcome: null },
      summaryFile: '/fake/auto-apply-latest.json',
      writeSummaryFn: () => {},
      withClientFn: async (fn) => fn({}),
      getApplicationFn: async () => { getApplicationCalls++; return { id: 5, state: 'drafting' }; },
      transitionFn: async () => {},
      exitFn: (code) => exitCodes.push(code),
    });
    proc.emit('beforeExit');
    proc.emit('beforeExit'); // re-entrant emission (beforeExit's own documented behavior) while async work is in flight
    await new Promise((resolve) => setTimeout(resolve, 20));
    uninstall();
    assert.equal(getApplicationCalls, 1, 'only the FIRST emission does real work');
    assert.equal(logs.filter((l) => l.evt === 'auto_apply_loop_drained').length, 1);
    assert.deepEqual(exitCodes, [1]);
  });

  test('uninstall() removes the listener -- a beforeExit emitted afterward does nothing', async () => {
    const proc = fakeProc();
    /** @type {any[]} */
    const logs = [];
    const uninstall = installLoopDrainedGuard(proc, {
      isFinished: () => false,
      getInFlight: () => null,
      log: (f) => logs.push(f),
      summary: { phase: 'applying', ok: null, outcome: null },
      summaryFile: '/fake/auto-apply-latest.json',
      writeSummaryFn: () => {},
      withClientFn: async (fn) => fn({}),
      exitFn: () => {},
    });
    uninstall();
    proc.emit('beforeExit');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(logs.length, 0);
  });
});

describe('runPrepare: no-browser fallback caps ONLY the LinkedIn subset (spec amendment A1)', () => {
  test('prepare_without_browser_still_probes_non_linkedin_rows_up_to_cap', async () => {
    const linkedinRows = Array.from({ length: 10 }, (_, i) => prepareRow({ id: 100 + i, source: 'linkedin', fit_score: 90 - i }));
    const nonLinkedinRows = Array.from({ length: 10 }, (_, i) => prepareRow({ id: 200 + i, source: 'exec:board', fit_score: 85 - i }));
    const client = {
      async query(text) {
        if (/^\s*SELECT id, url, url_normalized/.test(text)) return { rows: [...linkedinRows, ...nonLinkedinRows] };
        return { rows: [] };
      },
    };
    const config = {
      atsApply: {
        greenhouse: { hosts: ['boards.greenhouse.io'] }, lever: { hosts: [] }, smartrecruiters: { hosts: [] },
        icims: { hostSuffix: 'icims.com' }, dayforce: { hostSuffix: 'dayforcehcm.com' },
      },
      autoApply: { reprobeAfterHours: 48, probeRowCap: 3, probeRowCapWithBrowser: 5, probeFitFloor: 0 },
      adapters: { adapters: {} },
    };
    const stats = await runPrepare(client, config, {
      now: new Date(), dryRun: true, log: () => {}, linkedInBrowser: null,
      classifyExclusion: async () => ({ branch: 'eligible' }),
    });
    // No browser: every LinkedIn row is skipped, never attempted, and never consumes the LinkedIn cap (spec
    // v1 F2.1: the cap is counted only after the exclusion, hourly-pay, and browser checks) -- while the
    // non-LinkedIn subset is UNAFFECTED by the missing browser and still gets probed all the way up to its
    // own, much larger cap (probeRowCapWithBrowser=5).
    assert.equal(stats.attempted, 5);
    assert.equal(stats.skippedByReason.no_browser, 10);
    assert.equal(stats.skippedByReason.skipped_dry_run, 5);
  });

  test('without a browser the LinkedIn cap is never consumed, whatever the row order/mix', async () => {
    const linkedinRows = Array.from({ length: 10 }, (_, i) => prepareRow({ id: 100 + i, source: 'linkedin', fit_score: 90 - i }));
    const nonLinkedinRows = Array.from({ length: 10 }, (_, i) => prepareRow({ id: 200 + i, source: 'exec:board', fit_score: 85 - i }));
    const client = {
      async query(text) {
        if (/^\s*SELECT id, url, url_normalized/.test(text)) return { rows: [...linkedinRows, ...nonLinkedinRows] };
        return { rows: [] };
      },
    };
    const config = {
      atsApply: {
        greenhouse: { hosts: ['boards.greenhouse.io'] }, lever: { hosts: [] }, smartrecruiters: { hosts: [] },
        icims: { hostSuffix: 'icims.com' }, dayforce: { hostSuffix: 'dayforcehcm.com' },
      },
      autoApply: { reprobeAfterHours: 48, probeRowCap: 3, probeRowCapWithBrowser: 5, probeFitFloor: 0 },
      adapters: { adapters: {} },
    };
    const stats = await runPrepare(client, config, {
      now: new Date(), dryRun: true, log: () => {}, linkedInBrowser: null,
      classifyExclusion: async () => ({ branch: 'eligible' }),
    });
    assert.equal(stats.skippedByReason.no_browser, 10); // every LinkedIn row, none counted against the cap
    assert.equal(stats.linkedinTaken, 0);
  });
});

/**
 * Harness for the LinkedIn half of runPrepare (spec v1 F2.1/F2.2, v2 B8/B9/B10): a fake client that only
 * answers the candidate SELECT, a fake browser handle, and seams for the per-row probe, the budget, and the
 * breaker so no real page, database row, or budget counter is touched.
 * @param {{ rows: any[], probeRowCap?: number, probe?: (listing: any) => Promise<{ outcome: string, branch: string|null }>,
 *   budgetOk?: (n: number) => boolean, remainingDetails?: number, breakerTripped?: boolean, scanRanToday?: boolean, dryRun?: boolean }} o
 */
async function runLinkedInPrepare(o) {
  const client = {
    async query(/** @type {string} */ text) {
      if (/^\s*SELECT id, url, url_normalized/.test(text)) return { rows: o.rows };
      return { rows: [] };
    },
  };
  const config = {
    atsApply: {
      greenhouse: { hosts: ['boards.greenhouse.io'] }, lever: { hosts: [] }, smartrecruiters: { hosts: [] },
      icims: { hostSuffix: 'icims.com' }, dayforce: { hostSuffix: 'dayforcehcm.com' },
    },
    autoApply: { reprobeAfterHours: 48, probeRowCap: o.probeRowCap ?? 10, probeRowCapWithBrowser: 40, probeFitFloor: 0 },
    adapters: { adapters: { linkedin: { dailyPages: 40, dailyDetails: 200, maxDetailsPerRun: 60, detailDelayMs: [3000, 6000] } } },
  };
  /** @type {any[]} */
  const probed = [];
  /** @type {any[]} */
  const reserves = [];
  /** @type {number[]} */
  const sleeps = [];
  /** @type {any[]} */
  const logs = [];
  const stats = await runPrepare(/** @type {any} */ (client), /** @type {any} */ (config), {
    now: new Date('2026-10-06T12:00:00Z'), dryRun: o.dryRun ?? false, log: (f) => logs.push(f),
    linkedInBrowser: /** @type {any} */ ({ cap: {}, probeSession: null }),
    classifyExclusion: async (listing) => (String(listing.company).startsWith('Excluded') ? { branch: 'blocked_company' } : { branch: 'eligible' }),
    prepareLinkedIn: async (_c, listing) => { probed.push(listing.id); return o.probe ? o.probe(listing) : { outcome: 'resolved', branch: 'easy_apply' }; },
    reserveBudget: async (_c, source, want, caps) => { reserves.push({ source, want, caps }); return { ok: o.budgetOk ? o.budgetOk(reserves.length) : true }; },
    remainingBudget: async (_c, _s, caps) => ({ details: o.remainingDetails ?? caps.dailyDetails, pages: 40 }),
    breakerStatus: async () => ({ tripped: Boolean(o.breakerTripped) }),
    sleep: async (ms) => { sleeps.push(ms); },
    rand: () => 0.5,
    scanRanToday: o.scanRanToday,
  });
  return { stats, probed, reserves, sleeps, logs };
}

/** @param {number} n @param {Partial<any>} [over] */
const liRow = (n, over = {}) => prepareRow({ id: n, source: 'linkedin', url_normalized: `https://www.linkedin.com/jobs/view/${4100000000 + n}/`, fit_score: 95 - n, ...over });

describe('runPrepare: the LinkedIn cap counts only real attempts (spec v1 F2.1)', () => {
  test('3 excluded listings plus 15 eligible gives exactly 10 attempts', async () => {
    const rows = [
      ...[1, 2, 3].map((n) => liRow(n, { company: `Excluded ${n}`, company_norm: `excluded ${n}` })),
      ...Array.from({ length: 15 }, (_, i) => liRow(10 + i)),
    ];
    const r = await runLinkedInPrepare({ rows });
    assert.equal(r.stats.attempted, 10);
    assert.equal(r.probed.length, 10);
    assert.equal(r.stats.skippedByReason.exclusion_blocked_company, 3);
    assert.equal(r.stats.linkedinTaken, 10);
    assert.ok(!r.probed.some((id) => id <= 3), 'an excluded listing is never probed');
  });

  test('an excluded listing never uses up the cap, even when every row before the eligible one is excluded', async () => {
    const rows = [...Array.from({ length: 12 }, (_, i) => liRow(i + 1, { company: `Excluded ${i}` })), liRow(50)];
    const r = await runLinkedInPrepare({ rows, probeRowCap: 1 });
    assert.deepEqual(r.probed, [50]);
    assert.equal(r.reserves.length, 1, 'only the eligible row reserved budget');
  });

  test('hourly-pay rows never use up the cap either', async () => {
    const rows = [liRow(1, { salary_period: 'hour' }), liRow(2, { salary_period: 'hour' }), liRow(3)];
    const r = await runLinkedInPrepare({ rows, probeRowCap: 1 });
    assert.deepEqual(r.probed, [3]);
  });

  test('the over-fetch running out of eligible LinkedIn rows is logged with counts (spec v2 B10)', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => liRow(i + 1, { company: `Excluded ${i}` }));
    const r = await runLinkedInPrepare({ rows, probeRowCap: 10 });
    const evt = r.logs.find((l) => l.evt === 'auto_apply_prepare_linkedin_pool_exhausted');
    assert.ok(evt, 'a pool-exhausted log line is written');
    assert.equal(evt.linkedin_taken, 0);
    assert.equal(evt.linkedin_cap, 10);
    assert.equal(evt.fetched, 200);
  });
});

describe('runPrepare: LinkedIn budget, floor, and pacing (spec v1 F2.2, v2 B9)', () => {
  test('one detail is reserved per page load, BEFORE the probe runs', async () => {
    const order = /** @type {string[]} */ ([]);
    const rows = [liRow(1), liRow(2)];
    const r = await runLinkedInPrepare({ rows, probe: async (l) => { order.push(`probe:${l.id}`); return { outcome: 'resolved', branch: 'easy_apply' }; } });
    assert.equal(r.reserves.length, 2);
    assert.deepEqual(r.reserves[0].want, { details: 1 });
    assert.equal(r.reserves[0].source, 'linkedin');
    assert.deepEqual(order, ['probe:1', 'probe:2']);
  });

  test('budget exhausted: skipped, no attempt, no cap consumed', async () => {
    const r = await runLinkedInPrepare({ rows: [liRow(1), liRow(2), liRow(3)], budgetOk: () => false });
    assert.equal(r.stats.attempted, 0);
    assert.deepEqual(r.probed, []);
    assert.equal(r.stats.skippedByReason.linkedin_budget_exhausted, 3);
    assert.equal(r.stats.linkedinTaken, 0);
  });

  test('budget check runs before the cap: a remaining-details read of 0 skips without reserving', async () => {
    const r = await runLinkedInPrepare({ rows: [liRow(1)], remainingDetails: 0 });
    assert.equal(r.reserves.length, 0);
    assert.equal(r.stats.skippedByReason.linkedin_budget_exhausted, 1);
  });

  test('before today\'s scan has run, probes leave the scan\'s per-run share (60) of dailyDetails untouched', async () => {
    const before = await runLinkedInPrepare({ rows: [liRow(1)], scanRanToday: false });
    assert.equal(before.reserves[0].caps.dailyDetails, 140);
    const unknown = await runLinkedInPrepare({ rows: [liRow(1)] });
    assert.equal(unknown.reserves[0].caps.dailyDetails, 140, 'unknown scan state keeps the floor');
    const after = await runLinkedInPrepare({ rows: [liRow(1)], scanRanToday: true });
    assert.equal(after.reserves[0].caps.dailyDetails, 200);
  });

  test('LinkedIn page loads are paced by detailDelayMs [3000, 6000], never before the first one', async () => {
    const r = await runLinkedInPrepare({ rows: [liRow(1), liRow(2), liRow(3)] });
    assert.equal(r.sleeps.length, 2);
    for (const ms of r.sleeps) assert.ok(ms >= 3000 && ms <= 6000, String(ms));
  });

  test('dry run: no reservation, no probe page load, nothing paced', async () => {
    const r = await runLinkedInPrepare({ rows: [liRow(1), liRow(2)], dryRun: true });
    assert.equal(r.reserves.length, 0);
    assert.equal(r.sleeps.length, 0);
  });
});

describe('runPrepare: challenge, auth wall, and the breaker stop LinkedIn probing (spec v1 F1.1, v2 B8)', () => {
  test('a challenge stops LinkedIn for the run; other sources continue; a warning is recorded', async () => {
    // The non-LinkedIn row has no URL at all, so its persist call is skipped_no_candidate (no network).
    const rows = [liRow(1), liRow(2), liRow(3), prepareRow({ id: 900, source: 'exec:board', fit_score: 10, url_normalized: null, url: null })];
    const r = await runLinkedInPrepare({ rows, probe: async (l) => (l.id === 1 ? { outcome: 'halted_challenge', branch: 'challenge' } : { outcome: 'resolved', branch: 'easy_apply' }) });
    assert.deepEqual(r.probed, [1]);
    assert.equal(r.stats.skippedByReason.linkedin_halted, 2);
    assert.equal(r.stats.linkedinHalt, 'challenge');
    assert.ok(r.stats.attempted >= 2, 'the non-LinkedIn row is still attempted');
  });

  test('an auth wall stops LinkedIn for the run', async () => {
    const r = await runLinkedInPrepare({ rows: [liRow(1), liRow(2)], probe: async () => ({ outcome: 'halted_auth_wall', branch: 'auth_wall' }) });
    assert.deepEqual(r.probed, [1]);
    assert.equal(r.stats.linkedinHalt, 'auth_wall');
  });

  test('a tripped breaker at the start blocks every LinkedIn probe and reserves nothing', async () => {
    const r = await runLinkedInPrepare({ rows: [liRow(1), liRow(2)], breakerTripped: true });
    assert.deepEqual(r.probed, []);
    assert.equal(r.reserves.length, 0);
    assert.equal(r.stats.skippedByReason.linkedin_breaker, 2);
    assert.equal(r.stats.linkedinHalt, 'breaker');
  });
});

describe('runPrepare: exclusion/hourly pre-filters never consume a probe attempt or the time budget (spec amendment A4)', () => {
  test('an excluded row and an hourly row are both skipped with their own reason, real probe never called', async () => {
    const rows = [
      prepareRow({ id: 1, company: 'Immunotec', company_norm: 'immunotec' }),
      prepareRow({ id: 2, salary_period: 'hour' }),
      prepareRow({ id: 3 }), // eligible, reaches the real probe
    ];
    const client = {
      async query(text) {
        if (/^\s*SELECT id, url, url_normalized/.test(text)) return { rows };
        return { rows: [] };
      },
    };
    const config = {
      atsApply: {
        greenhouse: { hosts: ['boards.greenhouse.io'] }, lever: { hosts: [] }, smartrecruiters: { hosts: [] },
        icims: { hostSuffix: 'icims.com' }, dayforce: { hostSuffix: 'dayforcehcm.com' },
      },
      autoApply: { reprobeAfterHours: 48, probeRowCap: 3, probeRowCapWithBrowser: 40, probeFitFloor: 0 },
      adapters: { adapters: {} },
    };
    const stats = await runPrepare(client, config, {
      now: new Date(), dryRun: true, log: () => {},
      classifyExclusion: async (listing) => (listing.id === 1 ? { branch: 'blocked_company' } : { branch: 'eligible' }),
    });
    assert.equal(stats.attempted, 1); // only row 3 -- rows 1 and 2 never reached a real probe attempt
    assert.equal(stats.skippedByReason.exclusion_blocked_company, 1);
    assert.equal(stats.skippedByReason.hourly_pay, 1);
  });

  test('a pre-filtered row never counts against the time budget: even a budget of 0ms lets it through', async () => {
    const rows = [prepareRow({ id: 1, company: 'Immunotec', company_norm: 'immunotec' })];
    const client = {
      async query(text) {
        if (/^\s*SELECT id, url, url_normalized/.test(text)) return { rows };
        return { rows: [] };
      },
    };
    const config = {
      atsApply: {
        greenhouse: { hosts: ['boards.greenhouse.io'] }, lever: { hosts: [] }, smartrecruiters: { hosts: [] },
        icims: { hostSuffix: 'icims.com' }, dayforce: { hostSuffix: 'dayforcehcm.com' },
      },
      autoApply: { reprobeAfterHours: 48, probeRowCap: 3, probeRowCapWithBrowser: 40, probeFitFloor: 0, probeTimeBudgetMs: 0 },
      adapters: { adapters: {} },
    };
    const stats = await runPrepare(client, config, {
      now: new Date(), dryRun: true, log: () => {}, classifyExclusion: async () => ({ branch: 'blocked_company' }),
    });
    assert.equal(stats.stoppedBy, null); // the pre-filtered row never even reached the budget check
    assert.equal(stats.skippedByReason.exclusion_blocked_company, 1);
  });
});

describe('runPrepare: time budget is checked between rows, never mid-row (base plan fix 2)', () => {
  test('the loop stops once elapsed time exceeds probeTimeBudgetMs, recording stopped_by and remaining', async () => {
    const rows = [prepareRow({ id: 1 }), prepareRow({ id: 2 }), prepareRow({ id: 3 })];
    const client = {
      async query(text) {
        if (/^\s*SELECT id, url, url_normalized/.test(text)) return { rows };
        return { rows: [] };
      },
    };
    const config = {
      atsApply: {
        greenhouse: { hosts: ['boards.greenhouse.io'] }, lever: { hosts: [] }, smartrecruiters: { hosts: [] },
        icims: { hostSuffix: 'icims.com' }, dayforce: { hostSuffix: 'dayforcehcm.com' },
      },
      autoApply: { reprobeAfterHours: 48, probeRowCap: 3, probeRowCapWithBrowser: 40, probeFitFloor: 0, probeTimeBudgetMs: 100 },
      adapters: { adapters: {} },
    };
    let calls = 0;
    // Call 1 captures startTs (0). Call 2 is the between-rows check before row 1: still within budget (10ms
    // elapsed), so row 1 is attempted. Call 3 is the check before row 2: well past the 100ms budget, so the
    // loop stops there -- proving the budget is a between-rows guard (row 1 got through) that still bites
    // promptly (row 2 never starts), never mid-row.
    const clock = () => { calls++; if (calls === 1) return 0; if (calls === 2) return 10; return 1000; };
    const stats = await runPrepare(client, config, {
      now: new Date(), dryRun: true, log: () => {}, clock, classifyExclusion: async () => ({ branch: 'eligible' }),
    });
    assert.equal(stats.stoppedBy, 'time_budget');
    assert.equal(stats.attempted, 1);
    assert.equal(stats.remaining, 2);
  });
});

describe('datedRunJsonPath / writeRunJsonNoOverwrite (spec amendment A6)', () => {
  test('the dated path uses America/Chicago local time, HHMM fixed from `now`', () => {
    const now = new Date('2026-09-04T12:07:00.000Z'); // 07:07 America/Chicago (CDT, UTC-5)
    const p = datedRunJsonPath('/logs', now, 'America/Chicago');
    assert.equal(path.basename(p), 'auto-apply-2026-09-04-0707.json');
  });

  test('a fresh path is written as-is', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-json-test-'));
    try {
      const base = path.join(dir, 'auto-apply-2026-09-04-0707.json');
      const written = writeRunJsonNoOverwrite(base, { ok: true });
      assert.equal(written, base);
      assert.deepEqual(JSON.parse(fs.readFileSync(written, 'utf8')), { ok: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a same-minute collision never overwrites the earlier file -- gets a -2 suffix instead', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-json-test-'));
    try {
      const base = path.join(dir, 'auto-apply-2026-09-04-0707.json');
      writeRunJsonNoOverwrite(base, { run: 1 });
      const second = writeRunJsonNoOverwrite(base, { run: 2 });
      assert.equal(second, path.join(dir, 'auto-apply-2026-09-04-0707-2.json'));
      assert.deepEqual(JSON.parse(fs.readFileSync(base, 'utf8')), { run: 1 }); // untouched
      assert.deepEqual(JSON.parse(fs.readFileSync(second, 'utf8')), { run: 2 });
      const third = writeRunJsonNoOverwrite(base, { run: 3 });
      assert.equal(third, path.join(dir, 'auto-apply-2026-09-04-0707-3.json'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runLifecycle + createFinish: every terminal exit writes a phase:"done" summary (spec-adversary fix)', () => {
  /** A createFinish() wired to a temp directory, with process.exit and closePool both stubbed out so the
   * test process is never actually terminated. Returns { finish, latestFile, logDir, exitCodes }. */
  function makeFinishHarness(dir) {
    const summary = { ok: null, phase: 'preparing', started_at: '2026-09-04T11:55:00.000Z', dry_run: false, warnings: [], prepare: null, select: null, applied: [] };
    const latestFile = path.join(dir, 'auto-apply-latest.json');
    const exitCodes = [];
    const finish = createFinish({
      summary, summaryFile: latestFile, logDir: dir, now: new Date('2026-09-04T12:07:00.000Z'),
      timezone: 'America/Chicago', jsonArg: undefined, log: () => {},
      closePoolFn: async () => {}, exitFn: (code) => { exitCodes.push(code); },
    });
    return { summary, finish, latestFile, dir, exitCodes };
  }

  test('locked_exit_writes_terminal_latest_and_dated_json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-lifecycle-test-'));
    try {
      const { summary, finish, latestFile, exitCodes } = makeFinishHarness(dir);
      await runLifecycle(async () => {
        throw new AutoApplyLockedError('could not acquire the advisory lock before the deadline');
      }, { summary, finish, log: () => {} });

      assert.deepEqual(exitCodes, [2]);
      assert.equal(summary.phase, 'done');
      assert.equal(summary.outcome, 'locked');
      assert.equal(summary.ok, false);

      const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
      assert.equal(latest.phase, 'done');
      assert.equal(latest.outcome, 'locked');

      const datedFiles = fs.readdirSync(dir).filter((f) => f.startsWith('auto-apply-2026-09-04-'));
      assert.equal(datedFiles.length, 1);
      const dated = JSON.parse(fs.readFileSync(path.join(dir, datedFiles[0]), 'utf8'));
      assert.equal(dated.phase, 'done');
      assert.equal(dated.outcome, 'locked');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('uncaught_error_writes_terminal_state_with_outcome_error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-lifecycle-test-'));
    try {
      const { summary, finish, latestFile, exitCodes } = makeFinishHarness(dir);
      await runLifecycle(async () => {
        throw new Error('boom: something in prepare/select/apply threw');
      }, { summary, finish, log: () => {} });

      assert.deepEqual(exitCodes, [1]);
      assert.equal(summary.phase, 'done');
      assert.equal(summary.outcome, 'error');
      assert.equal(summary.ok, false);
      assert.match(summary.error.message, /boom: something in prepare\/select\/apply threw/);

      const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
      assert.equal(latest.phase, 'done');
      assert.equal(latest.outcome, 'error');
      assert.match(latest.error.message, /boom/);

      const datedFiles = fs.readdirSync(dir).filter((f) => f.startsWith('auto-apply-2026-09-04-'));
      assert.equal(datedFiles.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('normal completion (body calls finish itself) is untouched by runLifecycle -- no outcome is forced', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-lifecycle-test-'));
    try {
      const { summary, finish, latestFile, exitCodes } = makeFinishHarness(dir);
      await runLifecycle(async () => {
        summary.ok = true;
        summary.outcome = 'ok';
        await finish(0);
      }, { summary, finish, log: () => {} });

      assert.deepEqual(exitCodes, [0]);
      assert.equal(summary.outcome, 'ok');
      const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
      assert.equal(latest.outcome, 'ok');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a same-minute collision on the dated file still succeeds (a -2 file appears), never throws out of runLifecycle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-lifecycle-test-'));
    try {
      // Pre-seed the dated file this run's own createFinish() will target (America/Chicago local time,
      // 07:07 for the 12:07 UTC `now` makeFinishHarness uses), forcing a -2 collision.
      fs.writeFileSync(path.join(dir, 'auto-apply-2026-09-04-0707.json'), '{}\n');
      const { summary, finish, exitCodes } = makeFinishHarness(dir);
      await runLifecycle(async () => {
        throw new AutoApplyLockedError('locked');
      }, { summary, finish, log: () => {} });
      assert.deepEqual(exitCodes, [2]);
      assert.ok(fs.existsSync(path.join(dir, 'auto-apply-2026-09-04-0707-2.json')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Residual gap fixed here (spec-adversary finding on the follow-up PR): the apply exclusion gate config
  // load used to run BEFORE runLifecycle was ever entered, in its own try/catch that only handled
  // CONFIG_INVALID and bare-rethrew anything else -- that bare rethrow escaped runLifecycle entirely and
  // fell to main().catch() at the bottom of bin/auto-apply.js, which never calls finish(), leaving
  // latest.json stuck at a non-'done' phase and skipping the dated run JSON. These two tests replicate the
  // exact try/catch bin/auto-apply.js now runs as the FIRST statements inside runLifecycle's own body (a
  // fake loadExclusionConfig stands in for the real one, since it is not itself an injectable seam) to
  // prove both outcomes now reach a terminal, phase:'done' summary either way.
  test('exclusion_config_load_error_writes_terminal_state_with_outcome_error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-lifecycle-test-'));
    try {
      const { summary, finish, latestFile, exitCodes } = makeFinishHarness(dir);
      // Simulates loadExclusionConfig() throwing something OTHER than CONFIG_INVALID -- e.g. a filesystem
      // permission error, or any other unexpected failure reading config/apply-exclusions.json.
      const loadExclusionConfigFn = () => { throw new JobSearchError('DB_UNAVAILABLE', 'disk read failed'); };
      await runLifecycle(async () => {
        let exclusionConfig;
        try {
          exclusionConfig = loadExclusionConfigFn();
        } catch (err) {
          const f = errFields(err);
          if (f.err_code !== 'CONFIG_INVALID') throw err;
          Object.assign(summary, { ok: false, no_apply: { file: 'config/apply-exclusions.json', message: f.err_message } });
          await finish(1);
          return;
        }
        void exclusionConfig;
        await finish(0); // unreached in this test -- the fake always throws
      }, { summary, finish, log: () => {} });

      assert.deepEqual(exitCodes, [1]);
      assert.equal(summary.phase, 'done');
      assert.equal(summary.outcome, 'error');
      assert.equal(summary.ok, false);
      assert.equal(summary.no_apply, undefined); // never conflated with the CONFIG_INVALID outcome
      assert.match(summary.error.message, /disk read failed/);

      const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
      assert.equal(latest.phase, 'done');
      assert.equal(latest.outcome, 'error');

      const datedFiles = fs.readdirSync(dir).filter((f) => f.startsWith('auto-apply-2026-09-04-'));
      assert.equal(datedFiles.length, 1);
      const dated = JSON.parse(fs.readFileSync(path.join(dir, datedFiles[0]), 'utf8'));
      assert.equal(dated.phase, 'done');
      assert.equal(dated.outcome, 'error');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('config_invalid_still_writes_terminal_state', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-apply-lifecycle-test-'));
    try {
      const { summary, finish, latestFile, exitCodes } = makeFinishHarness(dir);
      const loadExclusionConfigFn = () => { throw new JobSearchError('CONFIG_INVALID', 'apply-exclusions.json missing or unreadable: config/apply-exclusions.json'); };
      await runLifecycle(async () => {
        let exclusionConfig;
        try {
          exclusionConfig = loadExclusionConfigFn();
        } catch (err) {
          const f = errFields(err);
          if (f.err_code !== 'CONFIG_INVALID') throw err;
          Object.assign(summary, { ok: false, no_apply: { file: 'config/apply-exclusions.json', message: f.err_message } });
          await finish(1);
          return;
        }
        void exclusionConfig;
        await finish(0); // unreached in this test -- the fake always throws
      }, { summary, finish, log: () => {} });

      // Behavior identical to before this fix: exit 1, no_apply set with the file/message, outcome/error
      // NEVER set (CONFIG_INVALID stays its own distinct path, never conflated with the generic 'error'
      // outcome) -- but it now ALSO reaches a terminal record, which is the actual point of this test.
      assert.deepEqual(exitCodes, [1]);
      assert.equal(summary.phase, 'done');
      assert.equal(summary.ok, false);
      assert.equal(summary.outcome, undefined);
      assert.equal(summary.error, undefined);
      assert.match(summary.no_apply.message, /apply-exclusions\.json missing or unreadable/);
      assert.equal(summary.no_apply.file, 'config/apply-exclusions.json');

      const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
      assert.equal(latest.phase, 'done');
      assert.equal(latest.ok, false);
      assert.ok(latest.no_apply);

      const datedFiles = fs.readdirSync(dir).filter((f) => f.startsWith('auto-apply-2026-09-04-'));
      assert.equal(datedFiles.length, 1);
      const dated = JSON.parse(fs.readFileSync(path.join(dir, datedFiles[0]), 'utf8'));
      assert.equal(dated.phase, 'done');
      assert.ok(dated.no_apply);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runSingleApplication: --application re-drive (submit-on-resume spec section 4, amendments A1-A3)', () => {
  const CO = `ZZ-TEST-AUTOAPPLYSINGLE-${process.pid}`;
  const LONG_DESCRIPTION = 'A senior technology leadership role. '.repeat(20);
  const FLOORS = { texas_or_remote: 225000, relocation: 275000 };
  /** @type {pg.Client} */
  let client;
  /** @type {string} */
  let outputRoot;
  /** @type {number[]} */
  const listingIds = [];

  /** @param {Partial<{ company: string, companyNorm: string, locationNorm: string, fitScore: number|null, salaryMax: number|null, salaryPeriod: string|null, salaryRaw: string|null, applyAts: string, applyConfidence: string, applyEasyOnly: boolean, status: string|null, description: string|null }>} o */
  async function insertListing(o = {}) {
    const n = Math.floor(Math.random() * 1e9);
    const r = await client.query(
      `INSERT INTO ic_job_listings (
         title, company, source, external_id, record_kind, company_norm, title_norm, location_norm,
         dedup_hash, last_seen, description, fit_score, salary_max, salary_period, salary_raw,
         apply_url, apply_ats, apply_ats_confidence, apply_easy_only, status
       ) VALUES (
         'AutoApply Single Test', $1, $2, $3, 'listing', $4, $5, $6, $7, now(), $8, $9, $10, $11, $12,
         $13, $14, $15, $16, $17
       ) RETURNING id`,
      [
        o.company ?? CO, `zz-test-autoapplysingle-${process.pid}`, `zz-test-autoapplysingle-${process.pid}:${n}`,
        o.companyNorm ?? `zzautoapplysingleco${n}`, `zzautoapplysinglerole${n}`, o.locationNorm ?? 'country-us',
        `zz-autoapplysingle-hash-${n}`, o.description === undefined ? LONG_DESCRIPTION : o.description,
        o.fitScore === undefined ? 90 : o.fitScore, o.salaryMax ?? null, o.salaryPeriod ?? null, o.salaryRaw ?? null,
        'https://boards.greenhouse.io/acme/jobs/1', o.applyAts ?? 'greenhouse', o.applyConfidence ?? 'exact',
        o.applyEasyOnly ?? false, o.status ?? null,
      ],
    );
    const id = Number(r.rows[0].id);
    listingIds.push(id);
    return id;
  }

  /** @param {number} listingId @param {{ state?: string, pendingQuestion?: unknown, resumeDocId?: number|null }} [o] */
  async function seedApplication(listingId, o = {}) {
    const cols = ['listing_id', 'state'];
    const vals = [listingId, o.state ?? 'drafting'];
    const placeholders = ['$1', '$2'];
    let i = 2;
    if (o.pendingQuestion !== undefined) { i += 1; cols.push('pending_question'); vals.push(JSON.stringify(o.pendingQuestion)); placeholders.push(`$${i}::jsonb`); }
    if (o.resumeDocId !== undefined) { i += 1; cols.push('resume_doc_id'); vals.push(o.resumeDocId); placeholders.push(`$${i}`); }
    const r = await client.query(`INSERT INTO ic_job_applications (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING id`, vals);
    return Number(r.rows[0].id);
  }

  /** @param {number} listingId @param {string} relPath */
  async function insertDocument(listingId, relPath) {
    const r = await client.query(`INSERT INTO ic_job_documents (listing_id, kind, rel_path, actor) VALUES ($1, 'resume', $2, 'mcp') RETURNING id`, [listingId, relPath]);
    return Number(r.rows[0].id);
  }

  function writeResumeFile(relPath, bytes = 'fake-resume-bytes') {
    const abs = path.join(outputRoot, 'output', relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }

  async function cleanup() {
    if (listingIds.length === 0) return;
    await client.query('DELETE FROM ic_job_application_events WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
    await client.query('DELETE FROM ic_job_applications WHERE listing_id = ANY($1::int[])', [listingIds]);
    await client.query('DELETE FROM ic_job_documents WHERE listing_id = ANY($1::int[])', [listingIds]);
    await client.query('DELETE FROM ic_job_events WHERE listing_id = ANY($1::int[])', [listingIds]);
    await client.query('DELETE FROM ic_followups WHERE listing_id = ANY($1::int[])', [listingIds]);
    await client.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [listingIds]);
    listingIds.length = 0;
  }

  before(async () => {
    client = new pg.Client(pgConnectionConfig());
    await client.connect();
    await ensureAuxSchema(client);
    await cleanup();
    outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsearch-autoapplysingle-'));
    fs.mkdirSync(path.join(outputRoot, 'output', 'resumes'), { recursive: true });
  });
  after(async () => {
    await cleanup();
    await client.end();
    await closePool();
    fs.rmSync(outputRoot, { recursive: true, force: true });
  });

  /** A fake resumeRunner that mimics the real one's DB side effect (link a resume doc, flip docs_ready)
   * so approve() downstream has something real to hash -- never spawns a claude CLI. */
  function fakeResumeRunnerSucceeds() {
    return {
      run: async (applicationId, listingId) => {
        const relPath = `resumes/App ${applicationId}.docx`;
        writeResumeFile(relPath);
        const docId = await insertDocument(listingId, relPath);
        await client.query(`UPDATE ic_job_applications SET state = 'docs_ready', resume_doc_id = $2, updated_at = now() WHERE id = $1`, [applicationId, docId]);
        return { ok: true, markdownPath: 'output/markdown/fake.md' };
      },
    };
  }

  function baseSingleDeps(overrides = {}) {
    return {
      withClientFn: withClient,
      resumeRunner: fakeResumeRunnerSucceeds(),
      reviewRunner: { run: async () => ({ ok: true, verdict: 'PASS' }) },
      runWorker: async () => ({ ok: true, status: 'submitted' }),
      outputRoot: path.join(outputRoot, 'output'),
      env: {},
      log: () => {},
      config: {
        autoApply: { fitFloor: 60, floors: FLOORS, atsAllow: ['greenhouse'], dailyCap: 5 },
        adapters: { run: { timezone: 'America/Chicago' } },
        configDir: outputRoot,
      },
      now: new Date(),
      exclusionConfig: { blockedCompanies: [...BUILT_IN_BLOCKED], appliedHistory: [] },
      ...overrides,
    };
  }

  test('a state outside drafting/needs_human/docs_ready is refused with state_<state>, no gate checks run', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'submitted' });
    const r = await runSingleApplication(appId, baseSingleDeps());
    assert.equal(r.outcome, 'refused');
    assert.equal(r.reason, 'state_submitted');
  });

  test('unblock Item 1: an approved application routes through the approved driver for that one id', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'approved' });
    /** @type {any[]} */
    const calls = [];
    const r = await runSingleApplication(appId, baseSingleDeps({
      runApprovedDriverFn: async (/** @type {any} */ o) => { calls.push(o.onlyId); return { results: [{ applicationId: appId, outcome: 'drove_ok' }], counts: {}, reroute: null }; },
    }));
    assert.deepEqual(calls, [appId]);
    assert.equal(r.outcome, 'approved_driver');
    assert.equal(/** @type {any} */ (r).driver.results[0].outcome, 'drove_ok');
  });

  test('needs_human with a non-resume_failed kind is refused pointing at /apply-answer, never re-runs the resume runner', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'needs_human', pendingQuestion: { kind: 'question', label: 'What is your notice period?' } });
    let resumeCalled = false;
    const r = await runSingleApplication(appId, baseSingleDeps({ resumeRunner: { run: async () => { resumeCalled = true; return { ok: true }; } } }));
    assert.equal(r.outcome, 'refused');
    assert.equal(r.reason, 'needs_human_not_resume_failed');
    assert.match(r.message, /apply-answer/);
    assert.equal(resumeCalled, false);
    const row = await getApplication(client, appId);
    assert.equal(row.state, 'needs_human', 'never transitioned when refused');
  });

  test('chain-park spec D2: a legacy blocked resume-runner park is still refused, and the message points to dashboard Resume', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'needs_human', pendingQuestion: { kind: 'blocked', label: 'Resume drafting stopped: docx_exists' } });
    await client.query(`UPDATE ic_job_applications SET error = 'docx_exists' WHERE id = $1`, [appId]);
    let resumeCalled = false;
    const r = await runSingleApplication(appId, baseSingleDeps({ resumeRunner: { run: async () => { resumeCalled = true; return { ok: true }; } } }));
    assert.equal(r.outcome, 'refused');
    assert.equal(r.reason, 'needs_human_not_resume_failed');
    assert.match(r.message, /Resume on the dashboard/);
    assert.equal(resumeCalled, false);
    assert.equal((await getApplication(client, appId)).state, 'needs_human');
  });

  test('resume gate R3: an application an assisted run clicked Next on is never re-driven, in any re-drivable state', async () => {
    for (const [state, pq] of /** @type {[string, any][]} */ ([['needs_human', { kind: 'resume_failed', label: 'x' }], ['failed', null], ['drafting', null], ['docs_ready', null]])) {
      const listingId = await insertListing();
      const appId = await seedApplication(listingId, { state, pendingQuestion: pq ?? undefined });
      await recordAssistedNextClick(client, appId);
      let resumeCalled = false;
      let workerCalled = false;
      const r = await runSingleApplication(appId, baseSingleDeps({
        resumeRunner: { run: async () => { resumeCalled = true; return { ok: true }; } },
        runWorker: async () => { workerCalled = true; return { ok: true, status: 'submitted' }; },
      }));
      assert.equal(r.outcome, 'refused', state);
      assert.equal(r.reason, 'requires_human_retry', state);
      assert.equal(resumeCalled, false, state);
      assert.equal(workerCalled, false, state);
      assert.equal((await getApplication(client, appId)).state, state, `${state} never transitioned`);
    }
  });

  test('resume gate R3 race: a marker recorded after the pre-check is caught under the row lock (failed, needs_human, docs_ready)', async () => {
    for (const [state, pq] of /** @type {[string, any][]} */ ([['failed', null], ['needs_human', { kind: 'resume_failed', label: 'x' }], ['docs_ready', null]])) {
      const listingId = await insertListing();
      const appId = await seedApplication(listingId, { state, pendingQuestion: pq ?? undefined });
      let workerCalled = false;
      let resumeCalled = false;
      const r = await runSingleApplication(appId, baseSingleDeps({
        // The pre-check reads "no marker", then the marker lands before the mutation takes the row lock.
        hasPartialDraftFn: async () => { await recordAssistedNextClick(client, appId); return false; },
        resumeRunner: { run: async () => { resumeCalled = true; return { ok: false, reason: 'not expected' }; } },
        runWorker: async () => { workerCalled = true; return { ok: true, status: 'submitted' }; },
      }));
      assert.equal(r.outcome, 'refused', state);
      assert.equal(r.reason, 'requires_human_retry', state);
      assert.equal(workerCalled, false, state);
      assert.equal(resumeCalled, false, state);
      assert.equal((await getApplication(client, appId)).state, state, `${state} never transitioned`);
    }
  });

  test('the apply exclusion gate refuses a blocked-employer listing (amendment A1), excludeApplicationId set so it is never "already applied" against itself', async () => {
    const listingId = await insertListing({ company: 'Immunotec Research', companyNorm: 'immunotec research' });
    const appId = await seedApplication(listingId, { state: 'drafting' });
    const r = await runSingleApplication(appId, baseSingleDeps());
    assert.equal(r.outcome, 'refused');
    assert.equal(r.reason, 'exclusion_blocked_company');
  });

  test('the same salary/hourly classification auto-apply-select.js uses refuses hourly pay (amendment A1)', async () => {
    const listingId = await insertListing({ salaryPeriod: 'hour' });
    const appId = await seedApplication(listingId, { state: 'drafting' });
    const r = await runSingleApplication(appId, baseSingleDeps());
    assert.equal(r.outcome, 'refused');
    assert.equal(r.reason, 'hourly_pay');
  });

  test('the same classification refuses salary below the resolved floor', async () => {
    const listingId = await insertListing({ locationNorm: 'country-us', salaryMax: 100000 });
    const appId = await seedApplication(listingId, { state: 'drafting' });
    const r = await runSingleApplication(appId, baseSingleDeps());
    assert.equal(r.outcome, 'refused');
    assert.equal(r.reason, 'salary_below_floor');
  });

  test('checkApplicationBlockers refuses a closed listing status', async () => {
    const listingId = await insertListing({ status: 'lost' });
    const appId = await seedApplication(listingId, { state: 'drafting' });
    const r = await runSingleApplication(appId, baseSingleDeps());
    assert.equal(r.outcome, 'refused');
    assert.match(r.reason, /"lost"/);
  });

  test('the daily cap refuses when already exhausted, exit-code-0-shaped outcome (never a throw)', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'drafting' });
    const r = await runSingleApplication(appId, baseSingleDeps({
      config: { autoApply: { fitFloor: 60, floors: FLOORS, atsAllow: ['greenhouse'], dailyCap: 2 }, adapters: { run: { timezone: 'America/Chicago' } }, configDir: outputRoot },
      countAutoApprovedTodayFn: async () => 2,
    }));
    assert.equal(r.outcome, 'refused');
    assert.equal(r.reason, 'daily_cap');
  });

  test('re-drive from drafting: runs the resume runner, review (advisory), approve, worker -> applied', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'drafting' });
    const r = await runSingleApplication(appId, baseSingleDeps());
    assert.equal(r.outcome, 'applied');
    assert.equal(r.review_verdict, 'PASS');
    const row = await getApplication(client, appId);
    assert.equal(row.state, 'approved');
  });

  test('re-drive from needs_human (kind resume_failed): transitions to drafting first (actor cli), then runs normally -> applied', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, {
      state: 'needs_human', pendingQuestion: { kind: 'resume_failed', label: 'Resume drafting failed: timeout' },
    });
    const r = await runSingleApplication(appId, baseSingleDeps());
    assert.equal(r.outcome, 'applied');
    const events = await client.query(`SELECT from_state, to_state, actor FROM ic_job_application_events WHERE application_id = $1 ORDER BY id ASC`, [appId]);
    const parkClearEvent = events.rows.find((e) => e.from_state === 'needs_human' && e.to_state === 'drafting');
    assert.ok(parkClearEvent, 'needs_human -> drafting transition recorded');
    assert.equal(parkClearEvent.actor, 'cli');
  });

  test('re-drive from needs_human (resume_failed) with a document ALREADY linked: shortcuts straight to docs_ready, never re-runs the resume runner', async () => {
    const listingId = await insertListing();
    const relPath = 'resumes/Already Linked.docx';
    writeResumeFile(relPath);
    const docId = await insertDocument(listingId, relPath);
    const appId = await seedApplication(listingId, {
      state: 'needs_human', pendingQuestion: { kind: 'resume_failed', label: 'Resume drafting failed: approve_failed' }, resumeDocId: docId,
    });
    await client.query(`UPDATE ic_job_applications SET review_verdict = 'PASS' WHERE id = $1`, [appId]);
    let resumeCalled = false;
    const r = await runSingleApplication(appId, baseSingleDeps({ resumeRunner: { run: async () => { resumeCalled = true; return { ok: false }; } } }));
    assert.equal(resumeCalled, false, 'the resume runner is never invoked when a document is already linked');
    assert.equal(r.outcome, 'applied');
    // No fresh markdown from this run -- review never ran; the persisted PASS on the linked doc is what approved.
    assert.equal(r.review_verdict, 'PASS');
  });

  test('review gate: a linked doc with NO persisted verdict (or a persisted FAIL) parks at docs_ready, nothing approved, no cap slot', async () => {
    for (const persisted of [null, 'FAIL']) {
      const listingId = await insertListing();
      const relPath = `resumes/Gate ${String(persisted)}.docx`;
      writeResumeFile(relPath);
      const docId = await insertDocument(listingId, relPath);
      const appId = await seedApplication(listingId, { state: 'docs_ready', resumeDocId: docId });
      if (persisted) await client.query(`UPDATE ic_job_applications SET review_verdict = $2 WHERE id = $1`, [appId, persisted]);
      let workerCalled = false;
      const r = await runSingleApplication(appId, baseSingleDeps({ runWorker: async () => { workerCalled = true; return { ok: true, status: 'submitted' }; } }));
      assert.equal(r.outcome, 'review_parked', String(persisted));
      assert.equal(r.review_verdict, persisted);
      assert.equal(workerCalled, false);
      assert.equal((await getApplication(client, appId)).state, 'docs_ready');
      const ev = await client.query(`SELECT 1 FROM ic_job_application_events WHERE application_id = $1 AND to_state = 'approved'`, [appId]);
      assert.equal(ev.rowCount, 0, 'no approved transition, so no cap slot');
    }
  });

  test('review gate: PASS on resume A, then resume B linked while drafting: verdict cleared, re-drive parks review_parked and never submits B', async () => {
    const listingId = await insertListing();
    const relA = 'resumes/Stale A.docx';
    const relB = 'resumes/Stale B.docx';
    writeResumeFile(relA);
    writeResumeFile(relB);
    const docA = await insertDocument(listingId, relA);
    const docB = await insertDocument(listingId, relB);
    const appId = await seedApplication(listingId, { state: 'drafting' });
    await onDocumentLinkedForApplication(client, appId, listingId, 'resume', docA, { actor: 'mcp' });
    await client.query(`UPDATE ic_job_applications SET review_verdict = 'PASS' WHERE id = $1`, [appId]);
    await client.query(`UPDATE ic_job_applications SET state = 'drafting' WHERE id = $1`, [appId]);
    await onDocumentLinkedForApplication(client, appId, listingId, 'resume', docB, { actor: 'mcp' });
    assert.equal((await getApplication(client, appId)).review_verdict, null);
    let workerCalled = false;
    const r = await runSingleApplication(appId, baseSingleDeps({ runWorker: async () => { workerCalled = true; return { ok: true, status: 'submitted' }; } }));
    assert.equal(r.outcome, 'review_parked');
    assert.equal(workerCalled, false);
    assert.equal((await getApplication(client, appId)).state, 'docs_ready');
  });

  test('review gate: a fresh review FAIL during re-drive parks; assistedRedrive (owner-driven) stays ungated', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'drafting' });
    const r = await runSingleApplication(appId, baseSingleDeps({ reviewRunner: { run: async () => ({ ok: true, verdict: 'FAIL', reason: 'bad' }) } }));
    assert.equal(r.outcome, 'review_parked');
    assert.equal(r.review_reason, 'bad');
    assert.equal((await getApplication(client, appId)).state, 'docs_ready');

    const listingId2 = await insertListing();
    const appId2 = await seedApplication(listingId2, { state: 'drafting' });
    await client.query(`UPDATE ic_job_applications SET ats_type = 'linkedin_easy' WHERE id = $1`, [appId2]);
    const r2 = await runSingleApplication(appId2, baseSingleDeps({ classifyCandidateFn: () => 'easy_apply_assisted', reviewRunner: { run: async () => ({ ok: true, verdict: 'FAIL', reason: 'bad' }) } }));
    assert.equal(r2.outcome, 'applied');
    assert.equal((await getApplication(client, appId2)).state, 'approved');
  });

  test('re-drive from docs_ready: skips the resume runner AND review entirely, still approves and submits', async () => {
    const listingId = await insertListing();
    const relPath = 'resumes/Already Docs Ready.docx';
    writeResumeFile(relPath);
    const docId = await insertDocument(listingId, relPath);
    const appId = await seedApplication(listingId, { state: 'docs_ready', resumeDocId: docId });
    await client.query(`UPDATE ic_job_applications SET review_verdict = 'PASS' WHERE id = $1`, [appId]);
    let resumeCalled = false;
    let reviewCalled = false;
    const r = await runSingleApplication(appId, baseSingleDeps({
      resumeRunner: { run: async () => { resumeCalled = true; return { ok: false }; } },
      reviewRunner: { run: async () => { reviewCalled = true; return { ok: true, verdict: 'PASS' }; } },
    }));
    assert.equal(resumeCalled, false);
    assert.equal(reviewCalled, false);
    assert.equal(r.outcome, 'applied');
    assert.equal(r.review_verdict, 'PASS');
  });

  test('a resume-runner failure on re-drive is reported as resume_failed with review fields null', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'drafting' });
    const r = await runSingleApplication(appId, baseSingleDeps({
      resumeRunner: { run: async () => ({ ok: false, reason: 'no_description' }) },
    }));
    assert.equal(r.outcome, 'resume_failed');
    assert.equal(r.reason, 'no_description');
    assert.equal(r.review_verdict, null);
    assert.equal(r.review_reason, null);
  });

  test('a review-runner throw during re-drive yields no verdict, which parks (not a PASS)', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'drafting' });
    const r = await runSingleApplication(appId, baseSingleDeps({
      reviewRunner: { run: async () => { throw new Error('review-cv crashed'); } },
    }));
    assert.equal(r.outcome, 'review_parked');
    assert.equal(r.review_verdict, null);
  });

  test('a nonexistent application id is refused, never throws', async () => {
    const r = await runSingleApplication(999999999, baseSingleDeps());
    assert.equal(r.outcome, 'refused');
    assert.equal(r.reason, 'not_found');
  });

  // dailyCap: 1000 in these four tests (instead of baseSingleDeps' default 5): several earlier tests in
  // this SAME describe block already reach 'applied' (each recording one real actor:'auto' approved event
  // in this file's own real, freshly-bootstrapped test database), so by the time these run, the default
  // cap of 5 is already exhausted and a real (not stubbed) countAutoApprovedTodayFn would refuse every one
  // of them with daily_cap before ever reaching Chrome/the worker -- none of these tests are testing the
  // cap gate itself (test 'the daily cap refuses...' above already covers that), so they raise it out of
  // the way instead of stubbing countAutoApprovedTodayFn, keeping the real cap-counting code path exercised
  // end to end.
  const HIGH_CAP_CONFIG = { autoApply: { fitFloor: 60, floors: FLOORS, atsAllow: ['greenhouse'], dailyCap: 1000 }, adapters: { run: { timezone: 'America/Chicago' } }, configDir: '' };

  test('single-path-chrome fix: launches scan Chrome exactly once, before the worker call, and never for a refused re-drive', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'drafting' });
    /** @type {string[]} */
    const order = [];
    const r = await runSingleApplication(appId, baseSingleDeps({
      config: { ...HIGH_CAP_CONFIG, configDir: outputRoot },
      launchChromeFn: async () => { order.push('chrome'); return { port: 9333 }; },
      runWorker: async () => { order.push('worker'); return { ok: true, status: 'submitted' }; },
    }));
    assert.equal(r.outcome, 'applied');
    assert.deepEqual(order, ['chrome', 'worker'], 'Chrome is launched before the worker runs');

    // A refused re-drive (gate failure, no worker step) never launches Chrome at all.
    let chromeCalled = false;
    const blockedListingId = await insertListing({ company: 'Immunotec Research', companyNorm: 'immunotec research' });
    const blockedAppId = await seedApplication(blockedListingId, { state: 'drafting' });
    const refused = await runSingleApplication(blockedAppId, baseSingleDeps({
      config: { ...HIGH_CAP_CONFIG, configDir: outputRoot },
      launchChromeFn: async () => { chromeCalled = true; return { port: 9333 }; },
    }));
    assert.equal(refused.outcome, 'refused');
    assert.equal(chromeCalled, false, 'Chrome is never launched for a gate refusal');
  });

  test('single-path-chrome fix: a Chrome launch failure warns and proceeds -- the worker still runs and the outcome still reaches applied', async () => {
    const listingId = await insertListing();
    const appId = await seedApplication(listingId, { state: 'drafting' });
    let workerCalled = false;
    const r = await runSingleApplication(appId, baseSingleDeps({
      config: { ...HIGH_CAP_CONFIG, configDir: outputRoot },
      launchChromeFn: async () => { throw new Error('cannot connect to scan Chrome at the configured SCAN_CDP_URL'); },
      runWorker: async () => { workerCalled = true; return { ok: true, status: 'submitted' }; },
    }));
    assert.equal(workerCalled, true, 'a Chrome launch failure never blocks the worker');
    assert.equal(r.outcome, 'applied');
    assert.equal(r.warnings.length, 1);
    assert.equal(r.warnings[0].code, 'CHROME_LAUNCH_FAILED');
    assert.match(r.warnings[0].err_message, /cannot connect to scan Chrome/);
  });

  test('re-drive from failed: retry() moves failed -> approved directly (actor cli), skips resume runner AND review entirely, still launches Chrome and calls the worker', async () => {
    const listingId = await insertListing();
    const relPath = 'resumes/Already Failed.docx';
    writeResumeFile(relPath);
    const docId = await insertDocument(listingId, relPath);
    const appId = await seedApplication(listingId, { state: 'failed', resumeDocId: docId });
    let resumeCalled = false;
    let reviewCalled = false;
    let workerCalled = false;
    let chromeCalled = false;
    const r = await runSingleApplication(appId, baseSingleDeps({
      config: { ...HIGH_CAP_CONFIG, configDir: outputRoot },
      resumeRunner: { run: async () => { resumeCalled = true; return { ok: false }; } },
      reviewRunner: { run: async () => { reviewCalled = true; return { ok: true, verdict: 'PASS' }; } },
      runWorker: async () => { workerCalled = true; return { ok: true, status: 'submitted' }; },
      launchChromeFn: async () => { chromeCalled = true; return { port: 9333 }; },
    }));
    assert.equal(resumeCalled, false, 'the resume runner is never invoked for a failed re-drive -- the document is already linked');
    assert.equal(reviewCalled, false, 'review never runs when the resume runner did not just produce fresh markdown');
    assert.equal(workerCalled, true);
    assert.equal(chromeCalled, true);
    assert.equal(r.outcome, 'applied');
    assert.equal(r.review_verdict, null);
    const row = await getApplication(client, appId);
    assert.equal(row.state, 'approved', 'retry() lands directly on approved, never docs_ready/approve() again');
    const events = await client.query(`SELECT from_state, to_state, actor FROM ic_job_application_events WHERE application_id = $1 ORDER BY id ASC`, [appId]);
    const retryEvent = events.rows.find((e) => e.from_state === 'failed' && e.to_state === 'approved');
    assert.ok(retryEvent, 'failed -> approved retry event recorded');
    assert.equal(retryEvent.actor, 'cli', 'cap-counting choice: the retry is recorded as actor cli, never auto -- see this PR body');
  });

  test('re-drive from failed: cap accounting -- retry is recorded as actor cli, so countAutoApprovedToday does not double-count an application already approved by auto today', async () => {
    // Baseline read BEFORE seeding this test's own event, rather than asserting a hardcoded count: earlier
    // tests in this same describe block already recorded their own real actor:'auto' approved events
    // today in this file's own freshly-bootstrapped test database, so the true starting count here is
    // whatever those left behind, not zero.
    const baseline = await countAutoApprovedToday(client, new Date(), 'America/Chicago');
    const listingId = await insertListing();
    const relPath = 'resumes/Cap Count.docx';
    writeResumeFile(relPath);
    const docId = await insertDocument(listingId, relPath);
    const appId = await seedApplication(listingId, { state: 'failed', resumeDocId: docId });
    // Simulate the ORIGINAL auto-apply approval that happened earlier today, before this application later
    // failed at the submitting step -- exactly the history a real failed-and-retried application carries.
    await client.query(
      `INSERT INTO ic_job_application_events (application_id, kind, from_state, to_state, actor) VALUES ($1, 'state', 'docs_ready', 'approved', 'auto')`,
      [appId],
    );
    const before = await countAutoApprovedToday(client, new Date(), 'America/Chicago');
    assert.equal(before, baseline + 1);
    const r = await runSingleApplication(appId, baseSingleDeps({ config: { ...HIGH_CAP_CONFIG, configDir: outputRoot } }));
    assert.equal(r.outcome, 'applied');
    const after = await countAutoApprovedToday(client, new Date(), 'America/Chicago');
    assert.equal(after, before, 'the retry recorded actor cli, not a second auto row, so the daily-cap count is unchanged');
  });
});


describe('runPrepare: unblock Item 3 (probe order, cap 30, counted not_us) and A12', () => {
  test('a row with no usable US location is counted not_us_location, never silently dropped', async () => {
    const r = await runLinkedInPrepare({ rows: [liRow(1, { location_norm: 'absent' }), liRow(2)] });
    assert.equal(r.stats.skippedByReason.not_us_location, 1);
    assert.deepEqual(r.probed, [2]);
  });

  test('cap 30 holds: 40 eligible LinkedIn rows give exactly 30 page loads', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => liRow(i + 1));
    const r = await runLinkedInPrepare({ rows, probeRowCap: 30 });
    assert.equal(r.stats.linkedinTaken, 30);
    assert.equal(r.probed.length, 30);
    assert.equal(r.stats.skippedByReason.linkedin_cap, 10);
  });

  test('never-probed rows are counted: never_probed attempted N of M', async () => {
    const rows = [liRow(1), liRow(2, { apply_probed_at: '2026-10-01T00:00:00Z', probe_attempts: 1 }), liRow(3)];
    const r = await runLinkedInPrepare({ rows, probeRowCap: 1 });
    assert.equal(r.stats.neverProbedSeen, 2);
    assert.equal(r.stats.neverProbedAttempted, 1);
  });

  // A12's lifetime-count half (probe_attempts + 1 on load_failure) is asserted in
  // test/linkedin-button-prepare.test.js and test/linkedin-apply-persist-db.test.js; this is the per-run half.
  test('A12: a probe load failure still counts as a page load against the run cap and the budget', async () => {
    const r = await runLinkedInPrepare({ rows: [liRow(1), liRow(2)], probeRowCap: 1, probe: async () => ({ outcome: 'skipped_load_failure', branch: 'load_failure' }) });
    assert.equal(r.stats.attempted, 1);
    assert.equal(r.stats.linkedinTaken, 1, 'the failed load used the one slot; the second row is capped');
    assert.equal(r.reserves.length, 1, 'its detail was reserved before the load');
    assert.equal(r.stats.skippedByReason.skipped_load_failure, 1);
    assert.equal(r.stats.skippedByReason.linkedin_cap, 1);
  });

  test('the candidate query puts never-probed rows first, ahead of a higher-fit re-probe (real DB)', async () => {
    const client = new pg.Client(pgConnectionConfig());
    await client.connect();
    const co = `ZZ-PROBE-ORDER-${process.pid}`;
    /** @type {number[]} */
    const ids = [];
    try {
      for (const [fit, probedAt] of /** @type {Array<[number, string|null]>} */ ([[100, '2026-09-01T00:00:00Z'], [99, null]])) {
        const n = Math.floor(Math.random() * 1e9);
        const r = await client.query(
          `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen, url, url_normalized, fit_score, apply_probed_at)
           VALUES ('Probe Order', $1, 'linkedin', $2, 'listing', $3, 'probe order', 'country-us', $4, now(), $5, $5, $6, $7) RETURNING id`,
          [co, `zz-probe-order:${n}`, `zz probe order ${n}`, `zz-probe-order-${n}`, `https://www.linkedin.com/jobs/view/${n}/`, fit, probedAt],
        );
        ids.push(Number(r.rows[0].id));
      }
      /** @type {number[]} */
      const probed = [];
      const config = {
        atsApply: { greenhouse: { hosts: ['boards.greenhouse.io'] }, lever: { hosts: [] }, smartrecruiters: { hosts: [] }, icims: { hostSuffix: 'icims.com' }, dayforce: { hostSuffix: 'dayforcehcm.com' } },
        autoApply: { reprobeAfterHours: 48, probeRowCap: 1, probeRowCapWithBrowser: 0, probeFitFloor: 99 },
        adapters: { adapters: { linkedin: { dailyPages: 40, dailyDetails: 200, maxDetailsPerRun: 60, detailDelayMs: [0, 0] } } },
      };
      await runPrepare(/** @type {any} */ (client), /** @type {any} */ (config), {
        now: new Date('2026-10-07T12:00:00Z'), dryRun: false, log: () => {}, linkedInBrowser: /** @type {any} */ ({ cap: {}, probeSession: null }),
        classifyExclusion: async () => ({ branch: 'eligible' }),
        prepareLinkedIn: async (/** @type {any} */ _c, /** @type {any} */ listing) => { probed.push(listing.id); return { outcome: 'resolved', branch: 'easy_apply' }; },
        reserveBudget: async () => ({ ok: true, remainingPages: 1, remainingDetails: 1 }),
        remainingBudget: async () => ({ details: 100, pages: 100, usedPages: 0, usedDetails: 0 }),
        breakerStatus: async () => ({ tripped: false }), sleep: async () => {},
      });
      assert.deepEqual(probed.filter((id) => ids.includes(id)), [ids[1]], 'the never-probed fit-99 row goes before the fit-100 re-probe');
    } finally {
      if (ids.length) await client.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [ids]);
      await client.end();
    }
  });
});

describe('applyOneCandidate: closed-posting check', () => {
  const row = { listingId: 1, applyAts: 'greenhouse', applyUrl: 'https://boards.greenhouse.io/acme/jobs/1' };
  /** @param {any} liveness @param {string[]} calls */
  const mk = (liveness, calls) => ({
    withClientFn: async () => { calls.push('createApplication'); return { id: 5, listing_id: 1 }; },
    resumeRunner: { run: async () => { calls.push('resume'); return { ok: false, reason: 'stop_here' }; } },
    reviewRunner: { run: async () => ({ ok: true, verdict: 'PASS' }) },
    runWorker: async () => ({ ok: true }), outputRoot: '/tmp/output', env: {}, log: (/** @type {any} */ f) => calls.push(`log:${f.evt}`), liveness,
  });
  test('closed: outcome posting_closed and createApplication is never called', async () => {
    /** @type {string[]} */
    const calls = [];
    const r = await applyOneCandidate(row, /** @type {any} */ (mk({ classify: async () => ({ cls: 'closed', signal: 'http_410', skip: true }) }, calls)));
    assert.deepEqual([r.outcome, r.listingId], ['posting_closed', 1]);
    assert.deepEqual(calls, []);
  });
  test('unknown warns and proceeds to createApplication', async () => {
    /** @type {string[]} */
    const calls = [];
    const r = await applyOneCandidate(row, /** @type {any} */ (mk({ classify: async () => ({ cls: 'unknown', signal: 'cap', skip: false }) }, calls)));
    assert.equal(r.outcome, 'resume_failed');
    assert.deepEqual(calls, ['log:auto_apply_liveness_unknown', 'createApplication', 'resume']);
  });
  test('a throwing checker warns and proceeds; no checker at all is unchanged', async () => {
    /** @type {string[]} */
    const calls = [];
    await applyOneCandidate(row, /** @type {any} */ (mk({ classify: async () => { throw new Error('x'); } }, calls)));
    assert.deepEqual(calls, ['log:auto_apply_liveness_threw', 'createApplication', 'resume']);
    /** @type {string[]} */
    const c2 = [];
    await applyOneCandidate(row, /** @type {any} */ (mk(undefined, c2)));
    assert.deepEqual(c2, ['createApplication', 'resume']);
  });
});

// Fixtures here are fake resume bytes; the stale or foreign resume content gate has its own tests
// (resume-content-gate.test.js), so these suites stand it in with an always-pass gate.
import { setGateHooksForTests } from '../src/core/resume-content-gate.js';
setGateHooksForTests({ resumeGate: () => ({ ok: true, missing: [], reason: null }), docxValid: () => true });
