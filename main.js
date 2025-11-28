/**
 * Job → LinkedIn company → About → external website → bounded same-domain crawl.
 * Generates application email + interview cheat-sheet when OPENAI_API_KEY is set.
 */

import { Actor, log } from 'apify';
import { PlaywrightCrawler, RequestQueue } from 'crawlee';
import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';
import { generateEmail, generateCheatSheet } from './llm.js';

// ---- constants (must be above any awaits to avoid TDZ) ----
const STOPWORDS = new Set([
  'Jobs','People','Learning','Join now','Sign in',
  'User Agreement','Privacy Policy','Cookie Policy',
  'Report this job','Save','Explore More',
]);
const BLOCKED_HOST_RE = /(linkedin\.com|lnkd\.in|facebook\.com|instagram\.com|twitter\.com|x\.com|t\.co|google\.[^/]+|bing\.com|doubleclick\.net|adservice\.google\.com|cloudfront\.net|youtube\.com|youtu\.be)/i;

// ---- state (in-memory for one run) ----
const state = {
  cfg: null,
  job: null,
  jobMarkdown: '',
  jobLinks: [],
  companyHost: null,
  companyUrlsSeen: new Set(),
  company: {
    tagline: null,
    mission: null,
    products: new Set(),
    customers: new Set(),
    industries: new Set(),
    values: new Set(),
    recentPosts: [],
    recentNews: [],
    stackOrTools: new Set(),
    officeLocations: new Set(),
  },
};

if (!process.env.OPENAI_API_KEY) {
  log.warning('OPENAI_API_KEY is missing — LLM outputs may be empty.');
}

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const defaults = {
  jobUrl: undefined,        // e.g. 'https://www.linkedin.com/jobs/view/123456/'
  companyUrl: undefined,    // optional seed to skip LinkedIn
  roleTitle: undefined,
  tone: 'confident, concise, friendly',
  maxCompanyPages: 8,       // keep tight to save credits
  countryLang: { country: 'DE', languages: ['en'] },
};
state.cfg = { ...defaults, ...input };

const proxyConfiguration = await Actor.createProxyConfiguration();
const requestQueue = await RequestQueue.open();

// Seeds
if (state.cfg.companyUrl) {
  const home = normalizeHome(state.cfg.companyUrl);
  state.companyHost = safeHost(home);
  await requestQueue.addRequest({ url: home, userData: { label: 'COMPANY_HOME' } });
  await enqueueCompanySeeds(home, requestQueue, state.cfg.maxCompanyPages);
}
if (state.cfg.jobUrl) {
  await requestQueue.addRequest({ url: state.cfg.jobUrl, uniqueKey: 'JOB', userData: { label: 'JOB' } });
}
if (!state.cfg.jobUrl && !state.cfg.companyUrl) {
  throw new Error('Provide at least one of: jobUrl or companyUrl in actor input.');
}

const crawler = new PlaywrightCrawler({
  proxyConfiguration,
  requestQueue,
  maxRequestsPerCrawl: 40,
  maxConcurrency: 2,
  requestHandlerTimeoutSecs: 35,
  navigationTimeoutSecs: 25,
  launchContext: { launchOptions: { args: ['--disable-gpu'], headless: true } },

  requestHandler: async ({ request, page, enqueueLinks, log }) => {
    const label = request.userData?.label;

    if (label === 'JOB') {
      log.info('Scraping job page…');
      await page.goto(request.url, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await expandLinkedInIfPresent(page);

      const html = await page.content();
      const { markdown, links } = await extractReadable(html, request.url);
      state.jobMarkdown = markdown;
      state.jobLinks = reduceJobLinks(links);

      // Extract structured job fields
      const job = await extractJobFields(page);
      if (!job.title && state.cfg.roleTitle) job.title = state.cfg.roleTitle;
      if (job?.employmentType) {
        const v = job.employmentType.toLowerCase();
        job.employmentType = ['full-time','part-time','contract','temporary','internship'].find(x => v.includes(x)) || null;
      }
      state.job = job;

      // Try website from LD
      if (!state.companyHost && state.job?.orgUrl) {
        const home = normalizeHome(state.job.orgUrl);
        state.companyHost = safeHost(home);
        await requestQueue.addRequest({ url: home, userData: { label: 'COMPANY_HOME' } });
      }

      // Prefer curated "Company website" first
      const websiteLink = state.jobLinks.find(l => /Company website/i.test(l.text))?.url;
      if (websiteLink && !state.companyHost) {
        const home = normalizeHome(websiteLink);
        state.companyHost = safeHost(home);
        await requestQueue.addRequest({ url: home, userData: { label: 'COMPANY_HOME' } });
      }

      // If still missing, pivot to LinkedIn company profile
      if (!state.companyHost) {
        const liProfile = state.jobLinks.find(l => /LinkedIn company profile/i.test(l.text))?.url;
        if (liProfile) {
          await requestQueue.addRequest({ url: liProfile, userData: { label: 'LI_PROFILE' } });
        }
      }

      // Remote/location inference
      if (!state.job.employmentType) {
        const hay = [ ...(state.job.responsibilities||[]), ...(state.job.requirements||[]), state.job.description||'' ]
          .join(' ').toLowerCase();
        for (const t of ['contract','full-time','part-time','temporary','internship']) {
          if (hay.includes(t)) { state.job.employmentType = t; break; }
        }
      }
      if (!state.job.location && /remote/i.test([ ...(state.job.responsibilities||[]), ...(state.job.requirements||[]), state.job.description||'' ].join(' '))) {
        state.job.location = 'Remote';
      }

      log.info('Job extracted', { company: state.job?.company, title: state.job?.title });
    }

    else if (label === 'LI_PROFILE') {
      // Step 1: ensure we're on the About tab (About/Інформація/Про нас)
      await page.goto(request.url, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await page.waitForTimeout(400);

      // Try to click the About tab if present
      const aboutHref = await page.evaluate(() => {
        const links = [...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href') || '');
        // canonical /company/<slug>/about/
        const direct = links.find(h => /\/company\/[^/]+\/about\/?$/i.test(h));
        return direct || null;
      });
      if (aboutHref) {
        const target = aboutHref.startsWith('http') ? aboutHref : new URL(aboutHref, location.href).toString();
        await page.goto(target, { waitUntil: 'domcontentloaded' }).catch(() => {});
        await page.waitForTimeout(300);
      }

      // Step 2: extract external website (button text is localized)
      const tokens = (state.job?.company || '').toLowerCase().split(/\W+/).filter(t => t.length >= 4);
      const site = await page.evaluate(({ tokens, blockedReSrc }) => {
        const BLOCKED = new RegExp(blockedReSrc, 'i');
        const kw = /(website|вебсайт|сайт|visit website|відвідати вебсайт|відвідати сайт|переглянути вебсайт)/i;

        const anchors = [...document.querySelectorAll('a[href^="http"]')];

        // 1) Look for explicit "Visit website" button/aria-label
        const byText = anchors.find(a => kw.test((a.textContent||'') + ' ' + (a.getAttribute('aria-label')||'')));
        if (byText && !BLOCKED.test(byText.href)) return byText.href;

        // 2) Look for definition list item labeled "Website"
        const dl = [...document.querySelectorAll('dt,div,span,strong')].find(el => /website|вебсайт|сайт/i.test(el.textContent||''));
        const nearbyLink = dl ? (dl.parentElement?.querySelector('a[href^="http"]') || dl.closest('section,div')?.querySelector('a[href^="http"]')) : null;
        if (nearbyLink && !BLOCKED.test(nearbyLink.href)) return nearbyLink.href;

        // 3) Score external links by token match + homepage preference
        const scored = anchors
          .map(a => a.href)
          .filter(h => !BLOCKED.test(h))
          .map(href => {
            try {
              const u = new URL(href);
              const host = u.hostname.toLowerCase();
              const tokenScore = (tokens||[]).reduce((acc,t)=> acc + (host.includes(t) ? 5 : 0), 0);
              const isHome = u.pathname === '/' ? 2 : 0;
              const pathPenalty = u.pathname === '/' ? 0 : Math.min(3, u.pathname.split('/').filter(Boolean).length);
              return { href, score: tokenScore + isHome - pathPenalty };
            } catch { return { href, score: -10 }; }
          })
          .sort((a,b) => b.score - a.score);
        return scored[0]?.href || null;
      }, { tokens, blockedReSrc: BLOCKED_HOST_RE.source });

      if (site) {
        const home = normalizeHome(site);
        state.companyHost = safeHost(home);
        await requestQueue.addRequest({ url: home, userData: { label: 'COMPANY_HOME' } });
      } else {
        log.warning('No external website found on LinkedIn company page.');
      }
    }

    else if (label === 'COMPANY_HOME') {
      const html = await page.content();
      const { articleText, links } = await extractReadable(html, request.url);

      aggregateCompanyFacts({ url: request.url, html, text: articleText });

      const host = safeHost(request.url);
      const PREFERRED = /(?:^|\/)(about|company|careers|jobs|team|product|pricing|press|news|blog|values|case-studies)(\/|$)/i;

      for (const { url } of links ?? []) {
        const u = normalizeUrl(url);
        if (!u) continue;
        if (safeHost(u) !== host) continue;
        if (!PREFERRED.test(u)) continue;
        if (state.companyUrlsSeen.has(u)) continue;
        if (state.companyUrlsSeen.size >= state.cfg.maxCompanyPages) break;

        state.companyUrlsSeen.add(u);
        await requestQueue.addRequest({ url: u, userData: { label: 'COMPANY' } });
      }

      log.info('COMPANY_HOME processed', { home: request.url, enqueued: state.companyUrlsSeen.size });
    }

    else if (label === 'COMPANY') {
      const html = await page.content();
      const { articleText } = await extractReadable(html, request.url);
      aggregateCompanyFacts({ url: request.url, html, text: articleText });

      if (state.companyUrlsSeen.size < state.cfg.maxCompanyPages) {
        await enqueueLinks({
          strategy: 'same-domain',
          globs: [
            '**/about*','**/company*','**/careers*','**/jobs*',
            '**/team*','**/product*','**/pricing*','**/press*',
            '**/news*','**/blog*','**/values*','**/case-studies*',
          ],
          transformRequestFunction: (rq) => {
            const u = normalizeUrl(rq.url);
            if (!u) return null;
            if (safeHost(u) !== state.companyHost) return null;
            if (state.companyUrlsSeen.has(u)) return null;
            if (state.companyUrlsSeen.size >= state.cfg.maxCompanyPages) return null;
            state.companyUrlsSeen.add(u);
            rq.userData = { label: 'COMPANY' };
            rq.url = u;
            return rq;
          },
        });
      }
    }

    else {
      log.debug('Unknown label, skipping', { url: request.url });
    }
  },
});

// ---------------- run ----------------
await crawler.run();

// -------- POST: quality + outputs (LLM optional) --------
const companyExtract = finalizeCompany();
const quality = assessQuality({ job: state.job, jobLinks: state.jobLinks });

const email = await (quality.ok
  ? generateEmail({ job: state.job ?? {}, company: companyExtract, tone: state.cfg.tone }).catch(() => '')
  : Promise.resolve(''));

const cheat = await (quality.ok
  ? generateCheatSheet({ job: state.job ?? {}, company: companyExtract }).catch(() => '')
  : Promise.resolve(''));

await Actor.pushData({
  meta: { producedAt: new Date().toISOString() },
  job: state.job,
  jobMarkdown: state.jobMarkdown,
  jobLinks: state.jobLinks,
  companyExtract,
  outputs: quality.ok ? { email, cheat } : {},
  status: quality.ok ? 'ok' : 'incomplete',
  reasons: quality.ok ? [] : quality.reasons,
});

await Actor.setValue('email.md', email || '# Email not generated (insufficient data or missing OPENAI_API_KEY)\n');
await Actor.setValue('cheatsheet.md', cheat || '# Cheat-sheet not generated (insufficient data or missing OPENAI_API_KEY)\n');

log.info('Done. Wrote email.md + cheatsheet.md + dataset item.');
await Actor.exit();

// ================= helpers =================
function reduceJobLinks(links = []) {
  const meta = { curated: [], companyProfileUrl: null, companyWebsiteUrl: null, applyUrl: null };
  const seen = new Set();

  const add = (text, url) => {
    try {
      const u = new URL(url);
      const key = u.hostname + u.pathname;
      if (seen.has(key)) return;
      seen.add(key);
      meta.curated.push({ text: (text || u.hostname).trim(), url: u.href });
    } catch {}
  };

  for (const it of links) {
    const url = typeof it === 'string' ? it : it?.url;
    const text = typeof it === 'string' ? '' : (it?.text || '');
    if (!url) continue;

    let keep = true;
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      const p = u.pathname.toLowerCase();
      const href = u.href.toLowerCase();

      if (h.includes('linkedin.com')) {
        if (/^\/company\//.test(p) && !meta.companyProfileUrl) {
          meta.companyProfileUrl = u.href;
          keep = false;
        } else {
          keep = false;
        }
      }
      if (keep && /apply|careers|jobs|work-with|join-us/i.test(href) && !meta.applyUrl) meta.applyUrl = u.href;
      if (keep && !meta.companyWebsiteUrl && !BLOCKED_HOST_RE.test(h)) meta.companyWebsiteUrl = u.href;
      if (keep) add(text, url);
    } catch {}
  }

  const curated = [];
  if (meta.companyWebsiteUrl) curated.push({ text: 'Company website', url: meta.companyWebsiteUrl });
  if (meta.applyUrl && meta.applyUrl !== meta.companyWebsiteUrl) curated.push({ text: 'Apply', url: meta.applyUrl });
  curated.push(...meta.curated.slice(0, 3));
  if (meta.companyProfileUrl) curated.push({ text: 'LinkedIn company profile', url: meta.companyProfileUrl });
  return curated.slice(0, 5);
}

function cleanBullets(arr = []) {
  return arr
    .map(s => (s || '').replace(/\s+/g, ' ').trim())
    .filter(s =>
      s.length >= 20 &&
      ![...STOPWORDS].some(w => s.includes(w)) &&
      !/^(Seniority level|Employment type|Job function|Industries?)\b/i.test(s) &&
      !/\b\d+\s+(day|week|month)s?\s+ago\b/i.test(s)
    )
    .slice(0, 15);
}

function normalizeLocation(s) {
  if (!s) return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  if (/clear text|join|sign in|privacy|cookie|user agreement/i.test(t)) return null;
  if (!/[a-z]/i.test(t)) return null;
  return t;
}

function relativeToISO(rel, now = new Date()) {
  if (!rel) return null;
  const m = String(rel).toLowerCase().match(/(\d+)\s+(minute|hour|day|week|month|year)s?\s+ago/);
  if (!m) return null;
  const n = Number(m[1]); const unit = m[2];
  const d = new Date(now);
  ({ minute:()=>d.setMinutes(d.getMinutes()-n),
     hour:()=>d.setHours(d.getHours()-n),
     day:()=>d.setDate(d.getDate()-n),
     week:()=>d.setDate(d.getDate()-7*n),
     month:()=>d.setMonth(d.getMonth()-n),
     year:()=>d.setFullYear(d.getFullYear()-n) }[unit]?.());
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

async function extractJobFields(page) {
  return page.evaluate(() => {
    const text = (el) => el?.textContent?.trim() || '';
    const sel = (s) => document.querySelector(s);

    function parseLd() {
      const blocks = [...document.querySelectorAll('script[type="application/ld+json"]')];
      for (const s of blocks) {
        try {
          const data = JSON.parse(s.textContent || 'null');
          const arr = Array.isArray(data) ? data : [data];
          const getJP = (d) => {
            if (!d) return null;
            if (d['@type'] === 'JobPosting') return d;
            if (Array.isArray(d['@graph'])) return d['@graph'].find(x => x['@type'] === 'JobPosting');
            return null;
          };
          for (const item of arr) {
            const jp = getJP(item);
            if (jp) {
              const organizationUrl = jp?.hiringOrganization?.url || jp?.hiringOrganization?.sameAs || '';
              return {
                title: jp.title || '',
                company: jp.hiringOrganization?.name || '',
                employmentType: (jp.employmentType || '').toString().toLowerCase(),
                description: jp.description ? jp.description.replace(/<[^>]+>/g, '').trim() : '',
                location: (jp.jobLocation?.address?.addressLocality ||
                           jp.jobLocation?.address?.addressRegion ||
                           jp.jobLocation?.address?.addressCountry || '').toString(),
                postedDate: jp.datePosted || '',
                organizationUrl,
              };
            }
          }
        } catch {}
      }
      return null;
    }

    const ld = parseLd();
    const title = ld?.title || text(sel('h1')) || text(sel('[data-test-id*="job-title"]')) || '';
    let company = ld?.company || text(sel('a[href*="/company/"], [data-company-name], .topcard__org-name-link')) || '';
    if (!company) {
      const near = sel('h1')?.parentElement;
      if (near) company = text(near.querySelector('a, span')) || company;
    }

    const bullets = [...document.querySelectorAll('li')].map(li => text(li)).filter(Boolean);
    const locationRaw = ld?.location || text(sel('[data-test-id*="location"], [aria-label*="Location"], [class*="location"]')) || '';
    const employmentRaw = ld?.employmentType || text(sel('[data-test-id*="employment"], [aria-label*="Employment"], [class*="employment"]')) || '';
    const postedRaw = ld?.postedDate || text(sel('time[datetime]')) || text(sel('[class*="posted"], [data-test-id*="posted"]')) || '';

    return {
      title, company, bullets, locationRaw, employmentRaw, postedRaw,
      description: ld?.description || '', organizationUrl: ld?.organizationUrl || '',
    };
  }).then((raw) => {
    const out = {};
    out.title = raw.title || null;
    out.company = raw.company || null;
    const cleaned = cleanBullets(raw.bullets || []);
    out.responsibilities = cleaned.slice(0, 8);
    out.requirements = cleaned.slice(8, 16);
    out.location = normalizeLocation(raw.locationRaw);
    const v = (raw.employmentRaw || '').toLowerCase();
    out.employmentType = ['full-time','part-time','contract','temporary','internship'].find(m => v.includes(m)) || null;
    const relISO = relativeToISO(raw.postedRaw);
    out.postedDate = relISO || (/\d{4}-\d{2}-\d{2}/.test(raw.postedRaw) ? raw.postedRaw : null);
    if (raw.description && raw.description.length > 40) out.description = raw.description;
    out.orgUrl = raw.organizationUrl || null;
    return out;
  });
}

async function extractReadable(html, url) {
  const dom = new JSDOM(html, { url });
  const reader = new Readability(dom.window.document);
  const article = reader.parse();
  const articleText = article?.textContent ?? '';
  const markdown = (article?.title ? `# ${article.title}\n\n` : '') + (articleText || '');
  const linkNodes = [...dom.window.document.querySelectorAll('a[href]')];
  const links = linkNodes.map(a => ({ text: a.textContent?.trim() || '', url: a.href })).slice(0, 300);
  return { articleText, markdown, links };
}

function safeHost(u) { try { return new URL(u).host; } catch { return null; } }
function normalizeHome(url) { try { const u = new URL(url); u.pathname='/'; u.search=''; u.hash=''; return u.toString(); } catch { return url; } }
function normalizeUrl(url) { try { const u = new URL(url); u.hash=''; return u.toString(); } catch { return null; } }

async function enqueueCompanySeeds(home, requestQueue, cap) {
  if (!home) return;
  const paths = ['about','company','careers','jobs','team','product','pricing','press','news','blog','values','case-studies'];
  for (const p of paths) {
    if (state.companyUrlsSeen.size >= cap) break;
    const u = normalizeUrl(new URL(p, home).toString());
    if (!u) continue;
    if (safeHost(u) !== safeHost(home)) continue;
    if (state.companyUrlsSeen.has(u)) continue;
    state.companyUrlsSeen.add(u);
    await requestQueue.addRequest({ url: u, userData: { label: 'COMPANY' } });
  }
}

async function expandLinkedInIfPresent(page) {
  try {
    const buttons = await page.$$(
      'button[aria-label*="See more"], button:has-text("See more"), .show-more-less-state'
    );
    for (const b of buttons) await b.click({ delay: 20 }).catch(() => {});
    await page.waitForTimeout(300);
  } catch {}
}

function aggregateCompanyFacts({ url, html, text }) {
  const addAll = (set, arr) => arr.forEach(v => v && set.add(v));
  const m = text.match(/(Our mission|Mission|Purpose)\s*[:\-]\s*([^\n]{10,180})/i);
  if (m && !state.company.mission) state.company.mission = m[2].trim();
  const t = text.match(/(We help|We build|We are|Tagline)\s*[:\-]\s*([^\n]{10,120})/i);
  if (t && !state.company.tagline) state.company.tagline = t[2].trim();

  const products = [...text.matchAll(/\b(Product|Platform|Suite|Solution)\b[^\n]{0,80}/gi)].map(m => m[0]);
  addAll(state.company.products, products);
  const values = [...text.matchAll(/\b(Value|Principle|We (care|believe|act))\b[^\n]{0,80}/gi)].map(m => m[0]);
  addAll(state.company.values, values);
  const tools = [...text.matchAll(/\b(AWS|GCP|Azure|Postgres|Kafka|Snowflake|BigQuery|React|Node|Python|Go|Kubernetes)\b/gi)].map(m => m[0]);
  addAll(state.company.stackOrTools, tools);

  const offices = [...text.matchAll(/\b([A-Z][a-z]+,\s*[A-Z]{2})\b/g)].map(m => m[0]);
  addAll(state.company.officeLocations, offices);

  if (/\/blog\//i.test(url)) state.company.recentPosts.push({ title: '', url, date: '' });
  if (/\/news|\/press/i.test(url)) state.company.recentNews.push({ title: '', url, date: '' });
}

function finalizeCompany() {
  return {
    tagline: state.company.tagline || null,
    mission: state.company.mission || null,
    products: Array.from(state.company.products).slice(0, 15),
    customers: Array.from(state.company.customers).slice(0, 15),
    industries: Array.from(state.company.industries).slice(0, 10),
    values: Array.from(state.company.values).slice(0, 10),
    recentPosts: state.company.recentPosts.slice(0, 5),
    recentNews: state.company.recentNews.slice(0, 5),
    stackOrTools: Array.from(state.company.stackOrTools).slice(0, 20),
    officeLocations: Array.from(state.company.officeLocations).slice(0, 10),
  };
}

function assessQuality({ job, jobLinks }) {
  const reasons = [];
  if (!job?.title) reasons.push('missing_title');
  if (!job?.company) reasons.push('missing_company');
  const hasSite = (jobLinks ?? []).some(l => /Company website/i.test(l.text));
  if (!hasSite) reasons.push('missing_company_website'); // warning only
  // Hard-fail only if title/company missing
  return { ok: reasons.every(r => r !== 'missing_title' && r !== 'missing_company'), reasons };
}