#!/usr/bin/env node
// affine-db-guard.mjs — universal backup / verify / cell-repair tool for AFFiNE databases.
// Safe by default: repair without --apply is a dry run. All writes are backed up and verified.
// Config: --workspace <id> or AFFINE_WORKSPACE; --base/--ws or AFFINE_BASE/AFFINE_WS;
//         --creds <json{email,password}> or AFFINE_EMAIL/AFFINE_PASSWORD.
import * as Y from "yjs";
import fs from "node:fs";
import path from "node:path";
import { io } from "socket.io-client";

function arg(name, def) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : def; }
function flag(name) { return process.argv.includes(name); }
function argAll(name) { const out = []; process.argv.forEach((a, i) => { if (a === name && process.argv[i + 1]) out.push(process.argv[i + 1]); }); return out; }
function readJson(p) { return JSON.parse(fs.readFileSync(p, "utf8")); }
function envConf() {
  let creds = {};
  const cp = arg("--creds");
  if (cp) creds = readJson(cp);
  const workspace = arg("--workspace") || process.env.AFFINE_WORKSPACE;
  const email = process.env.AFFINE_EMAIL || creds.email;
  const password = process.env.AFFINE_PASSWORD || creds.password;
  if (!workspace || !email || !password) throw new Error("config missing: need --workspace/--creds (email,password) or env AFFINE_EMAIL/AFFINE_PASSWORD");
  return {
    workspace, email, password,
    base: arg("--base") || process.env.AFFINE_BASE || "http://172.17.0.1:3010",
    ws: arg("--ws") || process.env.AFFINE_WS || "ws://172.17.0.1:3010",
  };
}
class Client {
  constructor(cfg) { this.cfg = cfg; this.socket = null; this.cookie = null; this.pushes = 0; }
  async connect() {
    const res = await fetch(this.cfg.base + "/api/auth/sign-in", {
      method: "POST", headers: { "Content-Type": "application/json", "x-affine-version": "0.27.4" },
      body: JSON.stringify({ email: this.cfg.email, password: this.cfg.password }),
    });
    if (!res.ok) throw new Error("login failed " + res.status);
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get("set-cookie")];
    this.cookie = sc.map(c => c.split(";")[0]).join("; ");
    this.socket = io(this.cfg.ws, { transports: ["websocket"], path: "/socket.io/", extraHeaders: { Cookie: this.cookie }, autoConnect: true, reconnection: false });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("connect timeout")), 15000);
      this.socket.on("connect", () => { clearTimeout(t); resolve(); });
      this.socket.on("connect_error", e => { clearTimeout(t); reject(e); });
    });
    const ack = await this.emit("space:join", { spaceType: "workspace", spaceId: this.cfg.workspace, clientVersion: "0.26.0" });
    if (ack && ack.error) throw new Error("join: " + JSON.stringify(ack.error));
    return this;
  }
  emit(event, payload, timeout = 60000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(event + " timeout")), timeout);
      this.socket.emit(event, payload, ack => { clearTimeout(t); resolve(ack); });
    });
  }
  async loadYDoc(docId) {
    const ack = await this.emit("space:load-doc", { spaceType: "workspace", spaceId: this.cfg.workspace, docId });
    if (ack && ack.error) throw new Error("load " + docId + ": " + JSON.stringify(ack.error));
    const snap = ack && ack.data || {}; const doc = new Y.Doc();
    if (typeof snap.missing === "string") Y.applyUpdate(doc, Buffer.from(snap.missing, "base64"));
    return doc;
  }
  async push(docId, updateBytes, label = "") {
    const update = Buffer.from(updateBytes).toString("base64");
    const ack = await this.emit("space:push-doc-update", { spaceType: "workspace", spaceId: this.cfg.workspace, docId, update });
    if (ack && ack.error) throw new Error("push " + docId + ": " + JSON.stringify(ack.error));
    this.pushes++; return ack && ack.data != null ? ack.data : ack;
  }
  close() { try { this.socket && this.socket.disconnect(); } catch {} }
}
function captureUpdate(doc, fn) {
  if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("incomplete snapshot");
  const updates = [];
  const on = (u, _o, _d, tx) => { if (tx.local) updates.push(u); };
  doc.on("update", on);
  try { fn(); return updates.length === 1 ? updates[0] : Y.mergeUpdates(updates); }
  finally { doc.off("update", on); }
}
function toPlain(v, d = 0) {
  if (d > 12) return null;
  if (v instanceof Y.Text) return v.toString();
  if (v instanceof Y.Array) return v.toArray().map(x => toPlain(x, d + 1));
  if (v instanceof Y.Map) { const o = {}; v.forEach((val, k) => { o[k] = toPlain(val, d + 1); }); return o; }
  if (Array.isArray(v)) return v.map(x => toPlain(x, d + 1));
  if (v && typeof v === "object") { const o = {}; for (const k in v) o[k] = toPlain(v[k], d + 1); return o; }
  return v;
}
function makeText(s) { const t = new Y.Text(); if (s) t.insert(0, String(s)); return t; }
function yArrayOf(arr) { const a = new Y.Array(); if (arr.length) a.push(arr); return a; }
function normName(n) { return String(n || "").trim().toLowerCase(); }
function oldCellRaw(cell) {
  if (!(cell instanceof Y.Map)) return undefined;
  const v = cell.get("value");
  if (v instanceof Y.Text) return v.toString();
  if (v instanceof Y.Array) return v.toArray().map(x => x instanceof Y.Map ? toPlain(x) : (x instanceof Y.Text ? x.toString() : x));
  if (v instanceof Y.Map) return toPlain(v);
  return v;
}
function linkedIds(rb) {
  if (!(rb instanceof Y.Map)) return [];
  const t = rb.get("prop:text"); const ds = t instanceof Y.Text ? t.toDelta() : []; const ids = [];
  for (const d of ds) { const ref = d && d.attributes && d.attributes.reference; if (ref && ref.type === "LinkedPage" && ref.pageId) ids.push(ref.pageId); }
  return ids;
}
function dbBlocks(doc) {
  const out = [];
  doc.getMap("blocks").forEach((b, id) => { if (b instanceof Y.Map && b.get("sys:flavour") === "affine:database") out.push([id, b]); });
  return out;
}
function cellsStats(doc) {
  const res = {};
  for (const [bid, b] of dbBlocks(doc)) {
    const cols = toPlain(b.get("prop:columns")) || [];
    const cells = b.get("prop:cells"); const nonempty = {}; let rows = 0;
    const title = b.get("prop:title"); const t = title instanceof Y.Text ? title.toString() : String(title || "");
    if (cells instanceof Y.Map) {
      rows = cells.size;
      cells.forEach(row => {
        if (!(row instanceof Y.Map)) return;
        for (const col of cols) {
          const cell = row.get(col.id); if (!(cell instanceof Y.Map)) continue;
          const v = cell.get("value"); let non = false;
          if (v instanceof Y.Text) non = v.toString().trim().length > 0;
          else if (v instanceof Y.Array) non = v.length > 0;
          else non = v !== null && v !== undefined && v !== "";
          if (non) nonempty[col.name] = (nonempty[col.name] || 0) + 1;
        }
      });
    }
    res[bid] = { title: t, rows, columns: Object.fromEntries(cols.map(c => [c.name, nonempty[c.name] || 0])) };
  }
  return res;
}
// ---------- backup ----------
function cmdBackup(client, docs, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const baseline = {};
  for (const id of docs) {
    // synchronous load cannot be awaited outside, caller builds docs map
  }
  return baseline;
}
// ---------- column mapping/conversion ----------
function matchOldCol(col, oldCols) {
  if (col.type === "title" || col.affine_type === "title") return oldCols.find(c => c.type === "title") || null;
  const exact = oldCols.find(c => String(c.name) === String(col.name));
  if (exact) return exact;
  const opts = (col.type ? [] : []);
  const colOptions = col.data && Array.isArray(col.data.options) ? col.data.options : (Array.isArray(col.options) ? col.options : []);
  const colKeys = new Set(colOptions.map(o => String(o && o.value).trim().toLowerCase()));
  const nname = normName(col.name); let best = null, bestScore = 0;
  for (const cand of oldCols) {
    if (cand.type === "title") continue;
    const cn = normName(cand.name); let score = 0;
    if (cn === nname) score += 20; else if (cn.startsWith(nname) || nname.startsWith(cn)) score += 10;
    const opts = cand.data && Array.isArray(cand.data.options) ? cand.data.options : [];
    let overlap = 0; for (const o of opts) if (colKeys.has(String(o && o.value).trim().toLowerCase())) overlap++;
    score += overlap * 5;
    if (score > bestScore) { bestScore = score; best = cand; }
  }
  return bestScore > 0 ? best : null;
}
function resolveOldVal(oldCol, raw) {
  if (raw === null || raw === undefined) return "";
  const s = typeof raw === "string" ? raw : String(raw);
  if (!oldCol) return s;
  const opts = oldCol.data && Array.isArray(oldCol.data.options) ? oldCol.data.options : [];
  const hit = opts.find(o => o && String(o.id) === s);
  return hit ? String(hit.value) : s;
}
function newOptId(col, s) {
  const opts = (col.data && Array.isArray(col.data.options) ? col.data.options : (Array.isArray(col.options) ? col.options : []));
  const str = String(s);
  let hit = opts.find(o => o && String(o.value) === str) || opts.find(o => o && String(o.name) === str) || opts.find(o => o && String(o.value).trim().toLowerCase() === str.trim().toLowerCase());
  return hit ? hit.id : null;
}
function parseNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v === null || v === undefined || v === "") return null;
  const s = String(v).replace(/[\s\u00a0]/g, "").replace(/,/g, ".").replace(/[^0-9.\-+]/g, "");
  const n = Number(s); return Number.isFinite(n) ? n : null;
}
function convert(col, oldCol, raw, unmapped) {
  const t = col.type || col.affine_type;
  if (t === "title" || t === "rich-text" || t === "link") {
    if (raw === null || raw === undefined) return "";
    if (typeof raw === "string") return raw;
    if (Array.isArray(raw)) return raw.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(", ");
    return String(raw);
  }
  if (t === "select") {
    if (raw === null || raw === undefined || raw === "") return "";
    const val = resolveOldVal(oldCol, raw); if (val === "") return "";
    const id = newOptId(col, val);
    if (id === null) { unmapped.push({ col: col.name, val: String(val).slice(0, 80) }); return ""; }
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
        if (id === null) { unmapped.push({ col: col.name, val: part.slice(0, 80) }); continue; }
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
function curCellValue(cell) {
  if (!(cell instanceof Y.Map)) return undefined;
  const v = cell.get("value");
  if (v instanceof Y.Text) return v.toString();
  if (v instanceof Y.Array) return toPlain(v);
  if (v instanceof Y.Map) return toPlain(v);
  return v;
}
function nonEmpty(v) { return Array.isArray(v) ? v.length > 0 : (v !== null && v !== undefined && v !== ""); }
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function loadBackupDoc(backupDir, docId) {
  for (const name of [docId + ".yjs", docId + ".yjs.b64"]) {
    const p = path.join(backupDir, name); if (!fs.existsSync(p)) continue;
    let bytes;
    if (name.endsWith(".yjs")) bytes = fs.readFileSync(p);
    else {
      const txt = fs.readFileSync(p, "utf8").trim();
      bytes = /^[0-9,]+$/.test(txt.slice(0, 200)) ? Buffer.from(txt.split(",").map(Number)) : Buffer.from(txt, "base64");
    }
    const doc = new Y.Doc(); Y.applyUpdate(doc, bytes); return doc;
  }
  return null;
}
function rowMapForDb(dbY, blocks) {
  // returns Map rowId -> linked docId (or null)
  const rows = dbY.get("sys:children"); const out = new Map();
  if (!(rows instanceof Y.Array)) return out;
  for (const rid of rows.toArray()) { const ids = linkedIds(blocks.get(rid)); out.set(rid, ids[0] || null); }
  return out;
}
function collectRepairForDoc(oldDoc, liveDoc, unmapped) {
  const liveBlocks = liveDoc.getMap("blocks");
  const oldBlocks = oldDoc.getMap("blocks");
  const liveDbs = dbBlocks(liveDoc); const oldDbs = dbBlocks(oldDoc);
  const liveRowLinks = rowMapForDb({ get: k => k === "sys:children" ? liveDoc.get("blocks") && null : null }, liveBlocks); // unused
  const getRows = (doc, dbB) => { const rows = dbB.get("sys:children"); const arr = rows instanceof Y.Array ? rows.toArray() : []; const blocks = doc.getMap("blocks"); return arr.map(rid => ({ rid, link: linkedIds(blocks.get(rid))[0] || null })); };
  const plans = [];
  for (const [liveId, liveB] of liveDbs) {
    let oldEntry = oldBlocks.get(liveId) instanceof Y.Map && oldBlocks.get(liveId).get("sys:flavour") === "affine:database" ? [liveId, oldBlocks.get(liveId)] : null;
    if (!oldEntry && oldDbs.length === 1) oldEntry = oldDbs[0];
    if (!oldEntry) {
      // match by row-link overlap
      const liveRows = getRows(liveDoc, liveB); const liveLinks = new Set(liveRows.map(r => r.link).filter(Boolean));
      let best = null, bestScore = -1;
      for (const [oid, ob] of oldDbs) {
        const oldRows = getRows(oldDoc, ob); let score = 0;
        for (const r of oldRows) { const cid = r.rid; if (liveB.get("prop:cells") instanceof Y.Map && liveB.get("prop:cells").has(cid)) score++; if (r.link && liveLinks.has(r.link)) score += 5; }
        if (score > bestScore) { bestScore = score; best = [oid, ob]; }
      }
      if (best && bestScore > 0) oldEntry = best;
    }
    if (!oldEntry) continue;
    const [oldId, oldB] = oldEntry;
    const oldCols = toPlain(oldB.get("prop:columns")) || [];
    const liveCols = toPlain(liveB.get("prop:columns")) || [];
    const oldCells = oldB.get("prop:cells"); const liveCells = liveB.get("prop:cells");
    if (!(liveCells instanceof Y.Map) || !(oldCells instanceof Y.Map)) continue;
    const liveRows = getRows(liveDoc, liveB); const oldRows = getRows(oldDoc, oldB);
    const oldByLink = new Map(); for (const r of oldRows) if (r.link) oldByLink.set(r.link, r.rid);
    const patches = []; const counts = { expected: {}, current: {}, diff: {} };
    const rowIdMap = new Map();
    for (const r of liveRows) { let orid = oldCells.has(r.rid) ? r.rid : (r.link && oldByLink.has(r.link) ? oldByLink.get(r.link) : null); if (orid) rowIdMap.set(r.rid, orid); }
    for (const col of liveCols) {
      counts.expected[col.name] = 0; counts.current[col.name] = 0; counts.diff[col.name] = 0;
      if (col.type === "created-time" || col.type === "created-by") continue;
      const oldCol = matchOldCol(col, oldCols);
      for (const r of liveRows) {
        const orid = rowIdMap.get(r.rid);
        let raw;
        if (orid && oldCol) {
          const orow = oldCells.get(orid);
          if (orow instanceof Y.Map) {
            const oldCell = orow.get(oldCol.id) || [...orow.values()].find(x => x instanceof Y.Map && x.get("columnId") === oldCol.id);
            raw = oldCellRaw(oldCell);
          }
        }
        const expected = convert(col, oldCol, raw, unmapped);
        if (nonEmpty(expected)) counts.expected[col.name]++;
        const row = liveCells.get(r.rid);
        const cell = row instanceof Y.Map ? row.get(col.id) : null;
        const cur = curCellValue(cell);
        if (nonEmpty(cur)) counts.current[col.name]++;
        if (!same(cur, expected)) { counts.diff[col.name]++; patches.push({ rid: r.rid, colId: col.id, col, expected, cur }); }
      }
    }
    plans.push({ liveId, liveB, patches, counts });
  }
  return plans;
}
function applyPatches(liveDoc, plans) {
  const blocks = liveDoc.getMap("blocks");
  for (const p of plans) {
    const liveB = blocks.get(p.liveId); const cells = liveB.get("prop:cells");
    for (const patch of p.patches) {
      const row = cells.get(patch.rid); if (!(row instanceof Y.Map)) continue;
      let cell = row.get(patch.colId); if (!(cell instanceof Y.Map)) { cell = new Y.Map(); cell.set("columnId", patch.colId); row.set(patch.colId, cell); }
      const t = patch.col.type;
      if (t === "title" || t === "rich-text") {
        const s = patch.expected == null ? "" : String(patch.expected);
        const v = cell.get("value");
        if (v instanceof Y.Text) { if (v.toString() !== s) { if (v.length > 0) v.delete(0, v.length); if (s.length > 0) v.insert(0, s); } }
        else cell.set("value", makeText(s));
      } else if (t === "multi-select") {
        const arr = Array.isArray(patch.expected) ? patch.expected : [];
        const v = cell.get("value");
        if (v instanceof Y.Array) { if (!same(toPlain(v), arr)) { if (v.length > 0) v.delete(0, v.length); if (arr.length > 0) v.push(arr); } }
        else cell.set("value", yArrayOf(arr));
      } else {
        cell.set("value", patch.expected === undefined ? null : patch.expected);
      }
    }
  }
}
function dbSummaryFromStats(stats) { return stats; }
// ---------- CLI ----------
async function main() {
  const cmd = process.argv[2];
  if (!cmd || !["backup", "verify", "repair"].includes(cmd)) {
    console.log("usage: affine-db-guard.mjs <backup|verify|repair> --doc <docId> [--doc ...] --workspace <id> [options]");
    process.exit(2);
  }
  const cfg = envConf(); const client = new Client(cfg); await client.connect();
  const docs = argAll("--doc"); if (!docs.length) throw new Error("need at least one --doc <docId>");
  if (cmd === "backup") {
    const out = arg("--out", "./affine-backup-" + new Date().toISOString().replace(/[:.]/g, "-"));
    fs.mkdirSync(out, { recursive: true });
    const baseline = {};
    for (const id of docs) {
      const doc = await client.loadYDoc(id);
      fs.writeFileSync(path.join(out, id + ".yjs"), Buffer.from(Y.encodeStateAsUpdate(doc)));
      baseline[id] = cellsStats(doc);
      console.log("backed up", id, "dbs", Object.keys(baseline[id]).length, "rows", Object.values(baseline[id]).reduce((s, x) => s + x.rows, 0));
      doc.destroy();
    }
    fs.writeFileSync(path.join(out, "baseline.json"), JSON.stringify({ at: new Date().toISOString(), workspace: cfg.workspace, docs: baseline }, null, 1));
    console.log("backup written", out);
  } else if (cmd === "verify") {
    const baselinePath = arg("--baseline"); const baseline = baselinePath ? readJson(baselinePath).docs : null;
    const problems = []; let totalRows = 0, totalCols = 0, totalViews = 0;
    for (const id of docs) {
      const doc = await client.loadYDoc(id); const blocks = doc.getMap("blocks");
      const dbStats = cellsStats(doc);
      for (const [bid, b] of dbBlocks(doc)) {
        const ver = b.get("sys:version"); if (ver !== 3) problems.push({ doc: id, db: bid, err: "sys:version!=3", ver });
        const cols = toPlain(b.get("prop:columns")) || []; const views = toPlain(b.get("prop:views")) || []; totalCols += cols.length; totalViews += views.length;
        const rows = b.get("sys:children"); const rowArr = rows instanceof Y.Array ? rows.toArray() : []; totalRows += rowArr.length;
        for (const v of views) {
          if (v.sort === null || v.sort === undefined) continue;
          if (Array.isArray(v.sort) || typeof v.sort !== "object" || !Array.isArray(v.sort.sortBy) || !Array.isArray(v.sort.manuallySort)) problems.push({ doc: id, db: bid, view: v.name, err: "bad_sort_schema" });
        }
        const ids = new Set(); for (const c of cols) { if (ids.has(c.id)) problems.push({ doc: id, db: bid, err: "duplicate_column_id", col: c.name }); ids.add(c.id); }
        const links = []; for (const rid of rowArr) { const l = linkedIds(blocks.get(rid)); if (l.length > 1) problems.push({ doc: id, db: bid, err: "multi_link", rid }); if (l[0]) links.push(l[0]); }
        const dupLinks = links.filter((x, i, a) => a.indexOf(x) !== i); if (dupLinks.length) problems.push({ doc: id, db: bid, err: "duplicate_row_links", count: new Set(dupLinks).size });
        if (baseline && baseline[id] && baseline[id][bid]) {
          const base = baseline[id][bid];
          if (base.rows !== dbStats[bid].rows) problems.push({ doc: id, db: bid, err: "row_count_changed", base: base.rows, live: dbStats[bid].rows });
          for (const [cname, cnt] of Object.entries(base.columns)) {
            const now = dbStats[bid].columns[cname] || 0;
            if (now < cnt) problems.push({ doc: id, db: bid, col: cname, err: "cell_loss", base: cnt, live: now });
          }
        }
      }
      doc.destroy();
    }
    console.log(JSON.stringify({ ok: problems.length === 0, docs: docs.length, rows: totalRows, columns: totalCols, views: totalViews, problems: problems.slice(0, 50) }, null, 1));
    process.exitCode = problems.length ? 1 : 0;
  } else if (cmd === "repair") {
    const backupDir = arg("--backup"); if (!backupDir) throw new Error("repair needs --backup <dir>");
    const apply = flag("--apply"); const unmapped = []; let totalDiff = 0, pushed = 0; const report = [];
    for (const id of docs) {
      const oldDoc = loadBackupDoc(backupDir, id); if (!oldDoc) { console.log("NO_BACKUP", id); continue; }
      const liveDoc = await client.loadYDoc(id);
      const plans = collectRepairForDoc(oldDoc, liveDoc, unmapped);
      const diffs = plans.reduce((s, p) => s + Object.values(p.counts.diff).reduce((a, b) => a + b, 0), 0);
      totalDiff += diffs;
      for (const p of plans) console.log("DOC", id, "DB", p.liveId, Object.keys(p.counts.expected).map(n => n + " exp=" + p.counts.expected[n] + " cur=" + p.counts.current[n] + " diff=" + p.counts.diff[n]).join(" | "));
      if (diffs > 0 && apply) {
        const upd = captureUpdate(liveDoc, () => applyPatches(liveDoc, plans));
        await client.push(id, upd, "affine-db-guard repair");
        pushed++;
        const check = await client.loadYDoc(id);
        const post = collectRepairForDoc(oldDoc, check, unmapped);
        const postDiff = post.reduce((s, p) => s + Object.values(p.counts.diff).reduce((a, b) => a + b, 0), 0);
        report.push({ doc: id, diffs, postDiff }); check.destroy();
        console.log("PUSHED", id, "bytes", upd.length, "postDiff", postDiff);
      }
      liveDoc.destroy(); oldDoc.destroy();
    }
    console.log(JSON.stringify({ apply, docs: docs.length, totalDiff, pushed, unmapped: unmapped.slice(0, 50), report }));
    if (apply && totalDiff > 0) {
      // post-push audit is per-doc above; any nonzero postDiff in report is failure
      if (report.some(r => r.postDiff > 0)) process.exitCode = 1;
    }
  }
  client.close();
}
main().catch(e => { console.error("ERROR", e && e.stack ? e.stack : e); process.exit(1); });
