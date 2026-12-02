// @ts-check
/**
 * Named read-only page.evaluate bodies (spec section 1). These functions run
 * INSIDE the browser page via capability.js; they must be self-contained
 * (no closures over module state), take at most one serializable argument,
 * and return only JSON-serializable values. They never dispatch events,
 * never call focus/submit/click, and are never sourced from config.
 *
 * Adapters never call these directly; they use the frozen capability object.
 * The registry at the bottom is what capability.js exposes by name.
 */

/**
 * Text of the first <script> matching a selector, parsed as JSON.
 * Returns null when absent or unparseable.
 * @param {string} selector
 */
export function readScriptJson(selector) {
  const el = document.querySelector(selector);
  if (!el || !el.textContent) return null;
  try {
    return JSON.parse(el.textContent);
  } catch {
    return null;
  }
}

/**
 * Every JSON-LD block on the page, parsed; unparseable blocks are skipped.
 * @returns {unknown[]}
 */
export function readJsonLd() {
  const out = [];
  const nodes = document.querySelectorAll('script[type="application/ld+json"]');
  for (const n of nodes) {
    try {
      out.push(JSON.parse(n.textContent || ''));
    } catch {
      /* skip */
    }
  }
  return out;
}

/**
 * Wall markers (spec section 4). Booleans only.
 */
export function wallMarkers() {
  return {
    challengeCloudflare: !!document.querySelector('iframe[src*="challenges.cloudflare.com"]'),
    challengeForm: !!document.querySelector('#challenge-form'),
    recaptcha: !!document.querySelector('iframe[title*="recaptcha"]'),
    // LinkedIn guest interstitial ("Sign in to see more jobs", "Join to view more") and an inline login
    // form: a page carrying either is a wall, never an end of results.
    guestInterstitial: /sign in to (see|view) more|join (linkedin )?to (see|view) more/i.test(String(document.body ? document.body.innerText || document.body.textContent || '' : '').slice(0, 20000)),
    loginForm: !!document.querySelector('input[name="session_key"], form.login__form, form[action*="login-submit"]'),
    title: String(document.title || '').slice(0, 120),
    url: String(location.href).split('?')[0].slice(0, 300),
  };
}

/**
 * Scroll one viewport down and report whether the document grew or the
 * bottom was reached. Scrolling is a read of the rendered list, not an
 * interaction with any control.
 */
export function scrollStep() {
  const before = document.documentElement.scrollHeight;
  window.scrollBy(0, window.innerHeight);
  const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
  return { before, after: document.documentElement.scrollHeight, atBottom };
}

/**
 * Indeed: the mosaic provider data embedded as window.mosaic.providerData,
 * reduced to the job-card list when present. Returns null when the shape is
 * not recognized so the adapter can fall back to the DOM extractor.
 */
export function indeedMosaicJobs() {
  try {
    // @ts-ignore browser global
    const mosaic = window.mosaic;
    const provider = mosaic && mosaic.providerData && mosaic.providerData['mosaic-provider-jobcards'];
    const results = provider && provider.metaData && provider.metaData.mosaicProviderJobCardsModel && provider.metaData.mosaicProviderJobCardsModel.results;
    if (!Array.isArray(results)) return null;
    return results.map((r) => ({
      jobkey: r.jobkey ? String(r.jobkey) : null,
      title: r.title ? String(r.title) : null,
      company: r.company ? String(r.company) : null,
      location: r.formattedLocation ? String(r.formattedLocation) : null,
      remote: r.remoteLocation === true,
      postedMs: typeof r.pubDate === 'number' ? r.pubDate : null,
      salaryText: r.salarySnippet && r.salarySnippet.text ? String(r.salarySnippet.text) : null,
      snippet: r.snippet ? String(r.snippet).slice(0, 600) : null,
    }));
  } catch {
    return null;
  }
}

/**
 * Indeed DOM fallback: job cards by data-jk attribute.
 */
export function indeedDomJobs() {
  const cards = document.querySelectorAll('[data-jk]');
  const out = [];
  for (const c of cards) {
    const jk = c.getAttribute('data-jk');
    if (!jk) continue;
    const title = c.querySelector('h2, [id^="jobTitle"]');
    const company = c.querySelector('[data-testid="company-name"]');
    const loc = c.querySelector('[data-testid="text-location"]');
    out.push({
      jobkey: jk,
      title: title ? String(title.textContent || '').trim() : null,
      company: company ? String(company.textContent || '').trim() : null,
      location: loc ? String(loc.textContent || '').trim() : null,
    });
  }
  return out;
}

/**
 * Indeed empty-state marker for wall classification.
 */
export function indeedEmptyState() {
  return !!document.querySelector('.jobsearch-NoResult-messageContainer, [data-testid="no-results"]');
}

/**
 * LinkedIn job cards from the search results list.
 */
export function linkedinJobCards() {
  const cards = document.querySelectorAll('[data-job-id], [data-occludable-job-id]');
  const out = [];
  for (const c of cards) {
    const id = c.getAttribute('data-job-id') || c.getAttribute('data-occludable-job-id');
    if (!id || !/^\d+$/.test(id)) continue;
    const title = c.querySelector('a[href*="/jobs/view/"] strong, .job-card-list__title, a.job-card-container__link');
    const company = c.querySelector('.job-card-container__primary-description, .artdeco-entity-lockup__subtitle, .job-card-container__company-name');
    const loc = c.querySelector('.job-card-container__metadata-item, .artdeco-entity-lockup__caption');
    const time = c.querySelector('time');
    out.push({
      id,
      title: title ? String(title.textContent || '').trim() : null,
      company: company ? String(company.textContent || '').trim() : null,
      location: loc ? String(loc.textContent || '').trim() : null,
      datetime: time ? time.getAttribute('datetime') : null,
    });
  }
  return out;
}

/**
 * LinkedIn guest search fragment (/jobs-guest/jobs/api/seeMoreJobPostings/search): one `li` per job card.
 * Returns each card's raw link href, its data-entity-urn when present, and the text fields; no id is parsed
 * here (the adapter does that, with the same rule normalize.js uses). `liCount` is the raw number of `li`
 * elements on the page, which is what the next page's `start` offset advances by.
 */
export function linkedinGuestCards() {
  const text = (/** @type {any} */ root, /** @type {string} */ sel) => {
    const el = root.querySelector(sel);
    return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : null;
  };
  const lis = document.querySelectorAll('li');
  const cards = [];
  for (const li of lis) {
    const a = li.querySelector('a.base-card__full-link');
    if (!a) continue;
    const holder = li.getAttribute('data-entity-urn') ? li : li.querySelector('[data-entity-urn]');
    const time = li.querySelector('time');
    cards.push({
      href: a.getAttribute('href'),
      urn: holder ? holder.getAttribute('data-entity-urn') : null,
      title: text(li, '.base-search-card__title'),
      company: text(li, '.base-search-card__subtitle'),
      location: text(li, '.job-search-card__location'),
      datetime: time ? time.getAttribute('datetime') : null,
    });
  }
  return { cards, liCount: lis.length };
}

/**
 * LinkedIn search shell: AFFIRMATIVE evidence that the page is a LinkedIn jobs search results page (a
 * results container, pagination, or the results header), plus the path and the keywords/location params
 * the page actually landed on, so the adapter can tell a real end of results from a redirect to some other
 * query. Global nav and the search box alone do not count: a soft-block page keeps those.
 */
export function linkedinSearchShell() {
  const shell = !!document.querySelector('.jobs-search-results-list, .scaffold-layout__list, .jobs-search-pagination, .artdeco-pagination, .jobs-search-results-list__subtitle, .jobs-search-results-list__title-heading');
  let params = new URLSearchParams('');
  let path = '';
  try {
    const u = new URL(String(location.href));
    params = u.searchParams;
    path = u.pathname;
  } catch {
    /* leave empty: the adapter treats a missing path or params as a mismatch */
  }
  return { shell, path, keywords: params.get('keywords'), location: params.get('location') };
}

/**
 * LinkedIn hydration probe, polled by the capability's waitForHydration while the Ember app is still a
 * loading skeleton. `cards` counts unique job ids that look like a card mapCard would accept (numeric id of
 * 6+ digits and a non-empty title); `empty` is LinkedIn's own no-results selector; `shell` is the same
 * search-shell evidence linkedinSearchShell reads. Booleans and a count only, never page text.
 */
export function linkedinHydration() {
  const seen = new Set();
  for (const c of document.querySelectorAll('[data-job-id], [data-occludable-job-id]')) {
    const id = c.getAttribute('data-job-id') || c.getAttribute('data-occludable-job-id');
    if (!id || !/^\d{6,}$/.test(id) || seen.has(id)) continue;
    const title = c.querySelector('a[href*="/jobs/view/"] strong, .job-card-list__title, a.job-card-container__link');
    if (!title || !String(title.textContent || '').trim()) continue;
    seen.add(id);
  }
  return {
    cards: seen.size,
    empty: !!document.querySelector('.jobs-search-no-results-banner, .jobs-search-no-results, [class*="no-results"]'),
    shell: !!document.querySelector('.jobs-search-results-list, .scaffold-layout__list, .jobs-search-pagination, .artdeco-pagination, .jobs-search-results-list__subtitle, .jobs-search-results-list__title-heading'),
  };
}

/**
 * LinkedIn empty-state marker.
 */
export function linkedinEmptyState() {
  return !!document.querySelector('.jobs-search-no-results-banner, .jobs-search-no-results, [class*="no-results"]');
}

/**
 * LinkedIn job detail: title, company, location, description text.
 */
export function linkedinJobDetail() {
  const q = (/** @type {string} */ sel) => {
    const el = document.querySelector(sel);
    return el ? String(el.textContent || '').trim() : null;
  };
  return {
    title: q('.job-details-jobs-unified-top-card__job-title, h1'),
    company: q('.job-details-jobs-unified-top-card__company-name, .topcard__org-name-link'),
    location: q('.job-details-jobs-unified-top-card__bullet, .topcard__flavor--bullet'),
    description: (() => {
      const el = document.querySelector('#job-details, .jobs-description__content, .description__text');
      return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 20000) : null;
    })(),
  };
}

/**
 * LinkedIn's LOGGED-OUT "jobs-guest" job posting page (LinkedIn extractor widening item 6c fallback B):
 * a static server-rendered page (no per-build hashed classes, unlike the logged-in jobs/view/<id> page
 * this replaces DOM extraction for), confirmed live against job 4461489435 -- .description__text or
 * .show-more-less-html__markup for the body, h2.top-card-layout__title for the title. `matched` is false
 * (a total, page-shape-level signal, distinct from "description too short") only when NONE of those three
 * selectors found anything at all, which combined with an authwall/captcha marker is what
 * src/adapters/linkedin.js's fetchDetail treats as 'guest_blocked' -- a short-but-present description is
 * NOT blocked, it is simply thin data the shared DETAIL_MIN_CHARS gate (scan-run.js) classifies 'empty'.
 * The apply-link selector below is prior knowledge, unverified against the live guest page in this brief
 * (see the adapter's own blindSpots): a markup change there silently yields no applyHref, never a crash.
 */
export function linkedinGuestJobDetail() {
  const blocked = /authwall|challenge|captcha/i.test(String(location.href))
    || Boolean(document.querySelector('.authwall, .challenge-page, iframe[src*="captcha" i], [data-tracking-control-name*="authwall" i]'));
  const descEl = document.querySelector('.description__text, .show-more-less-html__markup');
  const titleEl = document.querySelector('h2.top-card-layout__title');
  const matched = Boolean(descEl || titleEl);
  const description = descEl ? String(descEl.textContent || '').replace(/\s+/g, ' ').trim() : null;
  const title = titleEl ? String(titleEl.textContent || '').replace(/\s+/g, ' ').trim() : null;
  const applyAnchor = /** @type {HTMLAnchorElement|null} */ (document.querySelector(
    'a.apply-button, a[data-tracking-control-name*="apply" i], a[href*="/jobs/view/"][class*="apply" i]',
  ));
  const applyHref = applyAnchor && applyAnchor.href && !/^(javascript:|#)/i.test(applyAnchor.getAttribute('href') || '') ? applyAnchor.href : null;
  return { blocked, matched, description: description || null, title, applyHref };
}

/**
 * Indeed apply affordance: `{ kind, applyStartUrl, href, easyApplyOnly }`. TOTAL classification, default
 * `unknown` (any parse failure included). Evidence is bounded regex over the page's script text plus the
 * `a[data-testid="viewjob-apply"]` control:
 *   - company_site: that anchor is present, or `applyStartTrackingHref` holds a URL on host www.indeed.com
 *     with path exactly /applystart. `applyStartUrl` is that URL (query intact), else null.
 *   - indeed_apply: `indeedApplyBaseUrl` is https on apply.indeed.com AND no `applyStartTrackingHref` key.
 *   - external: an apply anchor whose href host is not indeed.com or *.indeed.com. `href` is that href.
 *   - unknown: everything else.
 * `easyApplyOnly` is true only for indeed_apply. Self-contained: it is serialized into the page.
 */
export function indeedApplyState() {
  /** @type {(kind: string, applyStartUrl?: string|null, href?: string|null) => { kind: string, applyStartUrl: string|null, href: string|null, easyApplyOnly: boolean }} */
  const out = (kind, applyStartUrl = null, href = null) => ({ kind, applyStartUrl, href, easyApplyOnly: kind === 'indeed_apply' });
  try {
    const MAX_SCRIPT_CHARS = 2000000;
    let text = '';
    for (const s of Array.from(document.querySelectorAll('script'))) {
      if (text.length >= MAX_SCRIPT_CHARS) break;
      text += `${String(s.textContent || '').slice(0, MAX_SCRIPT_CHARS - text.length)}\n`;
    }
    /** @type {(key: string) => string|null} */
    const grab = (key) => {
      const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.){1,2000})"`).exec(text);
      if (!m) return null;
      return m[1].replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
    };
    /** @type {(raw: string|null) => URL|null} */
    const parse = (raw) => {
      if (!raw) return null;
      try {
        return new URL(raw);
      } catch {
        return null;
      }
    };
    /** @type {(u: URL|null) => boolean} */
    const isApplyStart = (u) => Boolean(u && u.protocol === 'https:' && u.hostname.toLowerCase() === 'www.indeed.com' && u.port === '' && !u.username && !u.password && u.pathname === '/applystart');

    const anchor = /** @type {HTMLAnchorElement|null} */ (document.querySelector('a[data-testid="viewjob-apply"]'));
    const hasTrackingKey = /"applyStartTrackingHref"\s*:/.test(text);
    const tracking = parse(grab('applyStartTrackingHref'));
    const trackingOk = isApplyStart(tracking);
    if (anchor || trackingOk) {
      let start = trackingOk && tracking ? tracking.href : null;
      if (!start && anchor) {
        const a = parse(anchor.href || null);
        if (isApplyStart(a) && a) start = a.href;
      }
      return out('company_site', start, null);
    }
    const base = parse(grab('indeedApplyBaseUrl'));
    if (base && !hasTrackingKey && base.protocol === 'https:' && base.hostname.toLowerCase() === 'apply.indeed.com') return out('indeed_apply');
    const legacy = /** @type {HTMLAnchorElement|null} */ (document.querySelector('a[id*="applyButton" i], a.ia-IndeedApplyButton, a[href*="applystart"]'));
    if (legacy && legacy.href) {
      const u = parse(legacy.href);
      const host = u ? u.hostname.toLowerCase() : '';
      if (u && (u.protocol === 'https:' || u.protocol === 'http:') && host && host !== 'indeed.com' && !host.endsWith('.indeed.com')) return out('external', null, legacy.href);
    }
    return out('unknown');
  } catch {
    return out('unknown');
  }
}

/**
 * Indeed challenge probe (detect only): Cloudflare/challenge-form markers, every frame URL, bounded body text.
 */
export function indeedChallengeProbe() {
  const frameUrls = [];
  for (const f of Array.from(document.querySelectorAll('iframe, frame'))) {
    // The resolved URL (src property) handles protocol-relative and relative forms; fall back to the attribute.
    const src = /** @type {HTMLIFrameElement} */ (f).src || f.getAttribute('src');
    if (src) frameUrls.push(String(src).slice(0, 500));
  }
  return {
    challengeCloudflare: !!document.querySelector('iframe[src*="challenges.cloudflare.com"]'),
    challengeForm: !!document.querySelector('#challenge-form'),
    frameUrls: frameUrls.slice(0, 50),
    bodyText: String(document.body ? document.body.innerText || document.body.textContent || '' : '').slice(0, 20000),
  };
}

/**
 * Generic: plain text of the page body, bounded.
 */
export function bodyText() {
  return String(document.body ? document.body.innerText || document.body.textContent || '' : '').slice(0, 20000);
}

/**
 * Generic list extractor for exec boards: selectors validated by config.js
 * (no text=/:has-text/>>/xpath=). Returns hrefs and text only.
 * @param {{ item: string, title?: string, link?: string, location?: string }} sel
 */
export function genericListItems(sel) {
  const items = document.querySelectorAll(sel.item);
  const out = [];
  for (const it of items) {
    const linkEl = sel.link ? it.querySelector(sel.link) : it.querySelector('a[href]');
    const titleEl = sel.title ? it.querySelector(sel.title) : linkEl;
    const locEl = sel.location ? it.querySelector(sel.location) : null;
    out.push({
      href: linkEl ? linkEl.getAttribute('href') : null,
      title: titleEl ? String(titleEl.textContent || '').trim() : null,
      location: locEl ? String(locEl.textContent || '').trim() : null,
    });
  }
  return out;
}

/** Registry exposed to capability.js. Keys are the only names adapters may ask for. */
export const EXTRACTORS = Object.freeze({
  readScriptJson,
  readJsonLd,
  wallMarkers,
  scrollStep,
  indeedMosaicJobs,
  indeedDomJobs,
  indeedEmptyState,
  indeedChallengeProbe,
  linkedinJobCards,
  linkedinGuestCards,
  linkedinSearchShell,
  linkedinHydration,
  linkedinEmptyState,
  linkedinJobDetail,
  linkedinGuestJobDetail,
  indeedApplyState,
  bodyText,
  genericListItems,
});

/** @typedef {keyof typeof EXTRACTORS} ExtractorName */
