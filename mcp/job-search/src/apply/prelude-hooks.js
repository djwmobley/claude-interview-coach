// @ts-check
/**
 * The two prelude hooks the worker hands to an adapter's prepare() (company_site reads both):
 *   verify  - the auto-apply run's verification coordinator (src/core/detail-verify.js), so a verification
 *             page pops, notifies and waits against the SAME run-level budget. Falls back to a coordinator
 *             of the worker's own only when no run registered one (a dashboard resume, a single --application).
 *   reroute - a landed known ATS moves the application to that ATS (src/apply/reroute.js rerouteLandedAts),
 *             under the same per-run reroute cap.
 * Built in one place (runApplyWorker); callers never pass flags. Tests inject `deps.verify` / `deps.reroute`.
 */
import { createVerifyCoordinator, getRunVerifyCoordinator } from '../core/detail-verify.js';
import { pingIndeedWaiting } from '../core/indeed-ping.js';
import { rerouteLandedAts } from './reroute.js';

/** Per-process reroute budget used when no caller supplies one (the auto-apply run shares its own through deps). */
/** @type {{ used: number, max: number }|null} */
let processRerouteBudget = null;

/**
 * @param {{
 *   client: import('pg').ClientBase, applicationId: number, config: any,
 *   log: (f: any) => void, sleep: (ms: number) => Promise<void>,
 *   exclusionConfig: any, freshConfig: () => any,
 *   verify?: ReturnType<typeof createVerifyCoordinator>|null,
 *   reroute?: ((o: { url: string, ats: string }) => Promise<any>)|null,
 *   rerouteBudget?: { used: number, max: number },
 *   rerouteDeps?: Partial<Parameters<typeof rerouteLandedAts>[3]>,
 *   notify?: (source: string, message: string) => Promise<void>,
 * }} o
 */
export function makePreludeHooks(o) {
  const verify = o.verify ?? getRunVerifyCoordinator() ?? createVerifyCoordinator({
    // company_site hands its own page to onBlocked (info.cap), so no source needs a scan-Chrome lookup here.
    capFor: async () => null,
    sleep: o.sleep,
    log: o.log,
    notify: o.notify ?? (async (source, message) => {
      o.log({ evt: 'apply_verify_needed', source, message });
      const ping = await pingIndeedWaiting({ configDir: o.config.configDir });
      if (!ping.ok) o.log({ evt: 'apply_verify_ping_failed', reason: ping.reason });
    }),
  });
  const budget = o.rerouteBudget ?? (processRerouteBudget ??= { used: 0, max: o.config?.autoApply?.reroute?.maxPerRun ?? 5 });
  const reroute = o.reroute ?? (async (/** @type {{ url: string, ats: string }} */ landed) => {
    if (o.config?.autoApply?.reroute?.enabled === false) return { outcome: 'deferred', reason: 'reroute_disabled' };
    return rerouteLandedAts(o.client, o.applicationId, landed, {
      config: o.config, freshConfig: o.freshConfig, exclusionConfig: o.exclusionConfig, now: () => new Date(), log: o.log,
      runBudget: budget, scanRanToday: false, connectDedicated: /** @type {any} */ (null), openBrowser: /** @type {any} */ (async () => null),
      ...o.rerouteDeps,
    });
  });
  return { verify, reroute };
}
