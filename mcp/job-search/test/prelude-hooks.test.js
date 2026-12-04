// @ts-check
/**
 * Prelude hook wiring (PR #161 follow-up). DB-free: a fake pg client, a fake apply capability, fake
 * coordinator clock. Drives the real company_site prepare() through the hooks makePreludeHooks builds.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makePreludeHooks } from '../src/apply/prelude-hooks.js';
import { createVerifyCoordinator, setRunVerifyCoordinator, getRunVerifyCoordinator } from '../src/core/detail-verify.js';
import { companySite } from '../src/apply/adapters/company-site.js';
import { resumeAfterReroute } from '../src/apply/reroute.js';
import { JobSearchError } from '../src/core/errors.js';

afterEach(() => setRunVerifyCoordinator(null));

const CFG = { configDir: 'x', autoApply: { reroute: { enabled: true, maxPerRun: 2 }, atsAllow: ['workday'] } };
const WALL = 'Verify you are human. Just a moment... captcha';

/** Fake pg client: application in `state`, listing company Acme, records every statement. */
function fakeClient(state = 'submitting') {
  /** @type {string[]} */
  const sql = [];
  return {
    sql,
    async query(/** @type {string} */ q) {
      sql.push(q.trim().split(/\s+/).slice(0, 3).join(' '));
      if (/FROM ic_job_listings/.test(q)) return { rows: [{ id: 9, company: 'Acme', company_norm: 'acme', title: 'CTO', title_norm: 'cto', description: '', source_url: 'u' }], rowCount: 1 };
      if (/FROM ic_job_applications/.test(q)) return { rows: [{ id: 1, state, listing_id: 9, ats_type: 'company_site' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
}

/** Fake capability whose page text is served from a queue, so a wall can clear on a later read. */
function fakeCap(/** @type {{url: string, text: string}[]} */ pages) {
  let i = 0;
  const cur = () => pages[Math.min(i, pages.length - 1)];
  return {
    signal: new AbortController().signal,
    applicationId: 1,
    async pageState() { return { url: cur().url, text: cur().text, fields: [] }; },
    async readJson(/** @type {string} */ k) { const p = cur(); i++; return k === 'bodyText' ? p.text : { url: p.url }; },
    async bringToFront() {},
    async waitFor(/** @type {string} */ sel) { return /recaptcha|captcha/.test(sel) && /captcha/i.test(cur().text) ? { tagName: 'iframe' } : null; },
    async screenshot() { return { relPath: 'shot.png' }; },
  };
}

function hooks(/** @type {any} */ over = {}) {
  const client = over.client ?? fakeClient();
  return makePreludeHooks({
    client, applicationId: 1, config: CFG, log: () => {}, sleep: async () => {}, exclusionConfig: {}, freshConfig: () => CFG,
    rerouteDeps: { classifyExclusion: async () => ({ branch: 'eligible' }), rerouteAts: async () => ({}) },
    ...over,
  });
}

describe('verify wiring', () => {
  test('uses the registered run coordinator, not a second one', () => {
    const run = createVerifyCoordinator({ capFor: async () => null, sleep: async () => {}, notify: async () => {} });
    setRunVerifyCoordinator(run);
    assert.equal(getRunVerifyCoordinator(), run);
    assert.equal(hooks().verify, run);
  });

  test('a verification page waits through the coordinator, then prepare continues', async () => {
    let notified = 0;
    const verify = createVerifyCoordinator({ capFor: async () => null, sleep: async () => {}, notify: async () => { notified++; }, pollMs: 1, totalCapMs: 5 });
    const cap = fakeCap([{ url: 'https://careers.acme.example/apply', text: WALL }, { url: 'https://careers.acme.example/apply', text: 'Apply for CTO First name Email Resume' }]);
    const h = hooks({ verify });
    const r = await companySite.prepare(/** @type {any} */ (cap), /** @type {any} */ ({ applicationId: 1, applyUrl: 'https://careers.acme.example/apply', sleep: async () => {}, ...h }));
    assert.equal(notified, 1);
    assert.notEqual(r.pendingQuestion?.assisted_reason, 'captcha');
  });

  test('a coordinator timeout parks', async () => {
    const verify = createVerifyCoordinator({ capFor: async () => null, sleep: async () => {}, notify: async () => {}, pollMs: 1, totalCapMs: 3 });
    const cap = fakeCap([{ url: 'https://careers.acme.example/apply', text: WALL }]);
    const r = await companySite.prepare(/** @type {any} */ (cap), /** @type {any} */ ({ applicationId: 1, applyUrl: 'https://careers.acme.example/apply', sleep: async () => {}, ...hooks({ verify }) }));
    assert.equal(r.outcome, 'needs_human');
    assert.equal(verify.isDeferred('company_site'), true);
  });
});

describe('reroute wiring', () => {
  const WD = 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Houston/CTO_R1';

  test('a landed Workday URL invokes reroute and the write runs under the submitting state', async () => {
    /** @type {any[]} */
    const writes = [];
    const client = fakeClient();
    const h = hooks({ client, rerouteDeps: { classifyExclusion: async () => ({ branch: 'eligible' }), rerouteAts: async (/** @type {any} */ _c, /** @type {number} */ id, /** @type {any} */ o) => { writes.push({ id, ...o }); return {}; } } });
    const cap = fakeCap([{ url: WD, text: 'Apply' }]);
    const r = await companySite.prepare(/** @type {any} */ (cap), /** @type {any} */ ({ applicationId: 1, applyUrl: 'https://careers.acme.example/apply', sleep: async () => {}, ...h }));
    assert.equal(r.pendingQuestion.assisted_reason, 'rerouted');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].atsType, 'workday');
    assert.deepEqual(writes[0].fromStates, ['submitting']);
    assert.equal(client.sql.filter((s) => s === 'BEGIN').length, 1);
  });

  test('the per-run reroute cap defers instead of rerouting', async () => {
    const budget = { used: 2, max: 2 };
    const r = await hooks({ rerouteBudget: budget }).reroute({ url: WD, ats: 'workday' });
    assert.equal(r.outcome, 'deferred');
  });

  test('an ATS outside atsAllow, or a different company, parks instead of rerouting', async () => {
    const h = hooks({ freshConfig: () => ({ autoApply: { atsAllow: [] } }) });
    assert.equal((await h.reroute({ url: WD, ats: 'workday' })).reason, 'reroute_ats_not_allowed');
    const other = await hooks().reroute({ url: 'https://zzzz.wd5.myworkdayjobs.com/x/job/y', ats: 'workday' });
    assert.equal(other.reason, 'reroute_company_mismatch');
  });

  test('a row not in submitting is never rerouted', async () => {
    const r = await hooks({ client: fakeClient('needs_human') }).reroute({ url: WD, ats: 'workday' });
    assert.equal(r.outcome, 'skipped');
  });
});

describe('after a reroute', () => {
  const WD = 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Houston/CTO_R1';
  const rerouted = { assisted_reason: 'rerouted', ats: 'workday' };

  test('a successful reroute resumes the row to the driver-eligible state, not needs_human', async () => {
    /** @type {any[]} */
    const calls = [];
    const r = await resumeAfterReroute(/** @type {any} */ ({}), 1, rerouted, { resume: async (_c, id, o) => { calls.push({ id, o }); return /** @type {any} */ ({}); } });
    assert.deepEqual(r, { resumed: true, reason: null });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, 1);
  });

  test('a refused reroute (cap, atsAllow, mismatch, wrong state) never resumes', async () => {
    let resumed = 0;
    const resume = async () => { resumed++; return /** @type {any} */ ({}); };
    const outcomes = [
      await hooks({ rerouteBudget: { used: 2, max: 2 } }).reroute({ url: WD, ats: 'workday' }),
      await hooks({ freshConfig: () => ({ autoApply: { atsAllow: [] } }) }).reroute({ url: WD, ats: 'workday' }),
      await hooks().reroute({ url: 'https://zzzz.wd5.myworkdayjobs.com/x/job/y', ats: 'workday' }),
      await hooks({ client: fakeClient('needs_human') }).reroute({ url: WD, ats: 'workday' }),
    ];
    for (const o of outcomes) assert.notEqual(o.outcome, 'rerouted');
    // The adapter then parks with a non-'rerouted' reason, so the settle step leaves it parked.
    for (const reason of ['known_ats', undefined]) {
      assert.deepEqual(await resumeAfterReroute(/** @type {any} */ ({}), 1, { assisted_reason: reason }, { resume }), { resumed: false, reason: null });
    }
    assert.equal(resumed, 0);
  });

  test('a resume refusal leaves the row parked with its reason; other errors surface', async () => {
    const refuse = async () => { throw new JobSearchError('VALIDATION', 'marker', { details: { reason: 'requires_human_retry' } }); };
    assert.deepEqual(await resumeAfterReroute(/** @type {any} */ ({}), 1, rerouted, { resume: refuse }), { resumed: false, reason: 'requires_human_retry' });
    await assert.rejects(resumeAfterReroute(/** @type {any} */ ({}), 1, rerouted, { resume: async () => { throw new Error('db down'); } }), /db down/);
  });
});
