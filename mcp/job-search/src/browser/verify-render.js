// @ts-check
/**
 * Render controls for a page the owner must act on (a verification wall). Backs cap.setResourceBlock and
 * cap.reload for the apply capability and the LinkedIn prepare capability. The block flag lives on the
 * page's own policy object (session.policyFor(page)); session.js's route handler reads it live.
 */

const TURNSTILE_SELECTOR = 'iframe[src*="challenges.cloudflare.com"]';

/**
 * @param {any} page
 * @param {(page: any) => any} policyFor session.policyFor bound to its session
 */
export function makeRenderControls(page, policyFor) {
  /** Method of the last main-frame navigation; null until one is seen (treated as GET). @type {string|null} */
  let lastNavMethod = null;
  try {
    if (typeof page.on === 'function') {
      page.on('response', (/** @type {any} */ res) => {
        try {
          const req = res.request();
          if (req.isNavigationRequest() && req.frame() === page.mainFrame()) lastNavMethod = String(req.method()).toUpperCase();
        } catch {
          /* best effort */
        }
      });
    }
  } catch {
    /* best effort */
  }

  return {
    /** @param {boolean} block */
    async setResourceBlock(block) {
      const policy = policyFor(page);
      if (policy) policy.allowResources = !block;
    },
    /** @returns {Promise<{ reloaded: boolean, reason?: string }>} */
    async reload() {
      if (lastNavMethod && lastNavMethod !== 'GET') return { reloaded: false, reason: 'non_get' };
      try {
        const widget = await page.$(TURNSTILE_SELECTOR);
        const box = widget ? await widget.boundingBox() : null;
        if (box && box.width > 0 && box.height > 0) return { reloaded: false, reason: 'widget_present' };
      } catch {
        /* no widget probe possible: fall through to the reload */
      }
      await page.goto(page.url(), { waitUntil: 'domcontentloaded', timeout: 45000 });
      return { reloaded: true };
    },
    async bringToFront() {
      await page.bringToFront();
    },
  };
}
