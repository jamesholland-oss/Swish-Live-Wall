'use strict';
const crypto=require('node:crypto');
const {existsSync,readFileSync,writeFileSync,renameSync}=require('node:fs');
const paths=require('node:path');
function createKnowledge(root){
 const file=paths.join(root,'knowledge.json');
 let entries=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):[];
 if(!Array.isArray(entries))throw Error('Invalid AI knowledge database.');
 const save=()=>{writeFileSync(file+'.tmp',JSON.stringify(entries),{mode:0o600});renameSync(file+'.tmp',file);};
 const clean=(v,limit)=>typeof v==='string'?v.trim().slice(0,limit):'';
 function put(body,by,validRoom){
  const title=clean(body.title,120),text=clean(body.text,3000),scope=clean(body.roomId,120),kind=body.kind;
  if(body.approved!==true||!title||!text||!['sop','incident','policy','configuration'].includes(kind)||scope&&!validRoom(scope))throw Error('Choose a valid scope/type, enter a note and confirm that it contains no secrets.');
  // Do not store obvious credentials. Human review still required.
  if(/(?:\b(?:password|secret|api[_ -]?key|stream[_ -]?key|authorization|bearer|token)\s*[:=]\s*\S+|\bsk-[A-Za-z0-9_-]{12,}|https?:\/\/[^\s/]+:[^\s/]+@)/i.test(title+' '+text))throw Error('Remove credentials from the note.');
  const id=clean(body.id,80);
  if(id&&!entries.some(e=>e.id===id))throw Error('Knowledge entry not found.');
  if(!id&&entries.length>=300)throw Error('Knowledge base is full; remove an obsolete entry.');
  const entry={id:id||crypto.randomUUID(),title,text,roomId:scope||null,kind,updatedAt:new Date().toISOString(),updatedBy:String(by).slice(0,160)};
  entries=entries.filter(e=>e.id!==entry.id);entries.push(entry);save();return entry;
 }
 function remove(id){const size=entries.length;entries=entries.filter(e=>e.id!==id);if(size===entries.length)return false;save();return true;}
 function retrieve(question,roomId,{fleet=false}={}){
  const words=new Set(String(question).toLowerCase().match(/[a-z0-9]{3,}/g)||[]);
  const tokens=s=>new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g)||[]);
  return entries.filter(e=>!e.roomId||(roomId&&e.roomId===roomId)||fleet).map(e=>({e,score:[...tokens(e.title+' '+e.text)].filter(w=>words.has(w)).length*2+(e.roomId===roomId?1:0)})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||b.e.updatedAt.localeCompare(a.e.updatedAt)).slice(0,6).map(({e})=>({reference:'KB-'+e.id.slice(0,8),title:e.title,kind:e.kind,text:e.text.slice(0,1200)}));
 }
 return {list:()=>entries.slice().reverse(),put,remove,retrieve};
}
module.exports={createKnowledge};
