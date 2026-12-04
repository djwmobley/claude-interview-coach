import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../src/core/logger.js';

// Invariant: every line a run logs is in the file, with the size visible to directory listings,
// when it is emitted. A held-open handle can show 0 bytes in `dir` mid-run on Windows, so each
// line is appended with its own open/write/close.
test('file logger appends each line with its own open/write/close', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsearch-flush-'));
  const file = path.join(dir, 'run-test.log');
  const calls = [];
  const real = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (f, data, ...rest) => {
    calls.push({ f, data: String(data) });
    return real(f, data, ...rest);
  });
  const logger = createLogger({ file, level: 'info', name: 'flush' });
  logger.info({ evt: 'first' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].f, file);
  assert.ok(calls[0].data.includes('"evt":"first"'));
  assert.equal(fs.statSync(file).size, Buffer.byteLength(calls[0].data));
  logger.info({ evt: 'second' });
  assert.equal(calls.length, 2);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.evt), ['first', 'second']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('file logger never throws when the append fails', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsearch-flush-'));
  const logger = createLogger({ file: path.join(dir, 'x.log'), level: 'info' });
  t.mock.method(fs, 'appendFileSync', () => {
    throw new Error('disk full');
  });
  assert.doesNotThrow(() => logger.info({ evt: 'x' }));
  fs.rmSync(dir, { recursive: true, force: true });
});
