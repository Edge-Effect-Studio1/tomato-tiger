'use strict';
// FieldScope-ready columns for the admin CSV. The grower's answers are stored as entered; this only derives
// extra columns from them. Output units and fertilizer methods come ONLY from the FieldScope lists
// (FieldScope Inputs.xlsx, "FieldScope Data Options"). Whatever cannot be converted honestly is left blank
// with the reason in the _note column.
const { BUSHEL_LB, cropKey } = require('./dashboard-agg.js');

const KG_PER_LB = 0.45359237;         // exact
const HA_PER_ACRE = 0.40468564224;    // exact
const L_PER_GAL = 3.785411784;        // exact (US gallon)
// Only liquid with a known density: UAN 32, 11.06 lb per US gallon at 68 F (Simplot and Yara labels).
const UAN32 = 'Urea ammonium nitrate solution - 32% N';
const UAN32_LB_PER_GAL = 11.06;
const MAX_ENTRIES = 10;

const RATE_UNITS = new Set(['kg/acre', 'tonne/ha', 'tonne/acre', 'lb/acre']);
// US gallons per acre for one of each liquid unit
const GAL_PER_ACRE = {
  'gal/acre': 1, 'quart/acre': 1 / 4, 'pint/acre': 1 / 8, 'fl oz/acre': 1 / 128,
  'L/ha': HA_PER_ACRE / L_PER_GAL, 'cc/ha': HA_PER_ACRE / L_PER_GAL / 1000,
};
// Survey method -> FieldScope "Fertilizer application method". '' = no honest match.
const METHODS = {
  'Broadcast (spread on the surface)': ['Broadcast', ''],
  'Broadcast, then worked into the soil': ['Incorporate', ''],
  'Injected or knifed into the soil': ['Incorporate', 'FieldScope has no injection method; Incorporate used because the product went into the soil. Check.'],
  'Banded or side-dressed': ['', 'method left blank: banding may be on the surface (Broadcast) or buried (Incorporate). Ask the grower.'],
  'Through the irrigation water (fertigation)': ['Apply in solution', 'if this was subsurface drip, change to Fertigation - subsurface drip'],
  'Foliar spray': ['Apply in solution', 'foliar spray'],
};

const num = v => (v === '' || v == null || !Number.isFinite(Number(v)) || Number(v) < 0) ? null : Number(v);
const tidy = n => Number(n.toPrecision(10)); // drops floating point noise only
const text = v => (typeof v === 'string' ? v.slice(0, 200) : '');
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = v => (Array.isArray(v) ? v : []).filter(isObj);
const quantity = q => {
  const o = isObj(q) ? q : {};
  const amount = o.amount == null ? '' : String(o.amount).slice(0, 40), unit = text(o.unit);
  return { amount: num(amount), unit, original: [amount, unit].filter(Boolean).join(' ') };
};
const out = (value, unit, note) => ({ value: value == null ? '' : tidy(value), unit: value == null ? '' : unit, note: note || '' });
const none = note => out(null, '', note);
function incomplete(q) {
  if (!q.original) return none('');
  if (q.amount == null) return none('no usable amount');
  if (!q.unit) return none('no unit given');
  return null;
}

// Application rate (fertilizer or pesticide) -> a FieldScope rate unit
function convertRate(q, product) {
  const bad = incomplete(q);
  if (bad) return bad;
  const a = q.amount, u = q.unit;
  if (RATE_UNITS.has(u)) return out(a, u);
  if (u === 'kg/ha') return out(a / 1000, 'tonne/ha');
  if (u === 'qq/ha') return out(a / 10, 'tonne/ha', 'qq taken as 100 kg');
  if (u === 'g/ha') return out(a / 1000 * HA_PER_ACRE, 'kg/acre');
  if (u === 'short ton/acre') return out(a * 2000 * KG_PER_LB / 1000, 'tonne/acre');
  if (u === 'oz/acre') return out(a / 16, 'lb/acre');
  if (GAL_PER_ACRE[u]) {
    if (product !== UAN32) return none('liquid rate: density of this product is not known, so it cannot be turned into a weight');
    return out(a * GAL_PER_ACRE[u] * UAN32_LB_PER_GAL, 'lb/acre', 'UAN 32 at 11.06 lb per US gallon (68 F)');
  }
  return none('unit not recognized');
}

// Harvest or residue amount -> kg, L or tonne. Per-area figures are multiplied by the growing area.
function convertAmount(q, crop, ha) {
  const bad = incomplete(q);
  if (bad) return bad;
  const a = q.amount, u = q.unit;
  if (u === 'kg' || u === 'L' || u === 'tonne') return out(a, u);
  if (u === 'lb') return out(a * KG_PER_LB, 'kg');
  if (u === 'short ton') return out(a * 2000 * KG_PER_LB / 1000, 'tonne');
  if (u === 'qq') return out(a / 10, 'tonne', 'qq taken as 100 kg');
  const bushelLb = BUSHEL_LB[cropKey(crop)];
  const noBushel = 'bushel weight for this crop is not fixed, so it cannot be turned into a weight';
  if (u === 'bushel') return bushelLb ? out(a * bushelLb * KG_PER_LB / 1000, 'tonne', `${bushelLb} lb per bushel`) : none(noBushel);
  // per area: tonnes per hectare first
  const perHa = {
    'kg/ha': a / 1000, 'qq/ha': a / 10, 'tonne/ha': a,
    'lb/acre': a * KG_PER_LB / 1000 / HA_PER_ACRE,
    'short ton/acre': a * 2000 * KG_PER_LB / 1000 / HA_PER_ACRE,
    'tonne/acre': a / HA_PER_ACRE,
    'bushel/acre': bushelLb ? a * bushelLb * KG_PER_LB / 1000 / HA_PER_ACRE : null,
  };
  if (!Object.prototype.hasOwnProperty.call(perHa, u)) return none('unit not recognized');
  if (perHa[u] == null) return none(noBushel);
  if (!ha) return none('per-area figure but no growing area to multiply by');
  return out(perHa[u] * ha, 'tonne', 'total = per-area figure x growing area');
}

function convertWater(q, ha, pctIrrigated) {
  const bad = incomplete(q);
  if (bad) return bad;
  const a = q.amount, u = q.unit;
  if (u === 'litre' || u === 'm3' || u === 'acre-in') return out(a, u);
  if (u === 'acre-ft') return out(a * 12, 'acre-in');
  if (u === 'mm') {
    if (!ha) return none('water given as a depth but no growing area to multiply by');
    const pct = num(pctIrrigated);
    return out(a * 10 * ha * (pct == null ? 1 : Math.min(pct, 100) / 100), 'm3',
      pct == null ? 'depth x growing area (% irrigated not given, whole field assumed)' : 'depth x growing area x % irrigated');
  }
  return none('unit not recognized');
}

function fieldScopeColumns(answers) {
  const a = isObj(answers) ? answers : {};
  const cs = isObj(a.cropsoil) ? a.cropsoil : {};
  const row = {};
  const put = (key, q, c) => Object.assign(row, { [`fs_${key}_original`]: q.original, [`fs_${key}`]: c.value, [`fs_${key}_unit`]: c.unit, [`fs_${key}_note`]: c.note });

  const area = quantity(cs.growingArea);
  const toHa = { ha: 1, m2: 0.0001, Acre: HA_PER_ACRE }[area.unit];
  const ha = area.amount && toHa ? area.amount * toHa : null;
  put('area', area, incomplete(area) || (toHa ? out(area.amount, area.unit) : none('unit not recognized')));

  const harvest = quantity(cs.totalHarvest), residue = quantity(cs.residueDry);
  const crop = cs.crop === 'Other' && cs.cropOther ? cs.cropOther : cs.crop; // as in dashboard-agg.js
  put('harvest', harvest, convertAmount(harvest, crop, ha));
  put('residue', residue, convertAmount(residue, crop, ha));

  list(a.irrigation).slice(0, MAX_ENTRIES).forEach((e, i) => {
    const q = quantity(e.totalWater);
    put(`water${i + 1}`, q, convertWater(q, ha, e.pctIrrigated));
  });
  list(a.fert).slice(0, MAX_ENTRIES).forEach((e, i) => {
    const k = `fs_fert${i + 1}_`;
    const type = text(e.type), other = type === 'Other';
    const rate = quantity(e.rate), c = convertRate(rate, type);
    const method = text(e.method);
    const [fsMethod, methodNote] = Object.prototype.hasOwnProperty.call(METHODS, method) ? METHODS[method]
      : ['', method || e.methodOther ? 'method not in the FieldScope list' : ''];
    Object.assign(row, {
      [k + 'type_original']: other ? `Other: ${text(e.typeOther) || '(no name given)'}` : type,
      [k + 'type']: other ? '' : type,
      [k + 'method_original']: [method, text(e.methodOther)].filter(Boolean).join(' | '),
      [k + 'method']: fsMethod,
      [k + 'rate_original']: rate.original,
      [k + 'rate']: c.value,
      [k + 'rate_unit']: c.unit,
      [k + 'note']: [other ? 'NEEDS REVIEW: product is not on the FieldScope list' : '', methodNote, c.note].filter(Boolean).join('; '),
    });
  });
  list(a.pesticide).slice(0, MAX_ENTRIES).forEach((e, i) => {
    const k = `fs_pest${i + 1}_`;
    const rate = quantity(e.rate), c = convertRate(rate, '');
    Object.assign(row, {
      [k + 'product']: text(e.productName),
      [k + 'rate_original']: rate.original,
      [k + 'rate']: c.value,
      [k + 'rate_unit']: c.unit,
      [k + 'note']: c.note,
    });
  });
  const over = ['irrigation', 'fert', 'pesticide'].filter(s => list(a[s]).length > MAX_ENTRIES);
  if (over.length) row.fs_area_note = [row.fs_area_note, `only the first ${MAX_ENTRIES} entries of ${over.join(', ')} are exported; see the JSON`].filter(Boolean).join('; ');
  return row;
}

module.exports = { fieldScopeColumns, convertRate, convertAmount, convertWater, METHODS };
