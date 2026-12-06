// @ts-check
/**
 * company_site filler scope, stop label, and runner result log. No DB, no browser.
 * Live finding: the company_site scope had no classPattern or headerPattern, so findDialog returned null on every
 * page ("no_dialog"). The scope now opts into bodyFallback: one visible form is the scope, anything else is the
 * page body. The in-page findDialog runs inside PAGE_FUNCTION; its
 * decision is the pure pickBodyFallbackScope, tested here, plus source checks on the injected function.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PAGE_FUNCTION } from '../src/apply/easy-apply-driver.js';
import { pickBodyFallbackScope } from '../src/apply/assisted/guard.js';
import { COMPANY_SITE_PROFILE, COMPANY_SITE_SCOPE_SELECTOR } from '../src/apply/assisted/profiles/company-site.js';
import { LINKEDIN_PROFILE } from '../src/apply/assisted/profiles/linkedin.js';
import { WORKDAY_PROFILE } from '../src/apply/assisted/profiles/workday.js';
import { outcomeForStop } from '../src/apply/assisted/handoff.js';
import { createEasyApplyRunner } from '../src/apply/easy-apply-runner.js';

describe('pickBodyFallbackScope (the in-page scope choice)', () => {
  const sc = COMPANY_SITE_PROFILE.rules.scope;
  test('company_site: exactly one match is the scope; none or several is the body', () => {
    assert.equal(pickBodyFallbackScope(sc, 1), 'single');
    assert.equal(pickBodyFallbackScope(sc, 0), 'body');
    assert.equal(pickBodyFallbackScope(sc, 2), 'body');
  });
  test('never null for a company_site scope, whatever the match count', () => {
    for (const n of [0, 1, 2, 5]) assert.notEqual(pickBodyFallbackScope(sc, n), null);
  });
  test('a plain Phenom-style form (no dialog classes, hidden file input) is a single-form scope', () => {
    assert.match(COMPANY_SITE_SCOPE_SELECTOR, /input\[type="file"\]/);
    assert.match(COMPANY_SITE_SCOPE_SELECTOR, /input\[type="email"\]/);
    assert.equal(sc.bodyFallback, true);
    assert.equal(sc.classPattern, undefined);
    assert.equal(sc.headerPattern, undefined);
  });
  test('LinkedIn and Workday scopes are unchanged: no fallback, same selector keys', () => {
    for (const p of [LINKEDIN_PROFILE, WORKDAY_PROFILE]) {
      const s = /** @type {any} */ (p.rules.scope);
      assert.equal(s.bodyFallback, undefined);
      for (const n of [0, 1, 2]) assert.equal(pickBodyFallbackScope(s, n), null);
    }
    assert.equal(/** @type {any} */ (WORKDAY_PROFILE.rules.scope).anyContainer, true);
    assert.ok(/** @type {any} */ (LINKEDIN_PROFILE.rules.scope).classPattern);
  });
  test('malformed scope or non-true bodyFallback opts out', () => {
    assert.equal(pickBodyFallbackScope(null, 1), null);
    assert.equal(pickBodyFallbackScope({ bodyFallback: 'yes' }, 1), null);
  });
  test('the injected page function carries the helper and findDialog calls it', () => {
    assert.match(PAGE_FUNCTION, /function pickBodyFallbackScope/);
    assert.match(PAGE_FUNCTION, /G\.pickBodyFallbackScope\(sc, all\.length\)/);
    assert.match(PAGE_FUNCTION, /return document\.body/);
  });
});

describe('stop label (outcomeForStop)', () => {
  const profile = { label: 'Company site' };
  /** @param {any} park */
  const parked = (park) => outcomeForStop({ stop_reason: 'parked', finish_result: { park }, ledger: [] }, profile, 'https://x.example/apply');

  test('question text wins and keeps the question kind', () => {
    const r = /** @type {any} */ (parked({ question: 'Willing to relocate?', label_hint: 'ignored', reason: 'no_answer' }));
    assert.equal(r.pendingQuestion.kind, 'question');
    assert.equal(r.pendingQuestion.label, 'Willing to relocate?');
  });
  test('empty question with a label_hint: assisted_stopped, label uses the hint, hint is carried', () => {
    const r = /** @type {any} */ (parked({ question: '  ', label_hint: 'a dropdown above Phone', reason: 'unlabeled' }));
    assert.equal(r.pendingQuestion.kind, 'assisted_stopped');
    assert.equal(r.pendingQuestion.label, 'Company site stopped: a dropdown above Phone');
    assert.equal(r.pendingQuestion.label_hint, 'a dropdown above Phone');
  });
  test('neither question nor hint: generic text, assisted_stopped, no label_hint key', () => {
    const r = /** @type {any} */ (parked({ reason: 'unlabeled' }));
    assert.equal(r.pendingQuestion.kind, 'assisted_stopped');
    assert.equal(r.pendingQuestion.label, 'Company site needs an answer (unlabeled).');
    assert.equal('label_hint' in r.pendingQuestion, false);
  });
});

describe('runner result log', () => {
  test('logs the model final result text, capped at 4000 characters, with the application id', async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cssc-repo-'));
    fs.writeFileSync(path.join(repoRoot, '.mcp.json'), JSON.stringify({ mcpServers: { 'job-search': { command: 'node', args: [] } } }));
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cssc-log-'));
    /** @type {any[]} */
    const logs = [];
    const long = 'x'.repeat(5000);
    const spawn = () => {
      const child = /** @type {any} */ (new EventEmitter());
      child.pid = 1;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ result: long, total_cost_usd: 0.1, num_turns: 3, is_error: false })));
        child.emit('exit', 0);
      }, 5);
      return child;
    };
    const runner = createEasyApplyRunner({ env: /** @type {any} */ ({}), logDir, repoRoot, claudeBin: 'claude', timeoutMs: 5000, log: (/** @type {any} */ f) => logs.push(f), spawn: /** @type {any} */ (spawn) });
    await runner.run({ applicationId: 7, leaseToken: '7.abcdef0123456789abcdef0123456789' });
    const ev = logs.find((l) => l.evt === 'easy_apply_runner_result');
    assert.ok(ev);
    assert.equal(ev.application_id, 7);
    assert.equal(ev.result_text.length, 4000);
    assert.equal(ev.is_error, false);
  });
});
