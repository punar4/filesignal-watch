'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const W = require('../src/watch.js');
const { notify, withRetry } = require('../src/notify.js');

// fake portal: mode decides how it answers
let mode = 'up';
const fake = http.createServer((req, res) => {
  if (mode === 'up') { res.writeHead(200); res.end('<html>Login</html>'); }
  else if (mode === 'slow') setTimeout(() => { res.writeHead(200); res.end('ok'); }, 1500);
  else if (mode === 'maint') { res.writeHead(200); res.end('<h1>Portal is under maintenance</h1>'); }
  else if (mode === '503') { res.writeHead(503); res.end(); }
  else if (mode === 'hang') { /* never answer */ }
});
let url;
test.before(async () => { await new Promise((r) => fake.listen(0, r)); url = `http://127.0.0.1:${fake.address().port}/`; });
test.after(() => { fake.closeAllConnections(); fake.close(); });
const P = () => ({ id: 'gst', name: 'GST portal', url, returns: ['GSTR-3B', 'GSTR-1'] });

test('classifies up, slow, maintenance, server error and timeout', async () => {
  const o = { slowMs: 1000, timeoutMs: 2500 };
  mode = 'up'; assert.equal((await W.checkOnce(P(), o)).result, 'up');
  mode = 'slow'; assert.equal((await W.checkOnce(P(), o)).result, 'slow');
  mode = 'maint'; assert.equal((await W.checkOnce(P(), o)).result, 'maintenance');
  mode = '503'; const r = await W.checkOnce(P(), o); assert.equal(r.result, 'down'); assert.equal(r.http, 503);
  mode = 'hang'; const h = await W.checkOnce(P(), o); assert.equal(h.result, 'down'); assert.match(h.reason, /No response/);
  mode = 'up';
});

test('one alert per real change: no flapping, no alert at startup', () => {
  const s = new W.PortalState(P());
  const c = (result) => ({ result, ms: 900, reason: result });
  let t = 0; const feed = (r) => s.feed(c(r), (t += 60000));
  assert.equal(feed('up'), null); assert.equal(feed('up'), null);          // startup: silent
  assert.equal(s.state, 'up');
  assert.equal(feed('down'), null);                                        // one blip: ignored
  assert.equal(feed('up'), null);
  assert.equal(feed('down'), null);
  const d = feed('maintenance'); assert.equal(d.type, 'went_down');        // two bad in a row
  assert.equal(feed('down'), null);                                        // already down: silent
  assert.equal(feed('slow'), null);
  const u = feed('up'); assert.equal(u.type, 'recovered'); assert.ok(u.downForMs > 0);
});

test('recovery alert lists due filings for that portal, soonest first', () => {
  const pending = W.parsePending('client,return,period,due_date,status\nA Ltd,GSTR-3B,Oct 2026,2026-11-20,ready\nB Ltd,GSTR-1,Nov 2026,2026-12-11,not started\nC Ltd,TDS,Nov,2026-12-07,ready\nD Ltd,GSTR-3B,Oct 2026,2026-11-20,filed\n');
  const msg = W.message({ type: 'recovered', portal: P(), check: { ms: 2100, result: 'up' }, downForMs: 95 * 60000 }, pending, '2026-11-20');
  assert.match(msg, /back up after 1 h 35 min/);
  assert.match(msg, /A Ltd: GSTR-3B Oct 2026 \(due today, ready\)/);
  assert.ok(!msg.includes('C Ltd'));   // TDS is not filed on the GST portal
  assert.ok(!msg.includes('D Ltd'));   // already filed
  assert.ok(!msg.includes('B Ltd'));   // more than 7 days away
});

test('alerts retry on failure, and secrets never appear in logs', async () => {
  let calls = 0; const logs = [];
  const fakeFetch = async (u) => { calls++; if (calls < 2) throw new Error('net'); return { ok: true }; };
  const env = { TELEGRAM_BOT_TOKEN: 'SECRET123', TELEGRAM_CHAT_ID: '42' };
  const log = { log: (m) => logs.push(m), error: (m) => logs.push(m) };
  const res = await notify('hello', { env, fetchImpl: fakeFetch, log });
  assert.deepEqual(res, [{ channel: 'telegram', ok: true }]);
  assert.equal(calls, 2);
  const failing = async () => { throw new Error('https://api.telegram.org/botSECRET123 failed'); };
  const r2 = await notify('x', { env, fetchImpl: failing, log });
  assert.equal(r2[0].ok, false);
  assert.ok(!logs.join(' ').includes('SECRET123'));
  let n = 0; await assert.rejects(withRetry(async () => { n++; throw new Error('no'); }, 3, 1)); assert.equal(n, 3);
});

test('dashboard: security headers, optional password, read-only', async () => {
  process.env.DASH_PASSWORD = 'pw-123';
  delete require.cache[require.resolve('../src/server.js')];
  const { createServer } = require('../src/server.js');
  const srv = createServer(); await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const h = await fetch(base + '/health'); assert.equal(h.status, 200);
    assert.equal((await fetch(base + '/api/status')).status, 401);
    const auth = { authorization: 'Basic ' + Buffer.from('x:pw-123').toString('base64') };
    const s = await fetch(base + '/api/status', { headers: auth });
    assert.equal(s.status, 200);
    assert.match(s.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal((await fetch(base + '/api/status', { method: 'POST', headers: auth })).status, 405);
    assert.equal((await fetch(base + '/../config/portals.json', { headers: auth })).status, 404);
    const body = await s.json(); assert.equal(body.portals.length, 4);
  } finally { srv.close(); delete process.env.DASH_PASSWORD; }
});

test('email and WhatsApp channels send the right requests, without leaking keys', async () => {
  const { channels } = require('../src/notify.js');
  const sent = [];
  const f = async (url, o) => { sent.push({ url, auth: o.headers.authorization, body: JSON.parse(o.body) }); return { ok: true }; };
  const env = { RESEND_API_KEY: 'rk', ALERT_EMAIL_TO: 'a@x.in, b@x.in', ALERT_EMAIL_FROM: 'alerts@x.in', WHATSAPP_TOKEN: 'wt', WHATSAPP_PHONE_ID: '123', WHATSAPP_TO: '919800000000', WHATSAPP_TEMPLATE: 'portal_alert' };
  const chs = channels(env);
  assert.deepEqual(chs.map((c) => c.name), ['email', 'whatsapp']);
  for (const c of chs) await c.send('🟢 GST portal is back up\nline 2', f);
  assert.equal(sent[0].url, 'https://api.resend.com/emails');
  assert.deepEqual(sent[0].body.to, ['a@x.in', 'b@x.in']);
  assert.equal(sent[0].body.subject, '🟢 GST portal is back up');
  assert.match(sent[1].url, /graph\.facebook\.com\/v[\d.]+\/123\/messages/);
  assert.equal(sent[1].body.template.name, 'portal_alert');
  assert.equal(sent[1].body.template.components[0].parameters[0].text, '🟢 GST portal is back up | line 2');
});

test('sample filings follow the calendar and never show as overdue', () => {
  for (let d = Date.UTC(2026, 0, 1); d < Date.UTC(2028, 0, 1); d += 86400000) {
    const today = new Date(d).toISOString().slice(0, 10);
    const rows = W.sampleFilings(today);
    assert.equal(rows.length, 6);
    for (const r of rows) {
      const days = (Date.parse(r.due) - Date.parse(today)) / 86400000;
      assert.ok(days >= 0 && days <= 125, `${today} ${r.ret} due ${r.due}`);
    }
    assert.equal(rows[0].due.slice(8), '20'); // GSTR-3B on the 20th
  }
  const r = W.sampleFilings('2026-12-05');
  assert.equal(r[0].due, '2026-12-20'); assert.equal(r[0].period, 'Nov 2026');
  assert.equal(r[4].due, '2026-12-07'); // TDS deposit
  assert.equal(W.sampleFilings('2026-12-21')[0].due, '2027-01-20');
  assert.equal(r[5].due, '2027-01-31'); assert.equal(r[5].period, 'Q3 2026-27');
});

test('quiet hours: night outages stay silent, deadlines and long outages still alert', () => {
  const q = W.parseQuiet('00:00-07:00');
  const ist = (h, m = 0, day = 7) => Date.UTC(2026, 11, day, h, m) - 330 * 60000; // IST wall time -> UTC ms
  assert.ok(W.inQuiet(ist(1), q)); assert.ok(!W.inQuiet(ist(9), q));
  const wrap = W.parseQuiet('23:00-06:00');
  assert.ok(W.inQuiet(ist(23, 30), wrap) && W.inQuiet(ist(2), wrap) && !W.inQuiet(ist(12), wrap));
  assert.equal(W.parseQuiet('nonsense'), null);

  const c = (result) => ({ result, ms: 500, reason: result });
  const far = [{ client: 'A', ret: 'GSTR-3B', period: 'Nov', due: '2026-12-20', status: 'ready' }];
  const opts = (now, pending = far) => ({ pending, today: '2026-12-07', now, quiet: q });

  // 1. routine night outage: down at 1:00, back at 6:00 -> nothing sent
  let s = new W.PortalState(P()); s.feed(c('up'), ist(0)); s.feed(c('up'), ist(0, 3));
  s.feed(c('down'), ist(1)); let ev = s.feed(c('down'), ist(1, 3));
  assert.equal(ev.type, 'went_down'); assert.equal(s.downSince, ist(1));
  assert.equal(W.quietDecision(ev, s, opts(ist(1, 3))).send, false);
  s.feed(c('up'), ist(6)); ev = s.feed(c('up'), ist(6, 3));
  assert.equal(ev.type, 'recovered');
  assert.equal(W.quietDecision(ev, s, opts(ist(6, 3))).send, false);
  assert.deepEqual(s.lastOutage, { from: ist(1), to: ist(6, 3) });

  // 2. outage that runs past quiet hours -> one late alert at 8:01+, then recovery is sent
  s = new W.PortalState(P()); s.feed(c('up'), ist(0)); s.feed(c('up'), ist(0, 3));
  s.feed(c('down'), ist(2)); ev = s.feed(c('down'), ist(2, 3));
  assert.equal(W.quietDecision(ev, s, opts(ist(2, 3))).send, false);
  assert.equal(W.lateDownDue(s, { now: ist(7, 30), quiet: q }), false); // within grace
  assert.equal(W.lateDownDue(s, { now: ist(8, 5), quiet: q }), true);
  s.downAlertSent = true;
  assert.match(W.message({ type: 'still_down', portal: P(), check: c('down'), downSince: s.downSince }, [], '2026-12-07'), /down since 2:00 am/);
  s.feed(c('up'), ist(10)); ev = s.feed(c('up'), ist(10, 3));
  assert.equal(W.quietDecision(ev, s, opts(ist(10, 3))).send, true);

  // 3. a filing due today overrides quiet hours
  s = new W.PortalState(P()); s.feed(c('up'), ist(0)); s.feed(c('up'), ist(0, 3));
  s.feed(c('down'), ist(1)); ev = s.feed(c('down'), ist(1, 3));
  const dueToday = [{ client: 'A', ret: 'GSTR-3B', period: 'Nov', due: '2026-12-07', status: 'ready' }];
  assert.equal(W.quietDecision(ev, s, opts(ist(1, 3), dueToday)).send, true);

  // 4. daytime outages always alert
  s = new W.PortalState(P()); s.feed(c('up'), ist(12)); s.feed(c('up'), ist(12, 3));
  s.feed(c('down'), ist(14)); ev = s.feed(c('down'), ist(14, 3));
  assert.equal(W.quietDecision(ev, s, opts(ist(14, 3))).send, true);
  assert.equal(W.quietDecision(ev, s, { ...opts(ist(1)), quiet: null }).send, true); // quiet hours off
});

test('public dashboard hides real client names; password-protected one shows them', () => {
  const fs = require('fs'); const path = require('path');
  const f = path.join(__dirname, '..', 'config', 'pending.csv');
  const due = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  fs.writeFileSync(f, `client,return,period,due_date,status\nSecret Client Pvt Ltd,GSTR-3B,Nov 2026,${due},ready\n`);
  try {
    delete require.cache[require.resolve('../src/server.js')];
    const S = require('../src/server.js');
    const pub = JSON.stringify(S.status({ isPublic: true }));
    assert.ok(!pub.includes('Secret Client'), 'real name leaked on public dashboard');
    assert.ok(pub.includes('Client 1'));
    assert.ok(JSON.stringify(S.status({ isPublic: false })).includes('Secret Client Pvt Ltd'));
  } finally { fs.unlinkSync(f); }
});

test('fonts are served with a strict CSP and no path traversal', async () => {
  const S = require('../src/server.js');
  const srv = S.createServer().listen(0); await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r = await fetch(base + '/fonts/plus-jakarta-sans-latin-400-normal.woff2');
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'font/woff2');
    assert.match(r.headers.get('content-security-policy'), /font-src 'self'/);
    assert.equal((await fetch(base + '/fonts/..%2fsrc%2fserver.js')).status, 404);
    assert.equal((await fetch(base + '/fonts/../package.json')).status, 404);
  } finally { srv.close(); }
});

test('multi-step checks: home page up but a filing step broken counts as down, with the step named', async () => {
  const pages = { '/': [200, '<html>Login</html>'], '/captcha': [500, 'err'], '/tmpl': [200, '<div>Unable to load template</div>'], '/ok': [200, 'fine'] };
  const fakeFetch = async (url) => { const [status, body] = pages[new URL(url).pathname]; return { status, text: async () => body }; };
  const base = 'http://x';
  const broken = await W.checkOnce({ url: base + '/', steps: [{ name: 'Captcha service', url: base + '/captcha' }] }, {}, fakeFetch);
  assert.equal(broken.result, 'down');
  assert.match(broken.reason, /^Captcha service failed: Server error 500/);
  const errPage = await W.checkOnce({ url: base + '/tmpl' }, {}, fakeFetch);
  assert.equal(errPage.result, 'down');
  assert.match(errPage.reason, /Error page/);
  const missing = await W.checkOnce({ url: base + '/ok', expect: 'login' }, {}, fakeFetch);
  assert.equal(missing.result, 'down');
  const fine = await W.checkOnce({ url: base + '/', expect: 'login', steps: [{ name: 'Step', url: base + '/ok' }] }, {}, fakeFetch);
  assert.equal(fine.result, 'up');
  assert.match(fine.reason, /All 2 steps/);
});

test('announced maintenance: banner data parsed safely, outages inside the window stay silent', () => {
  const now = Date.parse('2026-12-06T18:00:00Z');
  const ws = W.parseMaintenance(JSON.stringify([
    { portal: 'gst', from: '2026-12-06T17:30:00Z', to: '2026-12-06T23:30:00Z', note: 'GSTN upgrade <script>' },
    { portal: 'itd', from: 'bad', to: 'bad' },
  ]));
  assert.equal(ws.length, 1);
  assert.ok(!ws[0].note.includes('<'));
  const portal = { id: 'gst', name: 'GST', returns: ['GSTR-3B'] };
  const win = W.windowFor('gst', ws, now);
  assert.ok(win);
  assert.equal(W.windowFor('itd', ws, now), null);
  const st = new W.PortalState(portal);
  const far = [{ client: 'A', ret: 'GSTR-3B', period: 'Nov 2026', due: '2026-12-20', status: 'ready' }];
  const d1 = W.quietDecision({ type: 'went_down', portal }, st, { pending: far, today: '2026-12-06', now, quiet: null, announced: win });
  assert.equal(d1.send, false);
  assert.match(d1.note, /announced maintenance \(GSTN upgrade/);
  const near = [{ client: 'A', ret: 'GSTR-3B', period: 'Nov 2026', due: '2026-12-06', status: 'ready' }];
  assert.equal(W.quietDecision({ type: 'went_down', portal }, st, { pending: near, today: '2026-12-06', now, quiet: null, announced: win }).send, true);
  st.state = 'down'; st.downAlertSent = false;
  assert.equal(W.lateDownDue(st, { now, quiet: W.parseQuiet('00:00-07:00'), announced: win }), false);
});
