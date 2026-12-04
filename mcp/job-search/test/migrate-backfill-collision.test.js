// @ts-check
/**
 * bin/migrate.js backfillLegacyListingRows(): the legacy backfill never overwrites an existing url_normalized and
 * never fails on a url_normalized collision it can avoid (Gmail #all/<id> URLs lose their fragment in normalizeUrl
 * and collapse to one bare value). Rows still receive dedup_hash. Isolated "_test" database (see npm test).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { backfillLegacyListingRows } from '../bin/migrate.js';
import { normalizeLegacyRow } from '../src/core/normalize.js';

const CO = `ZZ-TEST-BACKFILL-COLLIDE-${process.pid}`;
const BASE = `https://mail.example-${process.pid}.test/mail/u/0/`;
/** @type {pg.Client} */
let client;

async function cleanup() {
  const ids = (await client.query('SELECT id FROM ic_job_listings WHERE company = $1', [CO])).rows.map((r) => r.id);
  if (ids.length === 0) return;
  await client.query('UPDATE ic_job_listings SET url_normalized = NULL, external_id = NULL, duplicate_of = NULL WHERE id = ANY($1::int[])', [ids]);
  await client.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [ids]);
}

/** @param {string} url @param {string|null} urlNorm */
async function insert(url, urlNorm) {
  const r = await client.query(
    `INSERT INTO ic_job_listings (title, company, url, source, record_kind, url_normalized, last_seen)
     VALUES ('CTO', $1, $2, 'legacy', 'listing', $3, now()) RETURNING id`,
    [CO, url, urlNorm],
  );
  return Number(r.rows[0].id);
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
});

describe('backfillLegacyListingRows: url_normalized collisions', () => {
  test('keeps existing url_normalized, skips a colliding computed value, still sets dedup_hash', async () => {
    const probe = normalizeLegacyRow({ id: 1, title: 'CTO', company: CO, url: `${BASE}#all/a`, source: null });
    const bare = probe.url_normalized;
    assert.ok(bare, 'precondition: computed url_normalized is non-null');
    assert.notEqual(bare, `${BASE}#all/a`, 'precondition: normalization drops the fragment');

    const holder = await insert(`${BASE}#all/h`, `${BASE}#all/h`); // full URL already stored
    const bareHolder = await insert(BASE, bare); // already holds the bare value
    const collider = await insert(`${BASE}#all/c`, null); // would compute the bare value
    const free = await insert('https://free.example.test/jobs/1', null); // no collision

    const rows = (await client.query('SELECT id, title, company, url FROM ic_job_listings WHERE id = ANY($1::int[]) ORDER BY id', [[holder, collider, free]])).rows;
    await client.query('BEGIN');
    let skipped;
    try {
      skipped = await backfillLegacyListingRows(client, rows);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    }

    const got = Object.fromEntries((await client.query('SELECT id, url_normalized, dedup_hash FROM ic_job_listings WHERE id = ANY($1::int[])', [[holder, bareHolder, collider, free]])).rows.map((r) => [Number(r.id), r]));
    assert.equal(got[holder].url_normalized, `${BASE}#all/h`, 'existing value kept');
    assert.equal(got[bareHolder].url_normalized, bare, 'bare holder untouched');
    assert.equal(got[collider].url_normalized, null, 'colliding computed value not written');
    assert.ok(got[free].url_normalized, 'non-colliding row still gets url_normalized');
    for (const id of [holder, collider, free]) assert.ok(got[id].dedup_hash, `dedup_hash set on #${id}`);
    assert.deepEqual(skipped, [holder, collider], "existing-kept and colliding rows are both reported as not written");
  });
});
