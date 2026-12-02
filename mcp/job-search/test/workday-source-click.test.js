// @ts-check
/**
 * Workday source browse, driver side: the row click is a trusted CDP mouse event, and a category click
 * is followed by a bounded wait for the expanded state. Fake CDP only: no browser, no PowerShell.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createAssistedDriver } from '../src/apply/easy-apply-driver.js';
import { WORKDAY_PROFILE } from '../src/apply/assisted/profiles/workday.js';

const TOP = ['Agency', 'Job Posting Site'].map((text) => ({ text, kind: 'category' }));
const LEAVES = ['Posting Site - Indeed', 'Posting Site - Linkedin'].map((text) => ({ text, kind: 'leaf' }));

/**
 * @param {(req: any, n: number) => any} page scripted page-op responder; n counts calls to the same op
 */
function harness(page) {
  /** @type {Array<{ method: string, params: any }>} */
  const sent = [];
  /** @type {Record<string, number>} */
  const counts = {};
  const cdp = /** @type {any} */ ({
    async attach() { return 's1'; },
    async detach() {},
    async send(/** @type {string} */ method, /** @type {any} */ params) {
      sent.push({ method, params });
      if (method === 'Runtime.evaluate') return { result: { objectId: 'g' } };
      if (method === 'Runtime.callFunctionOn') {
        const req = params.arguments[0].value;
        counts[req.op] = (counts[req.op] ?? 0) + 1;
        return { result: { value: page(req, counts[req.op]) } };
      }
      return {};
    },
  });
  let slept = 0;
  const driver = createAssistedDriver({ cdp, targetId: 't', pacing: false, sleep: async (ms) => { slept += ms; }, profile: WORKDAY_PROFILE });
  return { driver, sent, slept: () => slept, mouse: () => sent.filter((s) => s.method === 'Input.dispatchMouseEvent').map((s) => s.params) };
}

describe('msSrcClick is a trusted mouse click', () => {
  test('locates the row, then dispatches mouseMoved, mousePressed, mouseReleased at its center', async () => {
    const h = harness((req) => (req.op === 'ms_src_locate' ? { ok: true, clicked: 'Job Posting Site', x: 120, y: 340 } : { ok: false, reason: 'unexpected' }));
    await h.driver.attach();
    const r = await h.driver.msSrcClick('e1', 'Job Posting Site', 'category');
    assert.deepEqual(r, { ok: true, clicked: 'Job Posting Site' });
    const m = h.mouse();
    assert.deepEqual(m.map((p) => p.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
    for (const p of m) assert.deepEqual([p.x, p.y], [120, 340]);
    assert.deepEqual([m[1].button, m[1].clickCount, m[2].button], ['left', 1, 'left']);
    assert.ok(!h.sent.some((s) => s.method === 'Runtime.callFunctionOn' && s.params.arguments[0].value.op === 'ms_src_click'));
  });
  test('a leaf click goes the same way, and a locate failure dispatches nothing', async () => {
    const ok = harness(() => ({ ok: true, clicked: 'x', x: 5, y: 6 }));
    await ok.driver.attach();
    await ok.driver.msSrcClick('e1', 'x', 'leaf');
    assert.equal(ok.mouse().length, 3);
    const bad = harness(() => ({ ok: false, reason: 'covered' }));
    await bad.driver.attach();
    const r = await bad.driver.msSrcClick('e1', 'x', 'leaf');
    assert.deepEqual(r, { ok: false, reason: 'covered' });
    assert.equal(bad.mouse().length, 0);
  });
  test('a row not rendered yet is found by scrolling the virtualized list, then clicked', async () => {
    const h = harness((req, n) => {
      if (req.op === 'ms_src_locate') return n < 2 ? { ok: false, reason: 'no_exact_option' } : { ok: true, clicked: 'x', x: 1, y: 2 };
      if (req.op === 'ms_src_rows') return { ok: true, rows: [], pills: [], scroll: { top: 0, height: 500, client: 200 } };
      if (req.op === 'ms_src_scroll') return { ok: true, top: 200 };
      return { ok: false, reason: 'unexpected' };
    });
    await h.driver.attach();
    const r = await h.driver.msSrcClick('e1', 'x', 'leaf');
    assert.equal(r.ok, true);
    assert.equal(h.mouse().length, 3);
  });
});

describe('msSrcAwaitExpanded', () => {
  test('succeeds once the leaves render, after a few unexpanded reads', async () => {
    const h = harness((req, n) => (n < 3 ? { ok: true, back: false, rows: TOP } : { ok: true, back: true, rows: LEAVES }));
    await h.driver.attach();
    const r = await h.driver.msSrcAwaitExpanded('e1', TOP);
    assert.equal(r.ok, true);
    assert.deepEqual(r.rows, LEAVES);
  });
  test('times out as category_not_expanded after 5 s, with the rows last seen', async () => {
    const h = harness(() => ({ ok: true, back: false, rows: TOP }));
    await h.driver.attach();
    const r = await h.driver.msSrcAwaitExpanded('e1', TOP);
    assert.deepEqual([r.ok, r.reason], [false, 'category_not_expanded']);
    assert.deepEqual(r.rows, TOP);
    assert.ok(h.slept() >= 4900 && h.slept() <= 5100, `slept ${h.slept()}`);
  });
  test('a back button left over from an earlier expansion does not count while the rows are the top level', async () => {
    const h = harness(() => ({ ok: true, back: true, rows: TOP }));
    await h.driver.attach();
    const r = await h.driver.msSrcAwaitExpanded('e1', TOP);
    assert.equal(r.reason, 'category_not_expanded');
  });
  test('a back button over an empty (still loading) list does not count', async () => {
    const h = harness(() => ({ ok: true, back: true, rows: [] }));
    await h.driver.attach();
    const r = await h.driver.msSrcAwaitExpanded('e1', TOP);
    assert.equal(r.reason, 'category_not_expanded');
  });
});
