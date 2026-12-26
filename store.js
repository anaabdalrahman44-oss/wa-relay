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

module.exports = { kvEnabled, kvGet, kvSet, fileStore, kvStore };
