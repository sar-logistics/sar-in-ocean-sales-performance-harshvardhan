// ─────────────────────────────────────────────────────────────────
//  api/_incentive.js  —  Incentive page: shipments with money outstanding
//  Not a route (leading underscore): required by api/mongo-batch.js.
//
//  GET action=incentiveOutstanding
//  Reads the Ref No straight from the ar_outstanding collection and returns
//    refs     every Ref No that has a positive outstanding (payment not received)
//    lateRefs Ref No → overdue days, for fully paid invoices paid more than LATE_DAYS
//             past their due date (the sync's _paid rows: last Receipt Date −
//             (Trans. Date, or ATA/ETA for OVR Receivable, + Credit Days) — the AR page's rule)
//  The AR sync stores the sheet's "Reference No." column as refNo; a field literally named "Ref No" also
//  counts. The Incentive page takes those shipments' GP off, along with jobs whose Financial Lock isn't done.
// ─────────────────────────────────────────────────────────────────

const AR_COLLECTION = "ar_outstanding";
const REF_FIELDS = ["refNo", "Ref No"];
const CACHE_TTL_MS = 10 * 60 * 1000;
const LATE_DAYS = 30; // paid more than this many days overdue → GP taken off

// "1,234.00", "(456.00)", -456 → number
function num(v) {
  if (typeof v === "number") return isFinite(v) ? v : 0;
  const s = String(v == null ? "" : v).trim();
  if (!s || s === "-") return 0;
  const neg = /^\(.*\)$/.test(s);
  const n = parseFloat(s.replace(/[(),\s]/g, ""));
  return isNaN(n) ? 0 : (neg ? -n : n);
}

// Same key the page uses for Shipment No
function refKey(v) {
  return String(v == null ? "" : v).trim().toUpperCase();
}

// "22-Sep-2026", "22-09-2026", "22/09/2026", "2026-09-22", a Date → day number (null when it can't be read)
const MON = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
function dayNo(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : Math.floor(Date.UTC(v.getFullYear(), v.getMonth(), v.getDate()) / 86400000);
  const t = String(v == null ? "" : v).trim();
  let m = /^(\d{1,2})[-\/ ]([A-Za-z]{3})[-\/ ](\d{4})$/.exec(t);
  if (m) { const mo = MON.indexOf(m[2].toLowerCase()); return mo < 0 ? null : Date.UTC(+m[3], mo, +m[1]) / 86400000; }
  m = /^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})$/.exec(t);
  if (m && +m[2] >= 1 && +m[2] <= 12 && +m[1] >= 1 && +m[1] <= 31) return Date.UTC(+m[3], +m[2] - 1, +m[1]) / 86400000;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : null;
}

let cache = null; // { key, time, data }

// GL Groups that never take a shipment off a sales rep (user, 10-Dec-2026: INT Receivable, then ASC Receivable)
const INC_SKIP_GL = ["int receivable", "asc receivable"];
// keepInt: the old rule (rows of those GL Groups counted too), only for incentiveSnapshotIntFix to see which shipments
// were taken off because of those GL Groups alone. Never cached.
async function incentiveOutstanding(db, force, keepInt) {
  const meta = await db.collection("_meta").findOne({ _id: "ar_meta" });
  const key = (meta && meta.currentBatch) || "";
  if (!force && !keepInt && cache && cache.key === key && Date.now() - cache.time < CACHE_TTL_MS) return cache.data;

  const col = db.collection(AR_COLLECTION);
  const refQ = { $or: REF_FIELDS.map((f) => ({ [f]: { $exists: true, $nin: ["", null] } })) };
  const docs = await col.find(
    key ? { $and: [refQ, { _batch: key }] } : refQ,
    { projection: Object.assign({ _id: 0, outstanding: 1, Outstanding: 1, "Outstanding (INR)": 1, _paid: 1, paidOverdueDays: 1,
      customer: 1, txnNo: 1, transDate: 1, creditDays: 1, billAmt: 1, "Receipt Date": 1, "GL Group Name": 1, ATA: 1, eta: 1 }, ...REF_FIELDS.map((f) => ({ [f]: 1 }))) }
  ).toArray();

  const refs = {};
  const lateRefs = {};
  let paidDocs = 0;
  const eachRef = (d, fn) => {
    // One cell can list more than one shipment
    const ref = REF_FIELDS.map((f) => d[f]).filter((v) => v !== undefined && v !== null && v !== "").join("\n");
    String(ref).split(/[\n,;]+/).forEach((part) => { const k = refKey(part); if (k) fn(k); });
  };
  // Paid late, worked out here from the invoice rows the AR sync pushes (every row of the report, paid ones
  // included). One invoice = Organization + Transaction No. Fully paid = no row of it has a positive outstanding.
  // Overdue days = last Receipt Date − (Trans. Date + Credit Days); for GL Group "OVR Receivable" the base is the
  // arrival (ATA, else ETA, else Trans. Date), the AR page's rule. More than LATE_DAYS → that shipment's GP is taken off.
  // GL Groups "INT Receivable" and "ASC Receivable" (INC_SKIP_GL) never take a shipment off a sales rep: their outstanding amount doesn't
  // put the shipment in "Jobs having O/S Amt" and its late payment doesn't put it in "paid more than 30 days overdue".
  // Other GL groups of the same shipment still count as before.
  const isInt = (d) => !keepInt && INC_SKIP_GL.indexOf(String(d["GL Group Name"] || "").trim().toLowerCase()) > -1;
  let intSkipped = 0;
  const inv = {};
  for (const d of docs) {
    if (d._paid || isInt(d)) continue;
    const txn = String(d.txnNo || "").trim(), org = String(d.customer || "").trim();
    if (!txn || !org) continue;
    const k = org + "\u0001" + txn;
    const x = inv[k] || (inv[k] = { open: false, rd: null, base: null, cd: 0, bill: 0, refs: {}, txn, org });
    const o = num(d.outstanding !== undefined ? d.outstanding : d.Outstanding !== undefined ? d.Outstanding : d["Outstanding (INR)"]);
    if (o > 0) x.open = true;
    const rd = dayNo(d["Receipt Date"]);
    if (rd !== null && (x.rd === null || rd > x.rd)) x.rd = rd;
    if (x.base === null) {
      const td = dayNo(d.transDate);
      const ovr = String(d["GL Group Name"] || "").trim().toLowerCase() === "ovr receivable";
      const arr = ovr ? (dayNo(d.ATA) !== null ? dayNo(d.ATA) : dayNo(d.eta)) : null;
      x.base = arr !== null ? arr : td;
      x.cd = num(d.creditDays);
    }
    x.bill = Math.max(x.bill, num(d.billAmt));
    eachRef(d, (r) => { x.refs[r] = true; });
  }
  let paidInvoices = 0;
  const lateWhy = {};
  for (const k in inv) {
    const x = inv[k];
    if (x.open || x.rd === null || x.base === null || !(x.bill > 0)) continue;
    paidInvoices++;
    const days = x.rd - x.base - (x.cd || 0);
    if (days > LATE_DAYS) Object.keys(x.refs).forEach((r) => {
      if (!(lateRefs[r] >= days)) { lateRefs[r] = days; lateWhy[r] = { txn: x.txn, customer: x.org, days }; }
    });
  }

  for (const d of docs) {
    if (isInt(d)) { intSkipped++; continue; }
    if (d._paid) {
      paidDocs++;
      const days = num(d.paidOverdueDays);
      if (days > LATE_DAYS) eachRef(d, (k) => { lateRefs[k] = Math.max(lateRefs[k] || 0, days); });
      continue;
    }
    const raw = d.outstanding !== undefined ? d.outstanding
      : d.Outstanding !== undefined ? d.Outstanding
      : d["Outstanding (INR)"];
    if (!(num(raw) > 0)) continue;
    eachRef(d, (k) => { refs[k] = true; });
  }

  // Paid-invoice rows in the whole collection (any batch, with or without a Ref No) — shows whether the
  // updated AR sync has run at all
  const paidAll = await col.countDocuments({ _paid: true });
  const total = await col.countDocuments({});

  // Nothing found → report which fields the collection does have, so a wrong field name is easy to spot
  let fields = null;
  if (!docs.length) {
    const one = await col.findOne({});
    fields = one ? Object.keys(one).filter((k) => k.charAt(0) !== "_") : [];
  }

  const data = {
    success: true,
    asOn: meta ? meta.asOn || null : null,
    pushedAt: meta ? meta.pushedAt || null : null, // when the AR sync last finished a push
    docsWithRef: docs.length,
    refs: Object.keys(refs),
    lateDays: LATE_DAYS,
    lateRefs,
    paidDocs: paidDocs + paidInvoices, // fully paid invoices found (0 = the AR data has no paid invoices)
    paidInvoices,
    paidAll,
    total,
    batch: key,
    fields,
    intSkipped, // AR rows of GL Groups INT / ASC Receivable, left out of both lists
    skipGl: INC_SKIP_GL,
  };
  data.lateWhy = lateWhy;
  if (!keepInt) cache = { key, time: Date.now(), data };
  return data;
}

// ─────────────────────────────────────────────────────────────────
//  Payout runs and the shipment ledger
//
//  incentive_runs    one document per run (a quarter): the rules used, every rep's numbers, checks, totals
//  incentive_ledger  one entry per shipment (Shipment No + Core/Cross + rep) per run, never edited:
//                      paid     incentive given in this run (released = held earlier, clean now)
//                      held     not paid yet (FL not done / O/S amount), looked at again by the next run
//                      removed  never paid (rep below 75% that quarter, or paid more than 30 days overdue)
//                      already  skipped: an earlier run already paid or removed it (prevRun says which)
//  Rules (user, 17-Nov-2026): below 75% → removed for good; a held shipment is paid once clean if the rep was
//  eligible in its own quarter (it is only held when they were); a payout is final, later GP changes are ignored.
//
//  Trial runs never count as paid for a real (final) run. They do see earlier trial quarters, so a chain of
//  trials (Q1, then Q2…) shows releases and "already paid" exactly as real runs would. Running a trial again
//  for the same quarter replaces it.
//  The database itself refuses a second closed (paid / removed) entry for the same shipment in final runs, and a
//  second final run for the same quarter. Final runs stay switched off until FINAL_ENABLED is set.
// ─────────────────────────────────────────────────────────────────
const RUNS = "incentive_runs";
const LEDGER = "incentive_ledger";
const FINAL_ENABLED = true;  // final runs come only from a locked quarter's frozen data, and only on production
let indexesReady = false;

async function ensureIndexes(db) {
  if (indexesReady) return;
  const L = db.collection(LEDGER), R = db.collection(RUNS);
  await L.createIndex({ key: 1 }, { unique: true, partialFilterExpression: { closed: true }, name: "one_closed_final_entry_per_shipment" });
  await L.createIndex({ runId: 1 });
  await L.createIndex({ s: 1 });
  await L.createIndex({ base: 1, mode: 1 });
  await R.createIndex({ quarter: 1 }, { unique: true, partialFilterExpression: { final: true }, name: "one_final_run_per_quarter" });
  indexesReady = true;
}

// core = Sea Export / Import (GP); cross = Air (kgs) and tank = ISO Tank (TEUs) when rules.unitParts is set (runs from
// 27-Nov-2026; before that cross was every non-core LOB on GP); other = GENERAL etc., never paid (unit-part runs only)
const PARTS = ["core", "cross", "tank", "other"];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const qOk = (q) => /^FY\d{2}-Q[1-4]$/.test(String(q || ""));

// Entries of earlier runs a new run has to respect: finals only for a final run; finals + trials of earlier
// quarters for a trial run
async function priorEntries(db, quarter, mode) {
  const runs = await db.collection(RUNS)
    .find(mode === "final" ? { final: true, superseded: { $ne: true }, quarter: { $lt: quarter } } : { superseded: { $ne: true }, quarter: { $lt: quarter } }, { projection: { _id: 1, quarter: 1, label: 1, final: 1 } })
    .sort({ quarter: 1 }).toArray();
  if (!runs.length) return { runs, byKey: {}, closedShip: {} };
  const runInfo = {};
  runs.forEach((r) => { runInfo[r._id] = r; });
  const entries = await db.collection(LEDGER)
    .find({ runId: { $in: runs.map((r) => r._id) }, status: { $ne: "already" } },
      { projection: { _id: 0, runId: 1, key: 1, base: 1, s: 1, rep: 1, zone: 1, part: 1, month: 1, gp: 1, q: 1, status: 1, why: 1, customer: 1, fromRun: 1, fromLabel: 1 } })
    .toArray();
  entries.sort((a, b) => (runInfo[a.runId].quarter < runInfo[b.runId].quarter ? -1 : 1));
  const byKey = {};       // key → its latest entry (held / paid / removed)
  const closedShip = {};  // Shipment No + part → the run that paid or removed it (any rep)
  for (const e of entries) {
    e.runLabel = runInfo[e.runId].label;
    byKey[e.key] = e;
    if ((e.status === "paid" || e.status === "removed") && e.base) closedShip[e.base] = { runId: e.runId, label: e.runLabel, status: e.status };
  }
  return { runs, byKey, closedShip };
}

// GET action=incentiveHeld&quarter=FY27-Q3&mode=trial → shipments still held from earlier runs (the page sends back
// their current state with the new run)
async function incentiveHeld(db, q) {
  const quarter = String(q.quarter || ""), mode = q.mode === "final" ? "final" : "trial";
  if (!qOk(quarter)) return { status: 400, json: { success: false, error: "quarter like FY27-Q2 required" } };
  const { byKey } = await priorEntries(db, quarter, mode);
  const held = Object.values(byKey).filter((e) => e.status === "held").map((e) => ({ key: e.key, s: e.s, part: e.part, rep: e.rep }));
  return { status: 200, json: { success: true, held } };
}

// POST action=incentiveRunSave
//  { quarter:"FY27-Q2", label:"Q2 FY27", months:[…], mode:"trial", asOn, arPaidDocs, by:{name,email}, rules:{…},
//    reps:[{ rep, zone, noTarget, core:{gp,tgt}, cross:{gp,tgt} }],
//    ships:[{ s, rep, zone, part, month, gp, customer, why }],   // this quarter, one per Shipment No + part + rep
//    recheck:{ key: { why } | { missing:true } },              // shipments held earlier, as they stand now
//    checks:{ spGp, unassignedGp, unassignedRows } }
async function incentiveRunSave(db, body) {
  const quarter = String(body.quarter || "");
  let mode = body.mode === "final" ? "final" : "trial";
  if (!qOk(quarter)) return { status: 400, json: { success: false, error: "quarter like FY27-Q2 required" } };
  // Quarter lock: nothing before the first quarter; once a quarter is locked only the one run worked out from its
  // frozen data is accepted (final on production, a trial copy anywhere else), and only once
  if (qIdx(quarter) < qIdx(INC_LOCK.firstQuarter))
    return { status: 403, json: { success: false, error: "The incentive calculator starts with " + INC_LOCK.firstQuarter + "; earlier quarters can't be run" } };
  const lk = await incentiveLockState(db, quarter);
  if (lk.locked) {
    if (!lk.frozen) return { status: 423, json: { success: false, error: quarter + " is locked; waiting for the server to freeze its data" } };
    if (!body.snapshotId || body.snapshotId !== lk.frozen.snapId)
      return { status: 423, json: { success: false, error: quarter + " is locked (frozen " + new Date(lk.frozen.frozenAt).toISOString() + "); its numbers can no longer be changed" } };
    if (await db.collection(RUNS).findOne({ snapshotId: body.snapshotId, superseded: { $ne: true } }, { projection: { _id: 1 } }))
      return { status: 409, json: { success: false, error: "The run for this frozen quarter is already saved" } };
    mode = lockEnv() === "production" ? "final" : "trial";
  } else if (body.snapshotId) {
    return { status: 400, json: { success: false, error: quarter + " isn't locked yet" } };
  }
  if (mode === "final" && (!FINAL_ENABLED || process.env.VERCEL_ENV !== "production"))
    return { status: 403, json: { success: false, error: "Final payout runs are switched off until the Incentive % and the paid-late data are in. Trial runs only." } };
  const reps = Array.isArray(body.reps) ? body.reps : [], ships = Array.isArray(body.ships) ? body.ships : [];
  if (!reps.length) return { status: 400, json: { success: false, error: "No reps in the run" } };
  await ensureIndexes(db);
  const rules = Object.assign({ minAchv: 75, feePct: 0.15, lateDays: LATE_DAYS, rates: null, coreLobs: ["SEA EXPORT", "SEA IMPORT"] }, body.rules || {});
  // Sales rep rate by GP% tier: 75%–99.99% → t1, 100% and above → t2 (per part, on that part's GP ÷ GP Target)
  const salesRate = rules.rates && rules.rates.sales;
  // Cross Sales - Air / - Tank: { unit, per (₹ per unit), minAchv }. Paid on units, no fees, no surplus.
  const UP = rules.unitParts || null;
  const minFor = (p) => (UP && UP[p] ? UP[p].minAchv : rules.minAchv);

  // Rep eligibility per part: GP ÷ GP Target, rounded as the page shows it, at least minAchv
  const repInfo = {};
  for (const r of reps) {
    const x = repInfo[r.rep] = { rep: r.rep, zone: r.zone || "", noTarget: !!r.noTarget };
    // Cross Sales - Air / - Tank with eligOn "core": eligible on the Core GP% (Core GP ÷ Target GP), not their own GP
    const coreTgt = r2(r.core && r.core.tgt), corePct = coreTgt > 0 ? Math.round((r2(r.core && r.core.gp) / coreTgt) * 100) : null;
    for (const p of PARTS) {
      const gp = r2(r[p] && r[p].gp), tgt = r2(r[p] && r[p].tgt);
      const pct = UP && UP[p] && UP[p].eligOn === "core" ? corePct : tgt > 0 ? Math.round((gp / tgt) * 100) : null;
      x[p] = { gp, tgt, pct, elig: !x.noTarget && pct !== null && pct >= minFor(p) && !(UP && p === "other"),
        paid: 0, released: 0, held: 0, removed: 0, removedBelow: 0, removedLate: 0, already: 0, heldFl: 0, heldOs: 0, shipGp: 0, paidQ: 0, shipQ: 0 };
    }
  }

  const prior = await priorEntries(db, quarter, mode);
  const runId = quarter + ":" + mode + ":" + Date.now();
  const label = String(body.label || quarter);
  const now = new Date();
  const out = [];
  const seen = {};
  const add = (e) => { out.push(Object.assign({ runId, quarter, mode, at: now }, e)); };
  const repPart = (rep, part) => (repInfo[rep] || (repInfo[rep] = { rep, zone: "", noTarget: true, core: null, cross: null }))[part]
    || (repInfo[rep][part] = { gp: 0, tgt: 0, pct: null, elig: false, paid: 0, released: 0, held: 0, removed: 0, removedBelow: 0, removedLate: 0, already: 0, heldFl: 0, heldOs: 0, shipGp: 0, paidQ: 0, shipQ: 0 });

  // 1. Shipments held by an earlier run: paid now if clean, removed if it turned out paid late, else still held
  const recheck = body.recheck || {};
  for (const key of Object.keys(prior.byKey)) {
    const h = prior.byKey[key];
    if (h.status !== "held") continue;
    seen[key] = true;
    const now2 = recheck[key] || { missing: true };
    const P = repPart(h.rep, h.part);
    const base = { key: h.key, base: h.base, s: h.s, rep: h.rep, zone: h.zone, part: h.part, month: h.month, gp: h.gp, q: h.q || 0, customer: h.customer,
      fromRun: h.fromRun || h.runId, fromLabel: h.fromLabel || h.runLabel };
    if (prior.closedShip[h.base]) { add(Object.assign(base, { status: "already", why: "already", prevRun: prior.closedShip[h.base] })); continue; }
    if (now2.missing) { P.held += h.gp; add(Object.assign(base, { status: "held", why: h.why, note: "Not in the current shipment data" })); continue; }
    if (now2.why === "late") { P.removed += h.gp; P.removedLate += h.gp; add(Object.assign(base, { status: "removed", why: "late", closed: mode === "final" })); continue; }
    if (now2.why === "fl" || now2.why === "unpaid") { P.held += h.gp; if (now2.why === "fl") P.heldFl += h.gp; else P.heldOs += h.gp; add(Object.assign(base, { status: "held", why: now2.why })); continue; }
    P.paid += h.gp; P.released += h.gp; P.paidQ += h.q || 0;
    add(Object.assign(base, { status: "paid", why: null, released: true, closed: mode === "final" }));
  }

  // 2. This quarter's shipments
  let shipGp = 0;
  for (const x of ships) {
    const part = PARTS.indexOf(x.part) > -1 ? x.part : "core";
    const s = String(x.s || "").trim().toUpperCase();
    const rep = String(x.rep || "");
    const base = s ? s + "|" + part : null;
    const key = s ? base + "|" + rep : "NOREF|" + (x.month || "") + "|" + part + "|" + rep;
    if (seen[key]) continue; // released above (its date moved into this quarter)
    seen[key] = true;
    const gp = r2(x.gp), q = r2(x.q);
    shipGp += gp;
    const P = repPart(rep, part);
    P.shipGp += gp; P.shipQ += q;
    const e = { key, base, s: s || null, rep, zone: x.zone || (repInfo[rep] && repInfo[rep].zone) || "", part, month: x.month || "", gp, q,
      customer: x.customer || "", fromRun: runId, fromLabel: label };
    if (base && prior.closedShip[base]) { P.already += gp; add(Object.assign(e, { status: "already", why: "already", prevRun: prior.closedShip[base] })); continue; }
    if (UP && part === "other") { P.removed += gp; add(Object.assign(e, { status: "removed", why: "nopart", closed: mode === "final" })); continue; }
    if (!P.elig) { P.removed += gp; P.removedBelow += gp; add(Object.assign(e, { status: "removed", why: "below", closed: mode === "final" })); continue; }
    if (x.why === "late") { P.removed += gp; P.removedLate += gp; add(Object.assign(e, { status: "removed", why: "late", closed: mode === "final" })); continue; }
    if (x.why === "fl" || x.why === "unpaid") { P.held += gp; if (x.why === "fl") P.heldFl += gp; else P.heldOs += gp; add(Object.assign(e, { status: "held", why: x.why })); continue; }
    P.paid += gp; P.paidQ += q;
    add(Object.assign(e, { status: "paid", why: null, closed: mode === "final" }));
  }

  // 3. Per rep: the base paid on = paid GP; fees 15% of it (when positive); final = what is left.
  //    rules.surplusBar (runs from 26-Nov-2026): incentive = rate × (final − bar × GP Target), bar = t1 at
  //    75–99.99% GP%, t2 at 100%+ (75% / 100% until 25-Dec-2026, 75% / 75% since); 0 or negative pays nothing. Without it (older runs): rate × final.
  const repsOut = Object.values(repInfo).map((x) => {
    for (const p of PARTS) {
      const P = x[p];
      if (!P) continue;
      ["paid", "released", "held", "removed", "removedBelow", "removedLate", "already", "heldFl", "heldOs", "shipGp", "paidQ", "shipQ"].forEach((k) => { P[k] = r2(P[k]); });
      // Cross Sales - Air / - Tank: final = units paid on (kgs / TEUs), incentive = ₹per × units; other: nothing
      const U = UP && UP[p];
      if (UP && (U || p === "other")) {
        P.unit = U ? U.unit : null; P.fee = 0; P.final = U ? P.paidQ : 0;
        P.rate = U && P.elig && P.tgt > 0 ? U.per : null;
        P.incentive = P.rate == null ? null : r2(Math.max(0, P.final) * P.rate);
        P.gap = r2(P.gp - P.shipGp);
        continue;
      }
      P.fee = r2(Math.max(0, P.paid) * rules.feePct);
      P.final = r2(P.paid - P.fee);
      P.rate = salesRate && P.elig && P.tgt > 0 ? (P.gp / P.tgt >= 1 ? salesRate.t2 : salesRate.t1) : null;
      const SB = rules.surplusBar;
      if (SB && P.rate != null) {
        P.bar = r2((P.gp / P.tgt >= 1 ? SB.t2 : SB.t1) * P.tgt);
        P.surplus = r2(P.final - P.bar);
      }
      P.incentive = P.rate == null ? null : r2(Math.max(0, SB ? P.surplus : P.final) * P.rate / 100);
      // Every rupee of the rep's GP this quarter is in exactly one bucket
      P.gap = r2(P.gp - P.shipGp);
    }
    return x;
  });

  // 4. Checks
  const tot = { paid: 0, released: 0, held: 0, removed: 0, already: 0, fee: 0, final: 0, gp: 0, incentive: 0 };
  const count = { paid: 0, held: 0, removed: 0, already: 0, released: 0 };
  repsOut.forEach((x) => PARTS.forEach((p) => { const P = x[p]; if (!P) return; ["paid", "released", "held", "removed", "already", "fee", "final", "gp", "incentive"].forEach((k) => { if (k === "final" && P.unit) return; tot[k] += P[k] || 0; }); }));
  Object.keys(tot).forEach((k) => { tot[k] = r2(tot[k]); });
  out.forEach((e) => { count[e.status]++; if (e.released) count.released++; });
  const c = body.checks || {};
  const repGaps = repsOut.flatMap((x) => PARTS.filter((p) => x[p] && Math.abs(x[p].gap) > 1).map((p) => ({ rep: x.rep, part: p, gap: x[p].gap })));
  const checks = {
    spGp: r2(c.spGp), repGp: tot.gp, shipGp: r2(shipGp),
    unassignedGp: r2(c.unassignedGp), unassignedRows: c.unassignedRows || 0,
    repGaps: repGaps.slice(0, 50), repGapCount: repGaps.length,
    paidDataMissing: !(Number(body.arPaidDocs) > 0),
    rateMissing: !salesRate,
  };
  checks.gpMatches = Math.abs(checks.spGp - checks.repGp) <= 1 && repGaps.length === 0;
  checks.ok = checks.gpMatches && !checks.paidDataMissing && !checks.rateMissing;
  if (mode === "final" && !checks.ok) return { status: 409, json: { success: false, error: "Checks failed, run not saved", checks } };

  const run = {
    _id: runId, quarter, label, mode, final: mode === "final", months: body.months || [], at: now,
    by: body.by || null, env: process.env.VERCEL_ENV || "local", asOn: body.asOn || null, rules, checks, totals: tot, counts: count,
    reps: repsOut, snapshotId: body.snapshotId || null, locked: !!lk.locked,
  };
  // A trial run for the same quarter replaces the earlier one
  if (mode === "trial") {
    const old = await db.collection(RUNS).find({ quarter, mode: "trial" }, { projection: { _id: 1 } }).toArray();
    if (old.length) {
      const ids = old.map((o) => o._id);
      await db.collection(LEDGER).deleteMany({ runId: { $in: ids } });
      await db.collection(RUNS).deleteMany({ _id: { $in: ids } });
    }
  }
  if (out.length) {
    for (let i = 0; i < out.length; i += 2000) await db.collection(LEDGER).insertMany(out.slice(i, i + 2000), { ordered: true });
  }
  await db.collection(RUNS).insertOne(run);
  return { status: 200, json: { success: true, runId, counts: count, totals: tot, checks } };
}

// GET action=incentiveRuns → every run, without the per-rep detail
async function incentiveRuns(db) {
  const runs = await db.collection(RUNS).find({}, { projection: { reps: 0 } }).sort({ quarter: -1, at: -1 }).toArray();
  return { status: 200, json: { success: true, runs, finalEnabled: FINAL_ENABLED } };
}

// GET action=incentiveRun&id=… → the run with its reps and every shipment entry
async function incentiveRun(db, id) {
  const run = await db.collection(RUNS).findOne({ _id: String(id || "") });
  if (!run) return { status: 404, json: { success: false, error: "Run not found" } };
  const entries = await db.collection(LEDGER).find({ runId: run._id }, { projection: { _id: 0, runId: 0, quarter: 0, mode: 0, at: 0, closed: 0 } }).toArray();
  return { status: 200, json: { success: true, run, entries } };
}

// GET action=incentiveShipment&s=SH… → that shipment's story across every run
async function incentiveShipment(db, s) {
  const key = refKey(s);
  if (!key) return { status: 400, json: { success: false, error: "Shipment No required" } };
  const entries = await db.collection(LEDGER).find({ s: key }, { projection: { _id: 0, closed: 0 } }).sort({ quarter: 1, at: 1 }).toArray();
  const ids = [...new Set(entries.map((e) => e.runId))];
  const runs = ids.length ? await db.collection(RUNS).find({ _id: { $in: ids } }, { projection: { label: 1, mode: 1, at: 1 } }).toArray() : [];
  const info = {};
  runs.forEach((r) => { info[r._id] = r; });
  entries.forEach((e) => { const r = info[e.runId]; e.runLabel = r ? r.label : e.runId; e.runMode = r ? r.mode : ""; });
  return { status: 200, json: { success: true, s: key, entries } };
}

// POST action=incentiveRunDelete { id } → trial runs only
async function incentiveRunDelete(db, body) {
  const id = String((body && body.id) || "");
  const run = await db.collection(RUNS).findOne({ _id: id }, { projection: { mode: 1 } });
  if (!run) return { status: 404, json: { success: false, error: "Run not found" } };
  if (run.mode !== "trial") return { status: 403, json: { success: false, error: "Only trial runs can be deleted" } };
  await db.collection(LEDGER).deleteMany({ runId: id });
  await db.collection(RUNS).deleteOne({ _id: id });
  return { status: 200, json: { success: true } };
}

// ── Quarter lock ──────────────────────────────────────────────────
// A quarter's incentive is paid two quarters later (Q1 in Q3). It locks at the end of the quarter after it
// (Q1 FY27 → 30 Sep 2026, 23:59:59 IST). At that point the server freezes everything the Incentive pages are
// worked out from: the Sales Performance data (rep GP, targets, joining / exit dates, zones), every shipment row of
// the quarter (plus shipments still held from an earlier run) and the ar_outstanding O/S and paid-late lists.
// The pages then show that frozen copy with the same calculation, so the locked quarter never changes again.
// The lock moment is set here and nowhere else.
const INC_LOCK = {
  firstQuarter: "FY27-Q1",   // the calculator starts here: earlier quarters are never shown, run or frozen
  quartersAfterEnd: 1,       // locks at the end of this many quarters after the quarter itself ends
  tzMinutes: 330,            // IST
  overrides: {},             // one-off lock moments, e.g. { "FY27-Q2": "2027-01-05T23:59:59+05:30" }
};
const SNAPS = "incentive_snapshots", SNAP_PARTS = "incentive_snapshot_parts", SNAP_ROWS_PER_PART = 1000;
const QMON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
function qIdx(k) { const m = /^FY(\d{2})-Q([1-4])$/.exec(String(k || "")); return m ? (2000 + +m[1]) * 4 + (+m[2] - 1) : -1; }
function qKey(n) { return "FY" + String(Math.floor(n / 4)).slice(-2) + "-Q" + (n % 4 + 1); }
// First moment of a quarter (FY27 Q1 starts 1 Apr 2026, 00:00 IST), as a UTC time
function qStart(n) { const fy = Math.floor(n / 4), mi = 3 + (n % 4) * 3; return Date.UTC(fy - 1 + Math.floor(mi / 12), mi % 12, 1) - INC_LOCK.tzMinutes * 60000; }
function qMonths(k) { const n = qIdx(k), fy = Math.floor(n / 4), out = []; for (let i = 0; i < 3; i++) { const mi = 3 + (n % 4) * 3 + i, y = fy - 1 + Math.floor(mi / 12); out.push(QMON[mi % 12] + "-" + String(y).slice(-2)); } return out; }
function qLabel(k) { const n = qIdx(k); return "Q" + (n % 4 + 1) + " FY" + String(Math.floor(n / 4)).slice(-2); }
function lockAt(k) {
  if (INC_LOCK.overrides[k]) return new Date(INC_LOCK.overrides[k]);
  return new Date(qStart(qIdx(k) + 1 + INC_LOCK.quartersAfterEnd) - 1000);
}
// Production keeps the real locks; previews (staging) keep their own test copies in the same collections
function lockEnv() { return process.env.VERCEL_ENV === "production" ? "production" : "preview"; }
async function incentiveLockState(db, quarter) {
  const at = lockAt(quarter), env = lockEnv();
  const meta = await db.collection(SNAPS).findOne({ _id: env + "|" + quarter });
  return { quarter, label: qLabel(quarter), months: qMonths(quarter), lockAt: at, locked: Date.now() >= at.getTime(), env,
           firstQuarter: INC_LOCK.firstQuarter, frozen: meta || null };
}
// GET action=incentiveLock&quarter=FY27-Q1
async function incentiveLock(db, quarter) {
  quarter = String(quarter || "");
  if (!qOk(quarter)) return { status: 400, json: { success: false, error: "quarter like FY27-Q2 required" } };
  return { status: 200, json: Object.assign({ success: true }, await incentiveLockState(db, quarter)) };
}
// Quarters (from the first one) whose lock moment has passed
function incentiveDueQuarters(now) {
  const out = [], t = now || Date.now();
  for (let n = qIdx(INC_LOCK.firstQuarter); qStart(n) <= t; n++) { const k = qKey(n); if (lockAt(k).getTime() <= t) out.push(k); }
  return out;
}
// Shipment Nos still held by an earlier run (their rows are frozen too, so the next run can look at them again)
async function incentiveHeldShips(db, quarter) {
  const { byKey } = await priorEntries(db, quarter, lockEnv() === "production" ? "final" : "trial");
  const out = {};
  Object.values(byKey).forEach((e) => { if (e.status === "held" && e.s) out[e.s] = true; });
  return out;
}
// Store one quarter's frozen data. Parts first, the record last (its _id is env|quarter, so a second freeze for
// the same quarter fails and its parts are removed).
async function incentiveSnapshotFreeze(db, quarter, d) {
  const env = lockEnv(), id = env + "|" + quarter, snapId = id + "|" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  const sales = d.sales, rows = d.rows || [], ar = d.ar;
  const problems = [];
  if (!sales || !Array.isArray(sales.repsRaw) || !sales.repsRaw.length) problems.push("no Sales Performance data");
  if (!rows.length) problems.push("no shipment rows for the quarter");
  if (!ar || !ar.success || !Array.isArray(ar.refs)) problems.push("ar_outstanding didn't load");
  if (problems.length) return { status: 503, json: { success: false, quarter, error: "Not frozen: " + problems.join(", ") } };
  if (await db.collection(SNAPS).findOne({ _id: id })) return { status: 409, json: { success: false, quarter, error: "Already frozen" } };
  const P = db.collection(SNAP_PARTS);
  await P.createIndex({ snapId: 1, kind: 1, i: 1 });
  const parts = [{ _id: snapId + ":sales", snapId, kind: "sales", i: 0, data: sales }, { _id: snapId + ":ar", snapId, kind: "ar", i: 0, data: ar }];
  for (let i = 0, n = 0; i < rows.length; i += SNAP_ROWS_PER_PART, n++) parts.push({ _id: snapId + ":rows:" + n, snapId, kind: "rows", i: n, data: rows.slice(i, i + SNAP_ROWS_PER_PART) });
  try { for (const p of parts) await P.insertOne(p); }
  catch (e) { await P.deleteMany({ snapId }); throw e; }
  const months = qMonths(quarter);
  const meta = { _id: id, env, quarter, label: qLabel(quarter), months, snapId, lockAt: lockAt(quarter), frozenAt: new Date(),
    rowParts: parts.filter((p) => p.kind === "rows").length,
    counts: { reps: sales.repsRaw.length, rows: rows.length, quarterRows: rows.filter((r) => months.indexOf(r._ml) > -1).length,
              outRefs: ar.refs.length, lateRefs: Object.keys(ar.lateRefs || {}).length, paidInvoices: ar.paidInvoices || 0 },
    arAsOn: ar.asOn || null, arPushedAt: ar.pushedAt || null, salesPushedAt: sales.pushedAt || null };
  try { await db.collection(SNAPS).insertOne(meta); }
  catch (e) { await P.deleteMany({ snapId }); if (e && e.code === 11000) return { status: 409, json: { success: false, quarter, error: "Already frozen" } }; throw e; }
  return { status: 200, json: { success: true, quarter, snapshot: meta } };
}
// GET action=incentiveSnapshot&quarter=FY27-Q1&part=sales|ar|rows&i=0 → one piece of the frozen data
async function incentiveSnapshotPart(db, q) {
  const quarter = String(q.quarter || ""), kind = String(q.part || ""), i = parseInt(q.i, 10) || 0;
  if (!qOk(quarter) || ["sales", "ar", "rows"].indexOf(kind) < 0) return { status: 400, json: { success: false, error: "quarter and part=sales|ar|rows required" } };
  const meta = await db.collection(SNAPS).findOne({ _id: lockEnv() + "|" + quarter });
  if (!meta) return { status: 404, json: { success: false, error: quarter + " isn't frozen" } };
  const doc = await db.collection(SNAP_PARTS).findOne({ snapId: meta.snapId, kind, i });
  if (!doc) return { status: 404, json: { success: false, error: "Missing frozen part " + kind + " " + i } };
  return { status: 200, json: { success: true, snapId: meta.snapId, data: doc.data } };
}
// POST action=incentiveSnapshotDelete { quarter, by } → staging only, Admin only: throw away a test freeze so it
// can be taken again. Never on production.
async function incentiveSnapshotDelete(db, body) {
  if (lockEnv() === "production") return { status: 403, json: { success: false, error: "A real lock can't be undone" } };
  if (!(await _isAdmin(db, _em(body && body.by)))) return { status: 403, json: { success: false, error: "Admins only" } };
  const quarter = String(body.quarter || "");
  const meta = await db.collection(SNAPS).findOne({ _id: "preview|" + quarter });
  if (!meta) return { status: 404, json: { success: false, error: "No test freeze for " + quarter } };
  await db.collection(SNAP_PARTS).deleteMany({ snapId: meta.snapId });
  await db.collection(SNAPS).deleteOne({ _id: meta._id });
  const runs = await db.collection(RUNS).find({ snapshotId: meta.snapId }, { projection: { _id: 1 } }).toArray();
  if (runs.length) { await db.collection(LEDGER).deleteMany({ runId: { $in: runs.map((r) => r._id) } }); await db.collection(RUNS).deleteMany({ _id: { $in: runs.map((r) => r._id) } }); }
  return { status: 200, json: { success: true } };
}
// POST action=incentiveSnapshotAdopt { quarter, by } → production only, Admin only, once per quarter: production takes
// staging's freeze of a quarter it hasn't frozen itself (user, 8-Dec-2026: Incentive went to production after Q1 FY27
// had locked, so production uses the data staging froze then, not the data on the day it went live). The frozen data
// is copied under production's own id (deleting staging's test freeze never touches it), with the original freeze time.
async function incentiveSnapshotAdopt(db, body) {
  if (lockEnv() !== "production") return { status: 403, json: { success: false, error: "Production only" } };
  if (!(await _isAdmin(db, _em(body && body.by)))) return { status: 403, json: { success: false, error: "Admins only" } };
  const quarter = String((body && body.quarter) || "");
  if (!qOk(quarter)) return { status: 400, json: { success: false, error: "quarter like FY27-Q1 required" } };
  const st = await incentiveLockState(db, quarter);
  if (!st.locked) return { status: 400, json: { success: false, error: quarter + " isn't locked yet" } };
  if (st.frozen) return { status: 409, json: { success: false, error: quarter + " is already frozen on production" } };
  const src = await db.collection(SNAPS).findOne({ _id: "preview|" + quarter });
  if (!src) return { status: 404, json: { success: false, error: "Staging has no freeze for " + quarter } };
  const id = "production|" + quarter, snapId = id + "|" + new Date(src.frozenAt).getTime() + "-adopted";
  const P = db.collection(SNAP_PARTS), parts = await P.find({ snapId: src.snapId }).toArray();
  if (parts.length !== 2 + (src.rowParts || 0)) return { status: 409, json: { success: false, error: "Staging's freeze is incomplete (" + parts.length + " parts)" } };
  try { for (const p of parts) await P.insertOne(Object.assign({}, p, { _id: snapId + String(p._id).slice(src.snapId.length), snapId })); }
  catch (e) { await P.deleteMany({ snapId }); throw e; }
  const meta = Object.assign({}, src, { _id: id, env: "production", snapId, adoptedFrom: src.snapId, adoptedAt: new Date(), adoptedBy: _em(body.by) });
  try { await db.collection(SNAPS).insertOne(meta); }
  catch (e) { await P.deleteMany({ snapId }); if (e && e.code === 11000) return { status: 409, json: { success: false, error: "Already frozen" } }; throw e; }
  return { status: 200, json: { success: true, quarter, snapshot: meta } };
}
// POST action=incentiveSnapshotIntFix { quarter, by } → staging only, Admin only, once per freeze: applies the
// INT / ASC Receivable rule (user, 10-Dec-2026; INC_SKIP_GL) to a quarter frozen before the rule existed. Can be run
// again when a GL Group is added to the list (it only ever takes more shipments out of the frozen lists). The frozen AR lists keep every
// shipment except the ones there only because of INT Receivable lines (worked out from today's AR data: the old rule
// minus the new one); the sales, shipment rows and everything else stay frozen. Then the quarter's payout run is redone.
async function incentiveSnapshotIntFix(db, body) {
  if (lockEnv() === "production") return { status: 403, json: { success: false, error: "Staging only" } };
  if (!(await _isAdmin(db, _em(body && body.by)))) return { status: 403, json: { success: false, error: "Admins only" } };
  const quarter = String((body && body.quarter) || "");
  if (!qOk(quarter)) return { status: 400, json: { success: false, error: "quarter like FY27-Q1 required" } };
  const meta = await db.collection(SNAPS).findOne({ _id: "preview|" + quarter });
  if (!meta) return { status: 404, json: { success: false, error: quarter + " isn't frozen on staging" } };
  const P = db.collection(SNAP_PARTS), part = await P.findOne({ snapId: meta.snapId, kind: "ar", i: 0 });
  if (!part || !part.data) return { status: 404, json: { success: false, error: "Missing frozen part ar 0" } };
  const done = (part.data.intFix && part.data.intFix.groups) || (part.data.intFix ? ["int receivable"] : []);
  if (INC_SKIP_GL.every((g) => done.indexOf(g) > -1)) return { status: 409, json: { success: false, error: "Already applied on " + new Date(part.data.intFix.at).toISOString() } };
  const oldRule = await incentiveOutstanding(db, true, true), newRule = await incentiveOutstanding(db, true);
  const keepO = new Set(newRule.refs), keepL = newRule.lateRefs || {};
  const intO = new Set(oldRule.refs.filter((r) => !keepO.has(r)));
  const intL = new Set(Object.keys(oldRule.lateRefs || {}).filter((r) => !(r in keepL)));
  const ar = Object.assign({}, part.data);
  const before = { refs: (ar.refs || []).length, lateRefs: Object.keys(ar.lateRefs || {}).length };
  ar.refs = (ar.refs || []).filter((r) => !intO.has(r));
  ar.lateRefs = Object.assign({}, ar.lateRefs || {}); intL.forEach((r) => { delete ar.lateRefs[r]; });
  if (ar.lateWhy) { ar.lateWhy = Object.assign({}, ar.lateWhy); intL.forEach((r) => { delete ar.lateWhy[r]; }); }
  const fix = { at: new Date(), by: _em(body.by), arAsOn: newRule.asOn || null, groups: INC_SKIP_GL.slice(), earlier: part.data.intFix || null, before,
    after: { refs: ar.refs.length, lateRefs: Object.keys(ar.lateRefs).length } };
  ar.intFix = fix;
  await P.updateOne({ _id: part._id }, { $set: { data: ar } });
  await db.collection(SNAPS).updateOne({ _id: meta._id }, { $set: { "counts.outRefs": ar.refs.length, "counts.lateRefs": fix.after.lateRefs, intFix: fix } });
  const redo = await incentiveRedoRuns(db, quarter, "INT / ASC Receivable rule applied to the frozen AR data");
  return { status: 200, json: { success: true, quarter, intFix: fix, redo } };
}
// POST action=incentiveSnapshotRecredit { quarter, by, dryRun?, undo? } → staging only, Admin only (user, 2-Jan-2027):
// the quarter's frozen jobs are credited with TODAY's mapping (rep, zone), keeping every frozen value and the frozen
// AR data; the Sales Performance numbers of the quarter are rebuilt from those jobs (api/_inc_recredit.js), and the
// quarter's payout runs are redone. The old frozen copy is kept: undo:true goes back to it. loadLive() = today's data.
async function incentiveSnapshotRecredit(db, body, loadLive) {
  if (lockEnv() === "production") return { status: 403, json: { success: false, error: "Staging only" } };
  if (!(await _isAdmin(db, _em(body && body.by)))) return { status: 403, json: { success: false, error: "Admins only" } };
  const quarter = String((body && body.quarter) || "");
  if (!qOk(quarter)) return { status: 400, json: { success: false, error: "quarter like FY27-Q1 required" } };
  const meta = await db.collection(SNAPS).findOne({ _id: "preview|" + quarter });
  if (!meta) return { status: 404, json: { success: false, error: quarter + " isn't frozen on staging" } };
  const P = db.collection(SNAP_PARTS);
  if (body.undo) {
    const R = meta.recredit;
    if (!R || !R.from) return { status: 409, json: { success: false, error: "Nothing to undo" } };
    const old = await P.countDocuments({ snapId: R.from });
    if (old !== 2 + (R.fromRowParts || 0)) return { status: 409, json: { success: false, error: "The earlier frozen copy is incomplete" } };
    await db.collection(SNAPS).updateOne({ _id: meta._id }, { $set: { snapId: R.from, rowParts: R.fromRowParts, counts: R.fromCounts }, $unset: { recredit: "" }, $push: { recreditUndone: Object.assign({}, R, { undoneAt: new Date(), undoneBy: _em(body.by) }) } });
    const redo = await incentiveRedoRuns(db, quarter, "Re-credit with today's mapping undone");
    return { status: 200, json: { success: true, quarter, undone: true, snapId: R.from, redo } };
  }
  const part = async (kind, i) => { const d = await P.findOne({ snapId: meta.snapId, kind, i: i || 0 }); if (!d) throw new Error("Missing frozen part " + kind + " " + (i || 0)); return d.data; };
  const sales = await part("sales"), ar = await part("ar");
  let rows = [];
  for (let i = 0; i < (meta.rowParts || 0); i++) rows = rows.concat(await part("rows", i));
  const live = await loadLive();
  const X = require("./_inc_recredit");
  const rc = X.recreditRows(rows, live.allRows);
  const newSales = X.rebuildSales(live.salesData, sales, rc.rows, meta.months);
  const changes = Object.keys(rc.changes).map((k) => ({ move: k, jobs: rc.changes[k].jobs, gp: Math.round(rc.changes[k].gp) })).sort((a, b) => Math.abs(b.gp) - Math.abs(a.gp));
  const summary = { quarter, frozenAt: meta.frozenAt, jobs: rows.length, changed: rc.changed, keptAsFrozen: rc.kept, changes: changes.slice(0, 60),
    targetsFrom: newSales.recreditTargetsFrom || {}, reps: newSales.repsRaw.length };
  if (body.dryRun) return { status: 200, json: Object.assign({ success: true, dryRun: true }, summary) };
  if (!rc.changed) return { status: 409, json: Object.assign({ success: false, error: "Nothing to re-credit: today's mapping gives every job the same rep" }, summary) };
  delete newSales.recreditTargetsFrom;
  const snapId = "preview|" + quarter + "|" + Date.now() + "-recredit";
  const parts = [{ _id: snapId + ":sales", snapId, kind: "sales", i: 0, data: newSales }, { _id: snapId + ":ar", snapId, kind: "ar", i: 0, data: ar }];
  for (let i = 0, n = 0; i < rc.rows.length; i += SNAP_ROWS_PER_PART, n++) parts.push({ _id: snapId + ":rows:" + n, snapId, kind: "rows", i: n, data: rc.rows.slice(i, i + SNAP_ROWS_PER_PART) });
  try { for (const p of parts) await P.insertOne(p); }
  catch (e) { await P.deleteMany({ snapId }); throw e; }
  const rowParts = parts.filter((p) => p.kind === "rows").length;
  const counts = Object.assign({}, meta.counts, { reps: newSales.repsRaw.length });
  const recredit = { at: new Date(), by: _em(body.by), from: meta.recredit ? meta.recredit.from : meta.snapId,
    fromRowParts: meta.recredit ? meta.recredit.fromRowParts : meta.rowParts, fromCounts: meta.recredit ? meta.recredit.fromCounts : meta.counts,
    mappingAt: live.salesData.pushedAt || null, changed: rc.changed, changes: changes.slice(0, 60) };
  await db.collection(SNAPS).updateOne({ _id: meta._id }, { $set: { snapId, rowParts, counts, recredit } });
  const redo = await incentiveRedoRuns(db, quarter, "Frozen jobs re-credited with today's mapping");
  return { status: 200, json: Object.assign({ success: true, snapId, redo }, summary) };
}
// POST action=incentiveRunRestore { runId, by } → staging only, Admin only: undoes a staging redo that wrongly marked a
// production run superseded (only if production has no other active run for that frozen quarter).
async function incentiveRunRestore(db, body) {
  if (lockEnv() === "production") return { status: 403, json: { success: false, error: "Staging only" } };
  if (!(await _isAdmin(db, _em(body && body.by)))) return { status: 403, json: { success: false, error: "Admins only" } };
  const run = await db.collection(RUNS).findOne({ _id: String((body && body.runId) || "") }, { projection: { reps: 0 } });
  if (!run) return { status: 404, json: { success: false, error: "No such run" } };
  if (run.env !== "production" || !run.superseded || !String(run.snapshotId || "").startsWith("production|"))
    return { status: 409, json: { success: false, error: "Only a superseded production run can be restored" } };
  if (await db.collection(RUNS).findOne({ snapshotId: run.snapshotId, superseded: { $ne: true } }, { projection: { _id: 1 } }))
    return { status: 409, json: { success: false, error: "Production already has an active run for this frozen quarter" } };
  await db.collection(RUNS).updateOne({ _id: run._id }, { $unset: { superseded: "", supersededAt: "", supersededWhy: "" } });
  return { status: 200, json: { success: true, runId: run._id } };
}

// ── Who can see the Incentive Summary tab ─────────────────────────
// One settings document holds the e-mails that were granted access. Admins always have access and are the
// only ones who can change the list (checked against ocean_users, not what the browser says the role is).
const SETTINGS = "incentive_settings", ACCESS_ID = "summaryAccess";
// Who sees which Incentive tab: Summary (Admin always) and Targets (Admin only when ticked)
const ACCESS_IDS = { summary: "summaryAccess", targets: "targetsAccess" };
function _accessKind(k) { return k === "targets" ? "targets" : "summary"; }
function _em(v) { return String(v || "").toLowerCase().trim(); }
async function _isAdmin(db, email) {
  if (!email) return false;
  const u = await db.collection("ocean_users").findOne({ email: email, isActive: { $ne: false } }, { projection: { role: 1 } });
  return !!u && String(u.role || "").toLowerCase().trim() === "admin";
}
async function incentiveAccess(db, kind) {
  const d = await db.collection(SETTINGS).findOne({ _id: ACCESS_IDS[_accessKind(kind)] });
  return { status: 200, json: { success: true, emails: (d && d.emails) || [], roles: (d && d.roles) || [], updatedBy: (d && d.updatedBy) || null, updatedAt: (d && d.updatedAt) || null } };
}
async function incentiveAccessSave(db, body) {
  const by = _em(body && body.by);
  const kind = _accessKind(body && body.kind);
  if (!(await _isAdmin(db, by))) return { status: 403, json: { success: false, error: "Only an Admin can change who sees this" } };
  const seen = {}, emails = [];
  (Array.isArray(body.emails) ? body.emails : []).forEach(function (e) {
    e = _em(e);
    if (e && /^[^@\s]+@[^@\s]+$/.test(e) && !seen[e]) { seen[e] = 1; emails.push(e); }
  });
  // Roles (as set in the Admin Panel): everyone with one of these roles sees the Summary. Admin always does.
  const rSeen = {}, roles = [];
  (Array.isArray(body.roles) ? body.roles : []).forEach(function (r) {
    r = String(r == null ? "" : r).trim(); const k = r.toLowerCase();
    if (r && r.length <= 40 && (k !== "admin" || kind === "targets") && !rSeen[k]) { rSeen[k] = 1; roles.push(r); }
  });
  const updatedAt = new Date();
  await db.collection(SETTINGS).updateOne({ _id: ACCESS_IDS[kind] }, { $set: { emails: emails, roles: roles, updatedBy: by, updatedAt: updatedAt } }, { upsert: true });
  return { status: 200, json: { success: true, emails: emails, roles: roles, updatedBy: by, updatedAt: updatedAt } };
}

// The one payout run of a frozen quarter, worked out on the server (nightly job, straight after the freeze) from
// the frozen data with the page's own calculation (_incentive_engine.js). Final on production, trial elsewhere.
// Saved once: a quarter whose frozen data already has its run is skipped.
async function incentiveRunFromSnapshot(db, quarter, dryRun) {
  const st = await incentiveLockState(db, quarter);
  if (!st.frozen) return { status: 409, json: { success: false, error: quarter + " isn't frozen yet" } };
  const done = await db.collection(RUNS).findOne({ snapshotId: st.frozen.snapId, superseded: { $ne: true } }, { projection: { _id: 1 } });
  if (done && !dryRun) return { status: 200, json: { success: true, already: true, runId: done._id } };
  const snapId = st.frozen.snapId;
  const part = async (kind, i) => {
    const doc = await db.collection(SNAP_PARTS).findOne({ snapId, kind, i: i || 0 });
    if (!doc) throw new Error("Missing frozen part " + kind + " " + (i || 0));
    return doc.data;
  };
  const sales = await part("sales"), ar = await part("ar");
  let rows = [];
  for (let i = 0; i < (st.frozen.rowParts || 0); i++) rows = rows.concat(await part("rows", i));
  const mode = lockEnv() === "production" ? "final" : "trial";
  const h = await incentiveHeld(db, { quarter, mode });
  const targets = await db.collection(TARGETS).find({}).toArray();   // the Targets tab (today's, editable any time)
  const body = require("./_incentive_engine").buildRunFromFrozen(st, { sales, ar, rows, targets }, h.json.held || []);
  body.mode = mode; body.snapshotId = snapId; body.by = { name: "Nightly server job", email: "" };
  if (dryRun) return { status: 200, json: { success: true, dryRun: true, quarter, snapshotId: snapId, reps: body.reps.length, ships: body.ships.length, checks: body.checks, asOn: body.asOn } };
  return incentiveRunSave(db, body);
}

// ── Targets tab ──────────────────────────────────────────────────
// GP targets set on the Incentive Targets tab, used ONLY by the Incentive pages and payout runs (Sales Performance
// keeps its own). One document per FY + rep / zone: { mAll (every month), qAll (every quarter), year } in INR, any
// may be blank (blank = the Sales Performance target). Editable any time; a change to a quarter that already has its payout
// run redoes that run and every later one (the earlier ones are kept, marked superseded).
const TARGETS = "incentive_targets", TARGET_LOG = "incentive_target_log";
async function _canTargets(db, email) {
  if (!email) return false;
  const u = await db.collection("ocean_users").findOne({ email: email, isActive: { $ne: false } }, { projection: { role: 1 } });
  const d = await db.collection(SETTINGS).findOne({ _id: ACCESS_IDS.targets });
  if (!d) return false;
  const role = String((u && u.role) || "").toLowerCase().trim();
  return (d.emails || []).indexOf(email) > -1 || (!!role && (d.roles || []).some((r) => String(r).toLowerCase().trim() === role));
}
async function incentiveTargets(db) {
  const targets = await db.collection(TARGETS).find({}).toArray();
  return { status: 200, json: { success: true, targets } };
}
// POST action=incentiveTargetSave { by, fy:"FY27", changes:[{ kind:"rep"|"zone", name, field:"month"|"quarter"|"year", value:number|null }] }
async function incentiveTargetSave(db, body) {
  const by = _em(body && body.by);
  if (!(await _canTargets(db, by))) return { status: 403, json: { success: false, error: "You don't have access to the Targets tab" } };
  const fy = String((body && body.fy) || "");
  if (!/^FY\d\d$/.test(fy)) return { status: 400, json: { success: false, error: "fy like FY27 required" } };
  const changes = Array.isArray(body.changes) ? body.changes : [];
  if (!changes.length) return { status: 400, json: { success: false, error: "No changes" } };
  // Monthly (every month), Quarterly (every quarter), Yearly: each covers the whole year
  const qOfField = (f) => (f === "year" || f === "quarter" || f === "month" ? [1, 2, 3, 4] : null);
  const now = new Date(), touched = {}, log = [];
  for (const c of changes) {
    const kind = c && c.kind === "zone" ? "zone" : c && c.kind === "rep" ? "rep" : null;
    const name = String((c && c.name) || "").trim(), field = String((c && c.field) || "");
    const v = c && c.value == null ? null : Number(c.value);
    const qs = qOfField(field);
    if (!kind || !name || name.length > 160 || !qs || (v !== null && !(isFinite(v) && v >= 0)))
      return { status: 400, json: { success: false, error: "Bad change: " + JSON.stringify(c).slice(0, 200) } };
    const id = fy + "|" + kind + "|" + name;
    const path = field === "year" ? "year" : field === "quarter" ? "qAll" : "mAll";
    const old = await db.collection(TARGETS).findOne({ _id: id });
    const from = !old ? null : old[path];
    const upd = v === null ? { $unset: { [path]: "" }, $set: { fy, kind, name, updatedBy: by, updatedAt: now } }
      : { $set: { [path]: Math.round(v * 100) / 100, fy, kind, name, updatedBy: by, updatedAt: now } };
    await db.collection(TARGETS).updateOne({ _id: id }, upd, { upsert: true });
    log.push({ at: now, by, fy, kind, name, field, from: from == null ? null : from, to: v === null ? null : Math.round(v * 100) / 100 });
    qs.forEach((q) => { touched[fy + "-Q" + q] = true; });
  }
  if (log.length) await db.collection(TARGET_LOG).insertMany(log);
  // Payout runs already made for a changed quarter (and every one after it) are redone with the new targets
  const first = Object.keys(touched).sort()[0];
  const redo = await incentiveRedoRuns(db, first, "Targets changed by " + by);
  return { status: 200, json: { success: true, saved: log.length, quarters: Object.keys(touched).sort(), redo } };
}
// Redo the payout runs of fromQuarter and every later frozen quarter that already has one (quarter order, stops at
// the first failure; the nightly job finishes any left without a run)
async function incentiveRedoRuns(db, fromQuarter, why) {
  const out = [];
  const due = incentiveDueQuarters().filter((q) => q >= fromQuarter);
  let started = false;
  for (const quarter of due) {
    const st = await incentiveLockState(db, quarter);
    if (!st.frozen) break;
    // Only this environment's runs: staging (preview) and production share the collection (bug found 10-Dec-2026,
    // a staging redo had marked production's final run superseded)
    const envQ = lockEnv() === "production" ? "production" : { $ne: "production" };
    const active = await db.collection(RUNS).find({ quarter, superseded: { $ne: true }, env: envQ }, { projection: { _id: 1 } }).toArray();
    if (!active.length && !started) continue;   // never paid out: nothing to redo
    started = true;
    if (active.length) await db.collection(RUNS).updateMany({ _id: { $in: active.map((r) => r._id) } }, { $set: { superseded: true, supersededAt: new Date(), supersededWhy: why } });
    try {
      const r = await incentiveRunFromSnapshot(db, quarter);
      out.push({ quarter, success: !!r.json.success, runId: r.json.runId, error: r.json.error });
      if (!r.json.success) break;
    } catch (e) { out.push({ quarter, success: false, error: e.message || String(e) }); break; }
  }
  return out;
}

// Saved payout runs made under an older bar rule (rules.surplusBar differs from the page's INC_SURPLUS_BAR) are redone,
// from the earliest such quarter on (user, 25-Dec-2026: the bar is 75% of GP Target always, for every quarter). Runs
// from before the surplus rule (no surplusBar) are left alone. Called by the nightly job; only this environment's runs.
async function incentiveRedoIfRulesChanged(db) {
  const R = require("./_incentive_engine").currentRules();
  const cur = JSON.stringify(R.surplusBar || null), per = R.unitPer || {};
  const envQ = lockEnv() === "production" ? "production" : { $ne: "production" };
  const runs = await db.collection(RUNS).find({ superseded: { $ne: true }, env: envQ }, { projection: { quarter: 1, rules: 1 } }).toArray();
  // also a unit rate (₹ per kg / per tank TEU) that differs (user, 27-Dec-2026: tank ₹2,500 → ₹4,500)
  const unitOld = (r) => { const U = r.rules && r.rules.unitParts; return !!U && Object.keys(per).some((k) => U[k] && per[k] != null && U[k].per !== per[k]); };
  const old = runs.filter((r) => r.rules && ((r.rules.surplusBar && JSON.stringify(r.rules.surplusBar) !== cur) || unitOld(r))).map((r) => r.quarter).sort();
  if (!old.length) return null;
  return { quarters: Array.from(new Set(old)), redo: await incentiveRedoRuns(db, old[0], "Pay rules changed (bar " + cur + ", per unit " + JSON.stringify(per) + ")") };
}

module.exports = { incentiveRedoIfRulesChanged, incentiveOutstanding, incentiveHeld, incentiveRunSave, incentiveRuns, incentiveRun, incentiveShipment, incentiveRunDelete, incentiveAccess, incentiveAccessSave,
  incentiveLock, incentiveLockState, incentiveDueQuarters, incentiveHeldShips, incentiveSnapshotFreeze, incentiveSnapshotPart, incentiveSnapshotDelete, incentiveSnapshotAdopt, incentiveSnapshotIntFix, incentiveSnapshotRecredit, incentiveRunRestore, incentiveRunFromSnapshot, incentiveTargets, incentiveTargetSave, incentiveRedoRuns, INC_LOCK };
