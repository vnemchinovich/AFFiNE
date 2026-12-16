#!/usr/bin/env node
// Idempotent rebuild/apply for 41 Notion DBs -> AFFiNE workspace, direct WS/Yjs (no MCP).
// Backups and checkpoint are written before each mutated document; rows are never duplicated.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as Y from "yjs";
import {
  ART_DIR, BASE, WORKSPACE, USER_ID, FOLDERS_DOC_ID, PROPS_DOC_ID, Client,
  loadManifest, captureUpdate, jsToY, makeText, linkedDocText, genId,
  readFolderNodes, workspacePages, nextOrganizeIndex, ensureCreatorUpdate,
  optionByValueOrId, toPlainJs, plain, sleep
} from "./lib.mjs";

function arg(name,def){ const i=process.argv.indexOf(name); return i>=0?process.argv[i+1]:def; }
const manifest=loadManifest(arg("--manifest",path.join(ART_DIR,"manifest.json")));
const stamp=new Date().toISOString().replace(/[:.]/g,"-");
const backupDir=arg("--backup-dir",path.join(ART_DIR,"backups",stamp));
const reportPath=arg("--report",path.join(ART_DIR,"apply_report.json"));
const doApply=!process.argv.includes("--dry-run");

function atomicWrite(p,obj){ const tmp=p+".tmp"; fs.writeFileSync(tmp,JSON.stringify(obj,null,1)); fs.renameSync(tmp,p); }
function backupDoc(docId,doc,kind){
  fs.mkdirSync(backupDir,{recursive:true});
  const bytes=Y.encodeStateAsUpdate(doc);
  fs.writeFileSync(path.join(backupDir,docId+".yjs.b64"),bytes.toString("base64"));
  const meta={docId,kind,bytes:bytes.length,stateVector:Buffer.from(Y.encodeStateVector(doc)).toString("base64")};
  fs.writeFileSync(path.join(backupDir,docId+".meta.json"),JSON.stringify(meta,null,1));
  return meta;
}
function updateCheckpoint(entry){
  const p=path.join(backupDir,"checkpoint.json");
  let cp={started_at:stamp,backup_dir:backupDir,documents:[],actions:[]};
  if(fs.existsSync(p)){ try{cp=JSON.parse(fs.readFileSync(p,"utf8"));}catch{} }
  cp.updated_at=new Date().toISOString();
  cp.actions.push({...entry,at:new Date().toISOString()});
  atomicWrite(p,cp);
}
function normName(n){ return String(n||"").trim().toLowerCase(); }
function colSemanticFromY(cols){
  return cols.map(c=>({name:c.name,type:c.type,options:((c.data&&Array.isArray(c.data.options)?c.data.options:[]).map(o=>o&&o.value))}));
}
function colSemanticExpected(db){
  return db.columns.map(c=>({name:c.name,type:c.affine_type,options:(c.options||[]).map(o=>o.value)}));
}
function viewSemanticFromY(views){
  return views.map(v=>({id:v.id,name:v.name,mode:v.mode,columns:(v.columns||[]).map(c=>({id:c.id,hide:!!c.hide,width:c.width}))}));
}
function viewSemanticExpected(db){
  return db.views.map(v=>({id:v.affine_view.id,name:v.affine_view.name,mode:v.affine_view.mode,columns:(v.affine_view.columns||[]).map(c=>({id:c.id,hide:!!c.hide,width:c.width}))}));
}
function linkedDocIdsFromRow(rb){
  const t=rb.get("prop:text"); const deltas=t instanceof Y.Text?t.toDelta():[]; const ids=[];
  for(const d of deltas){ const ref=d?.attributes?.reference; if(ref && ref.type==="LinkedPage" && ref.pageId) ids.push(ref.pageId); }
  return ids;
}
function oldCellVal(cell){
  if(!(cell instanceof Y.Map)) return undefined;
  const v=cell.get("value");
  if(v instanceof Y.Text) return v.toString();
  if(v instanceof Y.Array) return v.toArray().map(x=>x instanceof Y.Map?toPlainJs(x):(x instanceof Y.Text?x.toString():x));
  if(v instanceof Y.Map) return toPlainJs(v);
  return v;
}
function oldColsAndCells(dbBlock){
  const colsRaw=dbBlock.get("prop:columns");
  const cols=colsRaw instanceof Y.Array?colsRaw.toArray().map(x=>toPlainJs(x)):[];
  const cellsRaw=dbBlock.get("prop:cells");
  const cells={};
  if(cellsRaw instanceof Y.Map){
    for(const rowId of cellsRaw.keys()){
      const rc=cellsRaw.get(rowId); const m={};
      if(rc instanceof Y.Map){
        for(const k of rc.keys()){
          const cell=rc.get(k); if(!(cell instanceof Y.Map)) continue;
          const cid=cell.get("columnId")||k; m[cid]=oldCellVal(cell);
        }
      }
      cells[rowId]=m;
    }
  }
  return {cols,cells};
}
function resolveOldOption(oldCol,val){
  if(val===null||val===undefined||val==="") return "";
  const opts=(oldCol?.data?.options)||[]; const optsF=Array.isArray(opts)?opts.filter(o=>o&&typeof o==='object'):[];
  const s=String(val);
  const hit=optsF.find(o=>o.id===s); if(hit) return String(hit.value);
  return s;
}
function parseNumber(v){
  if(typeof v==="number") return Number.isFinite(v)?v:null;
  if(v===null||v===undefined||v==="") return null;
  const s=String(v).replace(/[\s\u00a0]/g,"").replace(/,/g,".").replace(/[^0-9.\-+]/g,"");
  const n=Number(s); return Number.isFinite(n)?n:null;
}
function parseDateMs(v){
  if(typeof v==="number") return v;
  if(v===null||v===undefined||v==="") return null;
  const d=new Date(String(v)); const t=d.getTime(); return Number.isFinite(t)?t:null;
}
function makeCellValue(col,val){
  const t=col.affine_type;
  if(t==='title'||t==='rich-text') return val==null?"":String(val);
  if(t==='link') return val==null?"":String(val);
  if(t==='number') return parseNumber(val);
  if(t==='date') return parseDateMs(val);
  if(t==='select'){ const o=optionByValueOrId(col.options,val); return o?o.id:""; }
  if(t==='multi-select'){
    let arr=Array.isArray(val)?val:(val==null||val===""?[]:String(val).split(/,\s*/));
    const out=[];
    for(const x of arr){ const o=optionByValueOrId(col.options,x); if(o&&!out.includes(o.id)) out.push(o.id); }
    return out;
  }
  if(t==='checkbox') return !!val;
  return val==null?"":val;
}
function buildCellMap(rowId,colVals){
  // colVals: [{col, value}]
  const rc=new Y.Map();
  for(const {col,value} of colVals){
    if(col.affine_type==='created-time'||col.affine_type==='created-by') continue;
    const cm=new Y.Map();
    cm.set("columnId",col.id);
    if(col.affine_type==='multi-select'){
      const a=new Y.Array(); const arr=Array.isArray(value)?value:[];
      a.push(arr); cm.set("value",a);
    } else if(col.affine_type==='title'||col.affine_type==='rich-text'){
      cm.set("value",makeText(value==null?"":String(value)));
    } else {
      cm.set("value",value===undefined?null:value);
    }
    rc.set(col.id,cm);
  }
  return rc;
}
function buildColumnsY(cols){
  const a=new Y.Array();
  const items=cols.map(c=>{
    const m=new Y.Map(); m.set("id",c.id); m.set("name",c.name); m.set("type",c.affine_type); m.set("width",c.width);
    const d=new Y.Map();
    if(c.data){
      for(const [k,v] of Object.entries(c.data)){
        if(k==='options'&&Array.isArray(v)){
          const oa=new Y.Array();
          for(const o of v){ const om=new Y.Map(); om.set("id",o.id); om.set("value",o.value); om.set("color",o.color); oa.push([om]); }
          d.set("options",oa);
        } else d.set(k,v);
      }
    }
    m.set("data",d);
    m.set("notionType",c.notion_type);
    m.set("notionSchema",JSON.stringify(c.notion_schema||{}));
    m.set("jsonEquivalent",!!c.json_equivalent);
    return m;
  });
  a.push(items); return a;
}
function buildViewsY(db){
  const a=new Y.Array();
  const items=db.views.map(v=>{
    const av=v.affine_view; const m=new Y.Map();
    m.set("id",av.id); m.set("name",av.name); m.set("mode",av.mode);
    const ca=new Y.Array();
    for(const c of av.columns||[]){ const cm=new Y.Map(); cm.set("id",c.id); cm.set("width",c.width); cm.set("hide",!!c.hide); ca.push([cm]); }
    m.set("columns",ca);
    m.set("filter",jsToY(av.filter||{type:"group",op:"and",conditions:[]}));
    m.set("groupBy",av.groupBy?jsToY(av.groupBy):null);
    if(Array.isArray(av.sort)){ m.set("sort",jsToY(av.sort)); } else { m.set("sort",av.sort?jsToY(av.sort):null); }
    m.set("header",jsToY(av.header||{titleColumn:db.title_column_id,iconColumn:"type"}));
    if(av.mode==="kanban"){ m.set("groupProperties",jsToY(av.groupProperties||[])); }
    if(av.mode==="calendar"){
      m.set("date",jsToY(av.date||{})); m.set("card",jsToY(av.card||{}));
      m.set("sources",jsToY(av.sources||{})); m.set("ui",jsToY(av.ui||{}));
    }
    m.set("notionOriginal",av.notionOriginal||"");
    m.set("notionType",av.notionType||v.notion_type);
    m.set("jsonEquivalent",!!av.jsonEquivalent);
    if(av.fallbackFrom) m.set("fallbackFrom",av.fallbackFrom);
    if(av.nativeMode) m.set("nativeMode",av.nativeMode);
    return m;
  });
  a.push(items); return a;
}
function planExistingDb(db,dbBlock,blocks){
  const children=dbBlock.get("sys:children");
  const rowIds=children instanceof Y.Array?children.toArray():[];
  const {cols:oldCols,cells:oldCells}=oldColsAndCells(dbBlock);
  const oldColById=new Map(oldCols.map(c=>[c.id,c]));
  const oldTitleCol=oldCols.find(c=>c.type==='title');
  const matchOldCol=(col)=>{
    if(col.affine_type==='title') return oldTitleCol||null;
    const exact=oldCols.find(c=>String(c.name)===String(col.name));
    if(exact) return exact;
    const colKeys=new Set((col.options||[]).map(o=>String(o.value).trim().toLowerCase()));
    const nname=normName(col.name);
    let best=null,bestScore=0;
    for(const cand of oldCols){
      if(cand.type==='title') continue;
      const cn=normName(cand.name); let score=0;
      if(cn===nname) score+=20;
      else if(cn.startsWith(nname)||nname.startsWith(cn)) score+=10;
      const opts=(cand.data&&Array.isArray(cand.data.options))?cand.data.options:[];
      let overlap=0;
      for(const o of opts) if(colKeys.has(String(o.value).trim().toLowerCase())) overlap++;
      score+=overlap*5;
      if(score>bestScore){ bestScore=score; best=cand; }
    }
    return bestScore>0?best:null;
  };
  const manifestByLive=new Map(db.rows.map(r=>[r.liveRowId,r]));
  const newCells={}; const rowLinks={}; const usedManifest=new Set();
  for(let idx=0;idx<rowIds.length;idx++){
    const rowId=rowIds[idx];
    const mr=manifestByLive.get(rowId) || db.rows[idx];
    if(mr) usedManifest.add(mr);
    const oldRow=oldCells[rowId]||{};
    const vals=[]; let titleFallback="";
    for(let ci=0;ci<db.columns.length;ci++){
      const col=db.columns[ci];
      let oldCol;
      oldCol=matchOldCol(col);
      let raw;
      if(db.index===40 && mr?.values && Object.prototype.hasOwnProperty.call(mr.values,col.key)){
        raw=mr.values[col.key];
      } else if(oldCol){
        raw=oldRow[oldCol.id];
        if(col.affine_type==='select') raw=resolveOldOption(oldCol,raw);
        if(col.affine_type==='multi-select'){
          if(Array.isArray(raw)) raw=raw.map(x=>resolveOldOption(oldCol,x));
          else if(typeof raw==='string'){
            const optVal=resolveOldOption(oldCol,raw);
            raw=optVal.includes(",")?optVal.split(/,\s*/):[optVal];
          }
        }
      }
      if(col.affine_type==='title'){
        let t=raw==null?"":String(raw);
        if(!t || t===" ") t=(mr?.title && mr.title.trim() && mr.title!==" ")?mr.title:"";
        if(!t && oldCol) t="";
        raw=t; titleFallback=t;
      }
      if(col.affine_type==='rich-text' && raw==null) raw="";
      if(col.affine_type==='select') raw=raw==null?"":String(raw);
      if(col.affine_type==='multi-select' && !Array.isArray(raw)) raw=raw==null||raw===""?[]:[raw];
      const value=makeCellValue(col,raw);
      vals.push({col,value});
    }
    newCells[rowId]=vals;
    if(mr && mr.docId) rowLinks[rowId]={docId:mr.docId,title:titleFallback};
  }
  // idempotency: compare current columns/views semantics and existing links
  const curCols=toPlainJs(dbBlock.get("prop:columns"));
  const curViews=toPlainJs(dbBlock.get("prop:views"));
  const colsOk=JSON.stringify(colSemanticFromY(curCols||[]))===JSON.stringify(colSemanticExpected(db));
  const viewsOk=JSON.stringify(viewSemanticFromY(curViews||[]))===JSON.stringify(viewSemanticExpected(db));
  let linksOk=true;
  for(const rowId of rowIds){
    const want=rowLinks[rowId]?.docId;
    const rb=blocks.get(rowId);
    if(!(rb instanceof Y.Map)){ linksOk=false; break; }
    if(want && !linkedDocIdsFromRow(rb).includes(want)){ linksOk=false; break; }
  }
  const needs=!(colsOk&&viewsOk&&linksOk);
  return {needs,colsOk,viewsOk,linksOk,rowIds,newCells,rowLinks};
}
function applyPlanFields(doc,db,dbBlock,plan){
  const blocks=doc.getMap("blocks");
    dbBlock.set("prop:columns",buildColumnsY(db.columns));
    dbBlock.set("prop:views",buildViewsY(db));
    const cellsRaw=dbBlock.get("prop:cells");
    const cells=cellsRaw instanceof Y.Map?cellsRaw:new Y.Map();
    if(!(cellsRaw instanceof Y.Map)) dbBlock.set("prop:cells",cells);
    // set row cells for rows that have a manifest mapping; never wipe a non-empty existing value with an empty computed one
    const emptyCell=(col,value)=> col.affine_type==='multi-select' ? !Array.isArray(value)||value.length===0 : (col.affine_type==='checkbox' ? false : (value===null||value===undefined||value===''));
    for(const rowId of plan.rowIds){
      if(!plan.newCells[rowId]) continue;
      const prevRow=cells.get(rowId);
      const newRow=buildCellMap(rowId,plan.newCells[rowId]);
      if(prevRow instanceof Y.Map){
        for(const {col,value} of plan.newCells[rowId]){
          if(!emptyCell(col,value)) continue;
          const prev=prevRow.get(col.id); if(!(prev instanceof Y.Map)) continue;
          const pv=prev.get('value');
          const ptext=pv instanceof Y.Text?pv.toString():null;
          const parr=pv instanceof Y.Array?toPlainJs(pv):null;
          const pne=ptext!==null?ptext.length>0:(parr!==null?parr.length>0:(pv!==null&&pv!==undefined&&pv!==''));
          if(!pne) continue;
          const cm=new Y.Map(); cm.set('columnId',col.id);
          if(ptext!==null) cm.set('value',makeText(ptext));
          else if(parr!==null){ const a=new Y.Array(); a.push(parr); cm.set('value',a); }
          else cm.set('value',pv);
          newRow.set(col.id,cm);
        }
      }
      cells.set(rowId,newRow);
      const link=plan.rowLinks[rowId];
      const rb=blocks.get(rowId);
      if(rb instanceof Y.Map && link && link.docId){
        const cur=rb.get("prop:text");
        const ok=cur instanceof Y.Text && linkedDocIdsFromRow(rb).includes(link.docId);
        if(!ok) rb.set("prop:text",linkedDocText(link.docId));
        if(!(rb.get("prop:meta:createdBy"))) rb.set("prop:meta:createdBy",USER_ID);
        if(!(rb.get("prop:meta:createdAt"))) rb.set("prop:meta:createdAt",Date.now());
      }
    }
    if(!dbBlock.get("prop:title")) dbBlock.set("prop:title",makeText(db.title));
    if(!(dbBlock.get("prop:comments") instanceof Y.Map)) dbBlock.set("prop:comments",new Y.Map());
}
function applyPlanToDoc(doc,db,dbBlock,plan,client,existing){
  return captureUpdate(doc,()=>applyPlanFields(doc,db,dbBlock,plan));
}

function buildNewHostDoc(db,hostId){
  const doc=new Y.Doc(); const blocks=doc.getMap("blocks");
  const pageId=genId(), surfaceId=genId(), noteId=genId(), dbId=genId();
  const page=new Y.Map(); page.set("sys:id",pageId); page.set("sys:flavour","affine:page"); page.set("sys:version",2); page.set("prop:title",makeText(db.title));
  const pc=new Y.Array(); page.set("sys:children",pc); blocks.set(pageId,page);
  const surface=new Y.Map(); surface.set("sys:id",surfaceId); surface.set("sys:flavour","affine:surface"); surface.set("sys:version",5); surface.set("sys:parent",null); surface.set("sys:children",new Y.Array());
  const els=new Y.Map(); els.set("type","$blocksuite:internal:native$"); els.set("value",new Y.Map()); surface.set("prop:elements",els);
  blocks.set(surfaceId,surface); pc.push([surfaceId]);
  const note=new Y.Map(); note.set("sys:id",noteId); note.set("sys:flavour","affine:note"); note.set("sys:version",1); note.set("sys:parent",null); note.set("prop:displayMode","both"); note.set("prop:xywh","[0,0,800,92]"); note.set("prop:index","a0"); note.set("prop:hidden",false);
  const bg=new Y.Map(); bg.set("light","#ffffff"); bg.set("dark","#252525"); note.set("prop:background",bg);
  const nc=new Y.Array(); note.set("sys:children",nc); blocks.set(noteId,note); pc.push([noteId]);
  const dbBlock=new Y.Map(); dbBlock.set("sys:id",dbId); dbBlock.set("sys:flavour","affine:database"); dbBlock.set("sys:version",1); dbBlock.set("sys:parent",null);
  const dbChildren=new Y.Array(); dbBlock.set("sys:children",dbChildren);
  dbBlock.set("prop:title",makeText(db.title));
  dbBlock.set("prop:columns",buildColumnsY(db.columns));
  dbBlock.set("prop:views",buildViewsY(db));
  dbBlock.set("prop:cells",new Y.Map()); dbBlock.set("prop:comments",new Y.Map());
  blocks.set(dbId,dbBlock); nc.push([dbId]);
  // rows
  const cells=dbBlock.get("prop:cells");
  const now=Date.now();
  for(const mr of db.rows){
    const rowId=genId();
    const rb=new Y.Map(); rb.set("sys:id",rowId); rb.set("sys:flavour","affine:paragraph"); rb.set("sys:version",1); rb.set("sys:parent",dbId); rb.set("sys:children",new Y.Array()); rb.set("prop:type","text"); rb.set("prop:meta:createdBy",USER_ID); rb.set("prop:meta:createdAt",now);
    if(mr.docId) rb.set("prop:text",linkedDocText(mr.docId)); else rb.set("prop:text",makeText(mr.title||""));
    blocks.set(rowId,rb); dbChildren.push([rowId]);
    const colVals=[];
    for(const col of db.columns){
      let raw=mr.values?mr.values[col.key]:"";
      if(col.affine_type==='select'||col.affine_type==='multi-select'){
        if(col.affine_type==='multi-select') raw=Array.isArray(raw)?raw:[];
        else raw=raw==null?"":String(raw);
      }
      colVals.push({col,value:makeCellValue(col,raw)});
    }
    cells.set(rowId,buildCellMap(rowId,colVals));
  }
  return {doc,pageId,surfaceId,noteId,dbId};
}

async function ensureNewDb41(client,db,root,folders,props,rootBackedUp){
  const hostFolderId=db.target.host_folder_id;
  const pages=workspacePages(root.doc);
  const nodes=readFolderNodes(folders.doc);
  const folderLinks=nodes.filter(n=>n.type==="doc");
  const exact=pages.find(p=>p.title==="Контент план" && folderLinks.some(l=>l.data===p.id && l.parentId===hostFolderId));
  let hostId=exact?.id||null;
  let createdHost=false;
  const events=[];
  if(!hostId){
    hostId=genId();
    while(pages.some(p=>p.id===hostId)) hostId=genId();
    const built=buildNewHostDoc(db,hostId);
    const bytes=Y.encodeStateAsUpdate(built.doc);
    if(doApply){
      await client.push(hostId,bytes,"create DB41 host doc");
      const upRoot=ensureWorkspacePageUpdateLocal(root.doc,hostId,db.title);
      if(upRoot) await client.push(WORKSPACE,upRoot,"add DB41 host page");
      const upFolder=ensureFolderLinkUpdateLocal(folders.doc,hostFolderId,hostId);
      if(upFolder) await client.push(FOLDERS_DOC_ID,upFolder,"link DB41 host folder");
      const upProps=ensureCreatorUpdate(props.doc,hostId);
      if(upProps) await client.push(PROPS_DOC_ID,upProps,"DB41 host creator");
    }
    built.doc.destroy();
    createdHost=true;
    events.push({action:"create_host",hostId,createdHost:true});
    // fresh load host doc to verify/patch on subsequent logic not needed: built complete
    return {hostId,createdHost,events,skipped:false};
  }
  // existing host in target folder: ensure its db block matches manifest (idempotent)
  const {doc}=await client.loadYDoc(hostId);
  if(doApply) backupDoc(hostId,doc,"world_doc");
  let dbBlock=null; doc.getMap("blocks").forEach(v=>{ if(!dbBlock && v instanceof Y.Map && v.get("sys:flavour")==="affine:database") dbBlock=v; });
  if(!dbBlock){
    // append db block? create skeleton replacement not safe; report blocker
    doc.destroy(); throw new Error("existing DB41 host "+hostId+" has no affine:database block");
  }
  const plan=planExistingDb(db,dbBlock,doc.getMap("blocks"));
  if(plan.needs && doApply){
    const update=applyPlanToDoc(doc,db,dbBlock,plan,client,true);
    await client.push(hostId,update,"update DB41 host schema/views/rows");
    events.push({action:"update_host",hostId});
  }
  doc.destroy();
  return {hostId,createdHost:false,events,skipped:!plan.needs};
}
// local versions operating on already loaded docs (avoid self-capture nesting)
function ensureWorkspacePageUpdateLocal(rootDoc,docId,title){
  const meta=rootDoc.getMap("meta"); let pages=meta.get("pages");
  if(!(pages instanceof Y.Array)){ pages=new Y.Array(); meta.set("pages",pages); }
  for(const p of pages.toArray()) if(p instanceof Y.Map && p.get("id")===docId) return null;
  return captureUpdate(rootDoc,()=>{
    const e=new Y.Map(); const now=Date.now(); e.set("id",docId); e.set("title",title); e.set("createDate",now); e.set("updatedDate",now); e.set("tags",new Y.Array()); pages.push([e]);
  });
}
function ensureFolderLinkUpdateLocal(foldersDoc,folderId,docId){
  const nodes=readFolderNodes(foldersDoc);
  const ex=nodes.find(n=>n.type==="doc"&&n.data===docId);
  if(ex){ if(ex.parentId!==folderId) throw new Error("doc "+docId+" linked to other folder "+ex.parentId); return null; }
  const folder=nodes.find(n=>n.id===folderId && n.type==="folder");
  if(!folder) throw new Error("folder not found: "+folderId);
  const index=nextOrganizeIndex(nodes,folderId); const linkId=genId(20);
  return captureUpdate(foldersDoc,()=>{
    const rec=foldersDoc.getMap(linkId); rec.set("id",linkId); rec.set("type","doc"); rec.set("data",docId); rec.set("parentId",folderId); rec.set("index",index);
  });
}

async function main(){
  const client=new Client(); await client.connect();
  fs.mkdirSync(backupDir,{recursive:true});
  const report={started_at:new Date().toISOString(),mode:doApply?"APPLY":"DRY_RUN_APPLY_PLAN",workspace:WORKSPACE,backup_dir:backupDir,statuses:[],events:[],blockers:[]};
  const root=await client.loadYDoc(WORKSPACE);
  const folders=await client.loadYDoc(FOLDERS_DOC_ID);
  const props=await client.loadYDoc(PROPS_DOC_ID);
  let rootBackedUp=false, foldersBackedUp=false, propsBackedUp=false;
  // group existing DBs by host doc id
  const groups=new Map();
  for(const db of manifest.databases){ if(db.index===40||!db.host_doc_id) continue; if(!groups.has(db.host_doc_id)) groups.set(db.host_doc_id,[]); groups.get(db.host_doc_id).push(db); }
  for(const [hostId,dbs] of groups){
    const {doc}=await client.loadYDoc(hostId);
    const backupMeta=backupDoc(hostId,doc,"host_doc");
    updateCheckpoint({action:"backup",docId:hostId,kind:"host_doc",bytes:backupMeta.bytes});
    const blocks=doc.getMap("blocks");
    const plans=[];
    for(const db of dbs){
      let dbBlock=null;
      if(db.db_block_id && blocks.get(db.db_block_id) instanceof Y.Map && blocks.get(db.db_block_id).get("sys:flavour")==="affine:database") dbBlock=blocks.get(db.db_block_id);
      if(!dbBlock){
        // fallback: unique database block in doc
        const all=[]; blocks.forEach((v,k)=>{ if(v instanceof Y.Map && v.get("sys:flavour")==="affine:database") all.push([k,v]); });
        if(all.length===1) dbBlock=all[0][1];
      }
      if(!dbBlock){ report.blockers.push("DB"+db.index+": database block not found in host "+hostId); report.statuses.push({index:db.index,status:"blocked",reason:"block_not_found"}); continue; }
      const plan=planExistingDb(db,dbBlock,blocks);
      plans.push({db,dbBlock,plan});
    }
    const anyNeeds=plans.some(p=>p.plan.needs);
    if(anyNeeds && doApply){
      const update=captureUpdate(doc,()=>{
        for(const p of plans){ if(!p.plan.needs) continue; applyPlanFields(doc,p.db,p.dbBlock,p.plan); }
      });
      // Because applyPlanToDoc wraps captureUpdate, nested update capture is safe with Yjs; push outer update
      await client.push(hostId,update,"rebuild schema/views/cells/links for DBs "+dbs.map(d=>d.index).join(","));
      updateCheckpoint({action:"push",docId:hostId,kind:"host_doc",dbs:dbs.map(d=>d.index)});
      report.events.push({docId:hostId,dbs:dbs.map(d=>d.index),action:"updated"});
    }
    for(const p of plans){
      const st={index:p.db.index,hostDocId:hostId,status:p.plan.needs?(doApply?"updated":"needs_apply"):"skipped_already_applied",columns_ok:p.plan.colsOk,views_ok:p.plan.viewsOk,links_ok:p.plan.linksOk,rows:p.plan.rowIds.length};
      report.statuses.push(st);
    }
    doc.destroy();
  }
  // DB41
  const db41=manifest.databases.find(d=>d.index===40);
  if(doApply){
    backupDoc(WORKSPACE,root.doc,"workspace_root"); backupDoc(FOLDERS_DOC_ID,folders.doc,"folders_doc"); backupDoc(PROPS_DOC_ID,props.doc,"props_doc");
    updateCheckpoint({action:"backup",docId:"root/folders/props",kind:"workspace_meta"});
  }
  try{
    const res=await ensureNewDb41(client,db41,root,folders,props,rootBackedUp);
    report.statuses.push({index:40,hostDocId:res.hostId,status:res.createdHost?"created_host":(res.skipped?"skipped_already_applied":(doApply?"updated":"needs_apply")),rows:db41.rows.length,events:res.events});
    report.events.push(...res.events.map(e=>({...e,index:40})));
  }catch(e){ report.blockers.push("DB41: "+e.message); report.statuses.push({index:40,status:"blocked",reason:e.message}); }
  report.finished_at=new Date().toISOString();
  report.pushes=client.pushes; report.mutations=client.mutations;
  report.summary={databases:report.statuses.length,updated:report.statuses.filter(s=>s.status==="updated"||s.status==="created_host").length,skipped:report.statuses.filter(s=>s.status==="skipped_already_applied").length,blocked:report.blockers.length,pushes:client.pushes};
  fs.writeFileSync(reportPath,JSON.stringify(report,null,1));
  updateCheckpoint({action:"done",summary:report.summary});
  console.log(JSON.stringify({reportPath,summary:report.summary,blockers:report.blockers,backupDir},null,2));
  root.doc.destroy(); folders.doc.destroy(); props.doc.destroy(); client.close();
}
main().catch(e=>{ console.error(e); process.exit(1); });
