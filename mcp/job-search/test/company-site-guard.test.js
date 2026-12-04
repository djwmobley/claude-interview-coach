/** DB-free: company_site admission at the worker's top-level guard call (fakes only, no DNS, no browser). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardApplyTarget } from '../src/apply/company-site-guard.js';
import { registryFrom } from '../src/core/urlguard.js';
import { routeDecision } from '../src/browser/session.js';

const registry = registryFrom([{ source: 'workday', domains: ['myworkdayjobs.com'], pathPatterns: ['^/'] }]);
const pub = async () => [{ address: '93.184.216.34', family: 4 }];
const priv = async () => [{ address: '10.0.0.5', family: 4 }];

test('company_site public careers host passes the guard (trimmed URL)', async () => {
  const r = await guardApplyTarget({ ats_type: 'company_site', apply_url: '  https://careers.sysco.com/job/123/apply  ' }, registry, { source: 'company_site', lookup: pub });
  assert.ok('guarded' in r);
  assert.equal(r.guarded.url.toString(), 'https://careers.sysco.com/job/123/apply');
  assert.equal(registry.entries.length, 1, 'global registry not mutated');
});

test('company_site URL that now gates to a deny host parks needs_human with a reason', async () => {
  const r = await guardApplyTarget({ ats_type: 'company_site', apply_url: 'https://www.linkedin.com/jobs/view/1' }, registry, { source: 'company_site', lookup: pub });
  assert.ok('parked' in r);
  assert.equal(r.parked.outcome, 'needs_human');
  assert.match(r.parked.pendingQuestion.label, /apply by hand/);
});

test('company_site URL that now classifies as a known ATS parks needs_human', async () => {
  const r = await guardApplyTarget({ ats_type: 'company_site', apply_url: 'https://acme.wd1.myworkdayjobs.com/en-US/x/job/Houston/Dir_R1' }, registry, { source: 'company_site', lookup: pub });
  assert.ok('parked' in r);
  assert.equal(r.parked.outcome, 'needs_human');
});

const cs = { mode: 'apply', tenantHost: 'careers.sysco.com', atsHosts: [], uploadHosts: [], blockedCount: 0, anyHost: true };
const wd = { mode: 'apply', tenantHost: 'acme.wd1.myworkdayjobs.com', atsHosts: ['myworkdayjobs.com'], uploadHosts: [], blockedCount: 0 };

test('route: company_site CDN script, third-party ATS iframe and cross-host POST are not aborted', () => {
  assert.equal(routeDecision({ method: 'GET', resourceType: 'script', url: 'https://cdn.example.net/app.js' }, cs).allow, true);
  assert.equal(routeDecision({ method: 'GET', resourceType: 'document', url: 'https://acme.wd1.myworkdayjobs.com/frame' }, cs).allow, true);
  assert.equal(routeDecision({ method: 'POST', resourceType: 'fetch', url: 'https://api.other-vendor.com/submit' }, cs).allow, true);
});

test('route: company_site redirect to a different public host proceeds', () => {
  assert.equal(routeDecision({ method: 'GET', resourceType: 'document', url: 'https://jobs.partner-site.org/apply' }, cs).allow, true);
});

test('route: company_site still refuses private, loopback and IP-literal hosts on every method', () => {
  for (const url of ['http://127.0.0.1/x', 'https://10.0.0.5/x', 'https://localhost/x', 'https://[::1]/x', 'https://svc.internal/x']) {
    assert.equal(routeDecision({ method: 'GET', resourceType: 'document', url }, cs).allow, false, url);
    assert.equal(routeDecision({ method: 'POST', resourceType: 'fetch', url }, cs).allow, false, url);
  }
});

test('route: workday unchanged (cross-host POST still denied, tenant POST allowed)', () => {
  assert.equal(routeDecision({ method: 'POST', resourceType: 'fetch', url: 'https://api.other-vendor.com/submit' }, wd).allow, false);
  assert.equal(routeDecision({ method: 'POST', resourceType: 'fetch', url: 'https://acme.wd1.myworkdayjobs.com/submit' }, wd).allow, true);
  assert.equal(routeDecision({ method: 'GET', resourceType: 'document', url: 'http://127.0.0.1/x' }, wd).allow, true, 'non-company_site GET rule unchanged');
});

test('company_site host resolving to a private address is still refused', async () => {
  await assert.rejects(
    guardApplyTarget({ ats_type: 'company_site', apply_url: 'https://careers.example.com/apply' }, registry, { source: 'company_site', lookup: priv }),
    /url refused/,
  );
});

test('company_site literal private IP host is parked, not admitted', async () => {
  const r = await guardApplyTarget({ ats_type: 'company_site', apply_url: 'https://127.0.0.1/apply' }, registry, { source: 'company_site', lookup: pub });
  assert.ok('parked' in r);
});

test('non-company_site unregistered host still refused as before', async () => {
  await assert.rejects(
    guardApplyTarget({ ats_type: 'workday', apply_url: 'https://careers.sysco.com/job/1' }, registry, { source: 'workday', lookup: pub }),
    /host_not_registered/,
  );
});

test('workday registered host behaves as before', async () => {
  const r = await guardApplyTarget({ ats_type: 'workday', apply_url: 'https://acme.wd1.myworkdayjobs.com/en-US/x/job/a' }, registry, { source: 'workday', lookup: pub });
  assert.ok('guarded' in r);
  assert.equal(r.guarded.source, 'workday');
});
