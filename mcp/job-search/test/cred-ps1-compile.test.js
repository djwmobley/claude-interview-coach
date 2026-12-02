// @ts-check
/**
 * scripts/cred.ps1 static guard (never spawns PowerShell): the C# block must be a full compilation unit
 * passed to Add-Type -TypeDefinition. -MemberDefinition wraps its text inside a generated class, so a
 * `using` line in it fails to compile in Windows PowerShell 5.1 ("Invalid token 'using' in class, struct,
 * or interface member declaration") and unattended Workday sign-in crashed on it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { packageRoot } from '../src/core/config.js';

const src = fs.readFileSync(path.join(packageRoot(), 'scripts', 'cred.ps1'), 'utf8');

test('cred.ps1 compiles its C# with -TypeDefinition, never -MemberDefinition', () => {
  assert.match(src, /Add-Type\s+-TypeDefinition/);
  assert.doesNotMatch(src, /-MemberDefinition/);
});

test('cred.ps1 keeps the IcJobSearch.CredMan type and its nested CREDENTIAL struct', () => {
  assert.match(src, /namespace IcJobSearch/);
  assert.match(src, /public static class CredMan/);
  assert.match(src, /public struct CREDENTIAL/);
  assert.match(src, /IcJobSearch\.CredMan\+CREDENTIAL/);
});
