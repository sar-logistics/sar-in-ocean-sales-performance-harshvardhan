// Re-credit a frozen quarter with today's mapping (user, 2-Jan-2027: Q1 FY27 was frozen on 19 Nov with the old rep
// names, e.g. 1,167 jobs under "Nomination Sales - US" that today's mapping gives to Priyanka Singh).
// Only WHO each frozen job belongs to changes: every job keeps its frozen values (GP, revenue, TEU …) and the frozen
// AR data is kept as it is. Pure functions; api/_incentive.js stores the result as the quarter's new frozen copy.

const TARGET_FIELDS = ["tgt", "weeklyTgt", "yearlyTgt", "fy26YearlyTgt", "fy27YearlyTgt", "dailyTgt", "tgtUSD", "weeklyTgtUSD", "yearlyTgtUSD", "dailyTgtUSD"];
const MONTH_FIELDS = ["gp", "gpProv", "gpActual", "ship", "tons", "teu", "lcl", "rev", "revBilled", "revProv"];
// fields a job takes from today's mapping (set by getDrillRows from the mapping sheet)
const CREDIT_FIELDS = ["_sp", "_dn", "_zone", "_tg", "salesPerson"];

const num = (v) => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
const keyOf = (r) => String(r._cl || "") + "|" + String(r.shipmentNo == null ? "" : r.shipmentNo).trim().toUpperCase();
const isGeneral = (r) => String((r._cls && r._cls.kind) || r.lob || "").toUpperCase().indexOf("GENERAL") === 0;
const lobKeyOf = (r) => r._cls ? r._cls.kind + (r._cls.direction ? " " + r._cls.direction : "") : String(r.lob || "");

// One job's contribution to the Sales Performance month buckets (same amounts computeSalesAggregate adds)
function amounts(r) {
  const gp = num(r.g), prov = !!r.prov, rev = num(r.r);
  // TEU / LCL (CBM): Sea and ISO Tank only, by Cargo Type (LCL → Volume if the unit is CBM or blank, else Container TEU)
  const kind = String((r._cls && r._cls.kind) || "").toUpperCase();
  let teu = 0, lcl = 0;
  if (kind === "SEA" || kind === "ISOTANK") {
    if (String(r.cargoType || "").toUpperCase().trim() === "LCL") {
      const u = String(r.volumeUnit || "").toUpperCase().trim();
      if (!u || u === "CBM") lcl = num(r.volume);
    } else teu = num(r.teu);
  }
  return { gp, gpProv: prov ? gp : 0, gpActual: prov ? 0 : gp, ship: 1, tons: num(r.tons), teu, lcl,
           rev, revBilled: prov ? 0 : rev, revProv: prov ? rev : 0 };
}

// Rows with today's crediting: each frozen job takes _sp/_dn/_zone/_tg/salesPerson from today's row of the same job.
// A job today's data doesn't have (or has twice) keeps its frozen crediting.
function recreditRows(frozenRows, liveRows) {
  const live = {}, dup = {};
  liveRows.forEach((r) => { const k = keyOf(r); if (live[k]) dup[k] = true; live[k] = r; });
  const changes = {};
  let changed = 0, kept = 0;
  const rows = frozenRows.map((r) => {
    const k = keyOf(r), l = live[k];
    if (!l || dup[k]) { kept++; return r; }
    const o = Object.assign({}, r);
    CREDIT_FIELDS.forEach((f) => { o[f] = l[f] === undefined ? null : l[f]; });
    if ((o._dn || null) !== (r._dn || null) || (o._zone || null) !== (r._zone || null)) {
      changed++;
      const p = (r._dn || "(no rep)") + " [" + (r._zone || "-") + "] -> " + (o._dn || "(no rep)") + " [" + (o._zone || "-") + "]";
      const c = changes[p] || (changes[p] = { jobs: 0, gp: 0 });
      c.jobs++; c.gp += num(r.g);
    }
    return o;
  });
  return { rows, changed, kept, changes };
}

// Sales Performance aggregate for the quarter: today's reps and zones (names, zones, targets, join/exit dates),
// with the quarter's months rebuilt from the (re-credited) frozen jobs. Other months are today's and are not used
// by the quarter. Branch rows and zones that aren't built from jobs (Cross Sales) keep the frozen copy's numbers.
function rebuildSales(liveSales, frozenSales, rows, months) {
  const S = { months: liveSales.months, zones: JSON.parse(JSON.stringify(liveSales.zones || [])), pushedAt: liveSales.pushedAt || null,
    repsRaw: (liveSales.repsRaw || []).map((r) => { const c = JSON.parse(JSON.stringify(r)); delete c.weekData; return c; }) };
  const ix = months.map((m) => S.months.indexOf(m));
  if (ix.some((i) => i < 0)) throw new Error("Today's Sales Performance data has no month " + months[ix.findIndex((i) => i < 0)]);
  const fIx = months.map((m) => (frozenSales.months || []).indexOf(m));
  const inQ = rows.filter((r) => months.indexOf(r._ml) > -1);
  const byRep = {}, byRepLob = {}, byZone = {};
  inQ.forEach((r) => {
    if (!r._dn) return;
    const a = amounts(r), mi = months.indexOf(r._ml), rk = r._dn + "||" + (r._zone || "");
    const L = (byRepLob[rk] = byRepLob[rk] || {}), lk = lobKeyOf(r);
    const LB = (L[lk] = L[lk] || months.map(() => zero()));
    MONTH_FIELDS.forEach((f) => { LB[mi][f] += a[f]; });
    if (isGeneral(r)) return;   // General: own LOB bucket only, kept out of the default totals (as computeSalesAggregate)
    const R = (byRep[rk] = byRep[rk] || months.map(() => zero()));
    MONTH_FIELDS.forEach((f) => { R[mi][f] += a[f]; });
    const Z = (byZone[r._zone] = byZone[r._zone] || months.map(() => zero()));
    ["gp", "ship", "tons", "teu", "lcl"].forEach((f) => { Z[mi][f] += a[f]; });
  });
  const frozenRep = {};
  (frozenSales.repsRaw || []).forEach((r) => { frozenRep[r.name + "||" + r.zone] = r; });
  // Targets stay the quarter's frozen ones (only the crediting changes): a rep takes the frozen target of the same
  // person, found by name without the "| zone" part, else by an e-mail only one frozen rep has. Nobody found → today's.
  const bare = (n) => String(n || "").replace(/\s*\|.*$/, "").trim().toLowerCase();
  const fByName = {}, fByMail = {};
  (frozenSales.repsRaw || []).forEach((r) => {
    if (r.isBranch) return;
    (fByName[bare(r.name)] = fByName[bare(r.name)] || []).push(r);
    const m = String(r.email || "").toLowerCase().trim(); if (m) (fByMail[m] = fByMail[m] || []).push(r);
  });
  const targetsFrom = {};
  S.repsRaw.forEach((r) => {
    if (r.isBranch) return;
    const n = fByName[bare(r.name)], m = fByMail[String(r.email || "").toLowerCase().trim()];
    const F = n && n.length === 1 ? n[0] : m && m.length === 1 ? m[0] : null;
    if (!F) return;
    TARGET_FIELDS.forEach((f) => { if (f in F) r[f] = F[f]; else delete r[f]; });
    if (F.name !== r.name) targetsFrom[r.name] = F.name;
  });
  S.recreditTargetsFrom = targetsFrom;
  S.repsRaw.forEach((r) => {
    const rk = r.name + "||" + r.zone, R = byRep[rk];
    if (r.isBranch) {   // branch rows: not built from mapped jobs; the frozen copy's numbers for the quarter
      const F = frozenRep[rk];
      MONTH_FIELDS.forEach((f) => { if (Array.isArray(r[f])) ix.forEach((i, k) => { r[f][i] = F && Array.isArray(F[f]) && fIx[k] > -1 ? F[f][fIx[k]] || 0 : 0; }); });
      return;
    }
    MONTH_FIELDS.forEach((f) => { if (Array.isArray(r[f])) ix.forEach((i, k) => { r[f][i] = R ? R[k][f] : 0; }); });
    if (r.lobData) Object.keys(r.lobData).forEach((lk) => months.forEach((m) => { delete r.lobData[lk][m]; }));
    const L = byRepLob[rk];
    if (L) {
      r.lobData = r.lobData || {};
      Object.keys(L).forEach((lk) => { const D = (r.lobData[lk] = r.lobData[lk] || {}); months.forEach((m, k) => { if (L[lk][k].ship) D[m] = L[lk][k]; }); });
    }
  });
  const frozenZone = {};
  (frozenSales.zones || []).forEach((z) => { frozenZone[z.zone] = z; });
  S.zones.forEach((z) => {
    const Z = byZone[z.zone], F = frozenZone[z.zone];
    const built = !!Z || !F || !(F.gp || []).some((v, i) => fIx.indexOf(i) > -1 && v);   // has jobs, or nothing to keep
    ["gp", "ship", "tons", "teu", "lcl"].forEach((f) => {
      if (!Array.isArray(z[f])) return;
      ix.forEach((i, k) => { z[f][i] = built ? (Z ? Z[k][f] : 0) : (F && Array.isArray(F[f]) && fIx[k] > -1 ? F[f][fIx[k]] || 0 : 0); });
    });
  });
  return S;
}
function zero() { const o = {}; MONTH_FIELDS.forEach((f) => { o[f] = 0; }); return o; }

module.exports = { recreditRows, rebuildSales, amounts, MONTH_FIELDS };
