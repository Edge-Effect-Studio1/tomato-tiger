/**
 * Adams Grower Survey - submission receiver (Vercel serverless function + Postgres)
 *
 * Receives the JSON bundle survey.html POSTs and stores it in Postgres (@vercel/postgres reads
 * POSTGRES_URL from the environment once a Postgres storage integration is connected to the project).
 * The table is created on first use (CREATE TABLE IF NOT EXISTS), so there is no migration step. `bundle`
 * keeps the whole submission, so nothing has to be re-derived from columns.
 *
 * A second send of the same field (same clientId, or the field code of a record the grower loaded) UPDATES
 * that row. The version it replaces is copied to survey_revisions first. A field code alone is not enough to
 * write: the phone or email sent with it must match the stored record. If not, the submission is saved as a
 * new row marked for review (bundle.review) and the earlier record is left alone.
 *
 * survey.html posts with no explicit Content-Type (a CORS "simple request", kept that way so an Apps Script
 * receiver would also work). Same-origin here, so Vercel may hand the body over as a raw string instead of a
 * parsed object - handled below either way.
 *
 * This endpoint is PUBLIC (the survey's access code is only a client-side deterrent), so nothing in the body
 * is trusted. The bundle is rebuilt from a whitelist: unknown keys are dropped, every string and array is
 * length-capped, photos must be real image data URIs, and error responses never echo internals. A hidden
 * honeypot field silently discards form-filling bots. Vercel itself rejects bodies over 4.5 MB.
 *
 * Each sender (salted hash of the IP, see _lib/limits.js) has an hourly count and a daily byte limit, checked
 * before the database work. Uploaded files must pass the allow-list in _lib/files.js.
 *
 * BACKUP: after an insert or update the stored record is also written as JSON to the private Vercel Blob
 * store "backup" (submissions/<id>_<time>.json, never overwritten). A failed backup is logged and changes
 * nothing for the grower. Deleting a record in the admin page does not delete its backups.
 *
 * EMAIL is dormant: it only runs when a Resend key (RESEND_API_KEY or RESEND_KEY - either name works,
 * see RESEND_KEY below) and EMAIL_FROM are set (NOTIFY_EMAIL adds a copy to Adams). It never blocks or
 * fails a submission, and never includes photos or coordinates.
 */
const crypto = require('crypto');
const { sql } = require('@vercel/postgres');
const { allowSubmit, bump, giveBack, hourWindow } = require('./_lib/limits.js');
const { checkImage, checkAttachment } = require('./_lib/files.js');

const MAX_BODY_BYTES = 4.4 * 1024 * 1024;
const MAX_PER_HOUR = 200;                     // backstop for the whole survey; the real limit is per sender
const BACKUP_TIMEOUT_MS = 5000;
const MAX_TABLE_BYTES = 350 * 1024 * 1024;    // stop accepting before the 512 MB free database fills
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const KEY_RE = /^[A-Za-z0-9_]{1,40}$/;
const PHOTO_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const DATAURI_RE = /^data:[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/;
const TOP_STRINGS = { farmName: 200, fieldName: 200, contactName: 200, phone: 60, email: 200, buyer: 200, filledBy: 200, notes: 5000 };

const FIELD_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O, 1/I/L - the pairs that get misread aloud or mistyped
function genFieldCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += FIELD_CODE_ALPHABET[crypto.randomInt(FIELD_CODE_ALPHABET.length)];
  return s;
}
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// Cuts to max characters without leaving half an emoji: Postgres jsonb rejects unpaired surrogates and NUL.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const cut = (v, max) => v.slice(0, max).replace(/[\uD800-\uDBFF]$/, '').replace(LONE_SURROGATE, '\uFFFD').replace(/\u0000/g, '');
const str = (v, max) => (typeof v === 'string' ? cut(v, max) : '');
const okKey = k => KEY_RE.test(k) && !BAD_KEYS.has(k);

// An answer leaf is a short string, a finite number, a boolean, or a small {amount, unit, ext} object.
function cleanLeaf(v, depth) {
  if (typeof v === 'string') return cut(v, 500);
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'boolean') return v;
  if (isObj(v) && depth < 2) {
    const o = {};
    let n = 0;
    for (const [k, x] of Object.entries(v)) {
      if (++n > 20) break;
      if (!okKey(k)) continue;
      const c = cleanLeaf(x, depth + 1);
      if (c !== undefined) o[k] = c;
    }
    return o;
  }
  return undefined;
}
function cleanEntry(e) {
  if (!isObj(e)) return null;
  const o = {};
  let n = 0;
  for (const [k, v] of Object.entries(e)) {
    if (++n > 60) break;
    if (!okKey(k)) continue;
    const c = cleanLeaf(v, 0);
    if (c !== undefined) o[k] = c;
  }
  return o;
}
function cleanAnswers(a) {
  const out = {};
  if (!isObj(a)) return out;
  let n = 0;
  for (const [sec, val] of Object.entries(a)) {
    if (++n > 40) break;
    if (!okKey(sec)) continue;
    if (Array.isArray(val)) out[sec] = val.slice(0, 50).map(cleanEntry).filter(Boolean);
    else if (isObj(val)) { const e = cleanEntry(val); if (e) out[sec] = e; }
  }
  return out;
}
function cleanBoundary(b) {
  if (!isObj(b) || !Array.isArray(b.ring)) return null;
  const ring = [];
  for (const p of b.ring.slice(0, 5000)) {
    if (!Array.isArray(p) || p.length < 2) return null;
    const lon = Number(p[0]), lat = Number(p[1]);
    if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90)) return null;
    ring.push([lon, lat]);
  }
  if (ring.length < 4) return null; // a closed ring: at least 3 corners plus the closing point
  return { method: b.method === 'walk' ? 'walk' : 'draw', ring, acres: ringAcres(ring) };
}
// Area from the outline itself (the same formula as ringAcres in js/survey-2.js). The caller's own figure
// is never stored: it feeds the admin totals.
function ringAcres(closed) {
  const a = closed[0], z = closed[closed.length - 1];
  const pts = a[0] === z[0] && a[1] === z[1] ? closed.slice(0, -1) : closed;
  if (pts.length < 3) return 0;
  const lat0 = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % pts.length];
    area += x0 * y1 - x1 * y0;
  }
  const acresPerDeg2 = (111320 * Math.cos(lat0 * Math.PI / 180)) * 111320 / 4046.8564224;
  return +(Math.abs(area) / 2 * acresPerDeg2).toFixed(2);
}

// Returns {value} or {error}. Rebuilds the bundle from known fields only.
function sanitize(b) {
  if (!isObj(b) || b.kind !== 'headwaters-survey') return { error: 'not a survey bundle' };
  const out = { kind: 'headwaters-survey', version: b.version === 1 ? 1 : 2 };
  out.savedAt = str(b.savedAt, 40);
  out.clientId = str(b.clientId, 64);
  out.lang = b.lang === 'es' ? 'es' : 'en';
  for (const [k, max] of Object.entries(TOP_STRINGS)) out[k] = str(b[k], max);
  if (!out.farmName.trim()) return { error: 'farm name required' };
  const boundary = cleanBoundary(b.boundary);
  if (!boundary) return { error: 'boundary required' };
  out.boundary = boundary;
  const consented = isObj(b.consent) && b.consent.agreed === true;
  if (out.version >= 2 && !consented) return { error: 'consent required' };
  out.consent = consented ? { agreed: true, version: str(b.consent.version, 40), at: str(b.consent.at, 40) } : null;
  out.noneApplied = {};
  if (isObj(b.noneApplied)) for (const [k, v] of Object.entries(b.noneApplied).slice(0, 40)) if (okKey(k) && v === true) out.noneApplied[k] = true;
  out.answers = cleanAnswers(b.answers);
  const skipped = []; // names of files that failed the allow-list
  const skip = name => { skipped.push(name || '?'); return null; };
  out.photos = (Array.isArray(b.photos) ? b.photos : []).slice(0, 12)
    .filter(p => isObj(p) && typeof p.dataUri === 'string' && p.dataUri.length <= 1500000 && PHOTO_RE.test(p.dataUri))
    .map(p => checkImage(str(p.filename, 200), p.dataUri) || skip(str(p.filename, 200))).filter(Boolean);
  // Text formats (KML/GeoJSON/GPX/JSON) arrive as .text; shapefiles, other zips and photos of a parcel
  // map arrive as a base64 .dataUri instead - both must survive the whitelist rebuild, not just .text.
  const cleanAttachments = (name, textMax) => (Array.isArray(b[name]) ? b[name] : []).slice(0, 20)
    .filter(isObj).map(f => {
      const filename = str(f.filename, 200);
      const entry = typeof f.dataUri === 'string' && f.dataUri.length <= 6000000 && DATAURI_RE.test(f.dataUri)
        ? { filename, dataUri: f.dataUri } : { filename, text: str(f.text, textMax) };
      return checkAttachment(name, entry) || skip(filename);
    }).filter(Boolean);
  out.additionalBoundaries = cleanAttachments('additionalBoundaries', 500000);
  // Soil lab reports (PDF/CSV/photo of a report) - same shape as additionalBoundaries: text or dataUri.
  out.soilLabFiles = cleanAttachments('soilLabFiles', 500000);
  let auto = null;
  if (isObj(b.autoSuggestions)) {
    try {
      const text = JSON.stringify(b.autoSuggestions);
      if (text.length <= 20000) auto = JSON.parse(text, (k, v) => (typeof v === 'string' ? cut(v, v.length) : v));
    } catch {}
  }
  out.autoSuggestions = auto;
  return { value: out, skipped };
}

// ---- updating an earlier record -------------------------------------------------------------------
const CODE_RE = /^[2-9A-HJ-NP-Z]{6}$/;
const FILE_LISTS = { photos: 12, additionalBoundaries: 20, soilLabFiles: 20 };
const list = v => (Array.isArray(v) ? v : []);
const stable = v => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
  : isObj(v) ? '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
    : JSON.stringify(v);
// what a submission says, ignoring the timestamps a retry changes
function content(b) {
  const { savedAt, clientId, consent, autoSuggestions, ...rest } = b;
  const auto = isObj(autoSuggestions) ? { ...autoSuggestions, fetchedAt: undefined } : null;
  return stable({ ...rest, autoSuggestions: auto, consent: consent ? { agreed: consent.agreed, version: consent.version } : null });
}
// The new submission, plus what it must not drop from the record it replaces. A list the new one leaves empty
// keeps the old files. A record loaded by field code never had the old files on the grower's device, so new
// ones are added to them. If they do not all fit (count or size) this returns {full: true} and nothing is
// written: earlier files are never dropped to make room.
function mergeWithPrior(bundle, old, byCode) {
  const kept = { ...bundle };
  for (const k of Object.keys(FILE_LISTS)) if (!kept[k].length) kept[k] = list(old[k]);
  if (!kept.autoSuggestions && old.autoSuggestions && stable(old.boundary && old.boundary.ring) === stable(kept.boundary.ring)) kept.autoSuggestions = old.autoSuggestions;
  if (old.review) kept.review = old.review;
  if (!byCode) return { bundle: kept };
  // a lookup by code does not hand out the phone or email, so an empty box is not a deletion
  for (const k of ['phone', 'email']) if (!kept[k]) kept[k] = str(old[k], TOP_STRINGS[k]);
  for (const [k, max] of Object.entries(FILE_LISTS)) {
    const seen = new Set(kept[k].map(stable));
    kept[k] = [...list(old[k]).filter(f => !seen.has(stable(f))), ...kept[k]];
    if (kept[k].length > max) return { full: true };
  }
  return JSON.stringify(kept).length <= MAX_BODY_BYTES ? { bundle: kept } : { full: true };
}

// ---- proof that a field code belongs to the sender ----------------------------------------------------
const MAX_CODE_FAILS = 5;       // per code per hour; after that the code is not matched at all
const MAX_SENDER_CODE_FAILS = 30; // per sender per hour, across all codes
const digits = v => String(v || '').replace(/\D/g, '');
function samePhone(a, b) {
  const x = digits(a), y = digits(b);
  if (x.length < 7 || y.length < 7) return false;
  return x.length >= 8 && y.length >= 8 ? x.slice(-8) === y.slice(-8) : x === y; // country prefixes vary
}
const mail = v => String(v || '').trim().toLowerCase();
const sameContact = (b, old) => samePhone(b.phone, old.phone) || (!!mail(b.email) && mail(b.email) === mail(old.email));

// ---- email (dormant until configured) -------------------------------------------------------------
// Accepts either env var name for the Resend key - RESEND_API_KEY matches Resend's own docs/SDK
// convention, but a var added by hand in the Vercel dashboard can easily end up named RESEND_KEY
// instead (seen live 2026-09-22), and there is no upside to making that a silent dead end.
const RESEND_KEY = process.env.RESEND_API_KEY || process.env.RESEND_KEY;
const validEmail = e => typeof e === 'string' && e.length <= 200 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(e);
const h = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function sendMail(payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + RESEND_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.EMAIL_FROM, ...payload }),
      signal: ctrl.signal,
    });
    if (!r.ok) console.error('email send failed: HTTP', r.status);
  } catch (err) {
    console.error('email send failed:', err && err.name);
  } finally { clearTimeout(timer); }
}
function summaryRows(b, es) {
  const cs = (b.answers && b.answers.cropsoil) || {};
  const rows = [];
  rows.push([es ? 'Finca' : 'Farm', b.farmName]);
  if (b.fieldName) rows.push([es ? 'Lote' : 'Field', b.fieldName]);
  if (b.boundary && b.boundary.acres) rows.push([es ? 'Superficie del lote' : 'Boundary size', `${b.boundary.acres} acres (${(b.boundary.acres * 0.404686).toFixed(1)} ha)`]);
  if (cs.crop) rows.push([es ? 'Cultivo' : 'Crop', cs.crop === 'Other' && cs.cropOther ? cs.cropOther : cs.crop]);
  if (b.buyer) rows.push([es ? 'Comprador / exportador' : 'Buyer / exporter', b.buyer]);
  return rows;
}
function growerEmail(b, id) {
  const es = b.lang === 'es';
  // The address is whatever was typed into a public form, so this message repeats none of the typed text:
  // only our own wording, the reference number and the computed size of the outline.
  const acres = Number(b.boundary && b.boundary.acres);
  const rows = acres > 0 && acres < 1e7 ? [[es ? 'Superficie del lote' : 'Boundary size', `${acres.toFixed(2)} acres (${(acres * 0.404686).toFixed(1)} ha)`]] : [];
  const subject = es ? `Recibimos su encuesta (referencia #${id})` : `We received your survey (reference #${id})`;
  const intro = es
    ? `Gracias. Adams Grain Company recibió su encuesta. Su número de referencia es #${id}.`
    : `Thank you. Adams Grain Company received your survey. Your reference number is #${id}.`;
  const next = es
    ? 'Qué sigue: revisaremos sus respuestas y nos comunicaremos con usted si necesitamos aclarar algo. No tiene que hacer nada más. Si desea corregir algo, responda a este correo o escriba a rverhofste@adamsgrp.com.'
    : 'What happens next: we will review your answers and reach out if anything needs clarifying. You do not need to do anything else. If you want to correct something, reply to this email or write to rverhofste@adamsgrp.com.';
  const close = es ? 'Cordialmente,\nAdams Grain Company, Programas para Productores' : 'Warmly,\nAdams Grain Company Grower Programs';
  const text = [intro, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', next, '', close].join('\n');
  const html = `<p>${h(intro)}</p><table cellpadding="4">${rows.map(([k, v]) => `<tr><td><b>${h(k)}</b></td><td>${h(v)}</td></tr>`).join('')}</table><p>${h(next)}</p><p>${h(close).replace(/\n/g, '<br>')}</p>`;
  return { subject, text, html };
}
function teamEmail(b, id, updated) {
  const rows = summaryRows(b, false);
  if (b.review) rows.push(['REVIEW', 'Sent with a field code, but the phone or email did not match' + (b.review.ofId ? ` record #${b.review.ofId}` : ' any record')]);
  rows.push(['Contact', [b.contactName, b.phone, b.email].filter(Boolean).join(' | ') || '-']);
  rows.push(['Photos', String((b.photos || []).length)]);
  const text = [`${updated ? 'Updated' : 'New'} grower survey #${id}`, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', 'Open it: https://adams-grower-survey.vercel.app/admin/'].join('\n');
  const html = `<p><b>${updated ? 'Updated' : 'New'} grower survey #${h(id)}</b></p><table cellpadding="4">${rows.map(([k, v]) => `<tr><td><b>${h(k)}</b></td><td>${h(v)}</td></tr>`).join('')}</table><p><a href="https://adams-grower-survey.vercel.app/admin/">Open the submissions page</a></p>`;
  return { subject: `${updated ? 'Updated' : 'New'} grower survey #${id}: ${b.farmName}`.replace(/[\r\n]+/g, ' ').slice(0, 200), text, html };
}
async function notify(b, id, updated) {
  if (!RESEND_KEY || !process.env.EMAIL_FROM) return; // dormant until configured
  const jobs = [];
  const team = (process.env.NOTIFY_EMAIL || '').trim();
  if (validEmail(team)) jobs.push(sendMail({ to: [team], ...teamEmail(b, id, updated) }));
  // No grower confirmation for an update: the per-address cap below counts rows, and an update adds none.
  if (!updated && validEmail(b.email)) {
    // The form is public, so an attacker could type someone else's address. Cap confirmations per address.
    let recent = 0;
    try {
      const r = await sql`SELECT count(*)::int AS n FROM survey_submissions WHERE lower(bundle->>'email') = ${b.email.toLowerCase()} AND submitted_at > now() - interval '1 day'`;
      recent = r.rows[0].n;
    } catch {}
    if (recent <= 3) jobs.push(sendMail({ to: [b.email], reply_to: team || undefined, ...growerEmail(b, id) }));
  }
  await Promise.allSettled(jobs);
}

// ---- backup copy -----------------------------------------------------------------------------------
// The SDK signs in to the connected store by itself (Vercel's OIDC token plus BLOB_STORE_ID, or
// BLOB_READ_WRITE_TOKEN). Loaded only when needed, given a short time, and never allowed to throw.
async function backupRecord(record) {
  const ctrl = new AbortController();
  let timer;
  try {
    const { put } = require('@vercel/blob');
    const path = `submissions/${record.id}_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    const late = new Promise((_, reject) => { timer = setTimeout(() => { ctrl.abort(); reject(new Error('timed out')); }, BACKUP_TIMEOUT_MS); });
    await Promise.race([put(path, JSON.stringify(record), { access: 'private', addRandomSuffix: false, allowOverwrite: false, contentType: 'application/json', abortSignal: ctrl.signal }), late]);
  } catch (err) {
    console.error('backup failed for submission', record.id, err && err.name, err && err.message);
  } finally { clearTimeout(timer); }
}
// after a row is written: the backup and the emails, side by side
async function afterSave(row, bundle, updated) {
  await Promise.all([
    backupRecord({ ...row, bundle }),
    notify(bundle, row.id, updated).catch(err => console.error('notify failed:', err && err.name)),
  ]);
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'method not allowed' });
    return;
  }
  if (String(req.headers['sec-fetch-site'] || '') === 'cross-site') {
    res.status(403).json({ ok: false, error: 'same-site requests only' });
    return;
  }
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
    res.status(413).json({ ok: false, error: 'too large' });
    return;
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  } catch (err) {
    res.status(400).json({ ok: false, error: 'invalid JSON body' });
    return;
  }
  // Honeypot: a real person never sees this field. Pretend it worked so a bot learns nothing.
  if (isObj(body) && typeof body.hp === 'string' && body.hp.trim()) {
    res.status(200).json({ ok: true, id: 0 });
    return;
  }
  const clean = sanitize(body);
  if (clean.error) {
    res.status(400).json({ ok: false, error: clean.error });
    return;
  }
  let bundle = clean.value;
  let refund = null; // gives the daily byte count back when nothing gets stored
  let json = JSON.stringify(bundle);
  const wantCode = typeof body.fieldCode === 'string' ? body.fieldCode.trim().toUpperCase() : '';
  if (json.length > MAX_BODY_BYTES) {
    res.status(413).json({ ok: false, error: 'too large' });
    return;
  }

  const skipped = clean.skipped.length ? { skippedFiles: clean.skipped.slice(0, 20) } : {};
  if (clean.skipped.length) console.warn('submit: files left out by the allow-list:', clean.skipped.length);

  try {
    // Per-sender limit first, so a flood costs one small statement and nothing else
    const limit = await allowSubmit(req, Math.max(Number(req.headers['content-length']) || 0, Buffer.byteLength(json)));
    if (!limit.ok) {
      console.warn('submit refused for one sender:', limit.why, 'address', limit.who.slice(0, 12));
      res.setHeader('Retry-After', String(limit.retryAfter));
      res.status(429).json({ ok: false, error: 'too many' });
      return;
    }
    refund = limit.refundBytes;
    await sql`CREATE TABLE IF NOT EXISTS survey_submissions (
      id SERIAL PRIMARY KEY,
      farm_name TEXT,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      bundle JSONB NOT NULL
    )`;
    // Self-healing schema addition, not a migration step: the table already exists in production with
    // real rows, so a plain CREATE TABLE IF NOT EXISTS above would never add this column to it.
    await sql`ALTER TABLE survey_submissions ADD COLUMN IF NOT EXISTS field_code TEXT`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS survey_submissions_field_code_idx ON survey_submissions(field_code) WHERE field_code IS NOT NULL`;
    await sql`ALTER TABLE survey_submissions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`;
    await sql`CREATE TABLE IF NOT EXISTS survey_revisions (
      id SERIAL PRIMARY KEY,
      submission_id INTEGER NOT NULL,
      replaced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      saved_at TIMESTAMPTZ,
      bundle JSONB NOT NULL
    )`;
    // Is this a second send of a record we already hold? A field code wins over the clientId, but only
    // when the phone or email matches that record too.
    let prior = null, byCode = false, review = null;
    if (CODE_RE.test(wantCode)) {
      const row = (await sql`SELECT id, field_code, bundle FROM survey_submissions WHERE field_code = ${wantCode} LIMIT 1`).rows[0] || null;
      // Each try is counted BEFORE the contact is compared and given back if it was not a failure, so
      // parallel guesses cannot get past the limits.
      const win = hourWindow(), codeKey = 'code-fail:' + wantCode, senderKey = 'code-fail-by:' + limit.who;
      const one = await bump(codeKey, win, 0), mine = await bump(senderKey, win, 0);
      const giveTryBack = async () => { await giveBack(codeKey, win); await giveBack(senderKey, win); };
      if (row && one.n <= MAX_CODE_FAILS && mine.n <= MAX_SENDER_CODE_FAILS && sameContact(bundle, row.bundle || {})) {
        prior = row;
        byCode = true;
        await giveTryBack();
      } else {
        review = { reason: 'code not verified', ofId: row ? row.id : null };
        // the same mismatched send again (a retry) is already on file for review: do not count it twice
        if (bundle.clientId.length >= 8) {
          const sent = (await sql`SELECT bundle FROM survey_submissions WHERE bundle->>'clientId' = ${bundle.clientId} ORDER BY id DESC LIMIT 1`).rows[0];
          const was = sent && sent.bundle;
          if (was && was.review && was.review.ofId === review.ofId && digits(was.phone) === digits(bundle.phone) && mail(was.email) === mail(bundle.email)) await giveTryBack();
        }
      }
    }
    if (!prior && bundle.clientId.length >= 8) {
      prior = (await sql`SELECT id, field_code, bundle FROM survey_submissions WHERE bundle->>'clientId' = ${bundle.clientId} ORDER BY id DESC LIMIT 1`).rows[0] || null;
    }
    if (prior) {
      const merged = mergeWithPrior(bundle, prior.bundle || {}, byCode);
      if (merged.full) {
        await refund();
        res.status(413).json({ ok: false, error: 'record full' });
        return;
      }
      bundle = merged.bundle;
      json = JSON.stringify(bundle);
      // Nothing changed (a retry after a lost response): answer with the row that already exists.
      if (content(bundle) === content(prior.bundle || {})) {
        await refund();
        res.status(200).json({ ok: true, id: prior.id, fieldCode: prior.field_code, duplicate: true, ...skipped, ...(review ? { review: true } : {}) });
        return;
      }
      if (json.length > MAX_BODY_BYTES) {
        await refund();
        res.status(413).json({ ok: false, error: 'too large' });
        return;
      }
    }
    // Abuse guard for a public endpoint: cap writes per hour, and stop before the tables outgrow the
    // free database (Neon free tier = 512 MB) so the admin page can still be used to clean up.
    const guard = (await sql`SELECT count(*) FILTER (WHERE submitted_at > now() - interval '1 hour')::int AS recent,
      (pg_total_relation_size('survey_submissions') + pg_total_relation_size('survey_revisions'))::bigint AS bytes FROM survey_submissions`).rows[0];
    const edits = (await sql`SELECT count(*)::int AS n FROM survey_revisions WHERE replaced_at > now() - interval '1 hour'`).rows[0].n;
    if (guard.recent + edits >= MAX_PER_HOUR || Number(guard.bytes) > MAX_TABLE_BYTES) {
      console.error('submit refused by guard:', guard.recent + edits, 'in the last hour;', guard.bytes, 'bytes stored');
      res.setHeader('Retry-After', '900');
      await refund();
      res.status(429).json({ ok: false, error: 'busy' });
      return;
    }
    if (prior) {
      // Keep the version being replaced BEFORE touching it; if this fails, nothing is changed.
      await sql`INSERT INTO survey_revisions (submission_id, saved_at, bundle)
        SELECT id, COALESCE(updated_at, submitted_at), bundle FROM survey_submissions WHERE id = ${prior.id}`;
      const done = await sql`UPDATE survey_submissions SET farm_name = ${bundle.farmName.slice(0, 200)}, bundle = ${json}::jsonb,
        updated_at = now(), field_code = COALESCE(field_code, ${genFieldCode()}) WHERE id = ${prior.id}
        RETURNING id, farm_name, field_code, submitted_at, updated_at`;
      if (done.rows.length) {
        await afterSave(done.rows[0], bundle, true);
        res.status(200).json({ ok: true, id: done.rows[0].id, fieldCode: done.rows[0].field_code, updated: true, ...skipped, ...(review ? { review: true } : {}) });
        return;
      }
      // the row was deleted in the meantime: save it as a new one below
    }
    if (review && !bundle.review) {
      bundle = { ...bundle, review };
      json = JSON.stringify(bundle);
    }
    // A short code a grower can read back over the phone or type on another device, distinct from the
    // numeric #id (sequential, so it would leak how many submissions exist). Excludes 0/O/1/I/L - the
    // pairs that get misread out loud or mistyped. 6 chars over a 32-char alphabet is ~1e9 combinations;
    // the retry loop below only matters if two submissions land on the exact same code, astronomically
    // unlikely at this app's actual volume, but cheap to guard against with the unique index above.
    const row = await (async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const fieldCode = genFieldCode();
        try {
          const result = await sql`
            INSERT INTO survey_submissions (farm_name, bundle, field_code)
            VALUES (${bundle.farmName.slice(0, 200)}, ${json}::jsonb, ${fieldCode})
            RETURNING id, farm_name, field_code, submitted_at, updated_at
          `;
          return { field_code: fieldCode, ...result.rows[0] };
        } catch (err) {
          if (!/duplicate key.*field_code/i.test(String(err && err.message))) throw err;
          // collision on fieldCode specifically - try again with a fresh one
        }
      }
      throw new Error('could not generate a unique field code after 5 attempts');
    })();
    await afterSave(row, bundle);
    res.status(200).json({ ok: true, id: row.id, fieldCode: row.field_code, ...skipped, ...(review ? { review: true } : {}) });
  } catch (err) {
    // Detail goes to the function log only; the caller just learns the save failed.
    console.error('submit failed:', err);
    res.status(500).json({ ok: false, error: 'could not save' });
  }
};
module.exports._internals = { sanitize, growerEmail, teamEmail, validEmail, genFieldCode, backupRecord };
