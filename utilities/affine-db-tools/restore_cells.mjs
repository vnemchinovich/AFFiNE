import * as Y from "yjs";
import fs from "node:fs";
import path from "node:path";
import {Client,toPlainJs,optionByValueOrId} from "./lib.mjs";

const APPLY = process.argv.includes("--apply");
const manifest = JSON.parse(fs.readFileSync("./manifest.json","utf8"));
const BKD = "/srv/affine/sasha_db_rebuild/backups";
const DB41_HOST = "15gLs2NydM";

function loadBackup(docId) {
  for (const ts of ["2026-12-16T18-17-43-607Z","2026-12-16T18-18-02-980Z"]) {
    const p = path.join(BKD, ts, docId + ".yjs.b64");
    if (!fs.existsSync(p)) continue;
    const txt = fs.readFileSync(p,"utf8").trim();
    const buf = /^[0-9,]+$/.test(txt.slice(0,200)) ? Buffer.from(txt.split(",").map(Number)) : Buffer.from(txt,"base64");
    const doc = new Y.Doc(); Y.applyUpdate(doc, buf);
    return {doc, ts};
  }
  return null;
}
function normName(n){ return String(n||"").trim().toLowerCase(); }
function oldCellRaw(cell){
  if(!(cell instanceof Y.Map)) return undefined;
  const v = cell.get("value");
  if (v instanceof Y.Text) return v.toString();
  if (v instanceof Y.Array) return v.toArray().map(x => x instanceof Y.Map ? toPlainJs(x) : (x instanceof Y.Text ? x.toString() : x));
  if (v instanceof Y.Map) return toPlainJs(v);
  return v;
}
function resolveOldVal(oldCol, raw){
  if (raw === null || raw === undefined) return "";
  const s = typeof raw === "string" ? raw : String(raw);
  if (!oldCol) return s;
  const opts = oldCol.data && Array.isArray(oldCol.data.options) ? oldCol.data.options : [];
  const hit = opts.find(o => o && String(o.id) === s);
  if (hit) return String(hit.value);
  return s;
}
function newOptId(col, s){
  const opts = (col.options || (col.data && col.data.options) || []).filter(o => o && typeof o === "object");
  const str = String(s);
  let hit = opts.find(o => String(o.value) === str)
    || opts.find(o => String(o.name) === str)
    || opts.find(o => String(o.value).trim().toLowerCase() === str.trim().toLowerCase());
  if (!hit) hit = opts.find(o => o.notion_id === str) || opts.find(o => o.original && o.original.id === str);
  return hit ? hit.id : null;
}
function parseNum(v){
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v === null || v === undefined || v === "") return null;
  const s = String(v).replace(/[\s\u00a0]/g,"").replace(/,/g,".").replace(/[^0-9.\-+]/g,"");
  const n = Number(s); return Number.isFinite(n) ? n : null;
}
function convert(col, oldCol, raw, unmapped){
  const t = col.affine_type;
  if (t === "title" || t === "rich-text" || t === "link") {
    if (raw === null || raw === undefined) return "";
    if (typeof raw === "string") return raw;
    if (Array.isArray(raw)) return raw.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(", ");
    return String(raw);
  }
  if (t === "select") {
    if (raw === null || raw === undefined || raw === "") return "";
    const val = resolveOldVal(oldCol, raw);
    if (val === "") return "";
    const id = newOptId(col, val);
    if (id === null) { unmapped.push({ col: col.name, raw: String(raw).slice(0,80), val: String(val).slice(0,80) }); return ""; }
    return id;
  }
  if (t === "multi-select") {
    let arr = [];
    if (Array.isArray(raw)) arr = raw;
    else if (raw === null || raw === undefined || raw === "") arr = [];
    else if (typeof raw === "string") arr = raw.includes(",") ? raw.split(/,\s*/) : [raw];
    else arr = [raw];
    const out = [];
    for (const x of arr) {
      const val = resolveOldVal(oldCol, x);
      const parts = String(val).split(/,\s*/).map(s => s.trim()).filter(Boolean);
      for (const part of parts) {
        const id = newOptId(col, part);
        if (id === null) { unmapped.push({ col: col.name, raw: String(x).slice(0,80), val: String(val).slice(0,80) }); continue; }
        if (!out.includes(id)) out.push(id);
      }
    }
    return out;
  }
  if (t === "date") {
    if (raw === null || raw === undefined || raw === "") return null;
    if (typeof raw === "number") return raw;
    const d = new Date(String(raw)); return Number.isFinite(d.getTime()) ? d.getTime() : null;
  }
  if (t === "number") return parseNum(raw);
  if (t === "checkbox") return !!raw;
  return raw === null || raw === undefined ? "" : raw;
}
function curValue(cell){
  if (!(cell instanceof Y.Map)) return undefined;
  const v = cell.get("value");
  if (v instanceof Y.Text) return v.toString();
  if (v instanceof Y.Array) return toPlainJs(v);
  if (v instanceof Y.Map) return toPlainJs(v);
  return v;
}
function nonEmpty(v){
  if (Array.isArray(v)) return v.length > 0;
  return v !== null && v !== undefined && v !== "";
}
function same(a,b){ return JSON.stringify(a) === JSON.stringify(b); }

function collectHostDbs(hostId, manifestDbs, oldDoc, liveDoc, unmapped){
  const liveBlocks = liveDoc.getMap("blocks");
  const oldBlocks = oldDoc ? oldDoc.getMap("blocks") : null;
  const liveDbs = [];
  for (const [id,b] of liveBlocks) if (b instanceof Y.Map && b.get("sys:flavour") === "affine:database") liveDbs.push([id,b]);
  const out = [];
  for (const db of manifestDbs) {
    let liveEntry = liveDbs.find(([id]) => id === db.db_block_id);
    if (!liveEntry) liveEntry = liveDbs.find(([id,b]) => b.get("prop:title") && false);
    if (!liveEntry) { // fallback: match by columns/title
      liveEntry = liveDbs.find(([id,b]) => {
        const t = b.get("prop:title"); const ts = t instanceof Y.Text ? t.toString() : t;
        return ts === db.title;
      });
    }
    if (!liveEntry) { console.log("MISSING LIVE DB", db.index, hostId, db.db_block_id); continue; }
    const [liveId, liveB] = liveEntry;
    const cells = liveB.get("prop:cells");
    const liveCols = toPlainJs(liveB.get("prop:columns")) || [];
    if (!(cells instanceof Y.Map)) { console.log("NO LIVE CELLS MAP", db.index); continue; }
    if (!oldBlocks) { console.log("NO OLD DOC", db.index, hostId); continue; }
    let oldB = oldBlocks.get(db.db_block_id) || oldBlocks.get(liveId);
    if (!oldB || oldB.get("sys:flavour") !== "affine:database") {
      const liveRows = new Set(cells.keys());
      for (const [id,b] of oldBlocks) {
        if (!(b instanceof Y.Map) || b.get("sys:flavour") !== "affine:database") continue;
        const oc = b.get("prop:cells"); let overlap = 0;
        if (oc instanceof Y.Map) for (const r of liveRows) if (oc.has(r)) overlap++;
        if (overlap > 0) { oldB = b; break; }
      }
    }
    if (!oldB) { console.log("NO OLD DB", db.index, hostId); continue; }
    const oldCols = toPlainJs(oldB.get("prop:columns")) || [];
    const oldCells = oldB.get("prop:cells");
    const oldRows = new Map();
    if (oldCells instanceof Y.Map) {
      for (const rid of oldCells.keys()) {
        const rc = oldCells.get(rid); const m = new Map();
        if (rc instanceof Y.Map) for (const k of rc.keys()) {
          const cell = rc.get(k);
          if (cell instanceof Y.Map) { const cid = cell.get("columnId") || k; m.set(cid, oldCellRaw(cell)); }
        }
        oldRows.set(rid, m);
      }
    }
    const oldTitleCol = oldCols.find(c => c.type === "title");
    const matchOldCol = (col) => {
      if (col.affine_type === "title") return oldTitleCol || null;
      let exact = oldCols.find(c => String(c.name) === String(col.name));
      if (exact) return exact;
      const colKeys = new Set((col.options || []).map(o => String(o.value).trim().toLowerCase()));
      const nname = normName(col.name);
      let best = null, bestScore = 0;
      for (const cand of oldCols) {
        if (cand.type === "title") continue;
        const cn = normName(cand.name);
        let score = 0;
        if (cn === nname) score += 20;
        else if (cn.startsWith(nname) || nname.startsWith(cn)) score += 10;
        const opts = (cand.data && Array.isArray(cand.data.options)) ? cand.data.options : [];
        let overlap = 0;
        for (const o of opts) if (colKeys.has(String(o.value).trim().toLowerCase())) overlap++;
        score += overlap * 5;
        if (score > bestScore) { bestScore = score; best = cand; }
      }
      return bestScore > 0 ? best : null;
    };
    // use manifest columns (authoritative for current types/options) but resolve ids from live columns by name if needed
    const patches = [];
    const expectedCounts = {}; const currentCounts = {}; const diffCounts = {};
    for (const col of db.columns) {
      if (col.affine_type === "created-time" || col.affine_type === "created-by") continue;
      expectedCounts[col.name] = 0; currentCounts[col.name] = 0; diffCounts[col.name] = 0;
      const oldCol = matchOldCol(col);
      const expectedByRow = new Map();
      for (const rid of cells.keys()) {
        const oldRow = oldRows.get(rid);
        const raw = oldCol && oldRow ? oldRow.get(oldCol.id) : undefined;
        const expected = convert(col, oldCol, raw, unmapped);
        expectedByRow.set(rid, expected);
        if (nonEmpty(expected)) expectedCounts[col.name]++;
      }
      for (const rid of cells.keys()) {
        const row = cells.get(rid);
        const cell = row && row.get ? row.get(col.id) : null;
        const cur = curValue(cell);
        if (nonEmpty(cur)) currentCounts[col.name]++;
        const expected = expectedByRow.get(rid);
        // For select mapping failures expected "", but don't wipe existing non-empty value when old raw unmapped? Actually empty expected vs current maybe keep? We'll report.
        if (!same(cur, expected)) {
          diffCounts[col.name]++;
          patches.push({ rid, colId: col.id, col, expected, cur });
        }
      }
    }
    out.push({ db, liveId, liveB, patches, expectedCounts, currentCounts, diffCounts });
  }
  return out;
}

function collectDb41(manifestDb, liveDoc, unmapped){
  const blocks = liveDoc.getMap("blocks");
  let dbB = null, dbId = null;
  for (const [id,b] of blocks) if (b instanceof Y.Map && b.get("sys:flavour") === "affine:database") { dbB = b; dbId = id; break; }
  if (!dbB) { console.log("NO DB41 BLOCK"); return null; }
  const cells = dbB.get("prop:cells");
  // map docId -> rowId by linked page reference in row paragraph block prop:text
  const byDoc = new Map();
  for (const rid of cells.keys()) {
    const rb = blocks.get(rid);
    if (!(rb instanceof Y.Map)) continue;
    const t = rb.get("prop:text");
    const deltas = t instanceof Y.Text ? t.toDelta() : [];
    for (const d of deltas) { const ref = d && d.attributes && d.attributes.reference; if (ref && ref.type === "LinkedPage" && ref.pageId) byDoc.set(ref.pageId, rid); }
  }
  const patches = [];
  const expectedCounts = {}; const currentCounts = {}; const diffCounts = {};
  for (const col of manifestDb.columns) {
    expectedCounts[col.name] = 0; currentCounts[col.name] = 0; diffCounts[col.name] = 0;
    for (const mr of manifestDb.rows) {
      const rid = byDoc.get(mr.docId);
      if (!rid) { console.log("DB41 NO ROW FOR doc", mr.docId, mr.title); continue; }
      const raw = mr.values ? mr.values[col.key] : undefined;
      const expected = convert(col, null, raw, unmapped);
      if (nonEmpty(expected)) expectedCounts[col.name]++;
      const cell = cells.get(rid)?.get(col.id);
      const cur = curValue(cell);
      if (nonEmpty(cur)) currentCounts[col.name]++;
      if (!same(cur, expected)) { diffCounts[col.name]++; patches.push({ rid, colId: col.id, col, expected, cur }); }
    }
  }
  return { db: manifestDb, liveId: dbId, liveB: dbB, patches, expectedCounts, currentCounts, diffCounts };
}

function applyPatchToDoc(doc, p){
  const blocks = doc.getMap("blocks");
  const liveB = blocks.get(p.liveId);
  const cells = liveB.get("prop:cells");
  for (const patch of p.patches) {
    const row = cells.get(patch.rid);
    let cell = row.get(patch.colId);
    if (!(cell instanceof Y.Map)) { cell = new Y.Map(); cell.set("columnId", patch.colId); row.set(patch.colId, cell); }
    const t = patch.col.affine_type;
    if (t === "title" || t === "rich-text") {
      const s = patch.expected == null ? "" : String(patch.expected);
      let v = cell.get("value");
      if (v instanceof Y.Text) {
        const cur = v.toString();
        if (cur !== s) { if (v.length > 0) v.delete(0, v.length); if (s.length > 0) v.insert(0, s); }
      } else {
        const nt = new Y.Text(); if (s.length > 0) nt.insert(0, s); cell.set("value", nt);
      }
    } else if (t === "multi-select") {
      const arr = Array.isArray(patch.expected) ? patch.expected : [];
      let v = cell.get("value");
      if (v instanceof Y.Array) {
        if (!same(toPlainJs(v), arr)) { if (v.length > 0) v.delete(0, v.length); if (arr.length > 0) v.push(arr); }
      } else {
        const na = new Y.Array(); if (arr.length > 0) na.push(arr); cell.set("value", na);
      }
    } else {
      cell.set("value", patch.expected === undefined ? null : patch.expected);
    }
  }
}

const client = new Client(); await client.connect();
const unmapped = [];
const hostGroups = new Map();
for (const db of manifest.databases) {
  if (db.index === 40) continue;
  if (!hostGroups.has(db.host_doc_id)) hostGroups.set(db.host_doc_id, []);
  hostGroups.get(db.host_doc_id).push(db);
}
let docsToPush = 0, totalDiffs = 0;
const report = [];
for (const [hostId, dbs] of hostGroups) {
  const bk = loadBackup(hostId);
  if (!bk) { console.log("NO BACKUP FOR", hostId); continue; }
  const { doc: liveDoc } = await client.loadYDoc(hostId);
  const plans = collectHostDbs(hostId, dbs, bk.doc, liveDoc, unmapped);
  let need = false;
  for (const p of plans) {
    const totalDiff = Object.values(p.diffCounts).reduce((a,b)=>a+b,0);
    if (totalDiff > 0) { need = true; totalDiffs += totalDiff; }
    const colReport = p.db.columns.map(c => c.name + " exp=" + p.expectedCounts[c.name] + " cur=" + p.currentCounts[c.name] + " diff=" + p.diffCounts[c.name]).join(" | ");
    console.log("DB" + p.db.index, p.db.title, "host", hostId, "backup", bk.ts, colReport);
    report.push({ index: p.db.index, title: p.db.title, host: hostId, expectedCounts: p.expectedCounts, currentCounts: p.currentCounts, diffCounts: p.diffCounts });
  }
  if (need && APPLY) {
    const update = (await import("./lib.mjs")).captureUpdate(liveDoc, () => { for (const p of plans) applyPatchToDoc(liveDoc, p); });
    await client.push(hostId, update, "restore lost cell values from pre-rebuild backup");
    docsToPush++;
    console.log("PUSHED", hostId, "bytes", update.length);
  }
  liveDoc.destroy(); bk.doc.destroy();
}
// DB41
{
  const manifestDb = manifest.databases.find(d => d.index === 40);
  const { doc: liveDoc } = await client.loadYDoc(DB41_HOST);
  const p = collectDb41(manifestDb, liveDoc, unmapped);
  if (p) {
    const totalDiff = Object.values(p.diffCounts).reduce((a,b)=>a+b,0);
    console.log("DB41", manifestDb.title, manifestDb.columns.map(c => c.name + " exp=" + p.expectedCounts[c.name] + " cur=" + p.currentCounts[c.name] + " diff=" + p.diffCounts[c.name]).join(" | "));
    if (totalDiff > 0 && APPLY) {
      p.liveId = p.liveId; // same
      const update = (await import("./lib.mjs")).captureUpdate(liveDoc, () => { applyPatchToDoc(liveDoc, p); });
      await client.push(DB41_HOST, update, "restore DB41 cells from manifest");
      docsToPush++;
      console.log("PUSHED DB41", DB41_HOST, "bytes", update.length);
    }
    totalDiffs += totalDiff;
  }
  liveDoc.destroy();
}
console.log("UNMAPPED", unmapped.length, JSON.stringify(unmapped.slice(0,20)));
console.log(JSON.stringify({ APPLY, docsToPush, totalDiffs }));
if (APPLY) fs.writeFileSync("./restore_report.json", JSON.stringify({ at: new Date().toISOString(), report, unmapped: unmapped.slice(0,200), docsToPush, totalDiffs }, null, 1));
client.close(); process.exit(0);
