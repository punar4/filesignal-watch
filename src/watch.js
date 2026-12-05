// Portal watcher core: check a portal, classify the result, and decide when its state
// has really changed (hysteresis), so the team gets one alert per real change, not flaps.
// It only loads public pages. It never logs in, never stores credentials, never solves captchas.
'use strict';

const DEFAULTS = {
  timeoutMs: 20000,   // a portal that takes longer than this is treated as down
  slowMs: 8000,       // up but slow (typical on deadline days)
  confirmUp: 2,       // consecutive good checks before we announce "back up"
  confirmDown: 2,     // consecutive bad checks before we announce "down"
  maxBodyBytes: 200000,
};
const MAINTENANCE = /under maintenance|scheduled maintenance|temporarily unavailable|downtime|service unavailable|site is down/i;
// Pages that load (HTTP 200) but show an error instead of the working app. "Unable to load template"
// is what the GST portal shows when its back end fails during filing.
const ERROR_PAGE = /unable to load template|502 bad gateway|504 gateway time-?out|503 service temporarily unavailable/i;

// One check. Returns {result: 'up'|'slow'|'down'|'maintenance', http, ms, reason}.
// A portal can have extra steps (portals.json "steps"), each a public URL that a filing depends on,
// such as the login page's captcha service. The portal counts as usable only if every step works,
// so "the home page loads but login is broken" shows as down, with the failing step named.
async function checkOnce(portal, opts = {}, fetchImpl = fetch) {
  const main = await checkUrl(portal, opts, fetchImpl);
  if (!usable(main.result) || !Array.isArray(portal.steps) || !portal.steps.length) return main;
  let worst = main, total = main.ms;
  for (const step of portal.steps.slice(0, 5)) {
    const r = await checkUrl({ url: step.url, expect: step.expect, accept: step.accept }, opts, fetchImpl);
    total += r.ms;
    if (!usable(r.result)) return { ...r, ms: total, step: step.name, reason: `${step.name || 'A step'} failed: ${r.reason}` };
    if (r.result === 'slow') worst = { ...r, reason: `${step.name || 'A step'} is slow (${(r.ms / 1000).toFixed(1)}s)` };
  }
  return { ...worst, ms: total, reason: worst === main ? (main.result === 'up' ? `All ${portal.steps.length + 1} steps responding` : main.reason) : worst.reason };
}

async function checkUrl(portal, opts = {}, fetchImpl = fetch) {
  const o = { ...DEFAULTS, ...opts };
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs);
  try {
    const res = await fetchImpl(portal.url, {
      method: 'GET', redirect: 'follow', signal: ctrl.signal,
      headers: { 'user-agent': 'FileSignalWatch/1.0 (uptime check; one request every few minutes)', accept: portal.accept || 'text/html' },
    });
    // read at most maxBodyBytes, only to spot maintenance pages
    let body = '';
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader(); const dec = new TextDecoder(); let n = 0;
      while (n < o.maxBodyBytes) { const { done, value } = await reader.read(); if (done) break; n += value.length; body += dec.decode(value, { stream: true }); }
      try { await reader.cancel(); } catch (e) { /* already closed */ }
    } else if (res.text) body = (await res.text()).slice(0, o.maxBodyBytes);
    const ms = Date.now() - t0;
    if (res.status >= 500) return { result: 'down', http: res.status, ms, reason: `Server error ${res.status}` };
    if (res.status === 429) return { result: 'down', http: 429, ms, reason: 'Too many requests (portal overloaded)' };
    if (res.status >= 400) return { result: 'down', http: res.status, ms, reason: `HTTP ${res.status}` };
    if (MAINTENANCE.test(body)) return { result: 'maintenance', http: res.status, ms, reason: 'Maintenance page shown' };
    if (ERROR_PAGE.test(body)) return { result: 'down', http: res.status, ms, reason: 'Error page shown instead of the portal' };
    if (portal.expect && !new RegExp(portal.expect, 'i').test(body)) return { result: 'down', http: res.status, ms, reason: 'Page loaded, but without the expected content' };
    if (ms > o.slowMs) return { result: 'slow', http: res.status, ms, reason: `Responding slowly (${(ms / 1000).toFixed(1)}s)` };
    return { result: 'up', http: res.status, ms, reason: 'Responding normally' };
  } catch (e) {
    const ms = Date.now() - t0;
    const reason = e.name === 'AbortError' ? `No response in ${o.timeoutMs / 1000}s` : 'Could not connect';
    return { result: 'down', http: 0, ms, reason };
  } finally { clearTimeout(timer); }
}

// Usable = a filing can be attempted now. Slow still counts as usable (worth trying).
const usable = (r) => r === 'up' || r === 'slow';

// Tracks one portal. feed() returns an event when the confirmed state changes.
class PortalState {
  constructor(portal, opts = {}) {
    this.portal = portal; this.o = { ...DEFAULTS, ...opts };
    this.state = 'unknown'; this.since = null; this.streak = 0; this.lastKind = null;
    this.last = null; this.history = []; // ring buffer of {t, result, ms}
    this.badSince = null;     // time of the first bad check in the current bad streak
    this.downSince = null;    // when the current outage started (first bad check)
    this.lastOutage = null;   // {from, to} of the most recent finished outage
    this.downAlertSent = false; // false while a "down" alert is held back by quiet hours
  }
  feed(check, now = Date.now()) {
    this.last = { ...check, t: now };
    this.history.push({ t: now, result: check.result, ms: check.ms });
    const dayAgo = now - 24 * 3600 * 1000;
    while (this.history.length && this.history[0].t < dayAgo) this.history.shift();
    if (this.history.length > 2000) this.history.shift();

    const kind = usable(check.result) ? 'usable' : 'unusable';
    if (kind === 'unusable' && this.lastKind !== 'unusable') this.badSince = now;
    this.streak = kind === this.lastKind ? this.streak + 1 : 1;
    this.lastKind = kind;
    const need = kind === 'usable' ? this.o.confirmUp : this.o.confirmDown;
    const target = kind === 'usable' ? 'up' : 'down';
    if (this.state === target || this.streak < need) return null;
    const prev = this.state;
    const downFor = prev === 'down' && this.downSince ? now - this.downSince : null;
    this.state = target; this.since = now;
    if (target === 'down') { this.downSince = this.badSince || now; this.downAlertSent = false; }
    else if (prev === 'down') { this.lastOutage = { from: this.downSince, to: now }; }
    if (prev === 'unknown' && target === 'up') return null; // startup: nothing to announce
    return { type: target === 'up' ? 'recovered' : 'went_down', portal: this.portal, prev, check, downForMs: downFor, downSince: this.downSince };
  }
  uptime() {
    if (!this.history.length) return null;
    return Math.round((this.history.filter((h) => usable(h.result)).length / this.history.length) * 1000) / 10;
  }
}

// ---- Quiet hours ----
// The GST portal goes down for maintenance most nights. Alerts for outages that start and end
// inside quiet hours are held back, unless a filing for that portal is due very soon.
// If an outage started in quiet hours and is still going after they end, one late "down" alert is sent.
const IST_OFFSET_MIN = 330;
function parseQuiet(spec) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(spec || '');
  if (!m) return null;
  const a = +m[1] * 60 + +m[2], b = +m[3] * 60 + +m[4];
  if (a > 1439 || b > 1439 || a === b) return null;
  return { start: a, end: b, label: `${m[1].padStart(2, '0')}:${m[2]}–${m[3].padStart(2, '0')}:${m[4]} IST` };
}
const istMinutes = (t) => (((Math.floor(t / 60000) + IST_OFFSET_MIN) % 1440) + 1440) % 1440;
function inQuiet(t, q) {
  if (!q) return false;
  const m = istMinutes(t);
  return q.start < q.end ? m >= q.start && m < q.end : m >= q.start || m < q.end; // window may wrap midnight
}
// Milliseconds since the most recent end of the quiet window (Infinity if none in the last day)
function sinceQuietEnded(t, q) {
  if (!q || inQuiet(t, q)) return 0;
  const m = istMinutes(t);
  const d = (m - q.end + 1440) % 1440;
  return d * 60000;
}
function deadlineClose(portal, pending, today, days) {
  return pendingFor(portal, pending, today).some((x) => x.daysLeft <= days);
}
// Decide whether an event should be sent now. Returns {send, note}.
// ---- Announced maintenance (config/maintenance.json) ----
// GSTN and the income tax department announce planned downtime. Listing it here shows a banner
// and keeps those outages from sending alerts (unless a filing is due very soon).
function parseMaintenance(text) {
  const arr = JSON.parse(text);
  if (!Array.isArray(arr)) throw new Error('maintenance.json must be a list');
  return arr.slice(0, 50).map((w) => ({
    portal: String(w.portal || '*').slice(0, 40), from: Date.parse(w.from), to: Date.parse(w.to),
    note: String(w.note || '').replace(/[\x00-\x1f<>]/g, '').slice(0, 140),
  })).filter((w) => w.from && w.to && w.to > w.from);
}
const windowFor = (portalId, windows, now) => (windows || []).find((w) => (w.portal === '*' || w.portal === portalId) && now >= w.from && now < w.to) || null;

function quietDecision(ev, st, { pending, today, now, quiet, overrideDays = 1, graceMin = 60, announced = null }) {
  if (!quiet && !announced) return { send: true };
  if (deadlineClose(ev.portal, pending, today, overrideDays)) return { send: true, note: announced ? 'sent during announced maintenance: a filing is due soon' : 'sent during quiet hours: a filing is due soon' };
  if (announced) {
    if (ev.type === 'went_down') return { send: false, note: `held back: announced maintenance${announced.note ? ' (' + announced.note + ')' : ''}` };
    if (!st.downAlertSent) return { send: false, note: 'held back: outage was the announced maintenance' };
    return { send: true };
  }
  if (deadlineClose(ev.portal, pending, today, overrideDays)) return { send: true, note: 'sent during quiet hours: a filing is due soon' };
  if (ev.type === 'went_down') {
    return inQuiet(now, quiet) ? { send: false, note: `held back: quiet hours (${quiet.label})` } : { send: true };
  }
  // recovered: if its "down" alert was held back and the outage stayed in (or just after) quiet hours, stay silent
  if (!st.downAlertSent && (inQuiet(now, quiet) || sinceQuietEnded(now, quiet) <= graceMin * 60000)) {
    return { send: false, note: 'held back: routine night-time outage' };
  }
  return { send: true };
}
// Late "down" alert: outage began in quiet hours and is still on after them (plus grace)
function lateDownDue(st, { now, quiet, graceMin = 60, announced = null }) {
  return !announced && !!quiet && st.state === 'down' && !st.downAlertSent && !inQuiet(now, quiet) && sinceQuietEnded(now, quiet) > graceMin * 60000;
}

// ---- Sample filings that never go stale ----
// Due dates follow the real monthly calendar from today's date, so the demo is always current.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const iso = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
function nextMonthly(today, day) {
  const [y, m, d] = today.split('-').map(Number);
  const mi = d <= day ? m - 1 : m;          // this month if not passed yet, else next month
  const due = new Date(Date.UTC(y, mi, day));
  const per = new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth() - 1, 1));
  return { due: iso(due.getUTCFullYear(), due.getUTCMonth(), day), period: `${MONTHS[per.getUTCMonth()]} ${per.getUTCFullYear()}` };
}
function nextQuarterly(today) {
  const [y] = today.split('-').map(Number);
  const cands = [[y, 0, 31, 'Q3', y - 1], [y, 4, 31, 'Q4', y - 1], [y, 6, 31, 'Q1', y], [y, 9, 31, 'Q2', y], [y + 1, 0, 31, 'Q3', y], [y + 1, 4, 31, 'Q4', y]]
    .map(([yy, mm, dd, q, fy]) => ({ due: iso(yy, mm, dd), period: `${q} ${fy}-${String(fy + 1).slice(2)}` }));
  return cands.find((c) => c.due >= today) || cands[cands.length - 1];
}
function sampleFilings(today) {
  const g3 = nextMonthly(today, 20), g1 = nextMonthly(today, 11), tds = nextMonthly(today, 7), q = nextQuarterly(today);
  return [
    { client: 'Sunrise Foods Pvt Ltd', ret: 'GSTR-3B', period: g3.period, due: g3.due, status: 'ready' },
    { client: 'Kaveri Textiles LLP', ret: 'GSTR-3B', period: g3.period, due: g3.due, status: 'ready' },
    { client: 'Nimbus Labs Pvt Ltd', ret: 'GSTR-3B', period: g3.period, due: g3.due, status: 'needs review' },
    { client: 'Nimbus Labs Pvt Ltd', ret: 'GSTR-1', period: g1.period, due: g1.due, status: 'not started' },
    { client: 'Sunrise Foods Pvt Ltd', ret: 'TDS', period: tds.period, due: tds.due, status: 'ready' },
    { client: 'Kaveri Textiles LLP', ret: 'Form 140', period: q.period, due: q.due, status: 'not started' },
  ];
}

// Pending filings (no credentials, just names and dates)
function parsePending(csv) {
  const lines = String(csv).replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const head = lines[0].split(',').map((h) => h.trim().toLowerCase());
  return lines.slice(1).map((l) => {
    const c = l.split(',').map((x) => x.trim());
    const r = Object.fromEntries(head.map((h, i) => [h, (c[i] || '').slice(0, 120)]));
    return { client: r.client, ret: r.return, period: r.period, due: r.due_date, status: (r.status || '').toLowerCase() };
  }).filter((r) => r.client && r.ret);
}
function pendingFor(portal, pending, today) {
  const rets = (portal.returns || []).map((x) => x.toLowerCase());
  return pending
    .filter((p) => p.status !== 'filed' && rets.some((r) => p.ret.toLowerCase().startsWith(r.toLowerCase())))
    .map((p) => ({ ...p, daysLeft: Math.round((Date.parse(p.due + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 864e5) }))
    .sort((a, b) => a.daysLeft - b.daysLeft);
}

function fmtTimeIST(t) {
  return new Date(t).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
}
function fmtDuration(ms) {
  if (ms == null) return '';
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

// Alert text: short enough for a phone notification, specific enough to act on.
function message(ev, pending, today) {
  const p = ev.portal;
  if (ev.type === 'went_down') return `🔴 ${p.name} is down: ${ev.check.reason}. I'll message the moment it's back.`;
  if (ev.type === 'still_down') return `🔴 ${p.name} has been down since ${fmtTimeIST(ev.downSince)} (started during quiet hours) and is still down: ${ev.check.reason}. I'll message the moment it's back.`;
  const list = pendingFor(p, pending, today).filter((x) => x.daysLeft <= 7);
  const ready = list.filter((x) => x.status === 'ready');
  const lines = list.slice(0, 10).map((x) => `• ${x.client}: ${x.ret} ${x.period} (${x.daysLeft < 0 ? 'overdue' : x.daysLeft === 0 ? 'due today' : `due in ${x.daysLeft}d`}${x.status ? ', ' + x.status : ''})`);
  return [
    `🟢 ${p.name} is back up${ev.downForMs ? ` after ${fmtDuration(ev.downForMs)}` : ''} (${(ev.check.ms / 1000).toFixed(1)}s response${ev.check.result === 'slow' ? ', still slow' : ''}). File now.`,
    list.length ? `${ready.length} ready to file, ${list.length} due within 7 days:` : 'No filings due within 7 days.',
    ...lines,
    list.length > 10 ? `…and ${list.length - 10} more` : '',
  ].filter(Boolean).join('\n');
}

module.exports = { DEFAULTS, checkOnce, checkUrl, parseMaintenance, windowFor, PortalState, parsePending, pendingFor, message, usable, fmtDuration, parseQuiet, inQuiet, quietDecision, lateDownDue, sampleFilings };
