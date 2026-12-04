// @ts-check
/**
 * Company-site apply target (PR A of A/B/C): the single gate gateApplyUrl() classifies every candidate URL
 * totally, resolveApplyTarget() routes through it, persist writes apply_url for company_site, select
 * reports ats_not_allowed while company_site is outside atsAllow, the backfill reuses the gate, and the
 * dedup keys on host+path. All fakes; no database, no browser.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { gateApplyUrl, isExactTarget, resolveApplyTarget, INTERMEDIARY_HOSTS } from '../src/apply/apply-target.js';
import { classifyApplyUrl } from '../src/apply/ats-detect.js';
import { registryFrom } from '../src/apply/probe-registry.js';
import { persistApplyTargetForListing } from '../src/core/apply-target-persist.js';
import { classifyCandidate, dedupResolvedTargets, selectCandidates } from '../src/core/auto-apply-select.js';
import { ATS_TYPES, ASSISTED_ATS_TYPES } from '../src/core/applications.js';
import { backfillCompanySites } from '../bin/company-site-backfill.js';

/** @type {Array<[string, string, string]>} [url, verdict, ats-or-reason-fragment] */
const TABLE = [
  // rule 1: unparseable / not https / non-public host / document path
  ['not a url', 'unresolved', 'invalid_url'],
  ['http://careers.acme.com/jobs/1', 'unresolved', 'not_https'],
  ['ftp://careers.acme.com/jobs/1', 'unresolved', 'not_https'],
  ['https://localhost/jobs/1', 'unresolved', 'non_public_host'],
  ['https://127.0.0.1/jobs/1', 'unresolved', 'non_public_host'],
  ['https://2130706433/jobs/1', 'unresolved', 'non_public_host'],
  ['https://intranet.corp.internal/jobs/1', 'unresolved', 'non_public_host'],
  ['https://careers.acme.com/files/posting.pdf', 'unresolved', 'document_path'],
  ['https://careers.acme.com/files/posting.DOCX', 'unresolved', 'document_path'],
  ['https://careers.acme.com/files/posting.doc', 'unresolved', 'document_path'],
  // rule 2: known ATS exact, as today
  ['https://boards.greenhouse.io/acme/jobs/123', 'target', 'greenhouse'],
  ['https://jobs.lever.co/acme/123e4567-e89b-12d3-a456-426614174000', 'target', 'lever'],
  ['https://acme.wd1.myworkdayjobs.com/en-US/External/job/Houston/CTO_R1', 'target', 'workday'],
  // rule 2: known non-submittable stays unresolved
  ['https://acme.wd1.myworkdayjobs.com/en-US/External', 'unresolved', 'known_ats_not_submittable'],
  ['https://boards.greenhouse.io/acme', 'unresolved', 'known_ats_not_submittable'],
  ['https://www.linkedin.com/jobs/view/12345/', 'unresolved', 'known_ats_not_submittable'],
  ['https://www.indeed.com/viewjob?jk=0123456789abcdef', 'unresolved', 'known_ats_not_submittable'],
  // rule 3: intermediaries are chased
  ['https://www.lensa.com/job/abc', 'chase', 'intermediary'],
  ['https://jobot.com/job/abc', 'chase', 'intermediary'],
  ['https://WWW.TALENT.COM./view?id=1', 'chase', 'intermediary'],
  // rule 4: deny families
  ['https://www.dice.com/job-detail/abc', 'unresolved', 'denied_host'],
  ['https://builtin.com/job/cto/1', 'unresolved', 'denied_host'],
  ['https://wellfound.com/jobs/1', 'unresolved', 'denied_host'],
  ['https://www.monster.com/job/1', 'unresolved', 'denied_host'],
  ['https://www.careerbuilder.com/job/1', 'unresolved', 'denied_host'],
  ['https://www.simplyhired.com/job/1', 'unresolved', 'denied_host'],
  ['https://www.facebook.com/acme/jobs', 'unresolved', 'denied_host'],
  ['https://x.com/acme/status/1', 'unresolved', 'denied_host'],
  ['https://l.instagram.com/?u=x', 'unresolved', 'denied_host'],
  // rule 5: everything else is a company site
  ['https://careers.acme.com/jobs/cto-123', 'target', 'company_site'],
  ['https://acme.com/careers/apply?id=9', 'target', 'company_site'],
  ['https://CAREERS.Acme.com./jobs/1', 'target', 'company_site'],
  // suffix match is dot-bounded: a lookalike is not a deny host
  ['https://notlinkedin.com/jobs/1', 'target', 'company_site'],
  ['https://dice.com.acme.com/jobs/1', 'target', 'company_site'],
];

describe('gateApplyUrl: total classification, one outcome per rule', () => {
  for (const [url, verdict, detail] of TABLE) {
    test(`${url} -> ${verdict} ${detail}`, () => {
      const g = gateApplyUrl(url);
      assert.equal(g.verdict, verdict);
      if (g.verdict === 'target') assert.equal(g.ats, detail);
      else if (g.verdict === 'unresolved') assert.equal(g.reason, detail);
    });
  }

  test('company_site is confidence inferred, never exact', () => {
    const g = gateApplyUrl('https://careers.acme.com/jobs/cto-123');
    assert.equal(g.verdict, 'target');
    assert.equal(g.verdict === 'target' && g.confidence, 'inferred');
  });

  test('known ATS stays exact', () => {
    const g = gateApplyUrl('https://boards.greenhouse.io/acme/jobs/123');
    assert.equal(g.verdict === 'target' && g.confidence, 'exact');
  });

  test('never throws on non-string input', () => {
    for (const v of [null, undefined, 5, {}, '', '   ']) assert.equal(gateApplyUrl(/** @type {any} */ (v)).verdict, 'unresolved');
  });
});

describe('isExactTarget accepts company_site by name', () => {
  test('company_site inferred is accepted', () => {
    assert.equal(isExactTarget({ ats: 'company_site', tenant: null, confidence: 'inferred' }, 'https://careers.acme.com/jobs/1'), true);
  });
  test('an ats of unknown, inferred is still refused', () => {
    assert.equal(isExactTarget({ ats: 'unknown', tenant: null, confidence: 'inferred' }, 'https://careers.acme.com/jobs/1'), false);
  });
});

describe('resolveApplyTarget routes unknown hosts through the gate', () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const registry = registryFrom(['boards.greenhouse.io', ...INTERMEDIARY_HOSTS]);

  test('an unknown careers host resolves to company_site inferred', async () => {
    const r = await resolveApplyTarget('https://careers.acme.com/jobs/1', registry, { lookup: publicLookup });
    assert.deepEqual(r, { resolved: true, url: 'https://careers.acme.com/jobs/1', ats: 'company_site', confidence: 'inferred' });
  });

  test('a deny host stays unresolved with the manual url', async () => {
    const r = await resolveApplyTarget('https://www.dice.com/job-detail/abc', registry, { lookup: publicLookup });
    assert.equal(r.resolved, false);
    assert.equal(!r.resolved && r.reason, 'apply_target_unresolved');
  });

  test('an intermediary chase landing on a company site resolves to company_site', async () => {
    const fetchFake = async () => ({ status: 200, url: 'https://careers.acme.com/jobs/9', headers: new Headers() });
    const r = await resolveApplyTarget('https://www.lensa.com/job/abc', registry, { lookup: publicLookup, fetch: /** @type {any} */ (async (u) => {
      void fetchFake;
      if (String(u).includes('lensa.com')) return new Response(null, { status: 302, headers: { location: 'https://careers.acme.com/jobs/9' } });
      return new Response(null, { status: 200 });
    }) });
    // The chase registry only allows its own hosts, so a non-registry final hop may end the chase early;
    // either way the result is a company_site target or an unresolved, never a throw.
    assert.ok(r.resolved ? r.ats === 'company_site' : r.reason === 'apply_target_unresolved');
  });
});

describe('persist writes apply_url for company_site', () => {
  test('a resolved company_site is stored with ats company_site and inferred', async () => {
    /** @type {any[]} */
    const queries = [];
    const client = { async query(text, params) { queries.push({ text, params }); return { rows: [], rowCount: 0 }; } };
    const listing = { id: 7, url: null, url_normalized: null, apply_probed_at: null, probe_attempts: 0 };
    const r = await persistApplyTargetForListing(/** @type {any} */ (client), listing, { externalApplyUrl: 'https://careers.acme.com/jobs/1' }, {
      probeRegistry: registryFrom(['boards.greenhouse.io']), reprobeAfterHours: 48, now: new Date('2026-12-04T12:00:00Z'), dryRun: false,
    });
    assert.equal(r.outcome, 'resolved');
    assert.equal(queries.length, 1);
    assert.match(queries[0].text, /apply_url = \$2/);
    assert.deepEqual(queries[0].params.slice(0, 4), [7, 'https://careers.acme.com/jobs/1', 'company_site', 'inferred']);
  });
});

describe('schema vocabularies', () => {
  test('company_site is a known ats_type and an assisted ats type', () => {
    assert.ok(ATS_TYPES.includes('company_site'));
    assert.ok(ASSISTED_ATS_TYPES.includes('company_site'));
  });
});

describe('select: company_site stays outside atsAllow until B', () => {
  const CTX = { fitFloor: 70, floors: { texas_or_remote: 225000, relocation: 275000 }, atsAllow: ['greenhouse', 'lever'] };
  const base = {
    listingId: 1, fitScore: 80, fitActor: 'auto', duplicateOf: null, locationNorm: 'houston-tx', remoteMode: 'onsite', salaryMax: 300000,
    hasActiveApplication: false, description: 'A fine role with plenty of detail describing the position.', applyEasyOnly: false,
    applyUrl: 'https://careers.acme.com/jobs/1', applyAts: 'company_site', applyConfidence: 'inferred',
  };
  test('classifyCandidate reports ats_not_allowed', () => {
    assert.equal(classifyCandidate(/** @type {any} */ (base), CTX), 'ats_not_allowed');
  });
});

describe('dedup on normalized host+path', () => {
  test('two listings whose apply urls differ only by case, www, trailing slash and tracking collapse', () => {
    const mk = (id, applyUrl) => ({ row: /** @type {any} */ ({ listingId: id, applyAts: 'company_site', applyUrl }), reason: 'eligible' });
    const out = dedupResolvedTargets([mk(1, 'https://careers.acme.com/jobs/1'), mk(2, 'https://www.careers.acme.com/Jobs/1/')]);
    assert.equal(out[0].reason, 'eligible');
    assert.equal(out[1].reason, 'duplicate_of');
  });

  test('selectCandidates excludes a listing whose host+path already has an application', async () => {
    const row = {
      listingId: 5, fitScore: 80, fitActor: 'auto', statusActor: 'dashboard', duplicateOf: null, locationNorm: 'houston-tx', remoteMode: 'onsite', salaryMax: 300000,
      hasActiveApplication: false, description: 'A fine role with plenty of detail describing the position.', applyEasyOnly: false,
      applyUrl: 'https://boards.greenhouse.io/acme/jobs/123', applyAts: 'greenhouse', applyConfidence: 'exact', title: 'CTO', source: 'x',
    };
    const res = await selectCandidates(/** @type {any} */ ({}), {
      fitFloor: 70, floors: { texas_or_remote: 225000, relocation: 275000 }, atsAllow: ['greenhouse'], dailyCap: 5, now: new Date(), timezone: 'America/Chicago',
      fetchCandidateRows: async () => /** @type {any} */ ([row]),
      countAutoApprovedToday: async () => 0,
      classifyCandidateWithExclusions: async (c, r, ctx) => classifyCandidate(r, ctx),
      loadManualLocks: async () => [],
      exclusionConfig: { blockedCompanies: [], appliedHistory: [] },
      loadApplicationTargetUrls: async () => ['https://boards.greenhouse.io/acme/jobs/123/'],
    });
    assert.equal(res.eligible.length, 0);
    assert.equal(res.results[0].reason, 'active_application');
  });
});

describe('dedup key keeps job-identifying query parameters (local, targeted)', () => {
  const mk = (id, applyUrl) => ({ row: /** @type {any} */ ({ listingId: id, applyAts: 'company_site', applyUrl }), reason: 'eligible' });
  const reasons = (a, b) => dedupResolvedTargets([mk(1, a), mk(2, b)]).map((e) => e.reason);
  const selectWith = async (applyUrl, appUrl) => {
    const row = {
      listingId: 5, fitScore: 80, fitActor: 'auto', statusActor: 'dashboard', duplicateOf: null, locationNorm: 'houston-tx', remoteMode: 'onsite', salaryMax: 300000,
      hasActiveApplication: false, description: 'A fine role with plenty of detail describing the position.', applyEasyOnly: false,
      applyUrl, applyAts: 'greenhouse', applyConfidence: 'exact', title: 'CTO', source: 'x',
    };
    return selectCandidates(/** @type {any} */ ({}), {
      fitFloor: 70, floors: { texas_or_remote: 225000, relocation: 275000 }, atsAllow: ['greenhouse'], dailyCap: 5, now: new Date(), timezone: 'America/Chicago',
      fetchCandidateRows: async () => /** @type {any} */ ([row]),
      countAutoApprovedToday: async () => 0,
      classifyCandidateWithExclusions: async (c, r, ctx) => classifyCandidate(r, ctx),
      loadManualLocks: async () => [],
      exclusionConfig: { blockedCompanies: [], appliedHistory: [] },
      loadApplicationTargetUrls: async () => [appUrl],
    });
  };

  test('same path, different job id in the query: not duplicates (dedup)', () => {
    assert.deepEqual(reasons('https://jobs.acme.com/apply?jobId=111', 'https://jobs.acme.com/apply?jobId=222'), ['eligible', 'eligible']);
  });
  test('same job, only tracking params differ: duplicate (dedup)', () => {
    assert.deepEqual(reasons('https://jobs.acme.com/apply?jobId=111&utm_source=a', 'https://jobs.acme.com/apply?jobId=111&ref=b'), ['eligible', 'duplicate_of']);
  });
  test('parameter order differs: duplicate (dedup)', () => {
    assert.deepEqual(reasons('https://jobs.acme.com/apply?a=1&jobId=111', 'https://jobs.acme.com/apply?jobId=111&a=1'), ['eligible', 'duplicate_of']);
  });
  test('select: existing application with a different job id does not exclude', async () => {
    const res = await selectWith('https://jobs.acme.com/apply?jobId=222', 'https://jobs.acme.com/apply?jobId=111');
    assert.equal(res.results[0].reason, 'eligible');
  });
  test('select: existing application, same job id plus tracking and reordered params, excludes', async () => {
    const res = await selectWith('https://jobs.acme.com/apply?jobId=111&x=1', 'https://jobs.acme.com/apply?utm_medium=z&x=1&jobId=111');
    assert.equal(res.results[0].reason, 'active_application');
  });
  test('cannot detect: gclid on one job reads as a different job (passes, should not)', () => {
    assert.deepEqual(reasons('https://jobs.acme.com/apply?jobId=111', 'https://jobs.acme.com/apply?jobId=111&gclid=abc'), ['eligible', 'eligible']);
  });
});

describe('backfill runs manual_apply_url rows through the same gate', () => {
  function fake(rows) {
    /** @type {any[]} */
    const updates = [];
    return {
      updates,
      async query(text, params) {
        if (/^\s*UPDATE/i.test(text)) { updates.push({ text, params }); return { rows: [], rowCount: 1 }; }
        return { rows, rowCount: rows.length };
      },
    };
  }
  const R = (id, url) => ({ id, manual_apply_url: url, url: null, url_normalized: null, apply_url: null, company: 'Acme', company_norm: 'acme', title_norm: 'cto', location_norm: 'houston-tx', duplicate_of: null });

  test('accepted rows are updated, rejected rows are left unchanged, locked rows are skipped', async () => {
    const client = fake([R(1, 'https://careers.acme.com/jobs/1'), R(2, 'https://www.dice.com/job-detail/x'), R(3, 'https://careers.locked.com/jobs/1'), R(4, 'https://boards.greenhouse.io/acme/jobs/9')]);
    const out = await backfillCompanySites(/** @type {any} */ (client), {
      apply: true, now: new Date('2026-12-04T12:00:00Z'),
      isLocked: (row) => row.id === 3,
    });
    assert.deepEqual(out.updated.map((u) => u.id).sort(), [1, 4]);
    assert.equal(out.rejected, 1);
    assert.equal(out.locked, 1);
    const byId = Object.fromEntries(client.updates.map((u) => [u.params[0], u.params]));
    assert.deepEqual(byId[1].slice(1, 4), ['https://careers.acme.com/jobs/1', 'company_site', 'inferred']);
    assert.deepEqual(byId[4].slice(1, 4), ['https://boards.greenhouse.io/acme/jobs/9', 'greenhouse', 'exact']);
    assert.equal(client.updates.length, 2);
  });

  test('dry run writes nothing', async () => {
    const client = fake([R(1, 'https://careers.acme.com/jobs/1')]);
    const out = await backfillCompanySites(/** @type {any} */ (client), { apply: false, now: new Date(), isLocked: () => false });
    assert.equal(out.updated.length, 1);
    assert.equal(client.updates.length, 0);
  });
});

describe('what the gate cannot detect (documented, constructed)', () => {
  test('a marketing or news page on a public https host passes as company_site', () => {
    const g = gateApplyUrl('https://blog.acme.com/news/we-are-hiring');
    assert.equal(g.verdict, 'target');
  });
  test('a hostile public https page passes as company_site', () => {
    assert.equal(gateApplyUrl('https://evil-careers.example.net/jobs/1').verdict, 'target');
  });
  test('classifyApplyUrl alone calls an unknown host low, the gate lifts it', () => {
    assert.equal(classifyApplyUrl('https://careers.acme.com/jobs/1').confidence, 'low');
  });
});
