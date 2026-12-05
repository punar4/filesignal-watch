{
'use strict';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LABEL = { up: 'Up', slow: 'Slow', down: 'Down', maintenance: 'Maintenance', unknown: 'Checking' };
const ago = (t) => { if (!t) return ''; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`; };
const tm = (t) => new Date(t).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
const dur = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const COL = { up: 'var(--up)', slow: 'var(--slow)', down: 'var(--down)', maintenance: 'var(--down)' };
const ICON = {
  up: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-11"/></svg>',
  slow: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  down: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><path d="M12 7v6"/><path d="M12 17h.01"/></svg>',
  unknown: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-3-6.7"/></svg>',
};
let lastOk = 0;
function setBanner(state) { $('statusBanner').dataset.state = state; $('statusIcon').innerHTML = ICON[state] || ICON.unknown; }

async function refresh() {
  try {
    const s = await (await fetch('/api/status')).json();
    const down = s.portals.filter((p) => p.state === 'down');
    const slow = s.portals.filter((p) => p.last && p.last.result === 'slow');
    const allUnknown = s.portals.every((p) => p.state === 'unknown');
    setBanner(down.length ? 'down' : allUnknown ? 'unknown' : slow.length ? 'slow' : 'up');
    lastOk = Date.now();
    $('pollStatus').parentElement.classList.remove('off');
    $('pollStatus').textContent = `Live · checks every ~${Math.max(1, Math.round(s.intervalSec / 60))} min`;
    $('headline').textContent = down.length ? `${down.map((p) => p.name).join(', ')} ${down.length > 1 ? 'are' : 'is'} down. You'll get an alert when ${down.length > 1 ? 'they come' : 'it comes'} back.` : s.portals.every((p) => p.state === 'unknown') ? (s.portals.some((p) => p.last) ? 'First checks done. Confirming with a second check before any alert…' : 'Checking portals…') : slow.length ? `All portals are reachable, but ${slow.map((p) => p.name).join(', ')} ${slow.length > 1 ? 'are' : 'is'} slow.` : 'All portals are reachable right now.';
    $('cards').innerHTML = s.portals.map((p) => {
      const cur = p.last ? p.last.result : 'unknown';
      return `<div class="card${p.state === 'down' ? ' is-down' : ''}"><div class="st"><span class="name">${esc(p.name)}</span><span class="dot ${cur}">${LABEL[cur]}</span></div>
      <div class="big">${!p.last ? '—' : p.last.result === 'up' || p.last.result === 'slow' ? (p.last.ms / 1000).toFixed(1) + 's<small>response</small>' : '—<small>no response</small>'}</div><div class="k">${p.last ? esc(p.last.reason) + ' · checked ' + ago(p.last.t) : 'first check pending'}</div>
      <div class="strip" title="last checks, oldest left">${p.history.map(([, r, ms]) => `<i style="background:${COL[r]};height:${r === 'up' || r === 'slow' ? Math.max(30, Math.min(100, ms / 150)) : 100}%"></i>`).join('')}</div>
      <div class="k">${p.uptime24h == null ? '' : `<span class="uptime">${p.uptime24h}%</span> of checks reachable in the last 24&nbsp;h`}${p.state === 'down' && p.downSince ? ' · down since ' + tm(p.downSince) : ''}</div>
      ${p.lastOutage ? `<div class="k">Last outage: ${tm(p.lastOutage.from)} – ${tm(p.lastOutage.to)} (${dur(p.lastOutage.to - p.lastOutage.from)})</div>` : ''}
      ${p.pending.length ? `<div class="pend-h">Due on this portal</div><ul class="pend">${p.pending.slice(0, 6).map((x) => `<li><span>${esc(x.client)}: ${esc(x.ret)} ${esc(x.period)} <span class="k">${esc(x.status)}</span></span><span class="d ${x.daysLeft <= 0 ? 'down' : x.daysLeft <= 3 ? 'slow' : ''}">${x.daysLeft < 0 ? 'overdue' : x.daysLeft === 0 ? 'today' : x.daysLeft + 'd'}</span></li>`).join('')}</ul>` : ''}</div>`;
    }).join('');
    const dt = (t) => new Date(t).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
    $('maint').innerHTML = (s.maintenance || []).map((w) => `<div class="maint${w.active ? ' on' : ''}"><b>${w.active ? 'Announced maintenance now' : 'Announced maintenance'}: ${esc(w.portal)}</b><span>${esc(dt(w.from))} – ${esc(dt(w.to))} IST${w.note ? ' · ' + esc(w.note) : ''}. Outages in this window don't send alerts unless a filing is due within a day.</span></div>`).join('');
    if (s.events.length) $('events').innerHTML = s.events.map((e) => `<pre class="${/back up|is up|recovered/i.test(e.text) ? 'ev-up' : /down|not reachable|maintenance/i.test(e.text) ? 'ev-down' : ''}${e.sent === false ? ' held' : ''}">${esc(new Date(e.t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))}${e.sent === false ? ' · not sent (' + esc(e.note) + ')' : ''}\n${esc(e.text)}</pre>`).join('');
    $('foot').textContent = `Each portal is checked about every ${Math.round(s.intervalSec / 60)} min with one ordinary page request. No logins, no credentials.${s.quiet ? ` Quiet hours ${s.quiet.label}: routine night-time outages don't send alerts unless a filing is due within ${s.quiet.overrideDays} day${s.quiet.overrideDays === 1 ? '' : 's'}${s.quiet.active ? ' (quiet hours now)' : ''}.` : ''}${s.pendingIsSample ? ' Pending filings shown are a fictional sample with dates that follow the current calendar; add config/pending.csv for your clients.' : ''}${s.masked ? ' Client names are hidden because this dashboard has no password; set DASH_PASSWORD to show them.' : ''}`;
  } catch (e) {
    $('pollStatus').parentElement.classList.add('off');
    $('pollStatus').textContent = lastOk ? `Offline · last update ${ago(lastOk)}` : 'Offline';
    if (!lastOk) { setBanner('unknown'); $('headline').textContent = 'Lost connection to the watcher. Retrying…'; }
  }
}
refresh(); setInterval(refresh, 15000);
}
