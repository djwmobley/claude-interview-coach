#!/usr/bin/env node
// @ts-check
/**
 * One-time backfill for the company_site apply target (sql/033): run every listing's manual_apply_url (an
 * external href that earlier failed to resolve) through the SAME gate resolveApplyTarget uses
 * (src/apply/apply-target.js gateApplyUrl, no redirect chase), and store the accepted ones as the resolved
 * apply target (apply_url, apply_ats, apply_ats_confidence) with manual_apply_* cleared.
 *
 *   node bin/company-site-backfill.js            DRY RUN (default): counts and sample urls, no writes
 *   node bin/company-site-backfill.js --apply    perform the change
 *
 * Skipped, row unchanged: a row covered by an active manual-only lock; a row the gate rejects (deny host,
 * intermediary, non-https, document path, known-ATS non-posting URL); a row that already has an apply_url.
 * Idempotent: an updated row no longer has a manual_apply_url. Exit 0 on completion, 1 on a DB failure.
 */
import { pathToFileURL } from 'node:url';
import { gateApplyUrl } from '../src/apply/apply-target.js';

const SAMPLE_LIMIT = 20;

const CANDIDATE_SQL = `
  SELECT l.id, l.manual_apply_url, l.duplicate_of, l.company, l.company_norm, l.title_norm, l.location_norm,
         l.url, l.url_normalized, l.apply_url,
         (SELECT t.final_url FROM ic_gmail_targets t WHERE t.listing_id = l.id) AS gmail_final_url
  FROM ic_job_listings l
  WHERE l.manual_apply_url IS NOT NULL
    AND l.apply_url IS NULL
    AND coalesce(l.record_kind, 'listing') = 'listing'
    AND l.duplicate_of IS NULL
    AND l.expired_at IS NULL
  ORDER BY l.id`;

const UPDATE_SQL = `
  UPDATE ic_job_listings SET apply_url = $2, apply_ats = $3, apply_ats_confidence = $4, apply_probed_at = $5,
    apply_easy_only = false, manual_apply_url = NULL, manual_apply_host = NULL, manual_apply_origin = NULL, manual_apply_seen_at = NULL
  WHERE id = $1 AND apply_url IS NULL AND manual_apply_url = $6`;

/**
 * @param {import('pg').ClientBase} client
 * @param {{ apply: boolean, now: Date, isLocked: (row: any) => boolean }} opts
 * @returns {Promise<{ considered: number, updated: Array<{ id: number, url: string, ats: string }>, rejected: number, locked: number }>}
 */
export async function backfillCompanySites(client, opts) {
  const rows = (await client.query(CANDIDATE_SQL)).rows;
  /** @type {Array<{ id: number, url: string, ats: string }>} */
  const updated = [];
  let rejected = 0;
  let locked = 0;
  for (const row of rows) {
    if (opts.isLocked(row)) {
      locked++;
      continue;
    }
    const g = gateApplyUrl(row.manual_apply_url, { allowChase: false });
    if (g.verdict !== 'target') {
      rejected++;
      continue;
    }
    if (opts.apply) {
      await client.query(UPDATE_SQL, [row.id, g.url, g.ats, g.confidence, opts.now, row.manual_apply_url]);
    }
    updated.push({ id: Number(row.id), url: g.url, ats: g.ats });
  }
  return { considered: rows.length, updated, rejected, locked };
}

async function main() {
  const { connectDedicated, withTransaction } = await import('../src/core/db.js');
  const { loadActiveManualLocks, lockMatches, lockSubjectFromListingRow } = await import('../src/core/manual-lock.js');
  const { errFields } = await import('../src/core/errors.js');
  const apply = process.argv.includes('--apply');
  const client = await connectDedicated();
  let code = 0;
  try {
    const locks = await loadActiveManualLocks(client);
    const isLocked = (/** @type {any} */ row) => {
      const subject = lockSubjectFromListingRow(row);
      return locks.some((l) => lockMatches(l, subject));
    };
    const now = new Date();
    const r = apply
      ? await withTransaction(client, (c) => backfillCompanySites(c, { apply: true, now, isLocked }))
      : await backfillCompanySites(client, { apply: false, now, isLocked });
    process.stdout.write(`company-site-backfill: ${apply ? 'APPLY' : 'DRY RUN'}: considered ${r.considered}, ${apply ? 'updated' : 'would update'} ${r.updated.length}, rejected ${r.rejected}, locked ${r.locked}\n`);
    for (const u of r.updated.slice(0, SAMPLE_LIMIT)) process.stdout.write(`  - ${u.id} ${u.ats} ${u.url}\n`);
    if (!apply) process.stdout.write('company-site-backfill: dry run, no writes performed. Re-run with --apply to change rows.\n');
  } catch (err) {
    const f = errFields(err);
    process.stdout.write(`company-site-backfill: failed: ${f.err_code}: ${f.err_message}\n`);
    code = 1;
  } finally {
    await client.end();
  }
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
