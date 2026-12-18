'use strict';
// Pure aggregation for the admin dashboard: no database, no request, so the same code runs in
// api/dashboard.js, in the local stub server and in the unit test.
//
// Two jobs that are easy to get quietly wrong:
//   1. Adding up volumes growers typed in different units.
//   2. Treating "Super Soy", "super soy llc" and "SuperSoy" as one supplier without ever merging two
//      different companies.
// Both follow the same rule: convert or merge only what is certain, and show the rest untouched.

const KG_PER_LB = 0.45359237; // exact, by definition of the international pound

// Pounds per bushel, ONLY where the bushel is a fixed legal trading weight. A crop missing from this
// table is left in bushels and reported as "not converted": sunflower and safflower seed are traded by
// the hundredweight or the ton, their test weight swings with variety and moisture, and a bushel
// figure for them is a volume measure that no single factor turns into mass.
const BUSHEL_LB = {soybean: 60};
const LOOKALIKE_MAX = 3000; // distinct supplier names; about 0.7 s of comparisons measured at this size

function cropKey(crop) {
  const c = fold(crop);
  if (/\bsoy|\bsoja|\bsoya/.test(c)) return 'soybean';
  if (/sunflower|girasol/.test(c)) return 'sunflower';
  if (/safflower|cartamo/.test(c)) return 'safflower';
  return c;
}

// -> metric tons, or null when this unit cannot honestly be converted for this crop
function toMetricTons(amount, unit, crop) {
  const a = Number(amount);
  if (!Number.isFinite(a) || a <= 0) return null;
  switch (String(unit || '').trim()) {
    case 'kg': return a / 1000;
    case 'tonne': return a;
    case 'lb': return a * KG_PER_LB / 1000;
    case 'short ton': return a * 2000 * KG_PER_LB / 1000;
    case 'qq': return a / 10; // the form labels it as the 100 kg quintal
    case 'bushel': { const lb = BUSHEL_LB[cropKey(crop)]; return lb ? a * lb * KG_PER_LB / 1000 : null; }
    default: return null; // 'L' is a volume; anything else is unknown
  }
}

function fold(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Legal-form words, longest first. Stripped from the END of a name only, and never down to nothing:
// "Co" inside "Agro Co-op del Sur" is part of the name, "Co" closing "Pitman Farms Co" is not.
const LEGAL_TAILS = ['s a p i de c v', 'sapi de cv', 's a de c v', 'sa de cv', 's de r l de c v', 's de rl de cv', 's r l', 's a s', 's a', 's l u', 's l', 'l l c', 'l l p',
  'incorporated', 'corporation', 'company', 'limited', 'compania', 'gmbh', 'ltda', 'corp', 'inc', 'llc', 'llp', 'ltd', 'plc', 'srl', 'sas', 'slu', 'cia', 'sa', 'sl', 'co', 'lp']
  .map(t => t.split(' '));

// The key two spellings must share to be counted as the same supplier with no human looking.
function supplierKey(raw) {
  let tokens = fold(raw).split(' ').filter(Boolean);
  for (let changed = true; changed && tokens.length > 1;) {
    changed = false;
    for (const tail of LEGAL_TAILS) {
      if (tail.length < tokens.length && tail.every((w, i) => tokens[tokens.length - tail.length + i] === w)) {
        tokens = tokens.slice(0, tokens.length - tail.length); changed = true; break;
      }
    }
  }
  return tokens.join(''); // spaces dropped: "super soy" and "supersoy" are one name
}

// Optimal-string-alignment distance (insert, delete, substitute, swap two neighbors), capped early.
function editDistance(a, b, cap) {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev2 = null, prev = Array.from({length: b.length + 1}, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > cap) return cap + 1;
    prev2 = prev; prev = cur;
  }
  return prev[b.length];
}

// Is the optimal-string-alignment distance between a[i..] and b[j..] at most k? Same answer as
// editDistance(a, b) <= k, reached by walking past everything that matches and spending one of the k
// edits at each mismatch. No table and no allocation, which matters because every pair of supplier
// names is tested: the table version took 4.4 s for 1,500 names of equal length.
function withinEdits(a, b, k, i = 0, j = 0) {
  while (i < a.length && j < b.length && a.charCodeAt(i) === b.charCodeAt(j)) { i++; j++; }
  if (i === a.length) return b.length - j <= k;
  if (j === b.length) return a.length - i <= k;
  if (k === 0) return false;
  return withinEdits(a, b, k - 1, i + 1, j + 1)   // one letter replaced
    || withinEdits(a, b, k - 1, i + 1, j)         // one letter missing from b
    || withinEdits(a, b, k - 1, i, j + 1)         // one letter missing from a
    || (i + 1 < a.length && j + 1 < b.length && a.charCodeAt(i) === b.charCodeAt(j + 1) && a.charCodeAt(i + 1) === b.charCodeAt(j)
      && withinEdits(a, b, k - 1, i + 2, j + 2)); // two neighbors swapped
}

// Two keys that are probably one supplier mistyped. These are only ever FLAGGED, never merged here:
// "Agro Sur" and "Agro Sud" are one letter apart and can be two companies.
const digitsOf = s => (s.match(/\d+/g) || []).join(',');
function lookAlike(a, b, da = digitsOf(a), db = digitsOf(b)) {
  if (a === b) return false;
  if (da !== db) return false; // "Lote 1 SA" vs "Lote 2 SA": the number is the difference
  const n = Math.min(a.length, b.length);
  if (n < 5) return false;
  const k = n >= 10 ? 2 : 1;
  return Math.abs(a.length - b.length) <= k && withinEdits(a, b, k);
}

const round2 = n => Math.round(n * 100) / 100;

function newTally() {
  return {acres: 0, fields: 0, mt: 0, mtFields: 0, volume: new Map(), unconverted: new Map(), volumeFields: 0};
}
function addTo(t, acres, hasAcres, del) {
  t.fields++;
  if (hasAcres) t.acres += acres;
  if (!del) return;
  t.volumeFields++;
  t.volume.set(del.unit, (t.volume.get(del.unit) || 0) + del.amount);
  if (del.mt != null) { t.mt += del.mt; t.mtFields++; }
  else {
    const u = t.unconverted.get(del.unit) || {amount: 0, fields: 0};
    u.amount += del.amount; u.fields++;
    t.unconverted.set(del.unit, u);
  }
}
function tallyOut(t) {
  return {
    acres: round2(t.acres), fields: t.fields, volumeFields: t.volumeFields,
    mt: round2(t.mt), mtFields: t.mtFields,
    unconverted: [...t.unconverted.entries()].map(([unit, u]) => ({unit, amount: round2(u.amount), fields: u.fields})).sort((a, b) => b.amount - a.amount),
    volume: [...t.volume.entries()].map(([unit, amount]) => ({unit, amount: round2(amount)})).sort((a, b) => b.amount - a.amount),
  };
}

// rows: [{crop, crop_other, buyer, acres, delivered_amount, delivered_unit}] exactly as the SQL returns them
function aggregate(rows) {
  const byCrop = new Map(), bySupplier = new Map(), total = newTally();
  let noCrop = 0, noBuyer = 0, noBoundary = 0;
  for (const r of rows || []) {
    const picked = String(r.crop || '').trim(), other = String(r.crop_other || '').trim();
    const crop = picked === 'Other' && other ? other : picked;
    const buyerRaw = String(r.buyer || '').replace(/\s+/g, ' ').trim();
    const acres = Number(r.acres), hasAcres = Number.isFinite(acres) && acres > 0;
    const amount = Number(r.delivered_amount), unit = String(r.delivered_unit || '').trim();
    const del = Number.isFinite(amount) && amount > 0 && unit ? {amount, unit, mt: toMetricTons(amount, unit, crop)} : null;

    addTo(total, acres, hasAcres, del);
    if (!hasAcres) noBoundary++;

    if (crop) {
      const key = cropKey(crop);
      if (!byCrop.has(key)) byCrop.set(key, {labels: new Map(), tally: newTally()});
      const c = byCrop.get(key);
      c.labels.set(crop, (c.labels.get(crop) || 0) + 1);
      addTo(c.tally, acres, hasAcres, del);
    } else noCrop++;

    const sKey = supplierKey(buyerRaw);
    if (sKey) {
      if (!bySupplier.has(sKey)) bySupplier.set(sKey, {labels: new Map(), crops: new Set(), tally: newTally()});
      const s = bySupplier.get(sKey);
      s.labels.set(buyerRaw, (s.labels.get(buyerRaw) || 0) + 1);
      if (crop) s.crops.add(crop);
      addTo(s.tally, acres, hasAcres, del);
    } else noBuyer++;
  }

  // Most-typed spelling wins. On a tie, the one written like a proper name (mixed case) and then the
  // fuller one, so "Super Soy Inc" is shown rather than "super soy" or "SUPER SOY".
  const mixed = s => (/[a-z]/.test(s) && /[A-Z]/.test(s) ? 1 : 0);
  const topLabel = labels => [...labels.entries()].sort((a, b) => b[1] - a[1] || mixed(b[0]) - mixed(a[0]) || b[0].length - a[0].length || a[0].localeCompare(b[0]))[0][0];

  // look-alike clusters over the supplier keys (union-find)
  const keys = [...bySupplier.keys()], parent = new Map(keys.map(k => [k, k]));
  const find = k => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  // Every pair is compared, so the cost grows with the square of the number of distinct names. Sorting
  // by length lets the inner loop stop as soon as names differ by more than two letters in length, and
  // past LOOKALIKE_MAX distinct names the pass is skipped and the dashboard says so.
  const lookalikeSkipped = keys.length > LOOKALIKE_MAX;
  if (!lookalikeSkipped) {
    const byLen = keys.map(k => ({k, d: digitsOf(k)})).sort((a, b) => a.k.length - b.k.length);
    for (let i = 0; i < byLen.length; i++) for (let j = i + 1; j < byLen.length && byLen[j].k.length - byLen[i].k.length <= 2; j++) {
      if (lookAlike(byLen[i].k, byLen[j].k, byLen[i].d, byLen[j].d)) parent.set(find(byLen[i].k), find(byLen[j].k));
    }
  }
  const clusterSize = new Map();
  for (const k of keys) clusterSize.set(find(k), (clusterSize.get(find(k)) || 0) + 1);
  const clusterId = new Map();
  for (const k of keys) { const root = find(k); if (clusterSize.get(root) > 1 && !clusterId.has(root)) clusterId.set(root, clusterId.size + 1); }

  const supplierRow = (labels, crops, tally, lookalike) => {
    const label = topLabel(labels);
    return {supplier: label, alsoTyped: [...labels.keys()].filter(l => l !== label).sort(), lookalike, crops: [...crops].sort(), ...tallyOut(tally)};
  };
  const bySize = (a, b) => b.acres - a.acres || a.supplier.localeCompare(b.supplier);
  const merged = new Map(); // cluster root -> one supplier built from the raw, unrounded sums of its members
  for (const k of keys) {
    const root = find(k), s = bySupplier.get(k);
    if (!merged.has(root)) merged.set(root, {labels: new Map(), crops: new Set(), tally: newTally()});
    const m = merged.get(root);
    for (const [l, n] of s.labels) m.labels.set(l, (m.labels.get(l) || 0) + n);
    for (const c of s.crops) m.crops.add(c);
    for (const f of ['acres', 'fields', 'mt', 'mtFields', 'volumeFields']) m.tally[f] += s.tally[f];
    for (const [u, amt] of s.tally.volume) m.tally.volume.set(u, (m.tally.volume.get(u) || 0) + amt);
    for (const [u, x] of s.tally.unconverted) { const c = m.tally.unconverted.get(u) || {amount: 0, fields: 0}; c.amount += x.amount; c.fields += x.fields; m.tally.unconverted.set(u, c); }
  }

  return {
    ok: true,
    totalSubmissions: (rows || []).length,
    noCrop, noBuyer, noBoundary,
    total: tallyOut(total),
    byCrop: [...byCrop.values()].map(c => ({crop: topLabel(c.labels), ...tallyOut(c.tally)})).sort((a, b) => b.acres - a.acres || a.crop.localeCompare(b.crop)),
    bySupplier: keys.map(k => { const s = bySupplier.get(k); return supplierRow(s.labels, s.crops, s.tally, clusterId.get(find(k)) || null); }).sort(bySize),
    bySupplierCombined: [...merged.values()].map(m => supplierRow(m.labels, m.crops, m.tally, null)).sort(bySize),
    lookalikeGroups: clusterId.size,
    lookalikeSkipped,
    bushelLb: BUSHEL_LB,
  };
}

module.exports = {aggregate, toMetricTons, supplierKey, lookAlike, editDistance, withinEdits, cropKey, BUSHEL_LB, LOOKALIKE_MAX};
