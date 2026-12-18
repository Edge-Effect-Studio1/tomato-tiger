'use strict';
// Admin aggregation view: total acres and delivered volume, grouped by crop and by supplier (buyer/
// exporter). Deliberately server-side and over EVERY row, not the paginated list the admin page loads
// 100-at-a-time - summing only what happens to be loaded client-side would silently under-count once
// there are more than 100 submissions. Same password check as
// api/submissions.js (_lib/limits.js). The
// arithmetic itself lives in api/_lib/dashboard-agg.js so the stub server and the unit test run the
// very same code.
const { sql } = require('@vercel/postgres');
const { adminGate } = require('./_lib/limits.js');
const { aggregate } = require('./_lib/dashboard-agg.js');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (req.method !== 'GET') {
    res.status(405).json({ ok: false, error: 'method not allowed' });
    return;
  }
  if (!(await adminGate(req, res, 'dashboard'))) return;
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
