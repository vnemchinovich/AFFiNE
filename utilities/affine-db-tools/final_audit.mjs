import * as Y from "yjs";
import fs from "node:fs";
import {Client, toPlainJs} from "./lib.mjs";
const manifest=JSON.parse(fs.readFileSync("manifest.json","utf8"));
const c=new Client(); await c.connect();
const hostCache=new Map();
async function getDoc(host){ if(!hostCache.has(host)) hostCache.set(host,(await c.loadYDoc(host)).doc); return hostCache.get(host); }
function linkedIds(rb){ const t=rb.get("prop:text"); const ds=t instanceof Y.Text?t.toDelta():[]; const ids=[]; for(const d of ds){ const ref=d?.attributes?.reference; if(ref&&ref.type==="LinkedPage"&&ref.pageId) ids.push(ref.pageId);} return ids; }
function sortOk(views){
  for(const v of views){
    if(!v || typeof v!=="object") return false;
    if(v.sort===null || v.sort===undefined) continue;
    if(Array.isArray(v.sort)) return false;
    if(typeof v.sort!=="object" || !Array.isArray(v.sort.manuallySort) || !Array.isArray(v.sort.sortBy)) return false;
    for(const s of v.sort.sortBy){ if(!s || !s.ref || s.ref.type!=="ref" || !s.ref.name) return false; }
  }
  return true;
}
let problems=[]; let totalRows=0,totalViews=0,totalCols=0; const perDb=[];
for(const db of manifest.databases){
  const host=db.host_doc_id||"15gLs2NydM";
  const doc=await getDoc(host);
  const blocks=doc.getMap("blocks");
  let dbB=null, dbId=null;
  const allDbs=[]; for(const [id,b] of blocks) if(b instanceof Y.Map && b.get("sys:flavour")==="affine:database") allDbs.push([id,b]);
  if(db.db_block_id && blocks.get(db.db_block_id)?.get("sys:flavour")==="affine:database"){ dbId=db.db_block_id; dbB=blocks.get(db.db_block_id); }
  else if(allDbs.length===1 && db.index!==40){ [dbId,dbB]=allDbs[0]; }
  if(!dbB){
    // for multi-db hosts, match by title or expected columns
    for(const [id,b] of allDbs){ const cols=toPlainJs(b.get("prop:columns"))||[]; const names=cols.map(c=>c.name).join("|"); const exp=db.columns.map(c=>c.name).join("|"); if(names===exp){ dbId=id; dbB=b; break; } }
  }
  if(!dbB){ problems.push({db:db.index,host,err:"db_block_not_found",allDbs:allDbs.length}); continue; }
  const version=dbB.get("sys:version");
  const cols=toPlainJs(dbB.get("prop:columns"))||[];
  const views=toPlainJs(dbB.get("prop:views"))||[];
  const rows=dbB.get("sys:children")?.toArray?.()||[];
  const cells=dbB.get("prop:cells");
  const cs=cols.map(x=>({name:x.name,type:x.type,options:((x.data&&Array.isArray(x.data.options)?x.data.options:[]).map(o=>o?.value))}));
  const es=db.columns.map(x=>({name:x.name,type:x.affine_type,options:(x.options||[]).map(o=>o.value)}));
  if(version!==3) problems.push({db:db.index,err:"version!=3",version});
  if(JSON.stringify(cs)!==JSON.stringify(es)) problems.push({db:db.index,err:"columns_mismatch"});
  if(rows.length!==db.rows.length) problems.push({db:db.index,err:"row_count",live:rows.length,expected:db.rows.length});
  const vIds=views.map(v=>v.id); const expV=db.views.map(v=>v.affine_view.id);
  if(JSON.stringify(vIds)!==JSON.stringify(expV)) problems.push({db:db.index,err:"views_mismatch"});
  if(!sortOk(views)) problems.push({db:db.index,err:"bad_sort"});
  let linkedOk=0, linked=0;
  rows.forEach((rid,rowIdx)=>{
    const rb=blocks.get(rid); if(!(rb instanceof Y.Map)) { problems.push({db:db.index,err:"row_block_missing",rid}); return; }
    const ids=linkedIds(rb);
    if(ids.length){ linked++; if(ids.length>1) problems.push({db:db.index,err:"multi_link",rid,ids}); }
    const want=(db.index===40?db.rows[rowIdx]:db.rows.find(r=>r.liveRowId===rid))?.docId;
    if(want && ids.includes(want)) linkedOk++; else if(ids.length || want) problems.push({db:db.index,err:"link_mismatch",rid,want,got:ids});
  });
  const docIds=[]; for(const rid of rows){ const ids=linkedIds(blocks.get(rid)); if(ids.length) docIds.push(ids[0]); }
  const dup=docIds.filter((x,i,a)=>a.indexOf(x)!==i); if(dup.length) problems.push({db:db.index,err:"duplicate_doc_links",dup:[...new Set(dup)]});
  const ne={};
  if(cells instanceof Y.Map){
    for(const rid of rows){
      const row=cells.get(rid); if(!(row instanceof Y.Map)) continue;
      for(const col of cols){
        const cell=row.get(col.id); if(!(cell instanceof Y.Map)) continue;
        let v=cell.get("value"); let non=false;
        if(v instanceof Y.Text) non=v.toString().trim().length>0;
        else if(v instanceof Y.Array) non=v.length>0;
        else non=v!==null&&v!==undefined&&v!=="";
        if(non) ne[col.name]=(ne[col.name]||0)+1;
      }
    }
  } else problems.push({db:db.index,err:"no_cells_map"});
  totalRows+=rows.length; totalViews+=views.length; totalCols+=cols.length;
  perDb.push({i:db.index,title:db.title,host,rows:rows.length,cols:cols.length,views:views.length,modes:views.map(v=>v.mode),linked,linkedOk,nonempty:ne});
}
const root=await getDoc((process.env.AFFINE_WORKSPACE||""));
const meta=root.getMap("meta"); let pagesCount=0; let pageIds=new Set();
const pages=meta.get("pages"); if(pages instanceof Y.Array){ for(const p of pages.toArray()){ if(p instanceof Y.Map){ pagesCount++; pageIds.add(p.get("id")); } } }
const fallback=JSON.parse(fs.readFileSync("/srv/affine/sasha_fallback_view_pages.json","utf8"));
const fbIds=[]; (function walk(o){ if(Array.isArray(o)) o.forEach(walk); else if(o&&typeof o==="object"){ for(const [k,v] of Object.entries(o)){ if(typeof v==="string" && /^[A-Za-z0-9_-]{10}$/.test(v) && (k==="pageId"||k.toLowerCase().includes("doc"))) fbIds.push(v); else walk(v); } } })(fallback);
const missingFb=[...new Set(fbIds)].filter(id=>!pageIds.has(id));
if(missingFb.length) problems.push({err:"fallback_pages_missing",missingFb});
const out={ok:problems.length===0,totalDbs:manifest.databases.length,totalRows,totalCols,totalViews,pagesCount,problems:problems.slice(0,20),perDb};
fs.writeFileSync("final_audit.json",JSON.stringify(out,null,1));
console.log(JSON.stringify({ok:out.ok,totalDbs:out.totalDbs,totalRows,totalCols,totalViews,pagesCount,problems:out.problems.map(p=>({db:p.db,err:p.err,at:p.err==='link_mismatch'?p.rid:undefined}))},null,1));
c.close(); process.exit(0);
