// Encrypted note storage in IndexedDB.
// Only an id and two timestamps (last saved, copied) sit outside the ciphertext,
// so expired notes can be erased even while the app is locked.

import { deriveKey, encryptJSON, decryptJSON, randomBytes, PBKDF2_ITERATIONS } from './crypto.js';
import { settings } from './settings.js';

const DB_NAME = 'pocket-scribe';
export const MAX_ATTEMPTS = 10;
const VERIFIER = 'pocket-scribe-ok';

let dbPromise = null;
let key = null;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('meta');
        req.result.createObjectStore('notes', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(storeName, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(storeName, mode);
    const s = t.objectStore(storeName);
    let out;
    Promise.resolve(fn(s)).then((v) => { out = v; }, reject);
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const metaGet = (k) => tx('meta', 'readonly', (s) => reqP(s.get(k)));
const metaSet = (k, v) => tx('meta', 'readwrite', (s) => reqP(s.put(v, k)));

export async function status() {
  const salt = await metaGet('salt');
  return { initialized: !!salt, failedAttempts: (await metaGet('failed')) || 0, maxAttempts: MAX_ATTEMPTS };
}

export function isUnlocked() {
  return !!key;
}

export async function setup(passcode) {
  if ((await status()).initialized) throw new Error('Already set up');
  const salt = randomBytes(16);
  const k = await deriveKey(passcode, salt);
  await metaSet('salt', salt);
  await metaSet('iterations', PBKDF2_ITERATIONS);
  await metaSet('verifier', await encryptJSON(k, VERIFIER));
  await metaSet('failed', 0);
  key = k;
}

// Returns { ok, wiped, remaining }.
export async function unlock(passcode) {
  const salt = await metaGet('salt');
  if (!salt) throw new Error('Not set up');
  const k = await deriveKey(passcode, salt, (await metaGet('iterations')) || PBKDF2_ITERATIONS);
  try {
    if ((await decryptJSON(k, await metaGet('verifier'))) !== VERIFIER) throw new Error('bad');
  } catch {
    const failed = ((await metaGet('failed')) || 0) + 1;
    if (failed >= MAX_ATTEMPTS) {
      await wipeAll();
      return { ok: false, wiped: true, remaining: 0 };
    }
    await metaSet('failed', failed);
    return { ok: false, wiped: false, remaining: MAX_ATTEMPTS - failed };
  }
  await metaSet('failed', 0);
  key = k;
  return { ok: true };
}

export function lock() {
  key = null;
}

// Works on a note or on a stored row: both carry updatedAt and copiedAt.
export function expiryFor(n) {
  if (n.copiedAt) return n.copiedAt + settings.purgeCopiedHours * 3600000;
  return n.updatedAt + settings.retentionDays * 86400000;
}

export async function saveNote(note) {
  if (!key) throw new Error('Locked');
  note.updatedAt = Date.now();
  const { iv, ct } = await encryptJSON(key, note);
  await tx('notes', 'readwrite', (s) => reqP(s.put({ id: note.id, updatedAt: note.updatedAt, copiedAt: note.copiedAt || null, iv, ct })));
  return note;
}

export async function listNotes() {
  if (!key) throw new Error('Locked');
  const rows = await tx('notes', 'readonly', (s) => reqP(s.getAll()));
  const notes = [];
  for (const row of rows) {
    try {
      notes.push(await decryptJSON(key, row));
    } catch {
      // unreadable under this key: leave it for the expiry sweep
    }
  }
  return notes.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function deleteNote(id) {
  return tx('notes', 'readwrite', (s) => reqP(s.delete(id)));
}

// Works while locked. Returns how many notes were erased.
export async function purgeExpired(now = Date.now()) {
  const rows = await tx('notes', 'readonly', (s) => reqP(s.getAll()));
  const dead = rows.filter((r) => expiryFor(r) <= now).map((r) => r.id);
  if (dead.length) await tx('notes', 'readwrite', (s) => Promise.all(dead.map((id) => reqP(s.delete(id)))));
  return dead.length;
}

// For tests and the privacy screen: what an attacker reading the database sees.
export async function rawRows() {
  return tx('notes', 'readonly', (s) => reqP(s.getAll()));
}

export async function wipeAll() {
  key = null;
  await tx('notes', 'readwrite', (s) => reqP(s.clear()));
  await tx('meta', 'readwrite', (s) => reqP(s.clear()));
}
