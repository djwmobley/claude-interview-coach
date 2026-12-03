// @ts-check
/** The scan Chrome launch arguments keep background and occluded tabs rendering. Offline: spawn is a fake. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchChrome } from '../bin/scan.js';

test('scan Chrome launch args include the three anti-backgrounding switches', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zz-scan-flags-'));
  /** @type {string[]|null} */
  let captured = null;
  const env = /** @type {any} */ ({ SCAN_CDP_URL: 'http://127.0.0.1:9333', CHROME_EXECUTABLE: process.execPath, SCAN_PROFILE_DIR: dir });
  try {
    await launchChrome(env, () => {}, {
      probe: async () => false,
      listProcesses: async () => [],
      killTree: async () => true,
      sleep: async () => {},
      demoteAwaiting: async () => [],
      spawn: /** @type {any} */ ((/** @type {string} */ _exe, /** @type {string[]} */ args) => {
        captured = args;
        throw new Error('fake spawn: stop after capturing args');
      }),
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(captured, 'spawn was called');
  for (const f of ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling']) {
    assert.ok(/** @type {string[]} */ (captured).includes(f), `missing ${f}`);
  }
});
