'use strict';
// Admin aggregation view: total acres and delivered volume, grouped by crop and by supplier (buyer/
// exporter). Deliberately server-side and over EVERY row, not the paginated list the admin page loads
// 100-at-a-time - summing only what happens to be loaded client-side would silently under-count once
// there are more than 100 submissions. Same Bearer-password auth as api/submissions.js (duplicated
// here rather than shared, matching this project's existing one-file-per-endpoint convention). The
// arithmetic itself lives in api/_lib/dashboard-agg.js so the stub server and the unit test run the
// very same code.
const { sql } = require('@vercel/postgres');
const crypto = require('crypto');
const { aggregate } = require('./_lib/dashboard-agg.js');

const digest = s => crypto.createHash('sha256').update(String(s)).digest();
function checkAuth(req) {
  const expected = (process.env.ADMIN_PASSWORD || '').trim();
  if (!expected) return 'unconfigured';
  const header = String(req.headers['authorization'] || '');
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return crypto.timingSafeEqual(digest(given), digest(expected)) ? 'ok' : 'denied';
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: 'method not allowed' });
    return;
  }
  const auth = checkAuth(req);
  if (auth === 'unconfigured') {
    res.status(503).json({ ok: false, error: 'admin password is not configured' });
    return;
  }
  if (auth !== 'ok') {
    res.status(401).json({ ok: false, error: 'wrong password' });
    return;
  }
  try {
    const rows = (await sql`
      SELECT
        left(bundle->'answers'->'cropsoil'->>'crop', 60) AS crop,
        left(bundle->'answers'->'cropsoil'->>'cropOther', 60) AS crop_other,
        left(bundle->>'buyer', 200) AS buyer,
        bundle->'boundary'->>'acres' AS acres,
        bundle->'answers'->'farm'->'delivered'->>'amount' AS delivered_amount,
        left(bundle->'answers'->'farm'->'delivered'->>'unit', 20) AS delivered_unit
      FROM survey_submissions
    `.catch(err => {
      if (err && err.code === '42P01') return { rows: [] }; // table doesn't exist yet - nothing submitted
      throw err;
    })).rows;
    res.status(200).json(aggregate(rows));
  } catch (err) {
    console.error('dashboard failed:', err);
    res.status(500).json({ ok: false, error: 'could not build dashboard' });
  }
};
