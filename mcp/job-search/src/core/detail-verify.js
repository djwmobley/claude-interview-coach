// @ts-check
/**
 * Interactive verification for blocked detail pages (S6). When a detail fetch comes back blocked:* and
 * the run (any run, scheduled or interactive)
 * the source's own scan-Chrome page is already sitting on the blocked URL. "Pop" means: bring that
 * page to the front of the scan Chrome window so Damian can click the verification, show a notice, and
 * poll the page text every 15 s with classifyDetail until it stops classifying as blocked.
 *
 * Why the scan Chrome page and not the OS browser (google reauth's launchOsBrowser): clearing a
 * Cloudflare or Indeed challenge sets a clearance cookie in the browser profile that makes the
 * following fetches. The scan profile is the one that fetches, and only a page we hold can be polled.
 *
 * Limit: 10 minutes of total waiting per run across all sources and all callers (list pages, detail pages,
 * auto-apply prepare). Scheduled and interactive runs both pop and wait; the budget running out is the fallback. Everything time-related is injected so the logic is testable
 * with fakes (no real sleeping, no browser).
 */
import { classifyDetail, isBlockedClass } from '../browser/detail-classify.js';

export const VERIFY_POLL_MS = 15000;
export const VERIFY_TOTAL_CAP_MS = 10 * 60 * 1000;

/**
 * @typedef {Object} VerifyDeps
 * @property {boolean} [interactive] informational only; the wait applies to every run
 * @property {(source: string) => Promise<any>} capFor scan-Chrome capability for the source (null when no browser)
 * @property {(ms: number) => Promise<void>} sleep
 * @property {(source: string, message: string) => (void|Promise<void>)} notify dashboard notice hook
 * @property {(f: any) => void} [log]
 * @property {number} [pollMs]
 * @property {number} [totalCapMs]
 * @property {AbortSignal} [signal]
 */

/**
 * @param {VerifyDeps} deps
 */
export function createVerifyCoordinator(deps) {
  const pollMs = deps.pollMs ?? VERIFY_POLL_MS;
  const totalCapMs = deps.totalCapMs ?? VERIFY_TOTAL_CAP_MS;
  const log = deps.log ?? (() => {});
  /** @type {Set<string>} */
  const popped = new Set();
  /** @type {Set<string>} */
  const deferred = new Set();
  let waitedMs = 0;

  /**
   * One blocked detail fetch for `source`. Resolves 'cleared' (caller retries the fetch once) or
   * 'deferred' (caller stops this source's detail fetches for the run).
   * @param {string} source
   * @param {{ url?: string|null, reason: string, cap?: any }} info
   * @returns {Promise<'cleared'|'deferred'>}
   */
  async function onBlocked(source, info) {
    // Every run waits, scheduled and interactive alike. After one unanswered timeout the budget is spent,
    // so later challenges fall back at once and an unattended run still finishes.
    if (deferred.has(source) || waitedMs >= totalCapMs) {
      deferred.add(source);
      return 'deferred';
    }
    popped.add(source);
    const cap = info.cap ?? (await deps.capFor(source));
    if (!cap) {
      deferred.add(source);
      return 'deferred';
    }
    const label = source.charAt(0).toUpperCase() + source.slice(1);
    // The owner must see the challenge rendered (Turnstile needs its stylesheet): lift the scan resource
    // block for the whole wait, reload once so the page loads with styles, and ALWAYS restore the block.
    try {
      try {
        if (typeof cap.setResourceBlock === 'function') {
          await cap.setResourceBlock(false);
          if (typeof cap.reload === 'function') await cap.reload();
        } else {
          log({ evt: 'detail_verify_no_resource_block', source });
        }
      } catch (err) {
        log({ evt: 'detail_verify_render_lift_failed', source, error: String(/** @type {any} */ (err)?.message ?? err).slice(0, 120) });
        /* best effort: the wait still proceeds on the page as it is */
      }
      try {
        if (typeof cap.bringToFront === 'function') await cap.bringToFront();
      } catch {
        /* best effort: the page is still open in the scan Chrome window */
      }
      return await waitForOwner(source, label, info, cap);
    } finally {
      try {
        if (typeof cap.setResourceBlock === 'function') await cap.setResourceBlock(true);
      } catch {
        /* the page may be closed */
      }
    }
  }

  /**
   * @param {string} source
   * @param {string} label
   * @param {{ url?: string|null, reason: string }} info
   * @param {any} cap
   * @returns {Promise<'cleared'|'deferred'>}
   */
  async function waitForOwner(source, label, info, cap) {
    await deps.notify(source, `${label} needs verification`);
    log({ evt: 'detail_verify_popped', source, reason: info.reason, url: info.url ?? null });
    while (waitedMs < totalCapMs) {
      if (deps.signal?.aborted) break;
      const slice = Math.min(pollMs, totalCapMs - waitedMs);
      await deps.sleep(slice);
      waitedMs += slice;
      let cls = 'blocked:captcha';
      try {
        // A capability without readJson (the LinkedIn prepare page) is polled through its HTML text.
        const text = typeof cap.readJson === 'function'
          ? /** @type {string} */ (await cap.readJson('bodyText'))
          : String(await cap.readHtml()).replace(/<[^>]*>/g, ' ');
        /** @type {any} */
        let markers = null;
        try {
          markers = typeof cap.readJson === 'function' ? await cap.readJson('wallMarkers') : null;
        } catch {
          markers = null;
        }
        cls = classifyDetail({ text, url: markers?.url ?? info.url ?? null, wallSignals: markers });
      } catch {
        /* the page may be mid-navigation after the click: keep polling */
      }
      if (!isBlockedClass(cls)) {
        log({ evt: 'detail_verify_cleared', source, waited_ms: waitedMs });
        return 'cleared';
      }
    }
    deferred.add(source);
    log({ evt: 'detail_verify_timeout', source, waited_ms: waitedMs });
    return 'deferred';
  }

  /** The retry after 'cleared' blocked again: defer, never pop a second time. @param {string} source */
  function markDeferred(source) {
    deferred.add(source);
  }

  return {
    onBlocked,
    markDeferred,
    isDeferred: (/** @type {string} */ source) => deferred.has(source),
    get waitedMs() { return waitedMs; },
    get poppedSources() { return [...popped]; },
  };
}

/** @type {ReturnType<typeof createVerifyCoordinator>|null} */
let runCoordinator = null;

/**
 * Register the auto-apply run's coordinator so every later consumer in the process (the apply worker's
 * company_site prelude) waits against the SAME run-level budget instead of opening a second one.
 * @param {ReturnType<typeof createVerifyCoordinator>|null} coordinator
 */
export function setRunVerifyCoordinator(coordinator) {
  runCoordinator = coordinator;
}

/** The registered run coordinator, or null when no run has registered one. */
export function getRunVerifyCoordinator() {
  return runCoordinator;
}

/**
 * List-page wall decision: a wall that returns after a cleared retry never asks the owner again (mirrors the
 * detail path): the source is deferred and the caller takes its fallback.
 * @param {{ onBlocked: Function, markDeferred: (s: string) => void }} verify
 * @param {string} source
 * @param {{ url: string|null, reason: string }} info
 * @param {boolean} retried
 */
export async function listWallVerify(verify, source, info, retried) {
  if (retried) {
    verify.markDeferred(source);
    return 'deferred';
  }
  return verify.onBlocked(source, info);
}
