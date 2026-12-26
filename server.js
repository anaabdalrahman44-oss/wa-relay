'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { useEncryptedAuthState } = require('./state');
const { kvEnabled, kvGet, kvSet, fileStore, kvStore, ghEnabled, githubStore } = require('./store');

const PORT = parseInt(process.env.PORT || '8080', 10);
function pickDataDir() {
  const fallback = path.join(os.tmpdir(), 'wa-data');
  const wanted = process.env.DATA_DIR || fallback;
  try {
    fs.mkdirSync(wanted, { recursive: true });
    fs.accessSync(wanted, fs.constants.W_OK);
    return wanted;
  } catch (e) {
    try { fs.mkdirSync(fallback, { recursive: true }); } catch { /* nothing left to try */ }
    console.warn('[app] DATA_DIR ' + wanted + ' is not writable (' + (e.code || e.message) + '), using ' + fallback);
    return fallback;
  }
}
const DATA_DIR = pickDataDir();
const TOKEN = process.env.TOKEN || '';
const SESSION_KEY = process.env.SESSION_KEY || '';
let ALLOWED = (process.env.ALLOWED || '')
  .split(',').map((s) => s.replace(/[^0-9]/g, '')).filter(Boolean);
let KEYWORDS = (process.env.KEYWORDS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
// Hard gate: when non-empty, a message that does not mention one of these is
// dropped entirely, not queued. Set through POST /config {"gate":[...]}.
let GATE = (process.env.GATE || 'لوسيفر,لوسفير,لوسفر,lucifer')
  .split(',').map((s) => s.trim()).filter(Boolean);
let dropped = 0;

function normAr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
    .replace(/[\u0649\u064A]/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/[\u0624\u0626]/g, '\u0621');
}

function gateMatch(text) {
  if (!GATE.length) return true;
  const t = normAr(text);
  const compact = t.replace(/\s+/g, '');
  return GATE.some((k) => {
    const kn = normAr(k);
    const kc = kn.replace(/\s+/g, '');
    return (kn && t.includes(kn)) || (kc && compact.includes(kc));
  });
}
const PAIR_PHONE = (process.env.PAIR_PHONE || '').replace(/[^0-9]/g, '');
const EVOLUTION_URL = (process.env.EVOLUTION_URL || '').replace(/\/+$/, '');
const EVOLUTION_KEY = process.env.EVOLUTION_KEY || '';
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || 'boda';
const EVOLUTION_OWNS = process.env.EVOLUTION_OWNS !== '0';
const DRY_RUN = process.env.DRY_RUN === '1';
let TYPING_MIN_MS = parseInt(process.env.TYPING_MIN_MS || '2000', 10);
let TYPING_MAX_MS = parseInt(process.env.TYPING_MAX_MS || '6000', 10);
let TYPING_MS_PER_CHAR = parseInt(process.env.TYPING_MS_PER_CHAR || '45', 10);
const LOG_LEVEL = process.env.LOG_LEVEL || 'warn';
const START = Date.now();

if (!DRY_RUN && !TOKEN) { console.error('FATAL: TOKEN is not set'); process.exit(1); }
if (!DRY_RUN && ALLOWED.length === 0) { console.error('FATAL: ALLOWED is not set'); process.exit(1); }
// ---------- inbox (append-only, survives restarts) ----------
const INBOX_FILE = path.join(DATA_DIR, 'inbox.jsonl');
const OUTBOX_FILE = path.join(DATA_DIR, 'outbox.jsonl');
const inbox = [];
let nextId = 1;
let outbox = [];
let outboxNextId = 1;
const seenIds = new Set();
const seenOrder = [];
let connState = { state: 'unknown', at: null, reason: null };
let alerts = [];

function loadOutbox() {
  try {
    if (!fs.existsSync(OUTBOX_FILE)) return;
    for (const line of fs.readFileSync(OUTBOX_FILE, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const o = JSON.parse(line); outbox.push(o); outboxNextId = Math.max(outboxNextId, (o.id || 0) + 1); } catch { /* skip */ }
    }
  } catch (e) { console.error('[outbox] load failed:', e.message); }
}

function saveOutbox() {
  try { fs.writeFileSync(OUTBOX_FILE, outbox.map((o) => JSON.stringify(o)).join('\n') + '\n'); }
  catch (e) { console.error('[outbox] save failed:', e.message); }
}

function outboxNew(to, text) {
  const row = { id: outboxNextId++, to, text: String(text), status: 'pending', created_at: new Date().toISOString() };
  outbox.push(row);
  if (outbox.length > 500) outbox = outbox.slice(-500);
  saveOutbox();
  return row;
}

function outboxMark(row, patch) { Object.assign(row, patch); saveOutbox(); return row; }

function seenBefore(id) {
  if (!id) return false;
  if (seenIds.has(id)) return true;
  seenIds.add(id);
  seenOrder.push(id);
  if (seenOrder.length > 2000) { const old = seenOrder.shift(); seenIds.delete(old); }
  return false;
}

function pushAlert(kind, detail) {
  const a = { kind, detail, at: new Date().toISOString() };
  alerts.push(a);
  if (alerts.length > 20) alerts.shift();
  console.error('[alert]', kind, JSON.stringify(detail));
  return a;
}

async function evolutionCall(pathPart, body) {
  if (!EVOLUTION_URL || !EVOLUTION_KEY) throw new Error('evolution not configured');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(EVOLUTION_URL + pathPart, {
      method: 'POST',
      headers: { apikey: EVOLUTION_KEY, 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: ctrl.signal,
    });
    const raw = await r.text();
    let j = null;
    try { j = JSON.parse(raw); } catch { /* not json */ }
    if (!r.ok) throw new Error('evolution ' + r.status + ' ' + raw.slice(0, 180));
    return j;
  } finally { clearTimeout(timer); }
}

async function evolutionSend(to, text) {
  const j = await evolutionCall('/message/sendText/' + EVOLUTION_INSTANCE, { number: String(to), text: String(text) });
  return j && j.key && j.key.id ? j.key.id : (j && j.id ? j.id : null);
}

async function evolutionPresence(to, delayMs) {
  if (!EVOLUTION_URL || !EVOLUTION_KEY) return;
  try {
    await evolutionCall('/chat/sendPresence/' + EVOLUTION_INSTANCE, { number: String(to), presence: 'composing', delay: Math.max(0, delayMs) });
  } catch (e) { console.error('[presence] failed:', e.message); }
}
let waiters = [];

let inboxTimer = null;
function flushInboxRemote() {
  if (!kvEnabled()) return;
  if (inboxTimer) return;
  inboxTimer = setTimeout(() => {
    inboxTimer = null;
    kvSet('inbox', Buffer.from(JSON.stringify(inbox.slice(-2000)), 'utf8'))
      .catch((e) => console.error('[inbox] kv save failed:', e.message));
  }, 500);
}

async function loadInbox() {
  if (kvEnabled()) {
    try {
      const buf = await kvGet('inbox');
      if (buf) {
        for (const o of JSON.parse(buf.toString('utf8'))) { inbox.push(o); nextId = Math.max(nextId, o.id + 1); }
        if (inbox.length > 2000) inbox.splice(0, inbox.length - 2000);
        return;
      }
    } catch (e) { console.error('[inbox] kv load failed:', e.message); }
  }
  if (!fs.existsSync(INBOX_FILE)) return;
  for (const line of fs.readFileSync(INBOX_FILE, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const o = JSON.parse(line); inbox.push(o); nextId = Math.max(nextId, o.id + 1); } catch { /* skip bad line */ }
  }
  if (inbox.length > 2000) inbox.splice(0, inbox.length - 2000);
}

function isUrgent(text) {
  if (!KEYWORDS.length) return false;
  const t = String(text || '').toLowerCase();
  return KEYWORDS.some((k) => k && t.includes(k));
}

function pushInbox(rec) {
  rec.id = nextId++;
  inbox.push(rec);
  if (kvEnabled()) flushInboxRemote();
  else {
    try { fs.appendFileSync(INBOX_FILE, JSON.stringify(rec) + '\n'); }
    catch (e) { console.error('[inbox] write failed:', e.message); }
  }
  const w = waiters; waiters = [];
  for (const fn of w) fn();
  return rec;
}

// ---------- whatsapp ----------
let sock = null;
let wa = { status: 'starting', me: null, lastError: null, lastConnectedAt: null, reconnects: 0 };
let pairState = { code: null, requestedAt: null, method: null, qrAt: null };
let lastQr = null;
let seen = new Set();
let stopped = false;
let currentAuth = null;
let connecting = false;
const recentEvents = [];
function note(event, extra) {
  recentEvents.push(Object.assign({ ts: new Date().toISOString(), event }, extra || {}));
  if (recentEvents.length > 10) recentEvents.shift();
}

process.on('uncaughtException', (e) => {
  console.error('[fatal-guard] uncaughtException:', e && e.stack ? String(e.stack).split('\n')[0] : e);
  note('uncaughtException', { message: String((e && e.message) || e) });
});
process.on('unhandledRejection', (e) => {
  console.error('[fatal-guard] unhandledRejection:', (e && e.message) ? e.message : e);
  note('unhandledRejection', { message: String((e && e.message) || e) });
});
let stateWarning = null;

function candidatesOf(key) {
  const out = new Set();
  const push = (v) => {
    if (typeof v !== 'string') return;
    const user = v.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    if (user) out.add(user);
  };
  push(key.remoteJid); push(key.remoteJidAlt); push(key.senderPn); push(key.participantPn); push(key.senderLid);
  return out;
}

function extractBody(m) {
  let msg = m;
  for (let i = 0; i < 5 && msg; i++) {
    if (msg.ephemeralMessage) msg = msg.ephemeralMessage.message;
    else if (msg.viewOnceMessage) msg = msg.viewOnceMessage.message;
    else if (msg.viewOnceMessageV2) msg = msg.viewOnceMessageV2.message;
    else if (msg.viewOnceMessageV2Extension) msg = msg.viewOnceMessageV2Extension.message;
    else if (msg.documentWithCaptionMessage) msg = msg.documentWithCaptionMessage.message;
    else break;
  }
  if (!msg) return { kind: 'unknown', text: '' };
  if (msg.conversation) return { kind: 'text', text: msg.conversation };
  if (msg.extendedTextMessage) return { kind: 'text', text: msg.extendedTextMessage.text || '' };
  if (msg.imageMessage) return { kind: 'image', text: msg.imageMessage.caption || '' };
  if (msg.videoMessage) return { kind: 'video', text: msg.videoMessage.caption || '' };
  if (msg.documentMessage) return { kind: 'document', text: msg.documentMessage.caption || '' };
  if (msg.audioMessage) return { kind: 'voice', text: '' };
  if (msg.stickerMessage) return { kind: 'sticker', text: '' };
  if (msg.locationMessage || msg.liveLocationMessage) return { kind: 'location', text: '' };
  if (msg.contactMessage || msg.contactsArrayMessage) return { kind: 'contact', text: '' };
  return { kind: Object.keys(msg)[0] || 'unknown', text: '' };
}

function handleMessages(messages, type) {
  if (type !== 'notify') return;
  for (const m of messages) {
    try {
      const key = m.key || {};
      if (!key.remoteJid || key.fromMe) continue;
      if (key.remoteJid.endsWith('@g.us')) continue;      // groups: never
      if (key.remoteJid === 'status@broadcast') continue;
      if (key.remoteJid.endsWith('@broadcast')) continue;
      if (key.id && seen.has(key.id)) continue;
      if (key.id) { seen.add(key.id); if (seen.size > 5000) seen = new Set([...seen].slice(-2000)); }

      const cands = candidatesOf(key);
      const allowed = ALLOWED.some((a) => cands.has(a));
      if (!allowed) continue;

      const body = extractBody(m.message);
      if (!gateMatch(body.text)) { dropped += 1; continue; }
      pushInbox({
        urgent: isUrgent(body.text),
        from: (key.senderPn || key.remoteJid || '').split('@')[0],
        ts: new Date(Number(m.messageTimestamp || Date.now() / 1000) * 1000).toISOString(),
        kind: body.kind,
        text: body.text,
        wa_id: key.id || null,
      });
    } catch (e) {
      console.error('[wa] message handling failed:', e.message);
    }
  }
}

function buildConnectionHandler(ctx) {
  return async (u) => {
    const { connection, lastDisconnect, qr } = u || {};
    const sc = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
      ? lastDisconnect.error.output.statusCode : null;
    const msg = lastDisconnect && lastDisconnect.error ? lastDisconnect.error.message : null;
    ctx.note('connection.update', { connection: connection || null, code: sc, reason: msg || null });
    if (sc || msg) ctx.log('[wa] disconnect code=' + sc + ' reason=' + msg);
    if (qr) {
      ctx.setLastQr(qr);
      ctx.setPair({ ...ctx.getPair(), method: 'qr', qrAt: new Date().toISOString() });
      ctx.setStatus('pairing_qr');
    }
    if (connection === 'connecting') ctx.setStatus(ctx.isRegistered() ? 'connecting' : 'pairing');
    if (connection === 'open') {
      ctx.setStatus('connected');
      ctx.setConnectedAt(new Date().toISOString());
      ctx.setMe(ctx.currentUser());
      ctx.setPair({ code: null, requestedAt: null, method: null, qrAt: null });
      ctx.log('[wa] connected as ' + ctx.currentUser());
    }
    if (connection === 'close') {
      ctx.setError({ code: sc, at: new Date().toISOString(), reason: msg });
      const R = ctx.DisconnectReason || {};
      if (sc === 515 || sc === R.restartRequired) {
        ctx.setStatus('restarting_515');
        try { await ctx.saveCreds(); } catch (e) { ctx.log('[wa] saveCreds on 515 failed: ' + e.message); }
        try { await ctx.endSocket(); } catch (e) { ctx.log('[wa] endSocket on 515 failed: ' + e.message); }
        ctx.reconnect(2500);
        return;
      }
      if (sc === 401 || sc === R.loggedOut) {
        ctx.setStatus('logged_out');
        ctx.log('[wa] logged out (401). Keeping the saved state, not reconnecting.');
        ctx.stop();
        return;
      }
      ctx.setStatus('reconnecting');
      ctx.incReconnects();
      const backoff = Math.min(60000, 2000 * Math.pow(1.6, Math.min(ctx.reconnectCount(), 8)));
      ctx.log('[wa] connection closed, retrying in ' + Math.round(backoff / 1000) + ' s');
      ctx.reconnect(backoff);
    }
  };
}

async function connect() {
  if (EVOLUTION_OWNS) { wa.status = 'disabled'; return; }
  if (stopped || connecting) return;
  connecting = true;
  if (sock) {
    try { await sock.end(undefined); } catch { /* already gone */ }
    sock = null;
  }
  const { default: makeWASocket, DisconnectReason, fetchLatestBaileysVersion, Browsers } = require('@whiskeysockets/baileys');
  const pino = require('pino');
  const auth = await useEncryptedAuthState(
    DATA_DIR,
    SESSION_KEY,
    ghEnabled() ? githubStore() : (kvEnabled() ? kvStore('state') : undefined),
  );
  currentAuth = auth;
  stateWarning = auth.warning || stateWarning;

  let version = [2, 3000, 0];
  try { version = (await fetchLatestBaileysVersion()).version; } catch { /* keep default */ }

  sock = makeWASocket({
    version,
    auth: { creds: auth.state.creds, keys: auth.state.keys },
    logger: pino({ level: LOG_LEVEL }),
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 20000,
  });

  sock.ev.on('creds.update', () => { Promise.resolve(auth.saveCreds()).catch(() => {}); });

  const handlerCtx = {
    note,
    log: (...a) => console.log(...a),
    setLastQr: (q) => { lastQr = q; },
    getPair: () => pairState,
    setPair: (p) => { pairState = p; },
    setStatus: (st) => { wa.status = st; },
    setConnectedAt: (t) => { wa.lastConnectedAt = t; },
    setMe: (id) => { wa.me = id; },
    setError: (e) => { wa.lastError = e; },
    incReconnects: () => { wa.reconnects += 1; },
    reconnectCount: () => wa.reconnects,
    currentUser: () => (sock && sock.user ? sock.user.id : null),
    isRegistered: () => auth.isRegistered(),
    saveCreds: () => auth.saveCreds(),
    endSocket: () => sock.end(undefined),
    reconnect: (ms) => { connecting = false; setTimeout(() => { connect().catch((e) => console.error('[wa] reconnect failed', e.message)); }, ms); },
    stop: () => { stopped = true; connecting = false; },
    DisconnectReason,
  };
  sock.ev.on('connection.update', buildConnectionHandler(handlerCtx));

  sock.ev.on('error', (e) => {
    console.error('[wa] socket error:', e && e.message ? e.message : e);
    note('socket_error', { message: String((e && e.message) || e) });
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => handleMessages(messages, type));

  connecting = false;

  // Pairing codes are minted only on request (POST /pair). Requesting one
  // automatically here fired a second registration right after a 515 reconnect,
  // and WhatsApp then killed the fresh session with 401 conflict seconds later.
  if (PAIR_PHONE && !auth.isRegistered()) {
    wa.status = 'pairing_qr';
    console.log('[wa] waiting for a pairing code or QR scan (nothing requested automatically)');
  }
}

function typingDelay(text) {
  const len = String(text || '').length;
  const scaled = TYPING_MIN_MS + len * TYPING_MS_PER_CHAR;
  return Math.max(TYPING_MIN_MS, Math.min(TYPING_MAX_MS, scaled));
}

// One reply at a time, so a burst does not arrive as a wall of messages.
let sendChain = Promise.resolve();
function serialize(fn) {
  const next = sendChain.then(fn, fn);
  sendChain = next.then(() => {}, () => {});
  return next;
}

async function sendText(text, to) {
  if (!ALLOWED.length) throw Object.assign(new Error('no allowed number'), { code: 503 });
  let target = to ? String(to).replace(/[^0-9]/g, '') : ALLOWED[0];
  const self = sock && sock.user && sock.user.id ? String(sock.user.id).split(':')[0].split('@')[0] : null;
  if (target && ALLOWED.indexOf(target) === -1 && target !== self) {
    throw Object.assign(new Error('target not in ALLOWED'), { code: 403 });
  }
  if (!target) target = ALLOWED[0];
  if (DRY_RUN) return 'dry-' + crypto.randomBytes(4).toString('hex');
  if (!sock || wa.status !== 'connected') throw Object.assign(new Error('not connected'), { code: 503 });
  const jid = target + '@s.whatsapp.net';
  return serialize(async () => {
    const wait = typingDelay(text);
    try { await sock.sendPresenceUpdate('composing', jid); } catch { /* presence is best effort */ }
    await new Promise((r) => setTimeout(r, wait));
    let res = null;
    try {
      res = await sock.sendMessage(jid, { text });
    } finally {
      try { await sock.sendPresenceUpdate('paused', jid); } catch { /* ignore */ }
    }
    return res && res.key ? res.key.id : null;
  });
}

// ---------- http ----------
const QR_PAGE_KEY = crypto.createHash('sha256').update(String(TOKEN) + ':qrpage').digest('hex').slice(0, 16);

function qrPageHtml() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Link WhatsApp</title>
<style>
html,body{margin:0;height:100%;background:#fff;color:#000;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
.wrap{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100%;padding:18px;box-sizing:border-box}
img{display:block;width:100%;max-width:min(86vh,760px);height:auto;background:#fff;image-rendering:pixelated}
#s{margin-top:16px;font-size:22px;font-weight:600;text-align:center;line-height:1.35}
.ok{color:#0a7d33}
</style></head><body>
<div class="wrap">
  <img id="q" alt="WhatsApp linking code" src="/qr.png?k=${QR_PAGE_KEY}">
  <div id="s">Open WhatsApp on your phone, then Linked devices, then Link a device, and scan this.</div>
</div>
<script>
var K = "${QR_PAGE_KEY}";
var linked = false;
var q = document.getElementById("q");
var s = document.getElementById("s");
function flip() {
  linked = true;
  s.textContent = "Linked. You can close this page.";
  s.className = "ok";
  q.style.display = "none";
}
function refreshQr() {
  if (linked) return;
  q.src = "/qr.png?k=" + K + "&t=" + Date.now();
}
function poll() {
  if (linked) return;
  fetch("/h/" + K + "?t=" + Date.now(), { cache: "no-store" })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j.paired || j.wa === "connected") flip();
    })
    .catch(function () {});
}
setInterval(refreshQr, 6000);
setInterval(poll, 2500);
poll();
</script>
</body></html>`;
}

function tokenOk(req, url) {
  if (DRY_RUN && !TOKEN) return true;
  if (url.searchParams.get('k') === QR_PAGE_KEY) return true;
  const given = url.searchParams.get('token') || req.headers['x-token'] || '';
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(TOKEN)).digest();
  return crypto.timingSafeEqual(a, b);
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type,x-token',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 200000) req.destroy(); });
    req.on('end', () => resolve(b));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'OPTIONS') return json(res, 204, {});
  if (p === '/q/' + QR_PAGE_KEY) {
    const html = Buffer.from(qrPageHtml(), 'utf8');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': html.length,
      'cache-control': 'no-store',
    });
    return res.end(html);
  }
  if (p === '/h/' + QR_PAGE_KEY) {
    return json(res, 200, { wa: wa.status, paired: Boolean(wa.me) });
  }
  if (p === '/health') {
    return json(res, 200, {
      ok: wa.status === 'connected' || DRY_RUN,
      wa: wa.status,
      uptime_s: Math.round((Date.now() - START) / 1000),
      paired: Boolean(wa.me),
    });
  }
  if (!tokenOk(req, url)) return json(res, 401, { error: 'bad token' });

  try {
    if (p === '/status') {
      return json(res, 200, {
        wa, pair: pairState, allowed: ALLOWED, state_warning: stateWarning,
        typing: { min_ms: TYPING_MIN_MS, max_ms: TYPING_MAX_MS, ms_per_char: TYPING_MS_PER_CHAR },
        keywords: KEYWORDS, gate: GATE, dropped, events: recentEvents,
        conn: connState, alerts, evolution_owns: EVOLUTION_OWNS,
        outbox_pending: outbox.filter((o) => o.status === 'pending').length,
        outbox_last: outbox.slice(-1)[0] || null,
        inbox_cursor: nextId - 1,
        pending: inbox.length,
        uptime_s: Math.round((Date.now() - START) / 1000),
      });
    }

    if (p === '/inbox') {
      const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
      const limit = Math.min(50, parseInt(url.searchParams.get('limit') || '20', 10) || 20);
      const waitS = Math.min(55, Math.max(0, parseInt(url.searchParams.get('wait') || '0', 10) || 0));
      const collect = () => {
        const items = inbox.filter((m) => m.id > since).slice(-limit);
        return { cursor: nextId - 1, count: items.length, messages: items };
      };
      let out = collect();
      if (out.count === 0 && waitS > 0) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, waitS * 1000);
          waiters.push(() => { clearTimeout(t); resolve(); });
        });
        out = collect();
      }
      return json(res, 200, out);
    }

    if (p === '/evo-hook' && req.method === 'POST') {
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { return json(res, 400, { error: 'bad json' }); }
      const ev = String(body.event || '');
      if (/connection\.update/i.test(ev)) {
        const d0 = body.data || {};
        const st = d0.state || (d0.instance && d0.instance.state) || 'unknown';
        connState = { state: st, at: new Date().toISOString(), reason: d0.statusReason != null ? String(d0.statusReason) : null };
        if (st !== 'open') pushAlert('connection_' + st, { instance: body.instance || EVOLUTION_INSTANCE, reason: connState.reason });
        return json(res, 200, { ok: true, conn: connState });
      }
      if (!/messages\.upsert/i.test(ev)) return json(res, 200, { ok: true, ignored: ev || 'no-event' });
      const d = body.data || {};
      const key = d.key || {};
      if (key.fromMe) return json(res, 200, { ok: true, ignored: 'fromMe' });
      if (seenBefore(key.id)) return json(res, 200, { ok: true, dropped: 'duplicate', wa_id: key.id });
      const jid = String(key.remoteJid || '');
      if (!jid.endsWith('@s.whatsapp.net')) return json(res, 200, { ok: true, ignored: 'not-a-direct-chat' });
      const from = jid.split('@')[0].split(':')[0];
      if (ALLOWED.length && ALLOWED.indexOf(from) === -1) {
        dropped += 1;
        return json(res, 200, { ok: true, dropped: 'not-allowed', from });
      }
      const m = d.message || {};
      const text = m.conversation || (m.extendedTextMessage && m.extendedTextMessage.text) || '';
      if (!text) return json(res, 200, { ok: true, ignored: 'no-text' });
      if (!gateMatch(text)) {
        dropped += 1;
        return json(res, 200, { ok: true, dropped: 'no-gate' });
      }
      const ts = d.messageTimestamp ? new Date(Number(d.messageTimestamp) * 1000).toISOString() : new Date().toISOString();
      const rec = pushInbox({ from, ts, kind: 'text', text, wa_id: key.id || ('evo-' + nextId), source: 'evolution' });
      return json(res, 200, { ok: true, id: rec.id, from, text });
    }

    if (p === '/outbox') {
      const limit = Math.min(200, parseInt(url.searchParams.get('limit') || '50', 10) || 50);
      return json(res, 200, { count: outbox.length, rows: outbox.slice(-limit) });
    }

    if (p === '/qr.png' || p === '/qr') {
      if (!lastQr) return json(res, 404, { error: 'no qr yet', wa: wa.status });
      const QRCode = require('qrcode');
      const buf = await QRCode.toBuffer(lastQr, { type: 'png', width: 512, margin: 2 });
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': buf.length, 'cache-control': 'no-store' });
      return res.end(buf);
    }

    if (p === '/pair') {
      if (req.method === 'POST' && PAIR_PHONE && sock && !(wa.me)) {
        try {
          const code = await sock.requestPairingCode(PAIR_PHONE);
          pairState = { code, requestedAt: new Date().toISOString(), method: 'code', qrAt: null };
        } catch (e) { return json(res, 500, { error: e.message }); }
      }
      return json(res, 200, { ...pairState, wa: wa.status, qr_available: Boolean(lastQr) });
    }

    if (p === '/send') {
      let text = null;
      let to = null;
      if (req.method === 'POST') {
        const raw = await readBody(req);
        if (raw) {
          try { const b = JSON.parse(raw); text = b.text; to = b.to || null; } catch { text = raw; }
        }
      }
      if (text == null) {
        const b64 = url.searchParams.get('b64');
        if (b64) {
          const norm = b64.replace(/-/g, '+').replace(/_/g, '/');
          text = Buffer.from(norm, 'base64').toString('utf8');
        } else {
          text = url.searchParams.get('text');
        }
      }
      if (!to) to = url.searchParams.get('to');
      if (!text || !String(text).trim()) return json(res, 400, { error: 'no text' });
      if (!to) return json(res, 400, { error: 'to is required', allowed: ALLOWED });
      const target = String(to).replace(/[^0-9]/g, '');
      if (ALLOWED.length && ALLOWED.indexOf(target) === -1) {
        return json(res, 403, { error: 'target not in ALLOWED', allowed: ALLOWED });
      }
      const row = outboxNew(target, String(text));
      const waitMs = typingDelay(String(text));
      try {
        if (!EVOLUTION_OWNS) {
          const id = await sendText(String(text), target);
          outboxMark(row, { status: 'sent', sent_at: new Date().toISOString(), wa_message_id: id, transport: 'baileys' });
          return json(res, 200, { ok: true, id, outbox_id: row.id, to: target, sent_at: row.sent_at });
        }
        await evolutionPresence(target, waitMs);
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        const evoId = await evolutionSend(target, String(text));
        outboxMark(row, { status: 'sent', sent_at: new Date().toISOString(), wa_message_id: evoId, transport: 'evolution' });
        return json(res, 200, { ok: true, id: evoId, outbox_id: row.id, to: target, sent_at: row.sent_at });
      } catch (e) {
        const msg = String((e && e.message) || e);
        outboxMark(row, { status: 'failed', error: msg, failed_at: new Date().toISOString() });
        pushAlert('send_failed', { to: target, error: msg, outbox_id: row.id });
        return json(res, 502, { ok: false, error: msg, outbox_id: row.id, to: target });
      }
    }

    if (p === '/config' && req.method === 'POST') {
      const raw = await readBody(req);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return json(res, 400, { error: 'bad json' }); }
      if (body.typing_min_ms != null) TYPING_MIN_MS = Math.max(0, parseInt(body.typing_min_ms, 10) || 0);
      if (body.typing_max_ms != null) TYPING_MAX_MS = Math.max(TYPING_MIN_MS, parseInt(body.typing_max_ms, 10) || 0);
      if (body.typing_ms_per_char != null) TYPING_MS_PER_CHAR = Math.max(0, parseInt(body.typing_ms_per_char, 10) || 0);
      if (body.gate != null) {
        const list = Array.isArray(body.gate) ? body.gate : String(body.gate).split(',');
        GATE = list.map((k) => String(k).trim()).filter(Boolean);
      }
      if (body.keywords != null) {
        const list = Array.isArray(body.keywords) ? body.keywords : String(body.keywords).split(',');
        KEYWORDS = list.map((k) => String(k).trim().toLowerCase()).filter(Boolean);
      }
      if (body.allowed != null) {
        const list = Array.isArray(body.allowed) ? body.allowed : String(body.allowed).split(',');
        ALLOWED = list.map((n) => String(n).replace(/[^0-9]/g, '')).filter(Boolean);
      }
      return json(res, 200, {
        ok: true,
        typing: { min_ms: TYPING_MIN_MS, max_ms: TYPING_MAX_MS, ms_per_char: TYPING_MS_PER_CHAR },
        keywords: KEYWORDS, gate: GATE, dropped, events: recentEvents,
        allowed: ALLOWED,
      });
    }

    if (p === '/_test/upsert' && DRY_RUN) {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const before = nextId - 1;
      handleMessages(body.messages || [], body.type || 'notify');
      const added = inbox.filter((m) => m.id > before);
      return json(res, 200, { added: added.length, messages: added });
    }

    if (p === '/_test/inject' && DRY_RUN) {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const rec = pushInbox({ from: ALLOWED[0] || 'test', ts: new Date().toISOString(), kind: body.kind || 'text', text: body.text || '', wa_id: 'test-' + nextId });
      return json(res, 200, rec);
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, e.code === 503 ? 503 : 500, { error: e.message });
  }
});

if (require.main === module) {
  loadOutbox();
  loadInbox().then(() => {
    server.listen(PORT, '0.0.0.0', () => console.log('[http] listening on', PORT));
  });
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    stopped = true;
    try { if (currentAuth) currentAuth.flush(); } catch { /* ignore */ }
    console.log('[app] shutting down');
    process.exit(0);
  });
}

if (require.main === module) {
  if (EVOLUTION_OWNS) {
    wa.status = 'disabled';
    console.log('[wa] Evolution owns the number; this process opens no WhatsApp socket');
  } else if (!DRY_RUN) {
    connect().catch((e) => { console.error('[wa] initial connect failed:', e.message); wa.status = 'error'; });
  } else {
    wa.status = 'dry_run';
    console.log('[app] DRY_RUN: no WhatsApp connection');
  }
}

module.exports = { buildConnectionHandler };
