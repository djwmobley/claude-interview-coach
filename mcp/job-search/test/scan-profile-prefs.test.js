// @ts-check
/**
 * disableScanProfilePasswordManager (bin/scan.js): merges the password-manager-off keys into the scan
 * profile's Default/Preferences only. Uses a throwaway temp directory; no Chrome is started.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { disableScanProfilePasswordManager } from '../bin/scan.js';

function tmpProfile() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zz-scan-prefs-'));
}

test('creates Default/Preferences when missing, with both keys off', () => {
  const dir = tmpProfile();
  try {
    disableScanProfilePasswordManager(dir, () => {});
    const prefs = JSON.parse(fs.readFileSync(path.join(dir, 'Default', 'Preferences'), 'utf8'));
    assert.equal(prefs.credentials_enable_service, false);
    assert.equal(prefs.profile.password_manager_enabled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('merges into an existing file and preserves every other key', () => {
  const dir = tmpProfile();
  try {
    fs.mkdirSync(path.join(dir, 'Default'));
    const file = path.join(dir, 'Default', 'Preferences');
    fs.writeFileSync(file, JSON.stringify({ homepage: 'x', credentials_enable_service: true, profile: { name: 'p', password_manager_enabled: true } }));
    disableScanProfilePasswordManager(dir, () => {});
    const prefs = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(prefs, { homepage: 'x', credentials_enable_service: false, profile: { name: 'p', password_manager_enabled: false } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt Preferences file is logged and left untouched', () => {
  const dir = tmpProfile();
  try {
    fs.mkdirSync(path.join(dir, 'Default'));
    const file = path.join(dir, 'Default', 'Preferences');
    fs.writeFileSync(file, '{not json');
    /** @type {any[]} */
    const events = [];
    disableScanProfilePasswordManager(dir, (f) => events.push(f));
    assert.equal(fs.readFileSync(file, 'utf8'), '{not json');
    assert.deepEqual(events, [{ evt: 'scan_profile_prefs_unparseable' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
