// @ts-check
/** reroute outcome labels: the unresolved label is source-neutral (Indeed and exec-board rows reach it too). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PARK_LABELS } from '../src/apply/reroute.js';

test('reroute_unresolved label does not name LinkedIn (an Indeed row can park with it)', () => {
  assert.doesNotMatch(PARK_LABELS.reroute_unresolved, /LinkedIn/);
  assert.match(PARK_LABELS.reroute_unresolved, /could not be resolved/);
});
