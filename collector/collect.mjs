// Capital Weather events collector.
//
// Runs on GitHub Actions once a day and writes data/events.json, which
// the Capital Weather outdoor-events widget reads. It covers only the sources
// a reader's browser cannot read in full:
//
//  * Six Simpleview tourism sites. Their RSS feeds stop at 30 items in
//    alphabetical order, and their date search is blocked to anything but
//    their own page. Every event page is listed in the public sitemap and
//    carries its own dates, so the collector reads the sitemap and opens only
//    event pages it has not seen, or whose sitemap date changed. It keeps a
//    cache, honours robots.txt and its Crawl-delay, and goes one page at a time
//    per site.
//  * Montgomery Parks, whose calendar answers only POST requests (the free
//    browser relay accepts GET only).
//
// The collector does no outdoor screening. It records what each publisher
// states (dates, times, venue, address, description) and the widget applies
// its usual date, location and outdoor checks, so the rules live in one place.
//
// No dependencies; Node 20+.

import {readFile, writeFile, mkdir} from 'node:fs/promises';

const UA = 'CapitalWeatherEventsCollector/1.0 (+https://www.capitalweather.com; outdoor events listing)';
const TZ = 'America/New_York';
const WINDOW_DAYS = 9;            // today + 8: covers the widget's 7-day window from any hour
const MAX_PAGES_PER_SITE = 500;   // per run; the cache carries progress to the next run
const RUN_BUDGET_MS = 40 * 60e3;  // stop opening pages after 40 minutes
const REFRESH_DAYS = 7;           // re-open an unchanged page after this long
const DATA_DIR = new URL('./data/', import.meta.url);
const CACHE_FILE = new URL('cache.json', DATA_DIR);
const OUT_FILE = new URL('events.json', DATA_DIR);

const SIMPLEVIEW = [
  {name: 'Visit Fairfax', host: 'www.fxva.com', county: 'Fairfax County', state: 'VA'},
  {name: 'Visit Loudoun', host: 'www.visitloudoun.org', county: 'Loudoun County', state: 'VA'},
  {name: 'Visit Frederick', host: 'www.visitfrederick.org', county: 'Frederick County', state: 'MD'},
  {name: 'Experience Prince George’s', host: 'www.experienceprincegeorges.com', county: 'Prince George’s County', state: 'MD'},
  {name: 'Visit Howard County', host: 'www.visithowardcounty.com', county: 'Howard County', state: 'MD'},
  {name: 'Visit Annapolis', host: 'www.visitannapolis.org', county: 'Anne Arundel County', state: 'MD'},
];
const MONTGOMERY_PARKS = {name: 'Montgomery Parks', host: 'montgomeryparks.org', county: 'Montgomery County', state: 'MD'};

// FindLocal (findlocal.community): an events API built from venues' own
// calendars. The free plan allows 100 calls a month (hard stop) and requires a
// visible "Event data by FindLocal" link wherever its events are shown; the
// widget adds it to each FindLocal card. The API key comes only from the
// GitHub Actions secret FINDLOCAL_API_KEY (repo Settings -> Secrets and
// variables -> Actions); without it FindLocal is skipped and reported.
const FINDLOCAL = {
  key: process.env.FINDLOCAL_API_KEY || '',
  // One request covers everything within 60 km of DC (Leesburg, Manassas,
  // Columbia and Annapolis are inside; Frederick and Fredericksburg are not).
  // Every category: outdoor concerts, community festivals, stadium games and
  // food-truck events are filed under music, community, sports, food_drink…
  // The widget screens each event; venues that are always indoors are dropped
  // here to keep the file small.
  near: '38.9072,-77.0369', radiusKm: 60,
  categories: '',
  indoorVenueTypes: /^(?:Theater|Comedy Club|Nightclub|Library|Bookstore|Museum|Art Gallery|Cafe)$/,
  // Indie plan (from 2026-11-03): 10,000 calls a month. A full refresh is
  // about 15 calls, so the collector refreshes every night and stops well short.
  monthlyTarget: 1000,    // planning cap: far below the plan's 10,000 calls
  maxCallsPerRun: 40,
  keepInReserve: 500,
  // Rows per call: 500 until 2026-11-15, 100 after (FindLocal's announced change).
  pageSize: today => today < '2026-11-15' ? 500 : 100,
};

const started = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const overBudget = () => Date.now() - started > RUN_BUDGET_MS;

/* ---------- dates ---------- */

function todayISO() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'})
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function addDays(iso, n) {
  const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const MONTHS = {jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12};
const pad = n => String(n).padStart(2, '0');
function isoFrom(y, m, d) {
  y = +y; m = +m; d = +d;
  if (!y || !m || !d || m > 12 || d > 31) return '';
  const iso = `${y}-${pad(m)}-${pad(d)}`;
  return new Date(iso + 'T12:00:00Z').toISOString().slice(0, 10) === iso ? iso : '';
}
// "Tuesday, October 27, 2026 12:00 PM", "December 12, 2026", "10/31/2026"
function parseUSDate(text) {
  const s = String(text || '');
  let m = s.match(/\b([A-Z][a-z]{2,8})\.?\s+(\d{1,2}),?\s+(20\d\d)\b/);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return isoFrom(m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], m[2]);
  m = s.match(/\b(\d{1,2})\/(\d{1,2})\/(20\d\d)\b/);
  if (m) return isoFrom(m[3], m[1], m[2]);
  m = s.match(/\b(20\d\d)(\d\d)(\d\d)\b/);
  if (m) return isoFrom(m[1], m[2], m[3]);
  return '';
}
function parseClock(text) {
  const m = String(text || '').match(/\b(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?\s*m\b\.?/i);
  if (!m) return '';
  let h = +m[1] % 12; if (/p/i.test(m[3])) h += 12;
  return `${pad(h)}:${m[2] || '00'}`;
}
// "8:00 AM to 6:00 PM", "7:00PM - 8:30PM", "4:00 PM"
function parseTimeRange(text) {
  const parts = String(text || '').split(/\s+(?:to|-|–|—|until)\s+/i);
  const start = parseClock(parts[0]);
  const end = parts.length > 1 ? parseClock(parts[1]) : '';
  return {start, end: end && end > start ? end : ''};
}
function daysBetween(a, b) { return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5); }
function rangeDates(a, b) { const out = []; for (let d = a; d <= b && out.length < 400; d = addDays(d, 1)) out.push(d); return out; }

/* ---------- text ---------- */

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…'};
function decode(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n ? String.fromCodePoint(n) : all; }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}
function textOf(html) {
  return decode(String(html || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/p>|<\/li>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/* ---------- polite fetching ---------- */

const robotsCache = new Map();
export async function robotsFor(host) {
  if (robotsCache.has(host)) return robotsCache.get(host);
  const rules = {allow: [], disallow: [], delay: 0};
  try {
    const res = await fetch(`https://${host}/robots.txt`, {headers: {'user-agent': UA}, signal: AbortSignal.timeout(15000)});
    if (res.ok) {
      // Groups of User-agent lines followed by rules; use the group(s) for "*".
      let agents = [], inRules = false;
      for (const raw of (await res.text()).split(/\r?\n/)) {
        const line = raw.replace(/#.*/, '').trim(); if (!line) continue;
        const i = line.indexOf(':'); if (i < 0) continue;
        const key = line.slice(0, i).trim().toLowerCase(), val = line.slice(i + 1).trim();
        if (key === 'user-agent') { if (inRules) { agents = []; inRules = false; } agents.push(val.toLowerCase()); continue; }
        inRules = true;
        if (!agents.includes('*')) continue;
        if (key === 'disallow' && val) rules.disallow.push(val);
        else if (key === 'allow' && val) rules.allow.push(val);
        else if (key === 'crawl-delay') rules.delay = Math.min(10, parseFloat(val) || 0);
      }
    }
  } catch { /* no robots.txt reachable: default rules */ }
  robotsCache.set(host, rules);
  return rules;
}
export function allowedBy(rules, path) {
  // Google-style matching: '*' matches any run of characters, a trailing '$'
  // anchors the end. (The older prefix test treated "*/event/*/edit" as ""
  // and so disallowed every page on sites such as Patch.)
  const re = p => new RegExp('^' + p.replace(/\$$/, '\u0000').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace('\u0000', '$'));
  const match = list => Math.max(-1, ...list.filter(p => re(p).test(path)).map(p => p.length));
  return match(rules.allow) >= match(rules.disallow);
}
class Site {
  constructor(host) { this.host = host; this.last = 0; this.requests = 0; this.refused = 0; }
  async init() { this.rules = await robotsFor(this.host); this.delay = Math.max(1000, (this.rules.delay || 2) * 1000); }
  async get(url, opts = {}) {
    const u = new URL(url);
    if (!allowedBy(this.rules, u.pathname + u.search)) throw Object.assign(Error('robots.txt disallows ' + u.pathname), {robots: true});
    const wait = this.last + this.delay - Date.now(); if (wait > 0) await sleep(wait);
    this.last = Date.now(); this.requests++;
    const res = await fetch(url, {...opts, headers: {'user-agent': UA, 'accept-language': 'en-US', ...(opts.headers || {})}, redirect: 'follow', signal: AbortSignal.timeout(opts.timeout || 30000)});
    if (res.status === 401 || res.status === 403) { this.refused++; throw Object.assign(Error('HTTP ' + res.status + ' (publisher refused)'), {refused: true}); }
    if (res.status === 429 || res.status >= 500) { this.delay = Math.min(this.delay * 2, 20000); throw Error('HTTP ' + res.status); }
    if (!res.ok) throw Object.assign(Error('HTTP ' + res.status), {status: res.status});
    return res.text();
  }
}

/* ---------- Simpleview ---------- */

function sitemapEntries(xml) {
  return [...xml.matchAll(/<(url|sitemap)>([\s\S]*?)<\/\1>/g)].map(m => ({
    kind: m[1],
    loc: decode((m[2].match(/<loc>\s*([^<]+?)\s*<\/loc>/) || [])[1] || ''),
    lastmod: ((m[2].match(/<lastmod>\s*([^<]+?)\s*<\/lastmod>/) || [])[1] || ''),
  })).filter(x => x.loc);
}
async function simpleviewEventURLs(site) {
  const seen = new Set(), events = new Map(), queue = [`https://${site.host}/sitemap.xml`];
  while (queue.length && seen.size < 30) {
    const url = queue.shift(); if (seen.has(url)) continue; seen.add(url);
    const xml = await site.get(url);
    for (const e of sitemapEntries(xml)) {
      if (e.kind === 'sitemap') { if (!/blog|article|listing|page/i.test(e.loc) || /event/i.test(e.loc)) queue.push(e.loc); continue; }
      if (/\/event\/[^/]+\/\d+\/?$/.test(new URL(e.loc).pathname)) events.set(e.loc, e.lastmod);
    }
  }
  return events;
}
function extractVar(html, name) {
  const m = html.match(new RegExp('\\bvar\\s+' + name + '\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"'));
  return m ? decode(m[1].replace(/\\(.)/g, '$1')) : '';
}
// The event's own JSON object. Pages carry several "var data = {...}" blocks
// (navigation widgets too), so take the first one that describes an event.
// Older templates call it "data", the newer one (Visit Howard County) "eventData".
function extractEventObject(html) {
  const re = /\bvar\s+(eventData|data)\s*=\s*\{/g; let m;
  while ((m = re.exec(html))) {
    const s = html.indexOf('{', m.index); let depth = 0, inStr = false, esc = false, obj = null;
    for (let k = s; k < html.length; k++) {
      const c = html[k];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true; else if (c === '{') depth++;
      else if (c === '}' && !--depth) { try { obj = JSON.parse(html.slice(s, k + 1)); } catch { /* not JSON */ } break; }
    }
    if (obj && (obj.recid || obj.recId) && obj.title) return obj;
  }
  return null;
}
// Newer template: <li data-name="dates"><span>Dates:</span><span>November 11, 2026</span></li>
function infoList(html) {
  const out = {};
  for (const m of html.matchAll(/<li[^>]*\bdata-name="([\w-]+)"[^>]*>([\s\S]*?)<\/li>/g))
    out[m[1]] ??= textOf(m[2]).replace(/^[A-Z][\w ]{0,20}:\s*/, '');
  return out;
}
// Occurrence dates the page states. Returns {dates, kind} where kind explains
// how they were read; an empty list means the page gave no usable date.
export function simpleviewDates(datesVar, startVar, endVar) {
  const list = String(datesVar || '').trim();
  if (list) {
    const range = list.split(/\s+-\s+/);
    if (range.length === 2) {
      const a = parseUSDate(range[0]), b = parseUSDate(range[1]);
      // A span of more than three days with no daily schedule does not say
      // which days the event actually runs; the widget rejects those too.
      if (a && b && b >= a) return daysBetween(a, b) > 3 ? {dates: [], kind: 'long-range', range: [a, b]} : {dates: rangeDates(a, b), kind: 'range'};
    }
    const many = list.split(/\s*,\s*(?=\d{1,2}\/|[A-Z][a-z]+\s+\d)/).map(parseUSDate).filter(Boolean);
    if (many.length) return {dates: [...new Set(many)].sort(), kind: many.length > 1 ? 'list' : 'single'};
  }
  // No date list: the page shows the next (or only) occurrence.
  const a = parseUSDate(startVar);
  if (!a) return {dates: [], kind: 'none'};
  const b = parseUSDate(endVar) || a;
  return {dates: [a], kind: b > a ? 'next-of-range' : 'next'};
}
export function parseSimpleviewPage(html, url, src) {
  const data = extractEventObject(html) || {};
  if (data.expired === true || data.past === true) return {skip: 'expired'};
  const li = infoList(html);
  const title = decode(data.title || (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '').replace(/<[^>]+>/g, '').trim();
  const startVar = extractVar(html, 'startDate'), endVar = extractVar(html, 'endDate');
  const {dates, kind, range} = simpleviewDates(extractVar(html, 'dates') || li.dates || '', startVar, endVar);
  const tr = parseTimeRange(extractVar(html, 'time') || li.time || '');
  const time = tr.start || parseClock(startVar), endTime = tr.end || parseClock(endVar);
  const liAddress = (li.address || '').match(/^(.*?),\s*([^,]+,\s*[A-Z]{2}\b.*)$/);
  const cityStateZip = extractVar(html, 'cityStateZip') || (liAddress ? liAddress[2] : '');
  const street = extractVar(html, 'streetAddress') || (liAddress ? liAddress[1] : '');
  const csz = cityStateZip.match(/^(.*?),\s*([A-Z]{2})\b/);
  return {
    source: src.name, siteCounty: src.county, title, url,
    dates, dateKind: kind, ...(range ? {range} : {}), time, endTime: endTime && endTime > time ? endTime : '',
    venue: decode(data.location || li.location || '').trim(),
    address: [street, cityStateZip].filter(Boolean).join(', '),
    city: decode(data.city || (csz ? csz[1] : '')).trim(),
    state: csz ? csz[2] : src.state,
    lat: Number(data.latitude) || null, lng: Number(data.longitude) || null,
    description: textOf(data.description).slice(0, 2000),
    categories: (data.categories || []).map(c => decode(c.catName || '')).filter(Boolean).join(', '),
    recurrence: decode(data.recurrence || '').trim(),
    admission: decode(data.admission || '').trim(),
  };
}
// "Recurring daily" / "Recurring weekly on Sunday, Thursday" inside a long
// date range: the days in the window the publisher says it runs. Anything else
// (monthly, irregular) gives no dates, as before.
const WEEKDAY = {sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6};
export function recurringDates(range, recurrence, today, windowEnd) {
  if (!range) return [];
  const from = range[0] > today ? range[0] : today, to = range[1] < windowEnd ? range[1] : windowEnd;
  if (from > to) return [];
  const all = rangeDates(from, to);
  if (/^recurring daily\b/i.test(recurrence)) return all;
  const w = String(recurrence).match(/^recurring weekly on (.+)$/i);
  if (w) {
    const want = new Set(w[1].toLowerCase().split(/\s*(?:,|and)\s*/).map(x => WEEKDAY[x.trim()]).filter(x => x != null));
    return want.size ? all.filter(d => want.has(new Date(d + 'T12:00:00Z').getUTCDay())) : [];
  }
  return [];
}
function needsRefetch(entry, lastmod, today) {
  if (!entry) return true;
  // Long ranges cached before their bounds were kept.
  if (entry.record && entry.record.dateKind === 'long-range' && !entry.record.range) return true;
  if (lastmod && entry.lastmod !== lastmod) return true;
  if (Date.now() - entry.fetched > REFRESH_DAYS * 864e5) return true;
  // "Next occurrence" pages move forward without a sitemap change.
  const r = entry.record;
  if (r && /^next/.test(r.dateKind) && r.recurrence && r.dates.every(d => d < today)) return true;
  return false;
}
async function collectSimpleview(src, cache, today, windowEnd) {
  const report = {source: src.name, kind: 'simpleview', status: 'ok', sitemapEvents: 0, opened: 0, cached: 0, refused: 0, errors: 0, robotsSkipped: 0, inWindow: 0, pending: 0, note: ''};
  const site = new Site(src.host); await site.init();
  const store = cache[src.host] ||= {};
  let urls;
  try { urls = await simpleviewEventURLs(site); } catch (e) {
    report.status = e.refused ? 'blocked' : 'failed'; report.note = 'Sitemap: ' + e.message; return {report, records: []};
  }
  report.sitemapEvents = urls.size;
  for (const key of Object.keys(store)) if (!urls.has(key)) delete store[key];   // removed from the site
  // Pages never seen first, then the oldest fetches.
  const todo = [...urls].filter(([u, lm]) => needsRefetch(store[u], lm, today))
    .sort((a, b) => (store[a[0]]?.fetched || 0) - (store[b[0]]?.fetched || 0));
  let consecutiveRefusals = 0;
  for (const [url, lastmod] of todo) {
    if (report.opened >= MAX_PAGES_PER_SITE || overBudget()) { report.pending = todo.length - report.opened; break; }
    try {
      const html = await site.get(url);
      const rec = parseSimpleviewPage(html, url, src);
      store[url] = {lastmod, fetched: Date.now(), record: rec.skip ? null : rec};
      report.opened++; consecutiveRefusals = 0;
      if (report.opened % 50 === 0) console.log(`${src.name}: opened ${report.opened} of ${todo.length}`);
    } catch (e) {
      if (e.robots) { report.robotsSkipped++; store[url] = {lastmod, fetched: Date.now(), record: null}; continue; }
      if (e.status === 404 || e.status === 410) { delete store[url]; continue; }
      report.errors++;
      if (e.refused && ++consecutiveRefusals >= 5) { report.status = 'blocked'; report.note = 'Publisher refused event pages (HTTP 403); stopped. Not bypassed.'; break; }
    }
  }
  report.refused = site.refused;
  report.cached = Object.values(store).filter(x => x.record).length;
  const records = [];
  for (const {record} of Object.values(store)) {
    if (!record) continue;
    const inWin = record.dateKind === 'long-range' ? recurringDates(record.range, record.recurrence, today, windowEnd)
      : record.dates.filter(d => d >= today && d <= windowEnd);
    if (!inWin.length) continue;
    records.push({...record, dates: inWin});
  }
  report.inWindow = records.length;
  if (report.status === 'ok' && report.pending) report.status = 'partial';
  if (report.pending) report.note ||= `${report.pending} event pages still to open; later runs continue from the cache.`;
  return {report, records};
}

/* ---------- Destination DC (washington.org) ---------- */

// DC's official tourism calendar. Its robots.txt allows event pages; its
// sitemap lists the current events. Each page has a schema.org Event block
// (the next occurrence, venue, address, coordinates) and a schedule line
// ("Daily, Now - Dec 27, 2026.  From: 04:30 PM to 10:30 PM",
// "Wednesdays, Nov 25, 2026 - Jun 30, 2027.  6:00 PM to 8:00 PM",
// "Dec 08, 2026.  Starting: 5:30 PM").
const DESTINATION_DC = {name: 'Destination DC', host: 'washington.org', county: 'District of Columbia', state: 'DC'};
const WEEKDAY_SHORT = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const wdIndex = w => WEEKDAY_SHORT.indexOf(String(w).slice(0, 3).toLowerCase());
const weekdayOfISO = iso => new Date(iso + 'T12:00:00Z').getUTCDay();
// "4 - 6 PM", "6PM-7:30PM", "From: 04:30 PM to 10:30 PM", "Starting: 8:00 PM",
// "2:00 p.m. and 7:00 p.m." (first), "10:00 a.m. to 5:30 p.m."
export function dcClockRange(text) {
  const t = String(text || '').replace(/^(?:from|starting|starts|begins)\s*:?\s*/i, '');
  if (/times vary|see website|varies/i.test(t)) return {start: '', end: ''};
  const m = t.match(/(\d{1,2})(?::([0-5]\d))?\s*([ap])?\.?\s*m?\.?\s*(?:-|–|to|until)\s*(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?\s*m\b/i);
  const to24 = (h, min, ap) => { let x = +h % 12; if (/p/i.test(ap)) x += 12; return `${pad(x)}:${min || '00'}`; };
  if (m) {
    const endAp = m[6], startAp = m[3] || (+m[1] <= +m[4] || +m[4] === 12 ? endAp : (/p/i.test(endAp) ? 'a' : 'p'));
    const start = to24(m[1], m[2], startAp), end = to24(m[4], m[5], endAp);
    return {start, end: end > start ? end : ''};
  }
  return {start: parseClock(t), end: ''};
}
// Weekday hours stated in the description ("Tuesday-Wednesday | 5:30pm - 7:30pm",
// "Sunday | 4:30pm- 7:30pm") and closed dates ("closed Thursday, November 26").
export function dcWeekdaySchedule(text, year) {
  const schedule = {}, closed = [];
  const re = /\b(Sun|Mon|Tues?|Wed(?:nes)?|Thu(?:rs)?|Fri|Sat(?:ur)?)[a-z]*\s*(?:(?:-|–|through|to)\s*(Sun|Mon|Tues?|Wed(?:nes)?|Thu(?:rs)?|Fri|Sat(?:ur)?)[a-z]*)?\s*\|\s*([^|]{0,20}?\d{1,2}(?::\d\d)?\s*(?:[ap]\.?m\.?)?\s*(?:-|–|to)\s*\d{1,2}(?::\d\d)?\s*[ap]\.?m\.?|[^|]{0,20}?\d{1,2}(?::\d\d)?\s*[ap]\.?m\.?)/gi;
  for (const m of String(text).matchAll(re)) {
    const a = wdIndex(m[1]), b = m[2] ? wdIndex(m[2]) : a, tr = dcClockRange(m[3]);
    if (a < 0 || b < 0 || !tr.start) continue;
    for (let d = a, n = 0; n < 7; d = (d + 1) % 7, n++) { schedule[d] ??= tr; if (d === b) break; }
  }
  for (const m of String(text).matchAll(/\bclosed\s+(?:on\s+)?(?:[A-Z][a-z]+day,?\s+)?([A-Z][a-z]{2,8})\.?\s+(\d{1,2})\b/g)) {
    const mo = MONTHS[m[1].slice(0, 3).toLowerCase()]; if (mo && year) closed.push(isoFrom(year, mo, m[2]));
  }
  return {schedule, closed};
}
export function parseDestinationDCPage(html, url, today) {
  let ev = null;
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try { const j = JSON.parse(m[1]); if (j['@type'] === 'Event') ev = j; } catch { /* other blocks */ }
  }
  if (!ev) return {skip: 'no event data'};
  const validity = decode((html.match(/class="deal-validity">\s*([^<]+?)\s*<\/div>/) || [])[1] || '').replace(/\s+/g, ' ').trim();
  const [datePart, ...rest] = validity.split(/\.\s+/);
  const timePart = rest.join('. ');
  // Inline tags removed without a space: "<em>Tuesday | 5</em><span>:30pm" is one clock.
  const body = textOf(((html.match(/class="businessdetail--body">([\s\S]*?)<div (?:id="accordion"|class="(?:businessdetail--|deal-|share))/) || [])[1] || '')
    .replace(/<\/?(?:em|span|strong|b|i|a|u|font)\b[^>]*>/gi, ''));
  const loc = ev.location || {}, ad = loc.address || {};
  let street = decode(ad.streetAddress || '').trim();
  street = street.replace(/^(.+?)\s+\1$/, '$1');                     // "1500 S Capitol St. SE 1500 S Capitol St. SE"
  const ldStart = String(ev.startDate || '').slice(0, 10), ldEnd = String(ev.endDate || '').slice(0, 10);
  const ldTime = /T\d\d:\d\d/.test(ev.startDate || '') ? ev.startDate.slice(11, 16) : '';
  const ldEndTime = /T\d\d:\d\d/.test(ev.endDate || '') && ldEnd === ldStart ? ev.endDate.slice(11, 16) : '';
  // Schedule line: optional recurrence, then a date or a range.
  const rng = datePart.match(/(Now|[A-Z][a-z]{2,8}\.? \d{1,2}, 20\d\d)\s*-\s*([A-Z][a-z]{2,8}\.? \d{1,2}, 20\d\d)\s*$/);
  const lead = rng ? datePart.slice(0, rng.index).replace(/,\s*$/, '').trim() : '';
  const single = !rng && parseUSDate(datePart);
  const head = dcClockRange(timePart);
  const base = {
    source: DESTINATION_DC.name, siteCounty: '', title: decode(ev.name || '').trim(), url,
    venue: decode(loc.name || '').trim(),
    address: [street, [decode(ad.addressLocality || ''), [ad.addressRegion, ad.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ')].filter(Boolean).join(', '),
    city: decode(ad.addressLocality || '').trim(), state: ad.addressRegion || '',
    lat: Number(loc.geo?.latitude) || null, lng: Number(loc.geo?.longitude) || null,
    description: (body || textOf(ev.description)).slice(0, 2000), categories: '', recurrence: lead, admission: '',
    scheduleLine: validity,
  };
  if (single) return {...base, dates: [single], dateKind: 'single', time: head.start || ldTime, endTime: head.end || ldEndTime};
  if (!rng) return ldStart ? {...base, dates: [ldStart], dateKind: 'next', time: ldTime, endTime: ldEndTime} : {skip: 'no dates'};
  const a = rng[1] === 'Now' ? today : parseUSDate(rng[1]), b = parseUSDate(rng[2]);
  let weekdays = null;
  if (/^daily$/i.test(lead)) weekdays = [0, 1, 2, 3, 4, 5, 6];
  else if (/week ?day/i.test(lead)) weekdays = [1, 2, 3, 4, 5];
  else if (/^(?:(?:sun|mon|tues?|wednes|thurs?|fri|satur)days?,?\s*)+$/i.test(lead)) weekdays = lead.split(/,\s*/).map(wdIndex).filter(x => x >= 0);
  if (!weekdays) return ldStart ? {...base, dates: [ldStart], dateKind: 'next-of-range', range: [a, b], time: ldTime || head.start, endTime: ldEndTime || head.end} : {skip: 'no dates'};
  const {schedule, closed} = dcWeekdaySchedule(body, (b || a).slice(0, 4));
  return {...base, dates: [], dateKind: 'weekly', range: [a, b], weekdays, schedule, closed,
    time: head.start, endTime: head.end, nextDate: ldStart, nextTime: ldTime, nextEndTime: ldEndTime};
}
// Window records: one per distinct time, so weekday hours stay right.
function destinationDCRecords(r, today, windowEnd) {
  if (r.dateKind !== 'weekly') {
    const dates = r.dates.filter(d => d >= today && d <= windowEnd);
    return dates.length ? [{...r, dates}] : [];
  }
  const from = r.range[0] > today ? r.range[0] : today, to = r.range[1] < windowEnd ? r.range[1] : windowEnd;
  const groups = new Map();
  for (const d of from <= to ? rangeDates(from, to) : []) {
    const wd = weekdayOfISO(d);
    if (!r.weekdays.includes(wd) || r.closed.includes(d)) continue;
    // The page's own next occurrence carries exact times; other days use the
    // stated weekday hours, else the schedule line's hours.
    // When the page lists hours by weekday, a weekday it leaves out is closed
    // (Enchant: "Tuesday-Wednesday | …" through "Sunday | …", so no Mondays).
    const listed = Object.keys(r.schedule).length > 0;
    if (listed && !r.schedule[wd] && d !== r.nextDate) continue;
    const t = d === r.nextDate && r.nextTime ? {start: r.nextTime, end: r.nextEndTime} : r.schedule[wd] || {start: r.time, end: r.endTime};
    const key = t.start + '|' + t.end;
    if (!groups.has(key)) groups.set(key, {...t, dates: []});
    groups.get(key).dates.push(d);
  }
  const {schedule, closed, weekdays, range, nextDate, nextTime, nextEndTime, ...rest} = r;
  return [...groups.values()].map(g => ({...rest, dates: g.dates, dateKind: 'range', time: g.start, endTime: g.end}));
}
async function collectDestinationDC(cache, today, windowEnd) {
  const src = DESTINATION_DC;
  const report = {source: src.name, kind: 'sitemap', status: 'ok', sitemapEvents: 0, opened: 0, cached: 0, refused: 0, errors: 0, robotsSkipped: 0, inWindow: 0, pending: 0, note: ''};
  const site = new Site(src.host); await site.init();
  const store = cache['dc:' + src.host] ||= {};
  const urls = new Map();
  try {
    const queue = [`https://${src.host}/sitemap.xml`], seen = new Set();
    while (queue.length && seen.size < 12) {
      const u = queue.shift(); if (seen.has(u)) continue; seen.add(u);
      for (const e of sitemapEntries(await site.get(u))) {
        if (e.kind === 'sitemap') { queue.push(e.loc); continue; }
        if (/^\/event\/[^/]+\/?$/.test(new URL(e.loc).pathname)) urls.set(e.loc, e.lastmod);
      }
    }
  } catch (e) { report.status = e.refused ? 'blocked' : 'failed'; report.note = 'Sitemap: ' + e.message; return {report, records: []}; }
  report.sitemapEvents = urls.size;
  for (const key of Object.keys(store)) if (!urls.has(key)) delete store[key];
  const stale = (entry, lastmod) => !entry || (lastmod && entry.lastmod !== lastmod) || Date.now() - entry.fetched > REFRESH_DAYS * 864e5 ||
    // "Next occurrence" pages move forward without a sitemap change.
    (entry.record && /^next/.test(entry.record.dateKind) && entry.record.dates.every(d => d < today) && (!entry.record.range || entry.record.range[1] >= today));
  const todo = [...urls].filter(([u, lm]) => stale(store[u], lm)).sort((a, b) => (store[a[0]]?.fetched || 0) - (store[b[0]]?.fetched || 0));
  let consecutiveRefusals = 0;
  for (const [url, lastmod] of todo) {
    if (report.opened >= MAX_PAGES_PER_SITE || overBudget()) { report.pending = todo.length - report.opened; break; }
    try {
      const rec = parseDestinationDCPage(await site.get(url), url, today);
      store[url] = {lastmod, fetched: Date.now(), record: rec.skip ? null : rec};
      report.opened++; consecutiveRefusals = 0;
      if (report.opened % 100 === 0) console.log(`${src.name}: opened ${report.opened} of ${todo.length}`);
    } catch (e) {
      if (e.robots) { report.robotsSkipped++; store[url] = {lastmod, fetched: Date.now(), record: null}; continue; }
      if (e.status === 404 || e.status === 410) { delete store[url]; continue; }
      report.errors++;
      if (e.refused && ++consecutiveRefusals >= 5) { report.status = 'blocked'; report.note = 'Publisher refused event pages (HTTP 403); stopped. Not bypassed.'; break; }
    }
  }
  report.refused = site.refused;
  report.cached = Object.values(store).filter(x => x.record).length;
  const records = Object.values(store).filter(x => x.record).flatMap(x => destinationDCRecords(x.record, today, windowEnd));
  report.inWindow = records.length;
  if (report.status === 'ok' && report.pending) report.status = 'partial';
  if (report.pending) report.note ||= `${report.pending} event pages still to open; later runs continue from the cache.`;
  return {report, records};
}

/* ---------- End times from the event's own page ---------- */

// Many listings give a start time only (FindLocal's copy of Frozen Fest says
// nothing of 2:30 p.m.; Robinson Nature Center's page says "9 a.m.-2:30 p.m.").
// For those, open the event's own page (robots.txt and refusals respected,
// one request at a time per site) and take the end of a time range that
// starts at the listing's start time, only when the page gives one answer.
const END_TIME_SKIP_SOURCES = /^(?:Destination DC|University athletics|Ticketmaster)$/;
const END_TIME_MAX_PAGES = 250;
const END_TIME_BUDGET_MS = 8 * 60e3;
// Every clock range in a text: "9 a.m.-2:30 p.m.", "9am-4pm", "9-11 a.m.",
// "10:00 AM – 2:00 PM", "1 to 3 p.m.".
export function clockRanges(text) {
  const out = [];
  const re = /\b(\d{1,2})(?::([0-5]\d))?\s*([ap])?\.?\s*m?\.?\s*(?:-|–|—|to|until)\s*(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?\s*m\b/gi;
  const to24 = (h, ap) => (+h % 12) + (/p/i.test(ap) ? 12 : 0);
  for (const m of String(text).replace(/\b(?:12\s*)?noon\b/gi, '12 pm').matchAll(re)) {
    const endH = to24(m[4], m[6]);
    let startAp = m[3];
    if (!startAp) startAp = to24(m[1], m[6]) <= endH ? m[6] : (/p/i.test(m[6]) ? 'a' : 'p');
    const start = `${pad(to24(m[1], startAp))}:${m[2] || '00'}`, end = `${pad(endH)}:${m[5] || '00'}`;
    if (end > start) out.push({start, end});
  }
  return out;
}
export function endTimeFromPage(html, date, start) {
  // A schema.org Event for that day and start time is the clearest answer.
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let j; try { j = JSON.parse(m[1]); } catch { continue; }
    for (const ev of [j, ...(Array.isArray(j) ? j : []), ...(j['@graph'] || [])].flat()) {
      if (!ev || !/Event/.test(ev['@type'] || '')) continue;
      const s = String(ev.startDate || ''), e = String(ev.endDate || '');
      if (s.slice(0, 10) === date && s.slice(11, 16) === start && e.slice(0, 10) === date && e.slice(11, 16) > start) return e.slice(11, 16);
    }
  }
  const ends = new Set(clockRanges(textOf(html)).filter(r => r.start === start).map(r => r.end));
  return ends.size === 1 ? [...ends][0] : '';
}
async function fillEndTimes(records, cache) {
  const report = {source: 'End times from event pages', kind: 'enrich', status: 'ok', candidates: 0, opened: 0, filled: 0, cachedHits: 0, refused: 0, robotsSkipped: 0, errors: 0, note: ''};
  const store = cache.__endTimes ||= {};
  for (const [k, v] of Object.entries(store)) if (Date.now() - v.fetched > 3 * 864e5) delete store[k];
  const stated = r => clockRanges(r.description || '').some(x => x.start === r.time);
  // Likely outdoor listings and the soonest dates first: most indoor ones are
  // screened out later, so they get whatever page budget is left.
  const todo = records.filter(r => r.time && !r.endTime && r.url && !END_TIME_SKIP_SOURCES.test(r.source) && !stated(r))
    .sort((a, b) => (b.outdoorHint ? 1 : 0) - (a.outdoorHint ? 1 : 0) || a.dates[0].localeCompare(b.dates[0]));
  report.candidates = todo.length;
  const sites = new Map(), t0 = Date.now();
  const byHost = new Map();
  for (const r of todo) {
    let u; try { u = new URL(r.url); } catch { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    // A homepage link describes the organizer, not this event.
    if (u.pathname.replace(/\/+$/, '') === '' && !u.search) continue;
    if (!byHost.has(u.host)) byHost.set(u.host, []);
    byHost.get(u.host).push(r);
  }
  let opened = 0;
  await Promise.all([...byHost].map(async ([host, recs]) => {
    for (const r of recs) {
      const key = r.url + '|' + r.dates[0] + '|' + r.time;
      if (store[key]) { report.cachedHits++; if (store[key].end) { r.endTime = store[key].end; r.endTimeFrom = 'event page'; report.filled++; } continue; }
      if (opened >= END_TIME_MAX_PAGES || Date.now() - t0 > END_TIME_BUDGET_MS || overBudget()) return;
      try {
        if (!sites.has(host)) { const site = new Site(host); await site.init(); sites.set(host, site); }
        opened++;
        const html = await sites.get(host).get(r.url, {timeout: 20000});
        report.opened++;
        const end = endTimeFromPage(html, r.dates[0], r.time);
        store[key] = {fetched: Date.now(), end};
        if (end) { r.endTime = end; r.endTimeFrom = 'event page'; report.filled++; }
      } catch (e) {
        if (e.robots) { report.robotsSkipped++; store[key] = {fetched: Date.now(), end: ''}; }
        else if (e.refused) { report.refused++; store[key] = {fetched: Date.now(), end: ''}; return; }   // a refusing site is not asked again this run
        else report.errors++;
      }
    }
  }));
  report.note = `${report.filled} end times found for ${report.candidates} listings with a start only`;
  return report;
}

/* ---------- Montgomery Parks ---------- */

// Montgomery Parks' calendar feed (admin-ajax.php) is disallowed by its
// robots.txt, so the collector uses its public events sitemaps and event pages
// instead. Each page states "Time:" (date or date range, clock range) and
// "Location:" (venue, street, town).
// "5100 Meadowside Lane, Rockville, Maryland 20855": Montgomery Parks spells
// the state out, which the older two-letter pattern missed (no city was set).
const STATE_ABBR = {maryland: 'MD', virginia: 'VA', 'district of columbia': 'DC', md: 'MD', va: 'VA', dc: 'DC'};
export function cityStateOf(addr) {
  const m = String(addr || '').match(/,\s*([^,]+?),\s*(MD|DC|VA|Maryland|Virginia|District of Columbia)\b/i);
  return m ? [m[0], m[1], STATE_ABBR[m[2].toLowerCase()]] : null;
}
export function parseMontgomeryParksPage(html, url, src) {
  const block = (cls) => (html.match(new RegExp('<div class="' + cls + '">([\\s\\S]*?)<\\/div>')) || [])[1] || '';
  const dateText = textOf(block('date')), timeText = textOf(block('time'));
  const title = textOf((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '');
  if (!title || !dateText) return {skip: 'no schedule'};
  const parts = dateText.split(/\s+-\s+/);
  const a = parseUSDate(parts[0]), b = parts[1] ? parseUSDate(parts[1]) : a;
  let dates = [], kind = 'none';
  if (a && b && b >= a) {
    if (daysBetween(a, b) > 3) kind = 'long-range';
    else { dates = rangeDates(a, b); kind = a === b ? 'single' : 'range'; }
  }
  const tr = parseTimeRange(timeText);
  const locHTML = (html.match(/<strong>Location:<\/strong>[\s\S]*?<\/div>\s*([\s\S]*?)<\/div>\s*<\/div>/) || [])[1] || '';
  // Some pages give only the park name, with no address paragraph after it.
  const venue = textOf((locHTML.match(/<div>([\s\S]*?)(?:<\/div>|<p>|$)/) || [])[1] || '');
  const addr = textOf(((locHTML.match(/<p>([\s\S]*?)<\/p>/) || [])[1] || '').replace(/<br\s*\/?>/gi, ', '));
  const csz = cityStateOf(addr);
  const og = (html.match(/property="og:description" content="([^"]*)"/) || [])[1] || '';
  return {
    source: src.name, siteCounty: src.county, title, url, dates, dateKind: kind,
    time: tr.start, endTime: tr.end, venue, address: addr.replace(/\s*,\s*,/g, ','),
    city: csz ? csz[1].trim() : '', state: csz ? csz[2] : 'MD', lat: null, lng: null,
    description: decode(og).slice(0, 2000), categories: '', recurrence: '', admission: '',
  };
}
async function collectMontgomeryParks(cache, today, windowEnd) {
  const src = MONTGOMERY_PARKS;
  const report = {source: src.name, kind: 'sitemap+pages', status: 'ok', sitemapEvents: 0, opened: 0, cached: 0, refused: 0, errors: 0, inWindow: 0, pending: 0, note: ''};
  const site = new Site(src.host); await site.init();
  const store = cache[src.host] ||= {};
  const urls = new Map();
  try {
    const index = await site.get(`https://${src.host}/sitemap_index.xml`);
    for (const sm of sitemapEntries(index).filter(e => /\/events-sitemap\d*\.xml$/.test(e.loc))) {
      for (const e of sitemapEntries(await site.get(sm.loc)))
        if (/\/events\/[^/]+\/?$/.test(new URL(e.loc).pathname)) urls.set(e.loc, e.lastmod);
    }
  } catch (e) {
    report.status = e.refused ? 'blocked' : 'failed'; report.note = 'Sitemap: ' + e.message; return {report, records: []};
  }
  report.sitemapEvents = urls.size;
  for (const key of Object.keys(store)) if (!urls.has(key)) delete store[key];
  // An event page's own dates never move, so unchanged pages are not re-opened
  // until the weekly refresh.
  const todo = [...urls].filter(([u, lm]) => !store[u] || (lm && store[u].lastmod !== lm) || Date.now() - store[u].fetched > REFRESH_DAYS * 864e5 ||
      (store[u].record && !store[u].record.venue))   // re-read pages an older parser left without a venue
    .sort((x, y) => (store[x[0]]?.fetched || 0) - (store[y[0]]?.fetched || 0));
  let consecutiveRefusals = 0;
  for (const [url, lastmod] of todo) {
    if (report.opened >= MAX_PAGES_PER_SITE || overBudget()) { report.pending = todo.length - report.opened; break; }
    try {
      const rec = parseMontgomeryParksPage(await site.get(url), url, src);
      store[url] = {lastmod, fetched: Date.now(), record: rec.skip ? null : rec};
      report.opened++; consecutiveRefusals = 0;
      if (report.opened % 50 === 0) console.log(`${src.name}: opened ${report.opened} of ${todo.length}`);
    } catch (e) {
      if (e.robots) { store[url] = {lastmod, fetched: Date.now(), record: null}; continue; }
      if (e.status === 404 || e.status === 410) { delete store[url]; continue; }
      report.errors++;
      if (e.refused && ++consecutiveRefusals >= 5) { report.status = 'blocked'; report.note = 'Publisher refused event pages (HTTP 403); stopped. Not bypassed.'; break; }
    }
  }
  report.refused = site.refused;
  report.cached = Object.values(store).filter(x => x.record).length;
  const records = Object.values(store).filter(x => x.record)
    .map(({record}) => {
      // Pages cached before the city fix are corrected here without re-opening them.
      const csz = !record.city && cityStateOf(record.address);
      return {...record, ...(csz ? {city: csz[1].trim(), state: csz[2]} : {}), dates: record.dates.filter(d => d >= today && d <= windowEnd)};
    }).filter(r => r.dates.length);
  report.inWindow = records.length;
  if (report.status === 'ok' && report.pending) { report.status = 'partial'; report.note = `${report.pending} event pages still to open; later runs continue from the cache.`; }
  return {report, records};
}

/* ---------- Fairfax County Park Authority: Parktakes ---------- */

// The Park Authority's public events page shows only ~20 featured events a
// week; its nature, farm, garden and history programs (bird walks, campfires,
// hayrides at Frying Pan Farm Park in Herndon…) are listed in Parktakes, the
// registration catalog. The collector reads the catalog's categories that hold
// outdoor-leaning programs and keeps one-day sessions in the window. Multi-week
// series are classes and are skipped. Every session still goes through the
// widget's outdoor checks.
const PARKTAKES = {
  name: 'Fairfax County Park Authority', county: 'Fairfax County', state: 'VA',
  base: 'https://fairfax.usedirect.com/FairfaxFCPAWeb/ACTIVITIES/',
  categories: ['NATURE', 'FARM', 'GARDEN', 'OUTDOOR RECREATION', 'HISTORY', 'EVENTS', 'TICKETED EVENTS', 'TRIPS AND TOURS', 'FARMERS MARKETS', 'SPECIAL PROGRAMS'],
  maxPagesPerCategory: 12,
};
// Park → town, for the widget's city list (the catalog gives only the park).
const FCPA_TOWNS = [
  [/frying pan/i, 'Herndon'], [/lake fairfax|stratton woods|lake anne/i, 'Reston'], [/burke lake/i, 'Fairfax Station'],
  [/lake accotink|hidden pond|south run|franconia|nottoway|lee district|kings park/i, 'Springfield'],
  [/hidden oaks|wakefield|mason district|annandale/i, 'Annandale'], [/huntley meadows|green spring|historic huntley|mount vernon recenter|grist|hollin/i, 'Alexandria'],
  [/riverbend|colvin run|turner farm|great falls/i, 'Great Falls'], [/ellanor c\.? lawrence|e\.?c\.? lawrence|sully|cub run|walney/i, 'Chantilly'],
  [/clemyjontri|scott.?s run|spring hill|lewinsville|mclean/i, 'McLean'], [/oak marr|oakton/i, 'Oakton'], [/laurel hill|lorton|pohick/i, 'Lorton'],
  [/lake mercer|fountainhead|hemlock overlook/i, 'Clifton'], [/elklick|centreville/i, 'Centreville'], [/kidwell|frying/i, 'Herndon'],
  [/providence|nottoway/i, 'Vienna'], [/mclean central/i, 'McLean'],
];
function fcpaTown(place) { for (const [re, town] of FCPA_TOWNS) if (re.test(place)) return town; return ''; }
export function parseParktakesPage(html) {
  const activities = [];
  for (const chunk of html.split(/<h2 class="FindTour page_title" title="/).slice(1)) {
    const title = decode(chunk.slice(0, chunk.indexOf('"')));
    const description = textOf((chunk.match(/<div class="description">([\s\S]*?)<\/div>/) || [])[1] || '');
    const sessions = [];
    for (const row of chunk.matchAll(/<tr class="[^"]*">([\s\S]*?)<\/tr>/g)) {
      const cell = label => textOf((row[1].match(new RegExp('data-label="' + label + '"[^>]*>([\\s\\S]*?)<\\/td>')) || [])[1] || '');
      const schedule = cell('Schedule'), id = (row[1].match(/Details\.aspx\?session_id=(\d+)/) || [])[1];
      const m = schedule.match(/(\d\d\/\d\d\/20\d\d)\s*-\s*(\d\d\/\d\d\/20\d\d)\s+([A-Za-z, ]+?)\s*:\s*(.+)$/);
      if (!m || !id) continue;
      const a = parseUSDate(m[1]), b = parseUSDate(m[2]);
      const t = parseTimeRange(m[4]);
      sessions.push({id, place: cell('Place'), start: a, end: b, time: t.start, endTime: t.end});
    }
    activities.push({title, description, sessions});
  }
  const pages = +((html.match(/page\s+\d+\s+Of\s+(\d+)/i) || [])[1] || 1);
  return {activities, pages, hasNext: /__doPostBack\(&#39;ctl01\$mainContent\$bNext&#39;|__doPostBack\('ctl01\$mainContent\$bNext'/.test(html)};
}
function aspFormFields(html) {
  const form = (html.match(/<form[^>]*id="form1"[\s\S]*?<\/form>/) || html.match(/<form[\s\S]*?<\/form>/) || [html])[0];
  const fields = new URLSearchParams();
  for (const m of form.matchAll(/<input\b([^>]*)>/gi)) {
    const attr = n => (m[1].match(new RegExp('\\b' + n + '="([^"]*)"', 'i')) || [])[1];
    const name = attr('name'), type = (attr('type') || 'text').toLowerCase();
    if (!name || ['submit', 'button', 'image', 'file'].includes(type) || (['checkbox', 'radio'].includes(type) && !/\bchecked\b/i.test(m[1]))) continue;
    fields.set(decode(name), decode(attr('value') || ''));
  }
  for (const m of form.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/gi)) {
    const sel = (m[2].match(/<option[^>]*selected[^>]*value="([^"]*)"/i) || m[2].match(/<option[^>]*value="([^"]*)"/i) || [])[1];
    if (sel != null) fields.set(decode(m[1]), decode(sel));
  }
  return fields;
}
async function collectParktakes(today, windowEnd) {
  const src = PARKTAKES;
  const report = {source: src.name + ' (Parktakes)', recordSource: src.name, kind: 'catalog', status: 'ok', pages: 0, activities: 0, sessions: 0, inWindow: 0, errors: 0, note: ''};
  let cookie = '', last = 0;
  const req = async (url, body) => {
    const wait = last + 2500 - Date.now(); if (wait > 0) await sleep(wait); last = Date.now();
    const res = await fetch(url, {method: body ? 'POST' : 'GET', body, redirect: 'follow', signal: AbortSignal.timeout(60000),
      headers: {'user-agent': UA, 'accept-language': 'en-US', ...(cookie ? {cookie} : {}), ...(body ? {'content-type': 'application/x-www-form-urlencoded', referer: url} : {})}});
    const set = res.headers.getSetCookie?.() || [];
    if (set.length) { const jar = new Map(cookie.split('; ').filter(Boolean).map(c => c.split(/=(.*)/s).slice(0, 2))); for (const c of set) { const [kv] = c.split(';'); const [k, v] = kv.split(/=(.*)/s); jar.set(k.trim(), v); } cookie = [...jar].map(([k, v]) => k + '=' + v).join('; '); }
    if (res.status === 401 || res.status === 403) throw Object.assign(Error('HTTP ' + res.status + ' (publisher refused)'), {refused: true});
    if (!res.ok) throw Error('HTTP ' + res.status);
    return res.text();
  };
  const records = new Map();
  for (const cat of src.categories) {
    const url = src.base + 'Search.aspx?category_name=' + encodeURIComponent(cat);
    let html;
    try { html = await req(url); } catch (e) { report.errors++; if (e.refused) { report.status = 'blocked'; report.note = e.message + '; stopped. Not bypassed.'; break; } continue; }
    for (let page = 1; page <= src.maxPagesPerCategory; page++) {
      const parsed = parseParktakesPage(html);
      report.pages++; report.activities += parsed.activities.length;
      for (const a of parsed.activities) for (const s of a.sessions) {
        report.sessions++;
        if (!s.start || s.start !== s.end || s.start < today || s.start > windowEnd) continue;
        const key = s.id;
        if (records.has(key)) continue;
        records.set(key, {
          source: src.name, siteCounty: src.county, title: a.title.replace(/\s*\((?:\d+|all ages)[^)]*\)\s*$/i, ''), url: src.base + 'Details.aspx?session_id=' + s.id,
          dates: [s.start], dateKind: 'single', time: s.time, endTime: s.endTime, venue: s.place, address: '', city: fcpaTown(s.place), state: 'VA',
          lat: null, lng: null, description: a.description.slice(0, 1500), categories: 'Parktakes: ' + cat.toLowerCase(), recurrence: '', admission: '',
        });
      }
      if (page >= parsed.pages || !parsed.hasNext) break;
      try { html = await req(url, (() => { const f = aspFormFields(html); f.set('__EVENTTARGET', 'ctl01$mainContent$bNext'); f.set('__EVENTARGUMENT', ''); return f.toString(); })()); }
      catch (e) { report.errors++; report.note = `${cat}: page ${page + 1} failed (${e.message}). `; break; }
    }
  }
  const out = [...records.values()];
  report.inWindow = out.length;
  if (report.status === 'ok' && !report.pages) report.status = 'failed';
  else if (report.status === 'ok' && report.errors) report.status = 'partial';
  return {report, records: out};
}

/* ---------- Patch town calendars ---------- */

// Patch's community calendars carry events in towns no other source covers
// (Gaithersburg, Herndon, Germantown…). Each town page embeds its upcoming
// events as JSON. robots.txt allows these pages for general crawlers.
const PATCH_TOWNS = [
  'maryland/silverspring', 'maryland/gaithersburg', 'maryland/germantown', 'maryland/rockville', 'maryland/kensington', 'maryland/takomapark',
  'maryland/bethesda-chevychase', 'maryland/olney', 'maryland/columbia', 'maryland/ellicottcity', 'maryland/laurel', 'maryland/bowie',
  'maryland/annapolis', 'maryland/frederick', 'maryland/waldorf',
  'virginia/herndon', 'virginia/reston', 'virginia/leesburg', 'virginia/ashburn', 'virginia/mclean', 'virginia/vienna', 'virginia/fairfaxcity',
  'virginia/burke', 'virginia/springfield', 'virginia/oldtownalexandria', 'virginia/arlington', 'virginia/fallschurch', 'virginia/manassas',
  'virginia/woodbridge', 'virginia/centreville', 'virginia/greatfalls', 'district-columbia/washingtondc',
];
function etDateTime(iso) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'})
    .formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return {date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`};
}
export function parsePatchCalendar(html, today, windowEnd) {
  const nd = (html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/) || [])[1];
  if (!nd) return null;
  const all = JSON.parse(nd)?.props?.pageProps?.mainContent?.allEvents || {};
  const out = [];
  for (const e of Object.values(all).flat()) {
    if (!e || e.type !== 'event' || e.status !== 1 || e.isSharedNationally || (e.flags && (e.flags.spamCount || e.flags.offensiveCount || e.flags.notLocalCount))) continue;
    if (!e.displayDate || !e.canonicalUrl) continue;
    const {date, time} = etDateTime(e.displayDate);
    if (date < today || date > windowEnd) continue;
    const a = e.address || {};
    out.push({
      id: e.id, source: 'Patch', siteCounty: e.patch?.county?.name || '', title: decode(e.title || ''), url: 'https://patch.com' + e.canonicalUrl,
      dates: [date], dateKind: 'single', time: time === '00:00' ? '' : time, endTime: '',
      venue: decode(a.name || ''), address: decode(a.streetAddress || ''), city: decode(a.city || ''), state: ['MD', 'VA', 'DC'].includes(a.region) ? a.region : (e.patch?.region?.abbreviation || ''),
      lat: Number(a.latitude) || null, lng: Number(a.longitude) || null,
      description: textOf(e.body || e.summary || '').slice(0, 1500), categories: e.eventType || '', recurrence: '', admission: '',
    });
  }
  return out;
}
async function collectPatch(today, windowEnd) {
  const report = {source: 'Patch', kind: 'town calendars', status: 'ok', towns: 0, missing: [], listings: 0, inWindow: 0, errors: 0, note: ''};
  const site = new Site('patch.com'); await site.init();
  const byId = new Map();
  for (const town of PATCH_TOWNS) {
    try {
      const events = parsePatchCalendar(await site.get(`https://patch.com/${town}/calendar`), today, windowEnd);
      if (!events) { report.missing.push(town); continue; }
      report.towns++; report.listings += events.length;
      for (const e of events) if (!byId.has(e.id)) byId.set(e.id, e);
    } catch (e) {
      if (e.status === 404) { report.missing.push(town); continue; }
      report.errors++;
      if (e.refused) { report.status = 'blocked'; report.note = 'Patch refused requests (HTTP 403); stopped. Not bypassed. '; break; }
    }
  }
  const records = [...byId.values()].map(({id, ...r}) => r);
  report.inWindow = records.length;
  if (report.missing.length) report.note += 'No calendar at: ' + report.missing.join(', ') + '. ';
  if (report.status === 'ok' && !report.towns) report.status = 'failed';
  return {report, records};
}

/* ---------- University athletics (SIDEARM calendar feeds) ---------- */

// Home games in outdoor sports (soccer, field hockey, lacrosse, baseball,
// softball, football, cross country…) are public, usually free, and very much
// weather-dependent. The schools here publish their whole schedule as an
// iCalendar feed (robots.txt disallows their /services/ JSON, so it isn't used).
// Away games, neutral sites and indoor sports are left out.
const ATHLETICS = [
  {name: 'Maryland Athletics', host: 'umterps.com', home: ['College Park'], state: 'MD'},
  {name: 'Navy Athletics', host: 'navysports.com', home: ['Annapolis'], state: 'MD'},
  {name: 'UMBC Athletics', host: 'umbcretrievers.com', home: ['Catonsville', 'Baltimore'], state: 'MD', city: 'Catonsville'},   // campus is in Catonsville (Baltimore County)
  {name: 'Towson Athletics', host: 'towsontigers.com', home: ['Towson'], state: 'MD'},
  {name: 'George Mason Athletics', host: 'gomason.com', home: ['Fairfax'], state: 'VA'},
  {name: 'Georgetown Athletics', host: 'guhoyas.com', home: ['Washington'], state: 'DC'},
  {name: 'GW Athletics', host: 'gwsports.com', home: ['Washington'], state: 'DC'},
  {name: 'American University Athletics', host: 'aueagles.com', home: ['Washington'], state: 'DC'},
  {name: 'Howard Athletics', host: 'hubison.com', home: ['Washington'], state: 'DC'},
  {name: 'Catholic University Athletics', host: 'cuacardinals.com', home: ['Washington'], state: 'DC'},
];
const OUTDOOR_SPORT = /\b(?:soccer|field hockey|lacrosse|baseball|softball|football|cross country|rugby|beach volleyball|track|rowing|golf|tennis)\b/i;
const INDOOR_SPORT = /\b(?:basketball|wrestling|swim|diving|gymnastics|ice hockey|bowling|squash|fencing|indoor|esports|broadcast)\b|\bvolleyball\b(?<!beach volleyball)/i;
// "University of Maryland, Baltimore County Baseball vs. …" → "UMBC Baseball vs. …"
function shortSchoolName(t) {
  return t.replace(/^University of Maryland, Baltimore County\b/, 'UMBC').replace(/^Naval Academy\b/, 'Navy')
    .replace(/^George Washington University\b/, 'GW').replace(/^George Mason University\b/, 'George Mason')
    .replace(/^(American|Georgetown|Howard|Towson|Catholic) University\b/, '$1');
}
function icsEvents(text) {
  const lines = String(text).replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const out = []; let cur = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') cur = {};
    else if (line === 'END:VEVENT') { if (cur) out.push(cur); cur = null; }
    else if (cur) { const m = line.match(/^([A-Z-]+)((?:;[^:]*)?):(.*)$/); if (m) cur[m[1]] = {params: m[2], value: m[3].replace(/\\([,;\\])/g, '$1').replace(/\\n/gi, ' ').trim()}; }
  }
  return out;
}
// Tournament games a school hosts come through as "Maryland Field Hockey vs.
// Duke vs. Iowa": a game between the two visitors, played on its campus.
// "… vs. Quarterfinal Game" is a round whose opponent is not yet known.
export function athleticsTitle(t, sport) {
  const esc = String(sport || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hosted = sport && t.match(new RegExp('^(.+?)\\s+' + esc + '\\s+vs\\.\\s+(.+?)\\s+vs\\.\\s+(.+)$', 'i'));
  if (hosted) return `${sport}: ${hosted[2]} vs. ${hosted[3]} (at ${hosted[1]})`;
  const round = t.match(/^(.+?)\s+vs\.\s+((?:opening|first|second|third)[- ]round|quarterfinals?|semifinals?|finals?|championship)(?:\s+game)?$/i);
  if (round) return `${round[1]}: ${round[2].replace(/^./, c => c.toUpperCase())} game, opponent to be determined`;
  return t;
}
// "13:00" UTC on an Eastern date -> "08:00" (EST) or "09:00" (EDT).
export function utcClockToEastern(date, hhmm) {
  if (!/^\d\d:\d\d$/.test(hhmm || '')) return hhmm;
  const t = new Date(`${date}T${hhmm}:00Z`);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).formatToParts(t).map(x => [x.type, x.value]));
  return `${p.hour}:${p.minute}`;
}
export function parseSidearmICS(text, src, today, windowEnd) {
  const out = [];
  for (const ev of icsEvents(text)) {
    // "[N]" is SIDEARM's neutral-site marker.
    const summary = decode(ev.SUMMARY?.value || '').replace(/[®™]/g, '').replace(/\s*\[[A-Z]\]\s*/g, ' '), location = decode(ev.LOCATION?.value || '').replace(/[®™]/g, '');
    if (!OUTDOOR_SPORT.test(summary) || INDOOR_SPORT.test(summary)) continue;
    if (/\sat\s/i.test(summary.replace(/^[^ ]+ /, ' '))) continue;              // "Navy Soccer at Army"
    const parts = location.split(/\s*,\s*/);
    const city = parts[0] || '', facility = parts.slice(2).join(', ') || (parts.length === 1 ? '' : '');
    if (!src.home.some(h => city.toLowerCase().startsWith(h.toLowerCase()))) continue;   // away or neutral site
    const raw = ev.DTSTART?.value || '';
    let date = '', time = '';
    if (/^\d{8}$/.test(raw)) date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    else if (/^\d{8}T\d{6}Z$/.test(raw)) { const e = etDateTime(`${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(9, 11)}:${raw.slice(11, 13)}:00Z`); date = e.date; time = e.time; }
    else if (/^\d{8}T\d{6}$/.test(raw)) { date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`; time = `${raw.slice(9, 11)}:${raw.slice(11, 13)}`; }
    if (!date || date < today || date > windowEnd) continue;
    if (/cancel|postpon/i.test(summary + ' ' + (ev.DESCRIPTION?.value || ''))) continue;
    const school = src.name.replace(/ Athletics$/, '');
    const sport = (summary.match(OUTDOOR_SPORT) || [''])[0];
    out.push({
      source: src.name, siteCounty: '', title: athleticsTitle(shortSchoolName(summary.replace(/\s+vs\s+/gi, ' vs. ').replace(/\s+/g, ' ').trim()), sport),
      url: decode(ev.URL?.value || `https://${src.host}/calendar`).replace(/\/\/admin\./, '//'),
      dates: [date], dateKind: 'single', time: time === '00:00' ? '' : time, endTime: '',
      venue: facility || school + ' campus', address: '', city: src.city || city.replace(/^Washington.*$/i, 'Washington'), state: src.state,
      lat: null, lng: null,
      description: `${school} home ${sport.toLowerCase()} game${facility ? ' at ' + facility : ''}. Outdoor venue; check the team's site for weather updates.`,
      categories: 'sports', recurrence: '', admission: '',
      athletics: true, outdoorHint: `a home ${sport.toLowerCase()} game, an outdoor sport`,
    });
  }
  return out;
}
async function collectAthletics(today, windowEnd) {
  const report = {source: 'University athletics', kind: 'ics', status: 'ok', schools: 0, failed: [], inWindow: 0, note: ''};
  const records = [];
  await Promise.all(ATHLETICS.map(async src => {
    const site = new Site(src.host);
    try {
      await site.init();
      records.push(...parseSidearmICS(await site.get(`https://${src.host}/calendar.ashx/calendar.ics?sport_id=0`, {timeout: 60000}), src, today, windowEnd));
      report.schools++;
    } catch (e) { report.failed.push(src.name + ': ' + e.message); }
  }));
  report.inWindow = records.length;
  if (report.failed.length) report.note = 'Not read: ' + report.failed.join('; ');
  if (!report.schools) report.status = 'failed';
  return {report, records};
}

/* ---------- University of Maryland campus calendar ---------- */

// calendar.umd.edu lists upcoming events on its audience and topic pages and
// gives every event page a schema.org Event with times and place. Big
// public days (Maryland Day, homecoming, garden and arboretum events) come
// from here; the widget's outdoor checks drop lectures and indoor talks.
// Exhibits and month-long programs, and anything limited to the campus
// community, are skipped.
const UMD = {name: 'University of Maryland', city: 'College Park', state: 'MD', county: 'Prince George’s County'};
const UMD_INTERNAL = /\b(?:students? only|for (?:umd |current )?students|open to (?:the )?(?:umd|university of maryland|campus) (?:community|students|faculty)|umd community|faculty and staff only|staff only|employees only|terpmail|umd id required|valid umd id|current umd students)\b/i;
export function parseUMDDay(html) {
  const out = [];
  for (const m of String(html).matchAll(/<umd-element-event\b[\s\S]*?<\/umd-element-event>/g)) {
    const b = m[0];
    const href = (b.match(/slot="headline"[\s\S]*?href="([^"]+)"/) || [])[1];
    const title = textOf((b.match(/slot="headline"[\s\S]*?<span>([\s\S]*?)<\/span>/) || [])[1] || '');
    const start = textOf((b.match(/slot="start-date-iso">([\s\S]*?)<\/div>/) || [])[1] || '').slice(0, 10);
    const end = textOf((b.match(/slot="end-date-iso">([\s\S]*?)<\/div>/) || [])[1] || '').slice(0, 10);
    if (href && title && start) out.push({url: decode(href), title, start, end: end || start});
  }
  return out;
}
async function collectUMD(cache, today, windowEnd) {
  const report = {source: UMD.name, kind: 'day pages', status: 'ok', listings: 0, opened: 0, skippedLong: 0, skippedInternal: 0, inWindow: 0, note: ''};
  const site = new Site('calendar.umd.edu'); await site.init();
  const store = cache['calendar.umd.edu'] ||= {};
  // robots.txt disallows the day pages (/events/) and paging, so the collector
  // reads the first page of the audience and topic lists that public events
  // appear in; each shows the next events in date order.
  const byUrl = new Map();
  for (const cat of ['friends', 'community-engagement', 'family-engagement', 'athletics-and-recreation', 'arts-entertainment-and-culture', 'alumni', 'prospective-students']) {
    let html;
    try { html = await site.get(`https://calendar.umd.edu/category/${cat}`); } catch (e) { report.note += `${cat}: ${e.message}. `; continue; }
    const rows = parseUMDDay(html);
    report.listings += rows.length;
    for (const r of rows) {
      if (daysBetween(r.start, r.end) > 3) { report.skippedLong++; continue; }
      for (const d of rangeDates(r.start, r.end)) {
        if (d < today || d > windowEnd) continue;
        const key = r.url.replace(/\?.*$/, '') + '|' + d;
        if (!byUrl.has(key)) byUrl.set(key, {...r, date: d});
      }
    }
  }
  const records = [];
  for (const r of byUrl.values()) {
    const pageURL = r.url.replace(/\?.*$/, '');
    let ev = store[pageURL]?.ev;
    if (!ev || Date.now() - store[pageURL].fetched > 3 * 864e5) {
      try {
        const html = await site.get(pageURL); report.opened++;   // robots.txt disallows the ?start= form
        let found = null;
        for (const s of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
          try { const j = JSON.parse(s[1]); found = (j['@graph'] || [j]).find(x => x && x['@type'] === 'Event'); if (found) break; } catch { /* not JSON */ }
        }
        const body = textOf((html.match(/<main[\s\S]*?<\/main>/) || [''])[0]).replace(/^[\s\S]*?External Media \d+ : \d+ Events Show More Items More\s*/, '');
        ev = found ? {name: found.name, start: found.startDate, end: found.endDate, place: found.location?.name || '', desc: (found.description || '') + ' ' + body.slice(0, 1200)} : null;
        store[pageURL] = {fetched: Date.now(), ev};
      } catch (e) { continue; }
    }
    if (!ev) continue;
    if (UMD_INTERNAL.test(ev.desc)) { report.skippedInternal++; continue; }
    const clock = x => (String(x || '').match(/T(\d\d:\d\d)/) || [])[1] || '';
    const st = clock(ev.start), en = clock(ev.end);
    const sameDay = String(ev.end || '').slice(0, 10) === String(ev.start || '').slice(0, 10);
    records.push({
      source: UMD.name, siteCounty: UMD.county, title: decode(ev.name || r.title), url: pageURL,
      dates: [r.date], dateKind: 'single', time: st && st !== '00:00' ? st : '',
      endTime: sameDay && en && en > st && en !== '23:59' ? en : '',
      // The page's place is often just the event's own name; then only the campus is known.
      venue: (ev.place && decode(ev.place) !== decode(ev.name || '') ? decode(ev.place) : '') || 'University of Maryland campus', address: '', city: UMD.city, state: UMD.state,
      lat: null, lng: null, description: decode(ev.desc).slice(0, 1500), categories: '', recurrence: '', admission: '',
    });
  }
  report.inWindow = records.length;
  return {report, records};
}

/* ---------- University calendars on Localist (GW, Howard) ---------- */

// These schools run their public calendars on Localist, which offers a public
// JSON API. Only events whose audience includes the public (or that name no
// audience) and that happen in person are kept; the widget's outdoor checks
// then keep big outdoor days (homecoming, festivals, open houses) and drop
// lectures and indoor events.
const LOCALIST = [
  {name: 'George Washington University', host: 'calendar.gwu.edu', city: 'Washington', state: 'DC'},
  {name: 'Howard University', host: 'events.howard.edu', city: 'Washington', state: 'DC'},
];
const PUBLIC_AUDIENCE = /\b(?:public|community|everyone|visitors?|families|family|neighbors?|alumni|guests?|all)\b/i;
export function parseLocalist(payload, src, today, windowEnd) {
  const out = [];
  for (const {event: e} of payload?.events || []) {
    if (!e || e.private || e.status !== 'live' || /virtual|online/i.test(e.experience || '')) continue;
    // "Sign in to download the location": a members-only (student) event.
    if (/sign in/i.test(e.location_name || '') || /water polo|swim|dive/i.test(e.title || '')) continue;
    const aud = (e.filters?.event_audiences || []).map(a => a.name);
    if (aud.length && !aud.some(a => PUBLIC_AUDIENCE.test(a))) continue;
    for (const {event_instance: inst} of e.event_instances || []) {
      const s = inst?.start ? etDateTime(inst.start) : null;
      if (!s || s.date < today || s.date > windowEnd) continue;
      const en = inst.end ? etDateTime(inst.end) : null;
      out.push({
        source: src.name, siteCounty: '', title: decode(e.title || '').trim(), url: e.localist_url || e.url,
        dates: [s.date], dateKind: 'single', time: inst.all_day ? '' : s.time, endTime: !inst.all_day && en && en.date === s.date && en.time > s.time ? en.time : '',
        venue: decode(e.location_name || '').trim() || src.name + ' campus', address: decode(e.address || '').trim(),
        city: (String(e.address || '').match(/,\s*([^,]+?),\s*(?:DC|MD|VA)\b/) || [])[1] || src.city, state: src.state,
        lat: Number(e.geo?.latitude) || null, lng: Number(e.geo?.longitude) || null,
        description: textOf(e.description_text || e.description || '').slice(0, 1500),
        categories: (e.filters?.event_types || []).map(t => t.name).join(', '), recurrence: '', admission: e.ticket_cost || '',
      });
    }
  }
  return out;
}
async function collectLocalist(today, windowEnd) {
  const report = {source: 'University calendars', kind: 'localist', status: 'ok', schools: 0, failed: [], inWindow: 0, note: ''};
  const records = [];
  const days = daysBetween(today, windowEnd) + 1;
  await Promise.all(LOCALIST.map(async src => {
    const site = new Site(src.host);
    try {
      await site.init();
      for (let page = 1; page <= 5; page++) {
        const json = JSON.parse(await site.get(`https://${src.host}/api/2/events?days=${days}&pp=100&page=${page}`, {timeout: 60000}));
        records.push(...parseLocalist(json, src, today, windowEnd));
        if (page >= (json.page?.total || 1)) break;
      }
      report.schools++;
    } catch (e) { report.failed.push(src.name + ': ' + e.message); }
  }));
  report.inWindow = records.length;
  if (report.failed.length) report.note = 'Not read: ' + report.failed.join('; ');
  if (!report.schools) report.status = 'failed';
  return {report, records};
}

/* ---------- Visit Montgomery ---------- */

// Visit Montgomery's GeoDirectory API often takes 10–60 s a page, longer than
// readers' browsers (and the CORS relay) will wait, so the collector reads it
// here, politely (robots.txt asks for 10 s between requests), with retries.
const VISIT_MONTGOMERY = {name: 'Visit Montgomery', host: 'visitmontgomery.com', county: 'Montgomery County', state: 'MD'};
async function collectVisitMontgomery(today, windowEnd) {
  const src = VISIT_MONTGOMERY;
  const report = {source: src.name, kind: 'api', status: 'ok', pages: 0, listings: 0, inWindow: 0, errors: 0, note: ''};
  const site = new Site(src.host); await site.init();
  const fields = 'id,title.rendered,link,content.rendered,start_datetime.raw,end_datetime.raw,place,street,city,region,latitude,longitude';
  const byKey = new Map();
  for (const period of ['today', 'next_7_days']) {
    for (let page = 1; page <= 15; page++) {
      const url = `https://${src.host}/wp-json/geodir/v2/events?per_page=100&page=${page}&event_type=${period}&single_event=false&_fields=${fields}`;
      let rows = null;
      for (let attempt = 0; attempt < 3 && !rows; attempt++) {
        try { rows = JSON.parse(await site.get(url, {timeout: 90000})); }
        catch (e) { if (e.refused || e.robots || e.status === 400) { report.status = e.refused ? 'blocked' : report.status; rows = []; break; } report.errors++; }
      }
      // A first page that never loads means most of the week is missing: report a
      // failure, so the previous run's records are kept instead of a fragment.
      if (!Array.isArray(rows)) { report.status = page === 1 ? 'failed' : 'partial'; report.note = `Page ${page} (${period}) did not load after 3 tries.`; break; }
      report.pages++; report.listings += rows.length;
      for (const e of rows) {
        const start = e.start_datetime?.raw || '', end = e.end_datetime?.raw || '', date = start.slice(0, 10);
        if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(start) || date < today || date > windowEnd) continue;
        const sameDay = end.slice(0, 10) === date && end > start;
        const key = e.id + '|' + start;
        if (byKey.has(key)) continue;
        const csz = cityStateOf(', ' + (e.city || '') + ', ' + (e.region || 'MD'));
        byKey.set(key, {
          source: src.name, siteCounty: src.county, title: textOf(e.title?.rendered), url: e.link, dates: [date], dateKind: 'single',
          time: start.slice(11, 16) === '00:00' ? '' : start.slice(11, 16), endTime: sameDay ? end.slice(11, 16) : '',
          venue: textOf(e.place || ''), address: textOf(e.street || ''), city: textOf(e.city || '').replace(/,\s*(?:MD|VA|DC|Maryland|Virginia)\.?$/i, ''), state: csz ? csz[2] : 'MD',
          lat: Number(e.latitude) || null, lng: Number(e.longitude) || null,
          description: textOf(e.content?.rendered).slice(0, 1500), categories: '', recurrence: '', admission: '',
        });
      }
      if (rows.length < 100) break;
    }
    if (report.status !== 'ok') break;
  }
  const records = report.status === 'failed' ? [] : [...byKey.values()];
  report.inWindow = records.length;
  if (report.status === 'ok' && !report.pages) report.status = 'failed';
  return {report, records};
}

/* ---------- main ---------- */

/* ---------- FindLocal ---------- */

// FindLocal's "detail page" is sometimes just the venue's home page or its
// general events list (Tregaron's tai chi links to tregaron.org). Those say
// nothing about this event, so the widget labels them as the venue's site.
export function findLocalLinkKind(e, url) {
  let u; try { u = new URL(url); } catch { return 'venue'; }
  const path = u.pathname.replace(/\/+$/, '').toLowerCase();
  const generic = (!path && !u.search) ||
    (!u.search && /^\/(?:events?|calendar|events?-calendar|event-calendar|whats-on|upcoming-events|menu|happenings|things-to-do)$/.test(path));
  if (generic) return 'venue';
  return url === e.detail_page_url ? 'event' : url === e.ticket_page_url ? 'tickets' : 'venue';
}
export async function collectFindLocal(cache, today, windowEnd) {
  const report = {source: 'FindLocal', kind: 'api', status: 'ok', calls: 0, remaining: null, listings: 0, inWindow: 0, skipped: 0, note: ''};
  if (!FINDLOCAL.key) return {report: {...report, status: 'failed', note: 'No API key: the FINDLOCAL_API_KEY secret is missing'}, records: []};
  const month = today.slice(0, 7);
  // The budget record is per month and per key, so a new key starts fresh.
  const keyId = FINDLOCAL.key.slice(-4) + '|indie';   // plan in the id: the free plan's remaining-calls count no longer applies
  const budget = cache.__findlocal && cache.__findlocal.month === month && cache.__findlocal.keyId === keyId ? cache.__findlocal : (cache.__findlocal = {month, keyId, calls: 0, remaining: null});
  const state = cache.__findlocalState ||= {lastFetch: '', callsPerRefresh: 1};
  // A changed request (radius, categories) is fetched at once, not on schedule.
  const query = FINDLOCAL.near + '|' + FINDLOCAL.radiusKm + '|' + FINDLOCAL.categories + '|records-v5';   // v5: Prince William Parks UTC times, event street address;   // v4: collapse=0, flLocation   // v2 adds venueType/flCategory; v3 records which link each listing has
  if (state.query !== query) { state.lastFetch = ''; state.query = query; }
  // Refresh as often as the quota allows: with 3 calls per refresh (100-row
  // pages), every 2 days; with 1 call (500-row pages), daily. Each refresh
  // covers the widget's 7 days plus the days until the next refresh.
  const everyDays = Math.max(1, Math.ceil(state.callsPerRefresh * 31 / FINDLOCAL.monthlyTarget));
  if (state.lastFetch && daysBetween(state.lastFetch, today) < everyDays && keyId === state.keyId) {
    report.status = 'reused'; report.note = `Refreshed ${state.lastFetch}; next refresh in ${everyDays - daysBetween(state.lastFetch, today)} day(s) to stay within the monthly quota.`;
    return {report, records: []};
  }
  if (budget.remaining !== null && budget.remaining <= FINDLOCAL.keepInReserve) {
    report.status = 'skipped'; report.note = `Monthly quota nearly spent (${budget.remaining} calls left); waiting for the 1st.`;
    return {report, records: []};
  }
  windowEnd = addDays(today, 7 + everyDays);
  const limit = FINDLOCAL.pageSize(today);
  const rows = [];
  for (let page = 1; page <= FINDLOCAL.maxCallsPerRun; page++) {
    const params = new URLSearchParams({near: FINDLOCAL.near, radius_km: String(FINDLOCAL.radiusKm), date_from: today, date_to: windowEnd,
      limit: String(limit), page: String(page),
      // FindLocal collapses daily series into one row by default (since
      // 2026-10-28); collapse=0 returns every date as its own row.
      collapse: '0'});
    if (FINDLOCAL.categories) params.set('cat', FINDLOCAL.categories);
    const res = await fetch('https://findlocal.community/api/events?' + params, {
      headers: {Authorization: 'Bearer ' + FINDLOCAL.key, 'user-agent': UA, accept: 'application/json'},
      signal: AbortSignal.timeout(30000),
    });
    report.calls++; budget.calls++;
    const left = parseInt(res.headers.get('x-ratelimit-remaining'), 10);
    if (Number.isFinite(left)) budget.remaining = report.remaining = left;
    let body = null; try { body = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) {
      report.status = 'failed';
      report.note = `HTTP ${res.status}` + (body && body.error ? `: ${body.error}` : '');
      if (res.status === 429) budget.remaining = 0;
      break;
    }
    const data = Array.isArray(body && body.data) ? body.data : [];
    rows.push(...data);
    const total = Number(body && body.meta && body.meta.total) || 0;
    if (page === 1 && total) state.callsPerRefresh = Math.min(FINDLOCAL.maxCallsPerRun, Math.ceil(total / limit));
    if (!data.length || rows.length >= total) break;
    if (budget.remaining !== null && budget.remaining <= FINDLOCAL.keepInReserve) { report.note = 'Stopped early to keep the monthly reserve. '; break; }
  }
  if (report.status === 'ok') { state.lastFetch = today; state.keyId = keyId; }
  report.listings = rows.length;
  const records = [];
  for (const e of rows) {
    if (e.is_deleted || /cancel|postpon/i.test(e.status || '')) { report.skipped++; continue; }
    // Always-indoor venue types are dropped, unless the event itself is a
    // market, festival or outdoor activity (a farmers market run by a museum);
    // the widget's screening then decides.
    const evTypes = Array.isArray(e.event_types) ? e.event_types : [];
    const outdoorEvent = /^(?:market|festival)$/.test(e.category || '') || evTypes.some(t => /farmers_market|outdoor|festival/.test(t)) ||
      /\b(?:rain or shine|outdoors?|open[- ]air)\b/i.test(textOf(e.description) + ' ' + (e.title || ''));
    if (FINDLOCAL.indoorVenueTypes.test(e.venue_type || '') && !outdoorEvent) { report.indoorVenue = (report.indoorVenue || 0) + 1; continue; }
    const start = e.event_date, end = e.end_date || e.event_date;
    if (!/^\d{4}-\d\d-\d\d$/.test(start || '')) { report.skipped++; continue; }
    if (daysBetween(start, end) > 3) { report.skipped++; continue; }   // a long run with no daily schedule
    const dates = rangeDates(start, end).filter(d => d >= today && d <= windowEnd);
    const url = e.detail_page_url || e.ticket_page_url || e.venue_url;
    const where = String(e.venue_address || '').match(/,\s*([^,]+?),\s*(DC|MD|VA)\b/);
    if (!dates.length || !url || !where) { report.skipped++; continue; }
    // A 90 km circle reaches Baltimore city, which is outside the coverage area.
    if (/^baltimore$/i.test(where[1].trim())) { report.skipped++; continue; }
    const types = Array.isArray(e.event_types) ? e.event_types : [];
    // FindLocal's Prince William County Parks listings carry UTC clock times
    // (Dale City Farmers Market, 8 a.m., arrives as 13:00); shown in Eastern.
    let host = ''; try { host = new URL(url).hostname; } catch {}
    const utcClock = /(^|\.)pwcva\.gov$/i.test(host);
    const clock = t => (t && utcClock ? utcClockToEastern(start, t) : t);
    // The "Location:" line can be a street address that differs from the
    // venue's (an organizer's office): then it is where the event happens.
    const flLocation = ((textOf(e.description).match(/\bLocation:\s*([^\n]{2,160}?)\s*$/) || [])[1] || '').split(/\s+·\s+(?=Admission|Ages|Cost|Price)/i)[0];
    const flAddr = flLocation.match(/^\d+[A-Za-z]?\s+\S.*?,\s*([^,]+?),\s*(DC|MD|VA)\b/);
    const moved = flAddr && !String(e.venue_address || '').toLowerCase().startsWith(flLocation.toLowerCase().slice(0, 12));
    records.push({
      source: 'FindLocal', siteCounty: '', title: decode(e.title || '').trim(), url,
      // Which link this is: the event's own page, its ticket page, or only the venue's site.
      linkKind: findLocalLinkKind(e, url),
      flId: e.id ?? e.event_id ?? null,
      links: Object.fromEntries(Object.entries(e).filter(([k, v]) => /url|link|slug/i.test(k) && typeof v === 'string' && v)),
      dates, dateKind: start === end ? 'single' : 'range',
      time: e.start_time && e.start_time !== '00:00' ? clock(e.start_time) : '', endTime: clock(e.end_time || ''),
      venue: decode(e.venue_name || '').trim(),
      address: moved ? flLocation : decode(e.venue_address || '').trim(),
      city: moved ? flAddr[1].trim() : where[1].trim(), state: moved ? flAddr[2] : where[2],
      // The venue's coordinates are wrong when the event is elsewhere; the
      // geocoding step places it from the street address instead.
      lat: moved ? null : e.venue_lat ?? null, lng: moved ? null : e.venue_lng ?? null,
      description: textOf(e.description).slice(0, 1200),
      // Where at the venue, when FindLocal says ("Location: Spanish Ballroom"
      // at the end of Glen Echo Park's listings); read before the trim above.
      flLocation,   // without the admission/ages notes that follow
      categories: [e.category, ...types].filter(Boolean).join(', '),
      recurrence: '', admission: e.price || '',
      venueType: e.venue_type || '', flCategory: e.category || '',
      outdoorHint: e.venue_type === 'Park & Outdoors' ? 'a Park & Outdoors venue' : types.includes('outdoor_activity') ? 'an outdoor activity' : '',
    });
  }
  report.inWindow = records.length;
  if (report.status === 'ok' && report.remaining !== null) report.note += `${report.calls} call(s) used; ${report.remaining} left this month; next refresh in ${Math.max(1, Math.ceil(state.callsPerRefresh * 31 / FINDLOCAL.monthlyTarget))} day(s).`;
  return {report, records};
}

async function main() {
  await mkdir(DATA_DIR, {recursive: true});
  let cache = {};
  try { cache = JSON.parse(await readFile(CACHE_FILE, 'utf8')); } catch { /* first run */ }
  let previous = {events: []};
  try { previous = JSON.parse(await readFile(OUT_FILE, 'utf8')); } catch { /* first run */ }
  const today = todayISO(), windowEnd = addDays(today, WINDOW_DAYS - 1);
  const results = await Promise.all([
    ...SIMPLEVIEW.map(src => collectSimpleview(src, cache, today, windowEnd).catch(e => ({report: {source: src.name, status: 'failed', note: e.message}, records: []}))),
    collectMontgomeryParks(cache, today, windowEnd).catch(e => ({report: {source: MONTGOMERY_PARKS.name, status: 'failed', note: e.message}, records: []})),
    collectVisitMontgomery(today, windowEnd).catch(e => ({report: {source: VISIT_MONTGOMERY.name, status: 'failed', note: e.message}, records: []})),
    // Parktakes refuses GitHub's servers (HTTP 403, Oct 26, 2026); not bypassed, so not called.
    // collectParktakes(today, windowEnd),
    collectPatch(today, windowEnd).catch(e => ({report: {source: 'Patch', status: 'failed', note: e.message}, records: []})),
    collectAthletics(today, windowEnd).catch(e => ({report: {source: 'University athletics', status: 'failed', note: e.message}, records: []})),
    collectUMD(cache, today, windowEnd).catch(e => ({report: {source: UMD.name, status: 'failed', note: e.message}, records: []})),
    collectLocalist(today, windowEnd).catch(e => ({report: {source: 'University calendars', status: 'failed', note: e.message}, records: []})),
    collectFindLocal(cache, today, windowEnd).catch(e => ({report: {source: 'FindLocal', status: 'failed', note: e.message}, records: []})),
    collectDestinationDC(cache, today, windowEnd).catch(e => ({report: {source: DESTINATION_DC.name, status: 'failed', note: e.message}, records: []})),
  ]);
  // A source that could not be read this run keeps its previous records (still
  // in the window), so one bad run does not empty the widget's extra coverage.
  for (const r of results) {
    if (r.records.length || !['failed', 'blocked', 'reused', 'skipped'].includes(r.report.status)) continue;
    const kept = (previous.events || []).filter(e => e.source === (r.report.recordSource || r.report.source))
      .map(e => ({...e, dates: (e.dates || []).filter(d => d >= today)})).filter(e => e.dates.length);
    if (kept.length) { r.records = kept; r.report.keptPrevious = kept.length; r.report.inWindow = kept.length; }
  }
  // Editorial exclusions (collector/exclude.json): those events are not kept.
  let excludeTitles = [];
  try { excludeTitles = JSON.parse(await readFile(new URL('../exclude.json', DATA_DIR), 'utf8')).titles || []; } catch { /* none */ }
  const excludeKey = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const excluded = new Set(excludeTitles.map(excludeKey));
  const kept = results.flatMap(r => r.records).filter(e => !excluded.has(excludeKey(e.title)));
  // End times the listings leave out, from the events' own pages.
  const endReport = await fillEndTimes(kept, cache).catch(e => ({source: 'End times from event pages', status: 'failed', note: e.message}));
  results.push({report: endReport, records: []});
  const events = kept.sort((a, b) => a.dates[0].localeCompare(b.dates[0]) || a.title.localeCompare(b.title));
  const out = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    window: {start: today, end: windowEnd},
    sources: results.map(r => r.report),
    count: events.length,
    // Titles the widget also drops if it ever loads a source live.
    exclude: excludeTitles,
    events,
    // collector/screen.mjs replaces this after it runs; carried over meanwhile.
    ...(previous.screened ? {screened: previous.screened} : {}),
  };
  await writeFile(OUT_FILE, JSON.stringify(out, null, 1) + '\n');
  await writeFile(CACHE_FILE, JSON.stringify(cache) + '\n');
  for (const r of out.sources) console.log(`${r.source}: ${r.status}` + (r.inWindow != null ? ` · ${r.inWindow} in window` : '') + (r.opened != null ? ` · opened ${r.opened}, cached ${r.cached}, sitemap ${r.sitemapEvents}` : '') + (r.note ? ` · ${r.note}` : ''));
  console.log(`${events.length} events written in ${Math.round((Date.now() - started) / 1000)} s`);
}


/* ---------- quick probe: node collect.mjs --probe ---------- */

async function probe() {
  const today = todayISO();
  const line = (name, msg) => console.log(`${name}: ${msg}`);
  await Promise.all([...SIMPLEVIEW.map(async src => {
    try {
      const site = new Site(src.host); await site.init();
      const urls = [...(await simpleviewEventURLs(site)).keys()];
      if (!urls.length) return line(src.name, 'sitemap read, but no event pages listed');
      const html = await site.get(urls[Math.floor(urls.length / 2)]);
      const rec = parseSimpleviewPage(html, urls[0], src);
      line(src.name, `OK: sitemap lists ${urls.length} event pages; sample page parsed: ${rec.skip ? 'expired listing' : JSON.stringify({title: rec.title, dates: rec.dates.slice(0, 3), time: rec.time, venue: rec.venue})}; crawl delay ${site.delay / 1000}s`);
    } catch (e) { line(src.name, 'FAILED: ' + e.message); }
  }), (async () => {
    try {
      const site = new Site(MONTGOMERY_PARKS.host); await site.init();
      const index = await site.get(`https://${MONTGOMERY_PARKS.host}/sitemap_index.xml`);
      const sm = sitemapEntries(index).find(e => /\/events-sitemap\d*\.xml$/.test(e.loc));
      const pages = sitemapEntries(await site.get(sm.loc)).filter(e => /\/events\/[^/]+\/?$/.test(new URL(e.loc).pathname));
      const rec = parseMontgomeryParksPage(await site.get(pages[pages.length - 1].loc), pages[0].loc, MONTGOMERY_PARKS);
      line(MONTGOMERY_PARKS.name, `OK: first events sitemap lists ${pages.length} pages; sample: ${JSON.stringify({title: rec.title, dates: rec.dates, time: rec.time, venue: rec.venue, city: rec.city, skip: rec.skip})}`);
    } catch (e) { line(MONTGOMERY_PARKS.name, 'FAILED: ' + e.message); }
  })()]);
}

if (import.meta.url === `file://${process.argv[1]}`) (process.argv.includes('--probe') ? probe() : main()).catch(e => { console.error(e); process.exit(1); });
