import { io } from "socket.io-client";
import * as Y from "yjs";
import { randomBytes } from "node:crypto";
import { generateKeyBetween } from "fractional-indexing";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BASE = process.env.AFFINE_BASE || "http://172.17.0.1:3010";
export const WS = process.env.AFFINE_WS || "ws://172.17.0.1:3010";
export const EMAIL = process.env.AFFINE_EMAIL || "";
export const PASS = process.env.AFFINE_PASSWORD || "";
export const WORKSPACE = process.env.AFFINE_WORKSPACE || "";
export const USER_ID = process.env.AFFINE_USER_ID || "";
export const FOLDERS_DOC_ID = "db$" + WORKSPACE + "$folders";
export const PROPS_DOC_ID = "db$" + WORKSPACE + "$docProperties";
export const ART_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

export function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }
export function genId(len=10){
  const bytes=randomBytes(len); let s="";
  for(let i=0;i<len;i++) s+=ALPHABET[bytes[i]%ALPHABET.length];
  return s;
}
export function loadManifest(p){
  return JSON.parse(fs.readFileSync(p || path.join(ART_DIR,"manifest.json"),"utf8"));
}

export async function login(){
  const res=await fetch(BASE+"/api/auth/sign-in",{
    method:"POST",
    headers:{"Content-Type":"application/json","x-affine-version":"0.27.4"},
    body:JSON.stringify({email:EMAIL,password:PASS}),
  });
  if(!res.ok) throw new Error("login failed "+res.status);
  const sc=res.headers.getSetCookie?res.headers.getSetCookie():[res.headers.get("set-cookie")];
  const cookie=sc.map(c=>c.split(";")[0]).join("; ");
  return {cookie};
}

export class Client{
  constructor(){ this.socket=null; this.cookie=null; this.pushes=0; this.mutations=[]; }
  async connect(){
    const auth=await login(); this.cookie=auth.cookie;
    const socket=io(WS,{transports:["websocket"],path:"/socket.io/",extraHeaders:{Cookie:auth.cookie},autoConnect:true,reconnection:false});
    await new Promise((resolve,reject)=>{
      const t=setTimeout(()=>reject(new Error("connect timeout")),15000);
      socket.on("connect",()=>{clearTimeout(t);resolve();});
      socket.on("connect_error",e=>{clearTimeout(t);reject(e);});
    });
    this.socket=socket;
    const ack=await this.emit("space:join",{spaceType:"workspace",spaceId:WORKSPACE,clientVersion:"0.26.0"});
    if(ack?.error) throw new Error("join: "+JSON.stringify(ack.error));
    return this;
  }
  emit(event,payload,timeout=60000){
    return new Promise((resolve,reject)=>{
      const t=setTimeout(()=>reject(new Error(event+" timeout")),timeout);
      this.socket.emit(event,payload,(ack)=>{clearTimeout(t);resolve(ack);});
    });
  }
  async loadYDoc(docId){
    const ack=await this.emit("space:load-doc",{spaceType:"workspace",spaceId:WORKSPACE,docId});
    if(ack?.error) throw new Error("load "+docId+": "+JSON.stringify(ack.error));
    const snap=ack?.data||{};
    const doc=new Y.Doc();
    if(typeof snap.missing==="string") Y.applyUpdate(doc,Buffer.from(snap.missing,"base64"));
    return {doc,snap};
  }
  async push(docId,updateBytes,label=""){
    const update=Buffer.from(updateBytes).toString("base64");
    const ack=await this.emit("space:push-doc-update",{spaceType:"workspace",spaceId:WORKSPACE,docId,update});
    if(ack?.error) throw new Error("push "+docId+": "+JSON.stringify(ack.error));
    this.pushes++; this.mutations.push({docId,label,at:new Date().toISOString()});
    return ack?.data?.timestamp ?? ack?.data ?? ack;
  }
  close(){ try{this.socket?.disconnect();}catch{} }
}

export function captureUpdate(doc,fn){
  if(doc.store.pendingStructs || doc.store.pendingDs) throw new Error("incomplete snapshot");
  const updates=[];
  const onUpdate=(update,_origin,_doc,tx)=>{ if(tx.local) updates.push(update); };
  doc.on("update",onUpdate);
  try{
    fn();
    return updates.length===1?updates[0]:Y.mergeUpdates(updates);
  } finally { doc.off("update",onUpdate); }
}

export function plain(v,d=0){
  if(d>12) return null;
  if(v instanceof Y.Text) return {__ytext:v.toString(),delta:v.toDelta()};
  if(v instanceof Y.Array) return {__yarray:v.toArray().map(x=>plain(x,d+1))};
  if(v instanceof Y.Map){ const o={}; v.forEach((val,k)=>{o[k]=plain(val,d+1);}); return o; }
  if(Array.isArray(v)) return v.map(x=>plain(x,d+1));
  if(v&&typeof v==="object"){ const o={}; for(const k in v) o[k]=plain(v[k],d+1); return o; }
  return v;
}
export function toPlainJs(v,d=0){
  if(d>12) return null;
  if(v instanceof Y.Text) return v.toString();
  if(v instanceof Y.Array) return v.toArray().map(x=>toPlainJs(x,d+1));
  if(v instanceof Y.Map){ const o={}; v.forEach((val,k)=>{o[k]=toPlainJs(val,d+1);}); return o; }
  if(Array.isArray(v)) return v.map(x=>toPlainJs(x,d+1));
  if(v&&typeof v==="object"){ const o={}; for(const k in v) o[k]=toPlainJs(v[k],d+1); return o; }
  return v;
}
export function jsToY(v){
  if(v===null||v===undefined) return v;
  if(Array.isArray(v)){ const a=new Y.Array(); a.push(v.map(jsToY)); return a; }
  if(typeof v==="object"){
    const m=new Y.Map();
    for(const [k,val] of Object.entries(v)) m.set(k,jsToY(val));
    return m;
  }
  return v;
}
export function makeText(content){
  const t=new Y.Text();
  if(content) t.insert(0,String(content));
  return t;
}
export function linkedDocText(docId){
  const t=new Y.Text();
  // AFFiNE sentinel: single ASCII space with LinkedPage reference
  t.insert(0," ",{reference:{type:"LinkedPage",pageId:docId}});
  return t;
}
export function getDbBlock(blocks, preferredId){
  let found=null;
  if(preferredId && blocks.get(preferredId) instanceof Y.Map) found=blocks.get(preferredId);
  if(!found){
    blocks.forEach((v,k)=>{
      if(!found && v instanceof Y.Map && v.get("sys:flavour")==="affine:database") found=v;
    });
  }
  return found;
}
export function readFolderNodes(foldersDoc){
  const nodes=[];
  for(const key of foldersDoc.share.keys()){
    if(!foldersDoc.share.has(key)) continue;
    const rec=foldersDoc.getMap(key);
    if(!(rec instanceof Y.Map)) continue;
    const raw=rec.toJSON();
    if(raw && typeof raw==="object" && raw.id && raw.type) nodes.push(raw);
  }
  return nodes;
}
export function workspacePages(rootDoc){
  const pages=rootDoc.getMap("meta").get("pages");
  const out=[];
  if(pages instanceof Y.Array){
    for(const p of pages.toArray()){
      if(p instanceof Y.Map){ const r=p.toJSON(); if(r && r.id) out.push(r); }
    }
  }
  return out;
}
export function nextOrganizeIndex(nodes,parentId){
  let last=null;
  for(const n of nodes){
    if(n.parentId===parentId && typeof n.index==="string" && (last===null || n.index>last)) last=n.index;
  }
  return generateKeyBetween(last,null);
}
export function ensureWorkspacePageUpdate(rootDoc,docId,title){
  const meta=rootDoc.getMap("meta");
  let pages=meta.get("pages");
  if(!(pages instanceof Y.Array)){ pages=new Y.Array(); meta.set("pages",pages); }
  for(const p of pages.toArray()){
    if(p instanceof Y.Map && p.get("id")===docId) return null;
  }
  return captureUpdate(rootDoc,()=>{
    const entry=new Y.Map();
    const now=Date.now();
    entry.set("id",docId); entry.set("title",title); entry.set("createDate",now); entry.set("updatedDate",now); entry.set("tags",new Y.Array());
    pages.push([entry]);
  });
}
export function ensureFolderLinkUpdate(foldersDoc,folderId,docId){
  const nodes=readFolderNodes(foldersDoc);
  const existing=nodes.find(n=>n.type==="doc" && n.data===docId);
  if(existing){
    if(existing.parentId!==folderId) throw new Error("doc "+docId+" already linked to another folder "+existing.parentId);
    return null;
  }
  const folder=nodes.find(n=>n.id===folderId && (n.type==="folder"||n.type==="folder"));
  if(!folder) throw new Error("folder not found: "+folderId);
  const index=nextOrganizeIndex(nodes,folderId);
  const linkId=genId(20);
  return captureUpdate(foldersDoc,()=>{
    const rec=foldersDoc.getMap(linkId);
    rec.set("id",linkId); rec.set("type","doc"); rec.set("data",docId); rec.set("parentId",folderId); rec.set("index",index);
  });
}
export function ensureCreatorUpdate(propsDoc,docId){
  const rec=propsDoc.getMap(docId);
  if(rec.get("id")===docId && rec.get("createdBy")===USER_ID) return null;
  return captureUpdate(propsDoc,()=>{
    if(rec.get("id")!==docId) rec.set("id",docId);
    if(!rec.get("createdBy")) rec.set("createdBy",USER_ID);
  });
}
export function optionByValueOrId(opts,val){
  if(val===null||val===undefined||val==="") return null;
  const s=String(val);
  const list=(opts||[]).filter(o=>o&&typeof o==='object'); return list.find(o=>o.id===s) || list.find(o=>String(o.value)===s) || list.find(o=>String(o.name)===s);
}
export function mapColorToken(c){
  const TAG={default:"gray",gray:"gray",brown:"orange",orange:"orange",yellow:"yellow",green:"green",blue:"blue",purple:"purple",pink:"pink",red:"red",teal:"teal",white:"white"};
  return "var(--affine-tag-"+(TAG[(c||"default").toLowerCase()]||"gray")+")";
}
export function dbSignatureOfManifest(db){
  const cols=db.columns.map(c=>({name:c.name,type:c.affine_type,options:(c.options||[]).map(o=>o.value)}));
  const views=db.views.map(v=>({name:v.affine_view.name,mode:v.affine_view.mode,native:v.native}));
  return JSON.stringify({cols,views});
}

// Credentials/workspace are read from env; do not hardcode secrets in this file.
