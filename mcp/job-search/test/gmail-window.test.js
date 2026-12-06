// @ts-check
/**
 * Gmail window: the alert read is bounded by its own page ceiling (never the profile's browser-board maxPages)
 * and starts from the last complete Gmail read, so a truncated run is caught up by the next one.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { gmailAlertQuery, GMAIL_MAX_PAGES, MAX_CATCHUP_DAYS, CATCHUP_MARGIN_MS, MIN_MAILBOX_WINDOW_DAYS } from '../src/adapters/gmail.js';
import { lastCompleteGmailRead } from '../src/core/scan-run.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const NOW = new Date('2026-12-06T12:00:00Z');
const DAY = 86400000;
const sec = (/** @type {number} */ ms) => Math.floor(ms / 1000);
const base = { senderClause: 'from:a@x.test', now: NOW, explicitLookback: false };

describe('gmailAlertQuery', () => {
  test('no prior complete read: fixed lookback', () => {
    assert.equal(gmailAlertQuery({ ...base, windowDays: 14, since: null }), 'newer_than:14d (from:a@x.test)');
  });

  test('prior complete read: window starts there minus the margin, not at the fixed lookback', () => {
    const since = new Date(NOW.getTime() - DAY);
    assert.equal(gmailAlertQuery({ ...base, windowDays: 14, since }), `after:${sec(since.getTime() - CATCHUP_MARGIN_MS)} (from:a@x.test)`);
  });

  test('a long gap is bounded at the catch-up limit', () => {
    const since = new Date(NOW.getTime() - 200 * DAY);
    assert.equal(gmailAlertQuery({ ...base, windowDays: 14, since }), `after:${sec(NOW.getTime() - MAX_CATCHUP_DAYS * DAY)} (from:a@x.test)`);
  });

  test('an explicitly widened lookback (manual rescan) still reaches back that far', () => {
    const since = new Date(NOW.getTime() - DAY);
    assert.equal(gmailAlertQuery({ ...base, windowDays: 30, since, explicitLookback: true }), `after:${sec(NOW.getTime() - 30 * DAY)} (from:a@x.test)`);
  });

  test('an invalid since falls back to the fixed lookback', () => {
    assert.equal(gmailAlertQuery({ ...base, windowDays: 14, since: new Date('nope') }), 'newer_than:14d (from:a@x.test)');
  });
});

describe('Gmail page ceiling and budget', () => {
  test('ceiling is far above the old 2-page truncation and above the 5-page rescan', () => {
    assert.ok(GMAIL_MAX_PAGES >= 10);
    assert.equal(MIN_MAILBOX_WINDOW_DAYS, 14);
  });

  test('scan-run gives gmail the ceiling, not the profile max_pages', () => {
    const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'core', 'scan-run.js'), 'utf8');
    assert.match(src, /s\.name === 'gmail' \? GMAIL_MAX_PAGES/);
  });

  test('daily gmail page budget covers one full ceiling run (list pages plus one get per email) with headroom', () => {
    const cfg = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config', 'adapters.json'), 'utf8'));
    const perFullRun = GMAIL_MAX_PAGES * (1 + 50);
    assert.ok(cfg.adapters.gmail.dailyPages >= 2 * perFullRun);
  });
});

describe('lastCompleteGmailRead', () => {
  test('selects only complete reads for the same profile and revision, and returns the run start', async () => {
    /** @type {any[]} */
    let seen = [];
    const client = { async query(/** @type {string} */ sql, /** @type {any[]} */ params) { seen = [sql, params]; return { rowCount: 1, rows: [{ started_at: '2026-12-05T10:00:00Z' }] }; } };
    const d = await lastCompleteGmailRead(client, { name: 'exec-default', rev: 7 }, 99);
    assert.equal(d?.toISOString(), '2026-12-05T10:00:00.000Z');
    assert.deepEqual(seen[1], ['exec-default', 7, 99]);
    for (const needle of ["list_truncated' IS NULL", 'dry_run = false', 'finished_at IS NOT NULL', "'aborted'", 'profile_rev']) assert.ok(seen[0].includes(needle), needle);
  });

  test('no qualifying run returns null', async () => {
    const d = await lastCompleteGmailRead({ async query() { return { rowCount: 0, rows: [] }; } }, { name: 'p', rev: 1 }, 5);
    assert.equal(d, null);
  });
});
