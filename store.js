'use strict';
// Storage adapters for the session blob and the inbox.
// Local disk by default; a Redis-compatible REST endpoint (Upstash-style) when
// KV_REST_URL is set, so the session survives a host that wipes its disk.
const fs = require('node:fs');
const path = require('node:path');

const KV_URL = process.env.KV_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_TOKEN || '';

function kvEnabled() {
  return Boolean(KV_URL && KV_TOKEN);
}

async function kvCmd(cmd) {
  const r = await fetch(KV_URL, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + KV_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  if (!r.ok) throw new Error('kv http ' + r.status);
  const j = await r.json();
  if (j && j.error) throw new Error('kv error ' + j.error);
  return j ? j.result : null;
}

async function kvGet(key) {
  const v = await kvCmd(['GET', key]);
  return v == null ? null : Buffer.from(String(v), 'base64');
}

async function kvSet(key, buf) {
  await kvCmd(['SET', key, buf.toString('base64')]);
}

function fileStore(file) {
  return {
    async read() {
      try { return fs.existsSync(file) ? fs.readFileSync(file) : null; } catch { return null; }
    },
    async write(buf) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, file);
    },
  };
}

function kvStore(key) {
  return {
    async read() { return kvGet(key); },
    async write(buf) { await kvSet(key, buf); },
  };
}

// GitHub contents API as a durable store. Writes are throttled: the session
// changes constantly, and a commit per change would be thousands a day.
function ghStore(repo, token, filePath, minIntervalMs) {
  let sha = null;
  let lastWrite = 0;
  let pending = null;
  const headers = {
    authorization: 'Bearer ' + token,
    accept: 'application/vnd.github+json',
    'user-agent': 'wa-relay',
    'content-type': 'application/json',
  };
  const url = 'https://api.github.com/repos/' + repo + '/contents/' + filePath;

  async function put(buf) {
    const body = { message: 'session ' + new Date().toISOString(), content: buf.toString('base64') };
    if (sha) body.sha = sha;
    const r = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
    if (!r.ok) throw new Error('gh put ' + r.status + ' ' + (await r.text()).slice(0, 120));
    const j = await r.json();
    if (j && j.content && j.content.sha) sha = j.content.sha;
    lastWrite = Date.now();
  }

  return {
    async read() {
      const r = await fetch(url, { headers });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('gh get ' + r.status);
      const j = await r.json();
      sha = j.sha || null;
      return Buffer.from(String(j.content || '').replace(/\n/g, ''), 'base64');
    },
    async write(buf) {
      const wait = minIntervalMs - (Date.now() - lastWrite);
      if (wait <= 0) { await put(buf); return; }
      pending = buf;
      if (pending && !pending.timer) {
        pending.timer = true;
        setTimeout(() => {
          const b = pending; pending = null;
          if (b) put(b).catch((e) => console.error('[store] deferred gh write failed:', e.message));
        }, wait).unref?.();
      }
    },
    async flushNow(buf) { await put(buf); },
  };
}

function ghEnabled() {
  return Boolean(process.env.GITHUB_TOKEN && process.env.GITHUB_REPO);
}

function githubStore() {
  return ghStore(
    process.env.GITHUB_REPO,
    process.env.GITHUB_TOKEN,
    process.env.GITHUB_PATH || 'state.bin',
    parseInt(process.env.GITHUB_WRITE_MS || '60000', 10),
  );
}

module.exports = { kvEnabled, kvGet, kvSet, fileStore, kvStore, ghEnabled, githubStore };
