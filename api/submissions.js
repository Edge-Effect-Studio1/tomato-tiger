const { sql } = require('@vercel/postgres');
const { adminGate } = require('./_lib/limits.js');
const { fieldScopeColumns } = require('./_lib/fieldscope.js');

// Admin API for the submissions page (read, delete, restore an earlier version). The password lives in the ADMIN_PASSWORD env var (never
// in source) and is checked here on the server; the page's own login box is only a convenience.
// Everything stored in survey_submissions came from a public, unauthenticated form, so it is treated as
// hostile: list columns are truncated in SQL so one giant value can never blow the 4.5 MB response cap.
const PAGE = 100;
const MAX_ID = 2147483647; // Postgres int4

function parseId(raw) {
  const s = String(raw);
  if (!/^\d{1,10}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= MAX_ID ? n : null;
}

// The columns and table that submit.js adds on first use: the admin page may be opened before any submit has.
async function ensureSchema() {
  await sql`ALTER TABLE survey_submissions ADD COLUMN IF NOT EXISTS field_code TEXT`;
  await sql`ALTER TABLE survey_submissions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`;
  await sql`CREATE TABLE IF NOT EXISTS survey_revisions (
    id SERIAL PRIMARY KEY,
    submission_id INTEGER NOT NULL,
    replaced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    saved_at TIMESTAMPTZ,
    bundle JSONB NOT NULL
  )`;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');

  const restoring = req.method === 'POST' && (req.query || {}).restore !== undefined;
  if (req.method !== 'GET' && req.method !== 'DELETE' && !restoring) {
    res.status(405).json({ ok: false, error: 'method not allowed' });
    return;
  }

  if (!(await adminGate(req, res, 'submissions'))) return;

  // Delete never touches the backup copies in the Blob store (see submit.js): they are kept on purpose.
  // Delete one submission by id. Same password gate as every read above; irreversible, so the admin
  // page requires an explicit confirm before ever sending this request - nothing here is a soft-delete.
  if (req.method === 'DELETE') {
    const id = parseId((req.query || {}).id);
    if (id === null) {
      res.status(400).json({ ok: false, error: 'bad id' });
      return;
    }
    try {
      const r = await sql`DELETE FROM survey_submissions WHERE id = ${id}`;
      if (!r.rowCount) {
        res.status(404).json({ ok: false, error: 'not found' });
        return;
      }
      // earlier versions of a deleted record go with it (the table may not exist yet)
      await sql`DELETE FROM survey_revisions WHERE submission_id = ${id}`.catch(err => { if (!err || err.code !== '42P01') throw err; });
      res.status(200).json({ ok: true, deleted: id });
    } catch (err) {
      console.error('submission delete failed:', err);
      res.status(500).json({ ok: false, error: 'delete failed' });
    }
    return;
  }

  // Put an earlier version back. The version on file now is kept as a revision first, so this can be undone.
  if (restoring) {
    const id = parseId((req.query || {}).id), rev = parseId(req.query.restore);
    if (id === null || rev === null) {
      res.status(400).json({ ok: false, error: 'bad id' });
      return;
    }
    try {
      await ensureSchema();
      const old = (await sql`SELECT id FROM survey_revisions WHERE id = ${rev} AND submission_id = ${id}`).rows[0];
      if (!old) {
        res.status(404).json({ ok: false, error: 'not found' });
        return;
      }
      const kept = await sql`INSERT INTO survey_revisions (submission_id, saved_at, bundle)
        SELECT id, COALESCE(updated_at, submitted_at), bundle FROM survey_submissions WHERE id = ${id}`;
      if (!kept.rowCount) {
        res.status(404).json({ ok: false, error: 'not found' });
        return;
      }
      const done = await sql`UPDATE survey_submissions SET bundle = r.bundle, farm_name = left(r.bundle->>'farmName', 200), updated_at = now()
        FROM survey_revisions r WHERE r.id = ${rev} AND r.submission_id = ${id} AND survey_submissions.id = ${id}
        RETURNING survey_submissions.id, survey_submissions.farm_name, survey_submissions.field_code,
          survey_submissions.submitted_at, survey_submissions.updated_at, survey_submissions.bundle`;
      // the backup copy must follow the restore, or a rebuild would bring the unwanted version back.
      // backupRecord logs its own failures and never throws.
      if (done.rows && done.rows[0]) await require('./submit.js')._internals.backupRecord(done.rows[0]);
      res.status(200).json({ ok: true, restored: id });
    } catch (err) {
      console.error('restore failed:', err);
      res.status(500).json({ ok: false, error: 'restore failed' });
    }
    return;
  }

  try {
    const q = req.query || {};
    await ensureSchema();
    if (q.rev !== undefined) {
      const id = parseId(q.id), rev = parseId(q.rev);
      if (id === null || rev === null) {
        res.status(400).json({ ok: false, error: 'bad id' });
        return;
      }
      const one = await sql`SELECT id, saved_at, replaced_at, bundle FROM survey_revisions WHERE id = ${rev} AND submission_id = ${id}`;
      if (!one.rows.length) {
        res.status(404).json({ ok: false, error: 'not found' });
        return;
      }
      res.status(200).json({ ok: true, revision: one.rows[0] });
      return;
    }
    if (q.id !== undefined) {
      const id = parseId(q.id);
      if (id === null) {
        res.status(400).json({ ok: false, error: 'bad id' });
        return;
      }
      // farm_name is truncated: the full name is already inside the bundle, and repeating a huge value
      // here could push a legitimately accepted submission over the response size cap.
      const one = await sql`SELECT id, left(farm_name, 200) AS farm_name, submitted_at, updated_at, bundle, field_code FROM survey_submissions WHERE id = ${id}`;
      if (!one.rows.length) {
        res.status(404).json({ ok: false, error: 'not found' });
        return;
      }
      const revisions = await sql`SELECT id, saved_at, replaced_at FROM survey_revisions WHERE submission_id = ${id} ORDER BY id DESC LIMIT 50`;
      res.status(200).json({ ok: true, submission: { ...one.rows[0], revisions: revisions.rows } });
      return;
    }

    let before = null;
    if (q.before !== undefined) {
      before = parseId(q.before);
      if (before === null) {
        res.status(400).json({ ok: false, error: 'bad before' });
        return;
      }
    }
    const total = (await sql`SELECT count(*)::int AS n FROM survey_submissions`).rows[0].n;
    // List view: short, truncated metadata only; photos and the rest of the bundle never travel here.
    // (The sql tag cannot nest fragments, so "first page" and "older than id" are two literal queries.)
    // First page: the cursor is the largest int4, so every real id is smaller (it must fit in an integer).
    const cursor = before === null ? MAX_ID : before;
    const list = await sql`
      SELECT id, left(farm_name, 120) AS farm_name, submitted_at, updated_at,
        (bundle->'review') IS NOT NULL AS needs_review,
        left(bundle->>'fieldName', 120) AS field_name,
        left(bundle->>'contactName', 120) AS contact_name,
        left(bundle->>'phone', 60) AS phone,
        left(bundle->>'buyer', 120) AS buyer,
        left(bundle->>'lang', 5) AS lang,
        -- 'country' moved from answers.cropsoil to answers.soilinfo in the 2026-09-22 section reorder;
        -- COALESCE reads either shape so submissions from before and after that change both list correctly.
        left(COALESCE(bundle->'answers'->'soilinfo'->>'country', bundle->'answers'->'cropsoil'->>'country'), 100) AS country,
        left(bundle->'answers'->'cropsoil'->>'crop', 60) AS crop,
        left(bundle->'boundary'->>'acres', 30) AS acres,
        -- only to work out the FieldScope export columns below; not sent to the page
        CASE WHEN length((bundle->'answers')::text) <= 30000 THEN bundle->'answers' END AS answers,
        length((bundle->'answers')::text) > 30000 AS answers_too_big,
        CASE WHEN jsonb_typeof(bundle->'photos') = 'array' THEN jsonb_array_length(bundle->'photos') ELSE 0 END AS photo_count,
        CASE WHEN jsonb_typeof(bundle->'additionalBoundaries') = 'array' THEN jsonb_array_length(bundle->'additionalBoundaries') ELSE 0 END AS extra_fields,
        -- Surfaced at list level (not just inside each submission's detail view) so a compliance scan
        -- across every submission doesn't require opening each one - the whole reason to compute a flag.
        left(bundle->'autoSuggestions'->'deforestation'->>'flag', 30) AS deforest_flag
      FROM survey_submissions
      WHERE id < ${cursor}
      ORDER BY id DESC
      LIMIT ${PAGE + 1}`;
    const rows = list.rows.slice(0, PAGE).map(({ answers, answers_too_big, ...row }) => ({ ...row,
      fs: answers_too_big ? { fs_area_note: 'answers too large to convert; see the JSON' } : fieldScopeColumns(answers) }));
    res.status(200).json({ ok: true, submissions: rows, total, pageSize: PAGE, hasMore: list.rows.length > PAGE });
  } catch (err) {
    // The table is created by the first successful submission; before that there is simply nothing to list.
    if ((err && err.code === '42P01') || /relation "survey_submissions" does not exist/i.test(String((err && err.message) || err))) {
      res.status(200).json({ ok: true, submissions: [], total: 0, pageSize: PAGE, hasMore: false });
      return;
    }
    console.error('submissions query failed:', err);
    res.status(500).json({ ok: false, error: 'query failed' });
  }
};
