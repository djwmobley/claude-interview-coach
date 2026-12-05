import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runDbName, runPrefix, sweepRegex, isRunDbName, isOrphan, runNameTime, dropRunDb, sweepOrphans, formatStamp,
} from '../bin/test-run-db.js';

const SRC = 'ic_context';
const NOW = new Date(Date.UTC(2026, 11, 5, 14, 3, 9));

test('run name format', () => {
  assert.equal(formatStamp(NOW), '20261205t140309');
  assert.equal(runDbName(SRC, NOW, 4242), 'ic_context_r20261205t140309_4242_test');
});

test('63-byte truncation cuts the source, never the suffix', () => {
  const long = 'a'.repeat(80);
  const name = runDbName(long, NOW, 4294967295);
  assert.ok(Buffer.byteLength(name) <= 63);
  assert.ok(name.endsWith('_r20261205t140309_4294967295_test'));
  assert.ok(sweepRegex(long).test(name));
  assert.equal(runPrefix('ic_context'), 'ic_context');
});

test('sweep regex matches only the pattern', () => {
  assert.ok(isRunDbName('ic_context_r20261205t140309_4242_test', SRC));
  assert.ok(!isRunDbName(SRC, SRC));
  assert.ok(!isRunDbName('ic_context_test', SRC));
  assert.ok(!isRunDbName('ic_context_r2026_test_x', SRC));
  assert.ok(!isRunDbName('ic_context_r20261205t140309_4242_test_x', SRC));
  assert.ok(!isRunDbName('xic_context_r20261205t140309_4242_test', SRC));
  assert.ok(!isRunDbName('other_r20261205t140309_4242_test', SRC));
  // regex-escaped source: "." must not act as a wildcard
  assert.ok(!isRunDbName('icXcontext_r20261205t140309_4242_test', 'ic.context'));
});

test('age cutoff is 6 hours', () => {
  const name = 'ic_context_r20261205t140309_4242_test';
  const t = runNameTime(name, SRC);
  assert.equal(t, NOW.getTime());
  assert.ok(!isOrphan(name, SRC, t + 6 * 3600 * 1000));
  assert.ok(isOrphan(name, SRC, t + 6 * 3600 * 1000 + 1));
  assert.ok(!isOrphan('ic_context_test', SRC, t + 99 * 3600 * 1000));
});

test('dropRunDb refuses any name but its own', async () => {
  const calls = [];
  const admin = { query: async (sql) => { calls.push(sql); return { rows: [] }; } };
  const own = 'ic_context_r20261205t140309_4242_test';
  await dropRunDb(admin, own, SRC, own);
  assert.match(calls[0], /DROP DATABASE IF EXISTS "ic_context_r20261205t140309_4242_test" WITH \(FORCE\)/);
  await assert.rejects(dropRunDb(admin, 'ic_context_test', SRC, own));
  await assert.rejects(dropRunDb(admin, SRC, SRC, SRC));
  await assert.rejects(dropRunDb(admin, 'ic_context_r20261205t140309_9_test', SRC, own));
  assert.equal(calls.length, 1);
});

test('sweepOrphans drops only old pattern matches', async () => {
  const names = [
    SRC, 'ic_context_test', 'postgres',
    'ic_context_r20261205t010000_1_test', // old
    'ic_context_r20261205t140000_2_test', // fresh
    'ic_context_r2026_test_x',
  ];
  const drops = [];
  const admin = {
    query: async (sql) => {
      if (sql.startsWith('SELECT')) return { rows: names.map((datname) => ({ datname })) };
      drops.push(sql);
      return { rows: [] };
    },
  };
  const logs = [];
  const dropped = await sweepOrphans(admin, SRC, NOW.getTime(), (m) => logs.push(m));
  assert.deepEqual(dropped, ['ic_context_r20261205t010000_1_test']);
  assert.equal(drops.length, 1);
  assert.equal(logs.length, 1);
});
