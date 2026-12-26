'use strict';
// Single-file, optionally-encrypted auth state for Baileys.
// Survives restarts and (with SESSION_KEY) is unreadable at rest.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys');

const MAGIC = Buffer.from('WAR1');

function deriveKey(secret) {
  return crypto.scryptSync(secret, 'wa-relay-state-v1', 32);
}

function encrypt(buf, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}

function decrypt(buf, key) {
  if (buf.subarray(0, 4).equals(MAGIC)) {
    if (!key) throw new Error('state is encrypted but SESSION_KEY is not set');
    const iv = buf.subarray(4, 16);
    const tag = buf.subarray(16, 32);
    const body = buf.subarray(32);
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]);
  }
  return buf;
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v, BufferJSON.replacer), BufferJSON.reviver));

async function useEncryptedAuthState(dir, secret, storage) {
  fs.mkdirSync(dir, { recursive: true });
  const { fileStore } = require('./store');
  const store_ = storage || fileStore(path.join(dir, 'state.bin'));
  const key = secret ? deriveKey(secret) : null;

  let data = { creds: null, keys: {} };
  let warning = null;
  let saved = null;
  try { saved = await store_.read(); } catch (e) { warning = 'state_read_failed: ' + e.message; }
  if (saved) {
    try {
      data = JSON.parse(decrypt(saved, key).toString('utf8'), BufferJSON.reviver);
    } catch (e) {
      warning = 'state_unreadable: ' + e.message;
      console.error('[state] could not read saved state:', e.message);
      data = { creds: null, keys: {} };
    }
  }

  const creds = data.creds || initAuthCreds();
  const keys = data.keys || {};
  let timer = null;
  let writing = false;

  function flush(force) {
    if (writing) return;
    writing = true;
    try {
      const raw = Buffer.from(JSON.stringify({ creds, keys }, BufferJSON.replacer), 'utf8');
      const out = key ? encrypt(raw, key) : raw;
      const w = (force && typeof store_.flushNow === 'function') ? store_.flushNow(out) : store_.write(out);
      Promise.resolve(w)
        .catch((e) => console.error('[state] save failed:', e.message))
        .finally(() => { writing = false; });
    } catch (e) {
      console.error('[state] save failed:', e.message);
      writing = false;
    }
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; flush(); }, 400);
    if (timer.unref) timer.unref();
  }

  const store = {
    creds,
    keys: {
      get: async (type, ids) => {
        const out = {};
        for (const id of ids) {
          const v = keys[type + '|' + id];
          if (v !== undefined) out[id] = clone(v);
        }
        return out;
      },
      set: async (d) => {
        for (const type of Object.keys(d)) {
          for (const id of Object.keys(d[type])) {
            const v = d[type][id];
            if (v === null || v === undefined) delete keys[type + '|' + id];
            else keys[type + '|' + id] = clone(v);
          }
        }
        schedule();
      },
      clear: async () => {
        for (const k of Object.keys(keys)) delete keys[k];
        schedule();
      },
    },
  };

  return {
    state: store,
    saveCreds: async () => { flush(true); },
    flush,
    reset: () => { for (const k of Object.keys(keys)) delete keys[k]; flush(); },
    warning,
    isRegistered: () => Boolean(creds && creds.registered),
  };
}

module.exports = { useEncryptedAuthState };
