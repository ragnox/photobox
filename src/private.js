// Private photos: kept out of every view - the timeline, albums, favorites, the archive, counts,
// paired phones' browsers - until they're unlocked with a PIN, then shown in Private only.
// It isn't encryption: their files stay where they are. It keeps them out of sight in Photobox.
//
// The PIN is kept as a scrypt hash in <data>/private.json. Unlocking gives the browser a cookie
// that holds for IDLE_MS after its last use; locking, or the host restarting, ends it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const IDLE_MS = 5 * 60_000;
export const COOKIE = 'photobox_private';
const FILE = 'private.json';
const PIN = /^\d{4,8}$/;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
// Wrong PINs in a row before a wait, the first wait, and the longest.
const FREE_TRIES = 5;
const FIRST_WAIT_MS = 30_000;
const LONGEST_WAIT_MS = 60 * 60_000;

const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, expose: true, ...extra });
const hash = (pin, salt) => crypto.scryptSync(pin, Buffer.from(salt, 'hex'), SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });

export class PrivateLock {
  constructor(dataDir, { idleMs = IDLE_MS, now = Date.now } = {}) {
    this.file = path.join(dataDir, FILE);
    this.idleMs = idleMs;
    this.now = now;
    this.sessions = new Map(); // token -> last used
    this.wrong = 0;
    this.waitUntil = 0;
  }

  #read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return data?.version === 1 && typeof data.salt === 'string' && typeof data.hash === 'string' ? data : null;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new Error(`Cannot read ${this.file}: ${err.message}`);
    }
  }

  #write(data) {
    const partial = `${this.file}.${crypto.randomUUID()}.partial`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const fd = fs.openSync(partial, 'wx', 0o600);
      try { fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(partial, this.file);
    } finally { fs.rmSync(partial, { force: true }); }
  }

  hasPin() {
    return Boolean(this.#read());
  }

  /** Throws 429 while a wait after too many wrong PINs lasts, 403 for a wrong one; true for the right one. */
  #verify(pin) {
    const saved = this.#read();
    if (!saved) throw fail(409, 'Choose a PIN first');
    const left = this.waitUntil - this.now();
    if (left > 0) throw fail(429, `Too many wrong PINs: try again in ${Math.ceil(left / 1000)} s`, { retryAfter: Math.ceil(left / 1000) });
    const ok = typeof pin === 'string' && PIN.test(pin) && crypto.timingSafeEqual(hash(pin, saved.salt), Buffer.from(saved.hash, 'hex'));
    if (ok) {
      this.wrong = 0;
      return true;
    }
    this.wrong++;
    if (this.wrong >= FREE_TRIES) {
      this.waitUntil = this.now() + Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** (this.wrong - FREE_TRIES));
    }
    throw fail(403, 'Wrong PIN');
  }

  /** Choose a PIN, or change it: `current` is the one it replaces. Unlocks; returns the session token. */
  setPin(pin, current = null) {
    if (typeof pin !== 'string' || !PIN.test(pin)) throw fail(400, 'A PIN is 4 to 8 digits');
    if (this.#read()) this.#verify(current);
    const salt = crypto.randomBytes(16).toString('hex');
    this.#write({ version: 1, salt, hash: hash(pin, salt).toString('hex'), scrypt: SCRYPT });
    this.sessions.clear();
    return this.#open();
  }

  /** The session token for the right PIN. */
  unlock(pin) {
    this.#verify(pin);
    return this.#open();
  }

  #open() {
    const token = crypto.randomBytes(32).toString('base64url');
    this.sessions.set(token, this.now());
    return token;
  }

  lock(token) {
    if (token) this.sessions.delete(token);
  }

  /** Forget the PIN (the CLI's way back in): private photos stay private, and the next unlock chooses a new one. */
  resetPin() {
    fs.rmSync(this.file, { force: true });
    this.sessions.clear();
    this.wrong = 0;
    this.waitUntil = 0;
  }

  /** The request's session token, if it is unlocked; each use keeps it open for another IDLE_MS. */
  tokenOf(req) {
    const token = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    const used = token && this.sessions.get(token);
    if (!used) return null;
    if (this.now() - used > this.idleMs) {
      this.sessions.delete(token);
      return null;
    }
    this.sessions.set(token, this.now());
    return token;
  }

  isUnlocked(req) {
    return Boolean(this.tokenOf(req));
  }

  /** The cookie that unlocks (a session cookie: it goes when the browser closes), or that clears it. */
  static cookie(token, { secure = false } = {}) {
    return `${COOKIE}=${token ?? ''}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}${token ? '' : '; Max-Age=0'}`;
  }
}
