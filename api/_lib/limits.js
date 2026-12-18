'use strict';
// Per-address limits for the public submit endpoint and for admin password attempts. Each count is one
// INSERT ... ON CONFLICT statement, so parallel requests cannot slip past it. The IP address itself is never
// stored or logged: only a salted (HMAC) hash. Set IP_HASH_SALT to choose the salt; without it a server
// secret that is already configured is used as the key.
const crypto = require('crypto');
const { sql } = require('@vercel/postgres');

const HOUR = 3600 * 1000, DAY = 24 * HOUR;
const SUBMITS_PER_HOUR = 30;                  // one person entering many fields, or a few people on one connection
const SUBMIT_BYTES_PER_DAY = 200 * 1024 * 1024; // many fields with photos, or several growers on one connection
const ADMIN_WINDOW = HOUR / 4;
const ADMIN_FAILS = 10;                       // wrong passwords per address per 15 minutes

function clientIp(req) {
  const head = req.headers || {};
  // Vercel sets both of these itself and overwrites anything the caller sent
  const ip = String(head['x-real-ip'] || String(head['x-forwarded-for'] || '').split(',')[0] || (req.socket && req.socket.remoteAddress) || 'unknown').trim();
  if (!ip.includes(':') || ip.includes('.')) return ip;
  // IPv6: one subscriber usually holds a whole /64, so count the /64
  const [a, b] = ip.split('::');
  const left = a ? a.split(':') : [], right = b ? b.split(':') : [];
  const all = b === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return all.slice(0, 4).map(x => (parseInt(x, 16) || 0).toString(16)).join(':');
}
function ipHash(req) {
  const salt = process.env.IP_HASH_SALT || process.env.POSTGRES_URL || process.env.ADMIN_PASSWORD || 'adams-survey';
  return crypto.createHmac('sha256', salt).update(clientIp(req)).digest('hex').slice(0, 32);
}

let ready = null;
function ensureTable() {
  if (!ready) {
    ready = sql`CREATE TABLE IF NOT EXISTS rate_limits (
      key TEXT NOT NULL,
      win TIMESTAMPTZ NOT NULL,
      n INTEGER NOT NULL DEFAULT 0,
      bytes BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (key, win)
    )`.catch(err => { ready = null; throw err; });
  }
  return ready;
}
const windowStart = size => new Date(Math.floor(Date.now() / size) * size).toISOString();
const secondsLeft = size => Math.max(1, Math.ceil((size - (Date.now() % size)) / 1000));
async function bump(key, win, bytes) {
  await ensureTable();
  const r = await sql`INSERT INTO rate_limits (key, win, n, bytes) VALUES (${key}, ${win}, 1, ${bytes})
    ON CONFLICT (key, win) DO UPDATE SET n = rate_limits.n + 1, bytes = rate_limits.bytes + EXCLUDED.bytes
    RETURNING n, bytes`;
  return { n: Number(r.rows[0].n), bytes: Number(r.rows[0].bytes) };
}

const hourWindow = () => windowStart(HOUR);
// takes back one count from bump(), for an attempt that turned out not to be a failure
async function giveBack(key, win) {
  await sql`UPDATE rate_limits SET n = n - 1 WHERE key = ${key} AND win = ${win}`;
}

// Counts this submission against the sender. Returns {ok, who, refundBytes} or {ok: false, retryAfter, why}.
// refundBytes() takes the bytes off the daily total again when nothing was stored.
async function allowSubmit(req, bytes) {
  const who = ipHash(req);
  const hour = await bump('submit:' + who, windowStart(HOUR), 0);
  if (hour.n > SUBMITS_PER_HOUR) return { ok: false, retryAfter: secondsLeft(HOUR), why: 'count', who };
  const dayWin = windowStart(DAY);
  const day = await bump('submit-bytes:' + who, dayWin, bytes);
  if (day.bytes > SUBMIT_BYTES_PER_DAY) return { ok: false, retryAfter: secondsLeft(DAY), why: 'bytes', who };
  await sql`DELETE FROM rate_limits WHERE win < ${new Date(Date.now() - 2 * DAY).toISOString()}`;
  const refundBytes = async () => {
    try {
      await sql`UPDATE rate_limits SET bytes = bytes - ${bytes} WHERE key = ${'submit-bytes:' + who} AND win = ${dayWin}`;
    } catch (err) { console.error('byte refund failed:', err && err.name); }
  };
  return { ok: true, who, refundBytes };
}

const digest = s => crypto.createHash('sha256').update(String(s)).digest();
// The one password check for every admin route. Answers the request itself and returns false when the
// caller may not go on. Each attempt is counted BEFORE the password is compared and given back if it was
// right, so a burst of parallel guesses cannot get more tries than the limit.
async function adminGate(req, res, route) {
  const expected = (process.env.ADMIN_PASSWORD || '').trim();
  if (!expected) {
    res.status(503).json({ ok: false, error: 'admin password is not configured' });
    return false;
  }
  const header = String(req.headers['authorization'] || '');
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!given) {
    res.status(401).json({ ok: false, error: 'wrong password' });
    return false;
  }
  try {
    const who = ipHash(req), key = 'admin:' + who, win = windowStart(ADMIN_WINDOW);
    const tries = await bump(key, win, 0);
    if (tries.n > ADMIN_FAILS) {
      console.warn('admin sign-in blocked:', route, 'address', who.slice(0, 12), 'attempts', tries.n);
      res.setHeader('Retry-After', String(secondsLeft(ADMIN_WINDOW)));
      res.status(429).json({ ok: false, error: 'too many attempts' });
      return false;
    }
    // constant-time: both sides are hashed to the same length
    if (crypto.timingSafeEqual(digest(given), digest(expected))) {
      await sql`UPDATE rate_limits SET n = n - 1 WHERE key = ${key} AND win = ${win}`;
      return true;
    }
    console.warn('admin sign-in failed:', route, 'address', who.slice(0, 12), 'attempt', tries.n);
    res.status(401).json({ ok: false, error: 'wrong password' });
  } catch (err) {
    console.error('admin sign-in check failed:', err);
    res.status(500).json({ ok: false, error: 'could not check the password' });
  }
  return false;
}

module.exports = { allowSubmit, adminGate, bump, giveBack, hourWindow, ipHash, clientIp, SUBMITS_PER_HOUR, SUBMIT_BYTES_PER_DAY, ADMIN_FAILS };
