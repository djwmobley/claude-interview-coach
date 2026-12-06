// @ts-check
/**
 * PR-L L-A: result_text keeps up to LONG_TEXT_MAX characters through createLogger; every other key still cuts at 300.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger, scalars, LONG_TEXT_MAX } from '../src/core/logger.js';

function logOnce(/** @type {Record<string, unknown>} */ fields) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-long-'));
  try {
    const file = path.join(dir, 'x.log');
    createLogger({ file }).info(fields);
    return JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('long text cap', () => {
  test('LONG_TEXT_MAX is 4000', () => {
    assert.equal(LONG_TEXT_MAX, 4000);
  });
  test('a 5000-character result_text keeps 3988 characters plus the marker', () => {
    const rec = logOnce({ evt: 'e', result_text: 'x'.repeat(5000) });
    assert.equal(rec.result_text, 'x'.repeat(3988) + '…[+1012]');
  });
  test('a result_text at or under the cap is untouched', () => {
    assert.equal(logOnce({ result_text: 'y'.repeat(4000) }).result_text.length, 4000);
  });
  test('other keys still cut at 300', () => {
    const rec = logOnce({ other: 'z'.repeat(5000), url: 'u'.repeat(400) });
    assert.equal(rec.other, 'z'.repeat(288) + '…[+4712]');
    assert.equal(rec.url, 'u'.repeat(288) + '…[+112]');
  });
  test('scalars takes the per-key override map', () => {
    const out = scalars({ result_text: 'a'.repeat(4500), k: 'b'.repeat(400) }, { result_text: LONG_TEXT_MAX });
    assert.equal(String(out.result_text).length, 3988 + '…[+512]'.length);
    assert.equal(String(out.k).length, 288 + '…[+112]'.length);
  });
});
