// @ts-check
/**
 * src/core/title-gate-apply.js against the real isolated test DB: runs the real STATE_SQL through
 * applyTitleGate for the has_document / recruiter_mail / human_fit block paths (previously tested only
 * with fabricated state).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { applyTitleGate } from '../src/core/title-gate-apply.js';

const P = process.pid;
const SRC = `zz-test-tgdb-${P}`;
const NOW = new Date('2026-12-01T15:00:00Z');
/** @type {pg.Client} */
let client;
/** @type {Record<string, number>} */
const ids = {};

/** @param {string} key @param {Record<string, unknown>} [o] */
async function seed(key, o = {}) {
  const v = { title: 'Software Engineer', source: SRC, ...o };
  const r = await client.query(
    `INSERT INTO ic_job_listings (source, external_id, url, url_normalized, title, title_norm, company, company_norm, location_norm, description, status, first_seen, record_kind)
     VALUES ($1, $2, $3, $3, $4, lower($4), $5, lower($5), 'state-tx', 'desc', NULL, $6, 'listing') RETURNING id`,
    [v.source, `${SRC}-${key}`, `https://jobs.example.com/${P}/${key}`, v.title, `Tgco${P}${key}`, NOW],
  );
  ids[key] = Number(r.rows[0].id);
  return ids[key];
}

/** @param {string} key @param {string} actor */
const fitEvent = (key, actor) =>
  client.query(`INSERT INTO ic_job_events (listing_id, kind, actor, at) VALUES ($1, 'fit', $2, $3)`, [ids[key], actor, NOW]);

before(async () => {
  client = new pg.Client(pgConnectionConfig());
  await client.connect();
  await seed('doc');
  await client.query(`INSERT INTO ic_job_documents (listing_id, kind, rel_path, actor) VALUES ($1, 'resume', $2, 'cli')`, [ids.doc, `zz/${P}/r.docx`]);
  await seed('recruiter', { source: 'recruiter_mail' });
  await seed('human');
  await fitEvent('human', 'dashboard');
  await seed('auto');
  await fitEvent('auto', 'auto');
  await seed('nofit');
  await seed('dirdoc', { title: 'Director of Engineering' });
  await client.query(`INSERT INTO ic_job_documents (listing_id, kind, rel_path, actor) VALUES ($1, 'resume', $2, 'cli')`, [ids.dirdoc, `zz/${P}/d.docx`]);
});
after(async () => {
  await client.query('DELETE FROM ic_job_listings WHERE external_id LIKE $1', [`${SRC}-%`]);
  await client.end();
});

/** @param {string} key */
const run = (key) => applyTitleGate(client, ids[key], { now: NOW });

describe('applyTitleGate against real STATE_SQL', () => {
  test('level_unknown with a document is blocked has_document', async () => {
    const r = await run('doc');
    assert.equal(r.reason, 'level_unknown');
    assert.equal(r.applied, false);
    assert.equal(r.blocked, 'has_document');
  });
  test('recruiter_mail source is blocked recruiter_mail', async () => {
    const r = await run('recruiter');
    assert.equal(r.applied, false);
    assert.equal(r.blocked, 'recruiter_mail');
  });
  test('human fit event is blocked human_fit', async () => {
    const r = await run('human');
    assert.equal(r.applied, false);
    assert.equal(r.blocked, 'human_fit');
  });
  test('auto fit event is skipped', async () => {
    const r = await run('auto');
    assert.equal(r.applied, true);
    assert.equal(r.blocked, null);
  });
  test('no fit event is skipped', async () => {
    const r = await run('nofit');
    assert.equal(r.applied, true);
    assert.equal(r.reason, 'level_unknown');
  });
  test('director_level with a document is still blocked has_document', async () => {
    const r = await run('dirdoc');
    assert.equal(r.reason, 'director_level');
    assert.equal(r.applied, false);
    assert.equal(r.blocked, 'has_document');
  });
});
