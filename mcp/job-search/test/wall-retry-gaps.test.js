// Gaps from the PR #157 review. No DB. Local, targeted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSearch } from '../src/core/scheduler.js';
import { listWallVerify } from '../src/core/detail-verify.js';
import { defineAdapter, rawListing } from '../src/adapters/base.js';

test('listWallVerify: first wall asks the owner; a wall after a cleared retry defers without asking again', async () => {
  const calls = [];
  const verify = { onBlocked: async (s) => { calls.push(['ask', s]); return 'cleared'; }, markDeferred: (s) => calls.push(['defer', s]) };
  assert.equal(await listWallVerify(verify, 'x', { url: null, reason: 'r' }, false), 'cleared');
  assert.equal(await listWallVerify(verify, 'x', { url: null, reason: 'r' }, true), 'deferred');
  assert.deepEqual(calls, [['ask', 'x'], ['defer', 'x']]);
});

test('retry after a cleared wall skips a completed query that had zero pages', async () => {
  let search = 0;
  const adapter = defineAdapter({
    name: 'fake', needsBrowser: false, dateOrdered: true, domains: ['fake.test'], pathPatterns: ['^/'], blindSpots: [],
    async *search() {
      search++;
      // q1 completes with zero pages: one stale listing, no batch event.
      yield { kind: 'listing', query: 'q1', pageIndex: 1, listing: rawListing({ source: 'fake', url: 'https://fake.test/old', title: 'T', company: 'C', postedAt: '2000-01-01T00:00:00Z' }) };
      if (search === 1) yield { kind: 'wall', query: 'q2', pageIndex: 1, signals: { parsed: 0, challengeCloudflare: true } };
    },
  });
  const r = await runSearch(adapter, {}, { signal: new AbortController().signal }, {
    onListing: async () => {},
    onWall: async (ev) => (ev.retried ? { stopSource: true } : { stopSource: false, retry: true }),
  }, { maxPages: 2, windowStart: new Date('2026-01-01T00:00:00Z') });
  assert.equal(search, 2);
  assert.equal(r.stale, 1, 'q1 stale listing counted once, not re-fetched on retry');
});
