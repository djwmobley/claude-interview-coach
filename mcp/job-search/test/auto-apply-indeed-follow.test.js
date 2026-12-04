// @ts-check
/**
 * bin/auto-apply.js runPrepare: the Indeed company-site follow. Fake client (no database), fake browser (no
 * Chrome), fake lookup (no DNS), stub exclusion gate: only runPrepare's Indeed branch is exercised.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runPrepare } from '../bin/auto-apply.js';
import { createVerifyCoordinator } from '../src/core/detail-verify.js';

const START = 'https://www.indeed.com/applystart?jk=abc&from=vj';
const ATS = 'https://boards.greenhouse.io/acme/jobs/123?gh_src=x&utm=y';
const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];

function row(id, overrides = {}) {
  return {
    id, url: `https://www.indeed.com/viewjob?jk=k${id}`, url_normalized: `https://www.indeed.com/viewjob?jk=k${id}`, apply_probed_at: null,
    probe_attempts: 0, fit_score: 80, location_norm: 'country-us', source: 'indeed',
    company: 'Acme', company_norm: 'acme', title: 'CTO', title_norm: 'cto', description: 'A role.',
    salary_period: null, salary_raw: null, source_url: `https://www.indeed.com/viewjob?jk=k${id}`,
    ...overrides,
  };
}

function config(extra = {}) {
  return {
    atsApply: {
      greenhouse: { hosts: ['boards.greenhouse.io'] }, lever: { hosts: [] }, smartrecruiters: { hosts: [] },
      icims: { hostSuffix: 'icims.com' }, dayforce: { hostSuffix: 'dayforcehcm.com' },
    },
    autoApply: { reprobeAfterHours: 48, probeRowCap: 3, probeRowCapWithBrowser: 40, probeFitFloor: 0, ...extra },
    adapters: { adapters: { indeed: { delayMs: [4000, 9000] } } },
  };
}

/** @param {any[]} rows */
function fakeClient(rows) {
  /** @type {Array<{ text: string, params: any[] }>} */
  const queries = [];
  return {
    queries,
    updates: () => queries.filter((q) => /^\s*UPDATE/.test(q.text)),
    async query(/** @type {string} */ text, /** @type {any[]} */ params) {
      queries.push({ text, params });
      if (/SELECT id, url, url_normalized/.test(text)) return { rows };
      return { rows: [] };
    },
  };
}

/**
 * Fake browser: `states` maps a viewjob URL to the indeedApplyState a page would return, in row order via
 * `perRow`. Every capability call is logged in `log` in order so "starts with goto" is checkable.
 */
function fakeBrowser(o = {}) {
  /** @type {string[]} */
  const log = [];
  /** @type {any[]} */
  const raw = [];
  /** @type {any[]} */
  const args = [];
  let current = '';
  let polls = 0;
  const cap = {
    async goto(/** @type {string} */ u) { current = u; log.push(`goto:${u}`); return { status: 200, url: u, cfMitigated: null }; },
    async readJson(/** @type {string} */ name, /** @type {any} */ arg) {
      log.push(`read:${name}`);
      if (name === 'bodyText') {
        polls++;
        return o.clearAfterPolls != null && polls > o.clearAfterPolls ? 'A normal job page. '.repeat(10) : 'Additional Verification Required';
      }
      if (name === 'wallMarkers') return {};
      if (name === 'indeedApplyState') args.push(arg);
      if (name === 'indeedChallengeProbe') return o.challengeOn && o.challengeOn.includes(current) && !(o.clearAfterPolls != null && polls > o.clearAfterPolls) ? { challengeCloudflare: true } : { bodyText: 'A normal job page. '.repeat(10) };
      if (name === 'indeedApplyState') return (o.perUrl && o.perUrl[current]) ?? o.state ?? { kind: 'unknown', applyStartUrl: null, href: null, easyApplyOnly: false };
      throw new Error(`unexpected ${name}`);
    },
  };
  return {
    log, raw, args,
    browser: {
      cap: {}, capFor: (/** @type {string} */ s) => { log.push(`capFor:${s}`); return cap; },
      probeSession: { page: { gotoRaw: async (/** @type {string} */ u, /** @type {number} */ t) => { log.push('gotoRaw'); raw.push({ u, t }); return { finalUrl: o.finalUrl ?? ATS, hops: [] }; } }, session: {} },
      close: async () => {},
    },
  };
}

const COMPANY = { kind: 'company_site', applyStartUrl: START, href: null, easyApplyOnly: false };

/**
 * Injected coordinator: no real sleep, no real ping. `clearedAfterNotices` maps nothing; the page text the
 * fake cap serves decides clearing (see `clearAfterPolls` in fakeBrowser).
 * @param {any} browser
 */
function fakeVerify(browser, totalCapMs = 90000) {
  /** @type {string[]} */
  const notices = [];
  const coord = createVerifyCoordinator({
    capFor: async () => browser.capFor('indeed'), sleep: async () => {}, notify: (s) => { notices.push(s); }, totalCapMs,
  });
  return { coord, notices };
}

/** @param {any} client @param {any} cfg @param {any} browser @param {any} [extra] */
function prepare(client, cfg, browser, extra = {}) {
  /** @type {number[]} */
  const sleeps = [];
  const p = runPrepare(client, cfg, {
    now: new Date('2026-12-01T12:00:00Z'), dryRun: false, log: () => {}, linkedInBrowser: browser, lookup: PUBLIC,
    classifyExclusion: async () => ({ branch: 'eligible' }), sleep: async (ms) => { sleeps.push(ms); }, rand: () => 0,
    verify: browser ? fakeVerify(browser).coord : undefined,
    ...extra,
  });
  return p.then((stats) => ({ stats, sleeps }));
}

describe('runPrepare: Indeed rows and the browser', () => {
  test('no browser: an Indeed row is skipped no_browser, never attempted, nothing written', async () => {
    const client = fakeClient([row(1)]);
    const { stats } = await prepare(client, config(), null);
    assert.equal(stats.attempted, 0);
    assert.equal(stats.skippedByReason.no_browser, 1);
    assert.equal(client.updates().length, 0);
  });

  test('a browser without capFor is also no usable capability: the load fails, no attempt, nothing written', async () => {
    const client = fakeClient([row(1)]);
    const { stats } = await prepare(client, config(), { cap: {}, probeSession: null, close: async () => {} });
    assert.equal(stats.attempted, 0);
    assert.equal(client.updates().length, 0);
  });
});

describe('runPrepare: company_site is followed once and the employer page persisted', () => {
  test('goto first, one gotoRaw of the applystart URL with the 15 s bound, final URL persisted with its query intact', async () => {
    const client = fakeClient([row(1)]);
    const { browser, log, raw } = fakeBrowser({ state: COMPANY });
    const { stats } = await prepare(client, config(), browser);
    assert.equal(stats.attempted, 1);
    assert.equal(stats.resolved, 1);
    assert.deepEqual(raw, [{ u: START, t: 15000 }]);
    assert.deepEqual(log.slice(0, 2), ['capFor:indeed', 'goto:https://www.indeed.com/viewjob?jk=k1']);
    const ups = client.updates();
    assert.equal(ups.length, 1);
    assert.ok(ups[0].params.includes(ATS), 'the exact final URL, query included, reaches the UPDATE');
    assert.doesNotMatch(ups[0].text, /apply_easy_only = true/);
    assert.match(ups[0].text, /apply_easy_only = false/);
  });

  test('a refused final URL (still click2apply.net, or a private host) persists no employer page and sets nothing easy-only; one attempt', async () => {
    for (const finalUrl of ['https://click2apply.net/r/abc', 'https://10.0.0.9/x', 'http://boards.greenhouse.io/acme/jobs/1']) {
      const client = fakeClient([row(1)]);
      const { browser, raw } = fakeBrowser({ state: COMPANY, finalUrl });
      const { stats } = await prepare(client, config(), browser);
      assert.equal(raw.length, 1, finalUrl);
      assert.equal(stats.attempted, 1);
      const ups = client.updates();
      assert.equal(ups.length, 1);
      assert.ok(!ups[0].params.includes(finalUrl));
      assert.doesNotMatch(ups[0].text, /apply_easy_only = true/);
      assert.doesNotMatch(ups[0].text, /apply_easy_only = false/);
    }
  });
});

describe('runPrepare: the other kinds', () => {
  test('indeed_apply persists easy-only', async () => {
    const client = fakeClient([row(1)]);
    const { browser, raw } = fakeBrowser({ state: { kind: 'indeed_apply', applyStartUrl: null, href: null, easyApplyOnly: true } });
    const { stats } = await prepare(client, config(), browser);
    assert.equal(stats.resolved, 1);
    assert.equal(raw.length, 0);
    assert.match(client.updates()[0].text, /apply_easy_only = true/);
  });

  test('external with an acceptable href persists it with no follow', async () => {
    const client = fakeClient([row(1)]);
    const { browser, raw } = fakeBrowser({ state: { kind: 'external', applyStartUrl: null, href: ATS, easyApplyOnly: false } });
    const { stats } = await prepare(client, config(), browser);
    assert.equal(stats.attempted, 1);
    assert.equal(stats.resolved, 1);
    assert.equal(raw.length, 0);
    const ups = client.updates();
    assert.equal(ups.length, 1);
    assert.ok(ups[0].params.includes(ATS));
    assert.doesNotMatch(ups[0].text, /apply_easy_only = true/);
  });

  test('external with an indeed.com or private-host href persists nothing easy-only; one attempt, no follow', async () => {
    for (const href of ['https://www.indeed.com/rc/clk?jk=1', 'https://10.0.0.9/x']) {
      const client = fakeClient([row(1)]);
      const { browser, raw } = fakeBrowser({ state: { kind: 'external', applyStartUrl: null, href, easyApplyOnly: false } });
      const { stats } = await prepare(client, config(), browser);
      assert.equal(stats.attempted, 1);
      assert.equal(raw.length, 0);
      const ups = client.updates();
      assert.equal(ups.length, 1);
      assert.ok(!ups[0].params.includes(href));
      assert.doesNotMatch(ups[0].text, /apply_easy_only = true/);
    }
  });

  test('unknown sets nothing easy-only; one attempt is recorded and no raw navigation happens', async () => {
    for (const state of [
      { kind: 'unknown', applyStartUrl: null, href: null, easyApplyOnly: false },
    ]) {
      const client = fakeClient([row(1)]);
      const { browser, raw } = fakeBrowser({ state });
      const { stats } = await prepare(client, config(), browser);
      assert.equal(stats.attempted, 1);
      assert.equal(raw.length, 0);
      const ups = client.updates();
      assert.equal(ups.length, 1);
      assert.doesNotMatch(ups[0].text, /apply_easy_only = true/);
      assert.ok(!ups[0].params.includes(ATS));
    }
  });
});

describe('runPrepare: a challenge halts Indeed rows for the run', () => {
  test('the challenged row is not an attempt and writes nothing; later Indeed rows are skipped indeed_halted without loading', async () => {
    const rows = [row(1), row(2), row(3)];
    const client = fakeClient(rows);
    const { browser, log } = fakeBrowser({ state: COMPANY, challengeOn: ['https://www.indeed.com/viewjob?jk=k2'] });
    const { stats } = await prepare(client, config(), browser);
    assert.equal(stats.indeedHalt, 'challenge');
    assert.equal(stats.attempted, 1, 'only row 1 was attempted');
    assert.equal(stats.skippedByReason.indeed_challenge, 1);
    assert.equal(stats.skippedByReason.indeed_halted, 1);
    assert.equal(log.filter((l) => l.startsWith('goto:')).length, 2, 'row 3 never loaded');
    assert.equal(client.updates().length, 1);
  });

  test('the halt is Indeed only: a non-Indeed row after it is still processed', async () => {
    const rows = [row(1), row(2, { source: 'exec:board', url_normalized: 'https://boards.greenhouse.io/acme/jobs/9', url: null })];
    const client = fakeClient(rows);
    const { browser } = fakeBrowser({ state: COMPANY, challengeOn: ['https://www.indeed.com/viewjob?jk=k1'] });
    const { stats } = await prepare(client, config(), browser);
    assert.equal(stats.indeedHalt, 'challenge');
    assert.equal(stats.attempted, 1);
    assert.equal(client.updates().length, 1);
  });
});

describe('runPrepare: pacing, caps, dry run', () => {
  test('consecutive Indeed loads are paced by the indeed adapter delayMs, none before the first', async () => {
    const client = fakeClient([row(1), row(2), row(3)]);
    const { browser } = fakeBrowser({ state: { kind: 'unknown' } });
    const { sleeps } = await prepare(client, config(), browser);
    assert.deepEqual(sleeps, [4000, 4000]);
  });

  test('Indeed rows share the non-LinkedIn row cap', async () => {
    const client = fakeClient([row(1), row(2), row(3)]);
    const { browser, log } = fakeBrowser({ state: { kind: 'unknown' } });
    const { stats } = await prepare(client, config({ probeRowCapWithBrowser: 2 }), browser);
    assert.equal(stats.attempted, 2);
    assert.equal(log.filter((l) => l.startsWith('goto:')).length, 2);
  });

  test('a dry run loads nothing and writes nothing', async () => {
    const client = fakeClient([row(1)]);
    const { browser, log, raw } = fakeBrowser({ state: COMPANY });
    const { stats } = await prepare(client, config(), browser, { dryRun: true });
    assert.equal(stats.attempted, 1);
    assert.equal(log.length, 0);
    assert.equal(raw.length, 0);
    assert.equal(client.updates().length, 0);
  });

  test('a failed viewjob load is no attempt and writes nothing, and does not halt the run', async () => {
    const client = fakeClient([row(1), row(2)]);
    const fb = fakeBrowser({ state: { kind: 'unknown' } });
    let n = 0;
    const realCapFor = fb.browser.capFor;
    fb.browser.capFor = (s) => { const c = realCapFor(s); return { ...c, goto: async (/** @type {string} */ u) => { if (++n === 1) throw new Error('nav refused'); return c.goto(u); }, readJson: c.readJson }; };
    const { stats } = await prepare(client, config(), fb.browser);
    assert.equal(stats.attempted, 1);
    assert.equal(stats.indeedHalt, null);
    assert.equal(client.updates().length, 1);
  });
});

describe('runPrepare: expired Indeed postings and the kind summary', () => {
  const EXPIRED = { kind: 'expired', applyStartUrl: null, href: null, easyApplyOnly: false };
  test('expired sets expired_at and the probe attempt, never easy-only, and skips persisting an apply target', async () => {
    const client = fakeClient([row(1)]);
    const { browser, raw } = fakeBrowser({ state: EXPIRED });
    const { stats } = await prepare(client, config(), browser);
    const ups = client.updates();
    assert.equal(ups.length, 1, 'only the expiry update, no apply-target persist');
    assert.match(ups[0].text, /expired_at = coalesce\(expired_at, \$2\)/);
    assert.match(ups[0].text, /apply_easy_only = false/);
    assert.match(ups[0].text, /apply_probed_at = \$2/);
    assert.match(ups[0].text, /probe_attempts = probe_attempts \+ 1/);
    assert.equal(ups[0].params[0], 1);
    assert.equal(raw.length, 0);
    assert.equal(stats.attempted, 1);
    assert.equal(stats.skipped, 0);
  });
  test('the listing jk reaches the page extractor', async () => {
    const client = fakeClient([row(7)]);
    const { browser, args } = fakeBrowser({ state: EXPIRED });
    await prepare(client, config(), browser);
    assert.deepEqual(args, ['k7']);
  });
  test('indeedKinds counts per kind and per outcome', async () => {
    const client = fakeClient([row(1), row(2), row(3)]);
    const { browser } = fakeBrowser({ perUrl: {
      'https://www.indeed.com/viewjob?jk=k1': EXPIRED,
      'https://www.indeed.com/viewjob?jk=k2': COMPANY,
      'https://www.indeed.com/viewjob?jk=k3': { kind: 'unknown', applyStartUrl: null, href: null, easyApplyOnly: false },
    } });
    const { stats } = await prepare(client, config(), browser);
    assert.deepEqual(stats.indeedKinds, {
      kinds: { expired: 1, company_site: 1, unknown: 1 },
      outcomes: { expired: 1, external: 1, none: 1 },
    });
  });
});

describe('runPrepare: a challenge pops the page, waits for the owner, then retries the same listing', () => {
  test('cleared while waiting: the same row is followed again and resolved, Indeed is not halted', async () => {
    const client = fakeClient([row(1), row(2)]);
    const { browser } = fakeBrowser({ state: COMPANY, challengeOn: ['https://www.indeed.com/viewjob?jk=k1'], clearAfterPolls: 2 });
    const v = fakeVerify(browser);
    const { stats } = await prepare(client, config(), browser, { verify: v.coord });
    assert.equal(stats.indeedHalt, null);
    assert.equal(stats.resolved, 2);
    assert.equal(stats.skippedByReason.indeed_challenge, undefined);
    assert.deepEqual(v.notices, ['indeed']);
  });

  test('never cleared: halts Indeed as before after the budget; a later challenge falls back at once with no second notice', async () => {
    const client = fakeClient([row(1), row(2)]);
    const { browser } = fakeBrowser({ state: COMPANY, challengeOn: ['https://www.indeed.com/viewjob?jk=k1', 'https://www.indeed.com/viewjob?jk=k2'] });
    const v = fakeVerify(browser);
    const { stats } = await prepare(client, config(), browser, { verify: v.coord });
    assert.equal(stats.indeedHalt, 'challenge');
    assert.equal(stats.skippedByReason.indeed_challenge, 1);
    assert.equal(v.notices.length, 1);
    assert.equal(v.coord.waitedMs, 90000);
  });
});
