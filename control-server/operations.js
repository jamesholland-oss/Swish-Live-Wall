'use strict';
const fs=require('node:fs');
const fsp=fs.promises;
const path=require('node:path');
const crypto=require('node:crypto');
const meraki=require('./meraki-readonly');
const {createAi,buildContext}=require('./ai-diagnostics');
const {createKnowledge}=require('./ai-knowledge');
const {evidenceFromArchive}=require('./log-evidence');
const {parseVersionMessage,verifySlack}=require('./version-message');
const { Transform }=require('node:stream');
const {pipeline}=require('node:stream/promises');
const MiB=1048576,MAX_ARCHIVE=128*MiB,MAX_STORAGE=2*1024*MiB,RETENTION=7*86400000;
const activeStatuses=new Set(['queued','dispatched','running']);
const categories=new Set(['full','system','obs','shade','network','crash']);
const SOFTWARE=new Set(['macOS','OBS','Shade','Stream Deck','OBSBOT Center','Insta360 Link Controller','Swish Agent']);
const safeStr=(value,max=160)=>String(value??'').slice(0,max);
const iso=()=>new Date().toISOString();
const active=j=>activeStatuses.has(j.status);
const idle=m=>m?.obsRunning===true&&m.obsWebSocketAuthenticated===true&&m.streamingActive===false&&m.streamReconnecting===false&&m.recordingActive===false&&m.replayBufferActive===false&&m.virtualCameraActive===false;
const uuid=/^[0-9a-f-]{36}$/i;
function createOperations({dataDir,requirePermission,agentByToken,readJson,sendJson,agents,roomName,roomSamples,incidents=()=>[],offlineMs=30000,recoveryMaster=process.env.SWISH_OPS_RECOVERY_ENABLED==='1',restartMaster=process.env.SWISH_OPS_RESTART_ENABLED==='1'}){
  const root=path.join(dataDir,'operations'),archives=path.join(root,'archives'),historyDir=path.join(root,'history'),file=path.join(root,'state.json');
  fs.mkdirSync(archives,{recursive:true,mode:0o700});
  fs.mkdirSync(historyDir,{recursive:true,mode:0o700});
  let state={rooms:{},globalRouting:false,jobs:{},approvedVersions:{},audit:[],slackSeen:[]};
  if(fs.existsSync(file)){
    // Fail closed on malformed state rather than silently enable or overwrite.
    const data=JSON.parse(fs.readFileSync(file,'utf8'));
    state={...state,...data};
  }
  const uploads=new Set(),ai=createAi(root),knowledge=createKnowledge(root),evidenceCache=new Map();
  let evidenceBusy=false;
  function save(){const tmp=file+'.tmp';fs.writeFileSync(tmp,JSON.stringify(state),{mode:0o600});fs.renameSync(tmp,file);}
  function audit(user,action,roomId,detail=''){state.audit.push({at:iso(),by:safeStr(user),action,roomId,detail:safeStr(detail,500)});state.audit=state.audit.slice(-1500);}
  function roomState(agent){return state.rooms[agent.agentId] ||= {mediaRoutingEnabled:false,recoveryEnabled:false,ipHistory:[]};}
  function capable(agent){return Array.isArray(agent.capabilities)&&agent.capabilities.includes('ops-jobs-v1');}
  function online(agent){return Boolean(agent.lastSeen)&&Date.now()-Number(agent.lastSeen)<=offlineMs;}
  function policy(agent){
    const r=roomState(agent);
    return {mediaRoutingEnabled: Boolean(capable(agent)&&state.globalRouting&&r.mediaRoutingEnabled),
      recoveryEnabled:Boolean(capable(agent)&&recoveryMaster&&r.recoveryEnabled), restartEnabled:Boolean(capable(agent)&&recoveryMaster&&restartMaster&&r.recoveryEnabled&&agent.capabilities.includes('ops-restart-idle-obs-v1')), leaseMs:45000};
  }
  function ingest(agent){
    const r=roomState(agent),ip=safeStr(agent.metrics?.localIp,80);let changed=false;
    if(ip && ip!==r.ipHistory.at(-1)?.ip){
      r.ipHistory.push({ip,at:iso(),interfaces:Array.isArray(agent.metrics?.interfaces)?agent.metrics.interfaces.slice(0,12).map(a=>({name:safeStr(a.name,40),ip:safeStr(a.ip,80),mac:safeStr(a.mac,30)})):[]});r.ipHistory=r.ipHistory.slice(-100);changed=true;
    }
    const now=Date.now();
    if(capable(agent)&&uuid.test(agent.agentId)&&now-Number(r.lastHistoryAt||0)>=300000){
      const m=agent.metrics||{},n=m.network||{},o=m.obsStats||{},num=x=>typeof x==='number'&&Number.isFinite(x)?x:null;
      const sample={at:iso(),cpuPercent:num(m.cpuPercent),memoryPercent:num(m.memoryPercent),memoryPressurePercent:num(m.memoryPressurePercent),diskFreePercent:num(m.diskFreePercent),uptimeSeconds:num(m.uptimeSeconds),uploadMbps:num(n.uploadMbps),downloadMbps:num(n.downloadMbps),agentRssMb:num(m.agentRssMb),obsRunning:typeof m.obsRunning==='boolean'?m.obsRunning:null,streamingActive:typeof m.streamingActive==='boolean'?m.streamingActive:null,renderSkippedFrames:num(o.renderSkippedFrames),outputSkippedFrames:num(o.outputSkippedFrames)};
      const dir=path.join(historyDir,agent.agentId);
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      fs.appendFileSync(path.join(dir,sample.at.slice(0,10)+'.jsonl'),JSON.stringify(sample)+'\n',{mode:0o600});
      r.lastHistoryAt=now;changed=true;
      // One bounded file per day, 30 days rolling. Only prune our own history.
      const cutoff=new Date(now-31*86400000).toISOString().slice(0,10);
      for(const name of fs.readdirSync(dir))if(/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)&&name.slice(0,10)<cutoff)try{fs.unlinkSync(path.join(dir,name));}catch(_){}
    }
    if(changed)save();
  }
  async function history(agent,hours){
    const cutoff=Date.now()-hours*3600000,byTime=new Map();
    for(const s of roomSamples(agent))if(Date.parse(s.at)>=cutoff)byTime.set(Math.floor(Date.parse(s.at)/60000),s);
    if(uuid.test(agent.agentId)){
      const dir=path.join(historyDir,agent.agentId),files=await fsp.readdir(dir).catch(()=>[]);
      for(const name of files.sort()){
        if(!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)||name.slice(0,10)<new Date(cutoff).toISOString().slice(0,10))continue;
        const raw=await fsp.readFile(path.join(dir,name),'utf8').catch(()=>'');
        for(const line of raw.split('\n'))try{const s=JSON.parse(line);if(Date.parse(s.at)>=cutoff)byTime.set(Math.floor(Date.parse(s.at)/60000),s);}catch(_){}
      }
    }
    return [...byTime.values()].sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)).slice(-9000);
  }
  const validHours=h=>[24,168].includes(h);
  const validQuestion=b=>typeof b.question==='string'&&b.question.trim()&&b.question.length<=1500&&validHours(b.hours);
  async function fleetReport(hours){
    const cutoff=Date.now()-hours*3600000;
    const all=Object.values(agents()).slice(0,100);
    const allIncidents=incidents().filter(i=>i.kind==='health'&&Date.parse(i.openedAt)>=cutoff);
    const rows=[];
    for(const agent of all){
      const samples=await history(agent,hours);
      const values=key=>samples.map(s=>s[key]).filter(v=>typeof v==='number'&&Number.isFinite(v));
      const max=key=>{const v=values(key);return v.length?Math.round(Math.max(...v)*10)/10:null;};
      const min=key=>{const v=values(key);return v.length?Math.round(Math.min(...v)*10)/10:null;};
      const counts={};for(const i of allIncidents.filter(i=>i.agentId===agent.agentId)){const key=String(i.conditionKey||'unknown').slice(0,80);counts[key]=(counts[key]||0)+1;}
      rows.push({roomId:agent.roomId,roomName:roomName(agent),health:agent.health||'unknown',online:online(agent),sampleCount:samples.length,peakCpu:max('cpuPercent'),peakMemoryPressure:max('memoryPressurePercent'),minimumDiskFree:min('diskFreePercent'),peakUploadMbps:max('uploadMbps'),peakDownloadMbps:max('downloadMbps'),incidentCount:Object.values(counts).reduce((a,b)=>a+b,0),incidents:counts});
    }
    return {hours,generatedAt:iso(),totalRooms:Object.values(agents()).length,rooms:rows,note:'Observed samples and health incidents opened within the period; gaps and sampling do not prove continuous uptime. Peak rates are interface totals, not process attribution. First 100 registered rooms shown.'};
  }
  async function getEvidence(job){
    const existing=evidenceCache.get(job.id);if(existing)return existing;
    if(evidenceBusy)throw Error('Another log analysis is running; try again shortly.');
    evidenceBusy=true;
    try{
      const result=await evidenceFromArchive(path.join(archives,job.id+'.zip'));
      evidenceCache.set(job.id,result);while(evidenceCache.size>12)evidenceCache.delete(evidenceCache.keys().next().value);
      return result;
    }finally{evidenceBusy=false;}
  }
  function cleanup(){
    let changed=false;const now=Date.now();
    for(const job of Object.values(state.jobs)){
      if(active(job)&&now>Date.parse(job.expiresAt)){job.status='expired';job.detail='Job expired without confirmed completion.';job.finishedAt=iso();changed=true;}
      if(job.archiveBytes&&now-Date.parse(job.finishedAt||job.createdAt)>RETENTION){
        try{fs.unlinkSync(path.join(archives,job.id+'.zip'));}catch(e){if(e.code!=='ENOENT')continue;}
        job.archiveBytes=0;job.archiveExpired=true;changed=true;
      }
      if(!active(job)&&now-Date.parse(job.finishedAt||job.createdAt)>30*86400000&&!job.archiveBytes){delete state.jobs[job.id];changed=true;}
    }
    if(changed)save();
  }
  function commands(agent){
    cleanup();
    if(!capable(agent))return [];
    const running=Object.values(state.jobs).find(j=>j.agentId===agent.agentId&&j.status==='running');
    if(running)return [];
    const job=Object.values(state.jobs).find(j=>j.agentId===agent.agentId&&['queued','dispatched'].includes(j.status));
    if(!job)return [];
    if((job.type==='launch-obs'&&!policy(agent).recoveryEnabled)||(job.type==='restart-idle-obs'&&(!policy(agent).restartEnabled||!idle(agent.metrics)))){job.status='cancelled';job.detail='Room recovery disabled.';job.finishedAt=iso();save();return [];}
    if(job.status==='queued'){
      job.status='dispatched';job.dispatchedAt=iso();
      if(job.type==='collect-diagnostics')job.expiresAt=new Date(Date.now()+20*60000).toISOString();
      save();
    }
    return [{opsVersion:1,id:job.id,type:job.type,hours:job.hours,category:job.category,expiresAt:job.expiresAt}];
  }
  function publicRoom(agent){
    const r=roomState(agent);
    return {supported:capable(agent),globalRouting:state.globalRouting,mediaRoutingEnabled:r.mediaRoutingEnabled,recoveryEnabled:r.recoveryEnabled,recoveryMaster,restartMaster,policy:policy(agent),ipHistory:r.ipHistory,online:online(agent)};
  }
  function publicJob(job){const {agentId,...rest}=job;return rest;}
  function editBoolean(body,key,target){if(Object.hasOwn(body,key)){if(typeof body[key]!=='boolean')throw new Error(key+' must be a boolean');target[key]=body[key];}}
  function findRoom(id){return Object.values(agents()).find(a=>a.roomId===id);}
  async function receiveArchive(req,res,job){
    if(job.type!=='collect-diagnostics'||job.status!=='running'||uploads.has(job.id))return sendJson(res,409,{error:'Job not accepting an archive.'});
    const length=Number(req.headers['content-length']);
    if(!Number.isSafeInteger(length)||length<4||length>MAX_ARCHIVE||req.headers['content-type']!=='application/zip')return sendJson(res,413,{error:'Archive exceeds size limit or missing ZIP metadata.'});
    const already=Object.values(state.jobs).reduce((sum,j)=>sum+(j.archiveBytes||0),0);
    if(already+length+uploads.size*MAX_ARCHIVE>MAX_STORAGE)return sendJson(res,507,{error:'Diagnostic storage quota reached.'});
    uploads.add(job.id);
    const tmp=path.join(archives,job.id+'.part'),target=path.join(archives,job.id+'.zip');
    let total=0,header=Buffer.alloc(0);
    const limiter=new Transform({transform(chunk,enc,done){total+=chunk.length;if(total>length||total>MAX_ARCHIVE)return done(new Error('Size limit'));if(header.length<4)header=Buffer.concat([header,chunk.subarray(0,4-header.length)]);done(null,chunk);}});
    try {
      await pipeline(req,limiter,fs.createWriteStream(tmp,{flags:'wx',mode:0o600}));
      if(total!==length||header.toString('hex')!=='504b0304')throw new Error('Incomplete or invalid ZIP upload.');
      if(job.status!=='running'||Date.now()>Date.parse(job.expiresAt))throw new Error('Job no longer active.');
      await fsp.rename(tmp,target);
      job.archiveBytes=total;job.finishedAt=iso();job.status='succeeded';job.detail='Archive stored. See manifest for collection limits.';save();sendJson(res,201,{ok:true});
    }catch(err){await fsp.rm(tmp,{force:true}).catch(()=>{});job.status='failed';job.detail='Archive upload incomplete or rejected.';job.finishedAt=iso();save();if(!res.destroyed&&!res.headersSent)sendJson(res,400,{error:job.detail});}
    finally{uploads.delete(job.id);}
  }
  async function handle(req,res,url){
    const p=url.pathname,m=req.method;
    if(p==='/slack/version'&&m==='POST'){
      const secret=String(process.env.SLACK_SIGNING_SECRET||''),team=String(process.env.SWISH_VERSION_SLACK_TEAM_ID||''),allowed=new Set(String(process.env.SWISH_VERSION_SLACK_ADMIN_IDS||'').split(',').map(s=>s.trim()).filter(Boolean));
      if(!secret||!team||!allowed.size)return sendJson(res,503,{error:'Version bot not configured.'});
      const chunks=[];let length=0;
      for await(const chunk of req){length+=chunk.length;if(length>8192)return sendJson(res,413,{error:'Request too large.'});chunks.push(chunk);}
      const raw=Buffer.concat(chunks).toString('utf8');
      if(!verifySlack({raw,headers:req.headers,secret}))return sendJson(res,401,{error:'Invalid Slack signature.'});
      const form=new URLSearchParams(raw),userId=form.get('user_id');
      if(form.get('team_id')!==team||!allowed.has(userId))return sendJson(res,403,{error:'User not authorized to record approved versions.'});
      const parsed=parseVersionMessage(form.get('text'));
      if(!parsed)return sendJson(res,200,{response_type:'ephemeral',text:'Use /swish-version OBS 32.0.1 | optional change note. Records an approved version only; does not install software.'});
      const fingerprint=crypto.createHash('sha256').update(raw+req.headers['x-slack-request-timestamp']).digest('hex');
      if(state.slackSeen.includes(fingerprint))return sendJson(res,200,{response_type:'ephemeral',text:'Version approval already recorded.'});
      state.slackSeen.push(fingerprint);state.slackSeen=state.slackSeen.slice(-500);
      state.approvedVersions[parsed.app]={version:parsed.version,note:parsed.note,at:iso(),by:'slack:'+userId};
      audit('slack:'+userId,'approve-version',null,parsed.app+' '+parsed.version);save();
      return sendJson(res,200,{response_type:'ephemeral',text:'Recorded approved '+parsed.app+' version '+parsed.version+'. No software was updated.'});
    }
    const agentMatch=p.match(/^\/api\/agent\/ops\/jobs\/([^/]+)\/(result|archive)$/);
    if(agentMatch&&m==='POST'){
      const agent=agentByToken(req);if(!agent)return sendJson(res,401,{error:'Invalid agent credentials.'});
      const id=agentMatch[1],job=uuid.test(id)&&state.jobs[id];cleanup();
      if(!job||job.agentId!==agent.agentId)return sendJson(res,404,{error:'Unknown job.'});
      if(agentMatch[2]==='archive')return receiveArchive(req,res,job);
      const body=await readJson(req,8192),status=body.status;
      if(!active(job))return sendJson(res,409,{error:'Job no longer active.'});
      if(status==='running'&&job.status==='dispatched'){job.status='running';job.startedAt=iso();}
      else if(job.status==='running'&&['failed','needs-review','succeeded'].includes(status)&&!(job.type==='collect-diagnostics'&&status==='succeeded')){job.status=status;job.finishedAt=iso();job.detail=safeStr(body.detail,500);}
      else return sendJson(res,409,{error:'Invalid job transition.'});
      save();return sendJson(res,200,{ok:true});
    }
    if(!p.startsWith('/api/ops/'))return sendJson(res,404,{error:'Not found.'});
    const adminOnly=m!=='GET'||/\/jobs(?:\/|$)|\/audit$|^\/api\/ops\/(?:knowledge|ai|fleet)(?:\/|$)/.test(p);
    const user=requirePermission(req,res,adminOnly?'settings:manage':'technical:view');
    if(!user)return true; cleanup();
    if(p==='/api/ops/settings'&&m==='GET')return sendJson(res,200,{globalRouting:state.globalRouting,recoveryMaster,approvedVersions:state.approvedVersions,merakiConfigured:meraki.configured,aiConfigured:ai.configured});
    if(p==='/api/ops/settings'&&m==='POST'){
      const body=await readJson(req,8192);
      if(typeof body.globalRouting!=='boolean')return sendJson(res,400,{error:'globalRouting must be boolean.'});
      state.globalRouting=body.globalRouting;audit(user.email,'global-routing',null,String(state.globalRouting));save();return sendJson(res,200,{globalRouting:state.globalRouting});
    }
    if(p==='/api/ops/ai/settings'&&m==='GET')return sendJson(res,200,ai.status());
    if(p==='/api/ops/ai/settings'&&m==='POST'){
      const body=await readJson(req,8192);
      try{const settings=ai.setBudget(body.budgetUsd);audit(user.email,'ai-budget',null,String(settings.budgetUsd));save();return sendJson(res,200,settings);}catch(e){return sendJson(res,400,{error:e.message});}
    }
    if(p==='/api/ops/knowledge'&&m==='GET')return sendJson(res,200,{entries:knowledge.list()});
    if(p==='/api/ops/knowledge'&&m==='POST'){
      const b=await readJson(req,8192);
      try{const entry=knowledge.put(b,user.email,id=>Boolean(findRoom(id)));audit(user.email,'approve-knowledge',entry.roomId,entry.id);save();return sendJson(res,200,{entry});}
      catch(e){return sendJson(res,400,{error:e.message});}
    }
    if(p==='/api/ops/knowledge/delete'&&m==='POST'){
      const b=await readJson(req,8192);if(!knowledge.remove(b.id))return sendJson(res,404,{error:'Knowledge entry not found.'});
      audit(user.email,'delete-knowledge',null,safeStr(b.id));save();return sendJson(res,200,{ok:true});
    }
    if(p==='/api/ops/fleet/report'&&m==='GET'){
      const hours=Number(url.searchParams.get('hours')||168);if(!validHours(hours))return sendJson(res,400,{error:'Select 24 or 168 hours.'});
      return sendJson(res,200,await fleetReport(hours));
    }
    if(p==='/api/ops/fleet/preview'&&m==='POST'){
      const b=await readJson(req,8192);if(!validQuestion(b))return sendJson(res,400,{error:'Choose a period and diagnostic question.'});
      try{const report=await fleetReport(b.hours),aliases=report.rooms.map((r,i)=>({alias:'Room '+(i+1),roomName:r.roomName}));
        // Only local UI receives the alias map; the provider sees no room names or IDs.
        const context={question:b.question.trim(),hours:b.hours,report:{...report,rooms:report.rooms.map(({roomId,roomName,...r},i)=>({alias:aliases[i].alias,...r}))},knowledge:knowledge.retrieve(b.question,null)};
        const result=ai.preview({user:user.email,scope:'fleet',context});return sendJson(res,200,{...result,aliases});}
      catch(e){return sendJson(res,503,{error:e.message});}
    }
    if(p==='/api/ops/fleet/diagnose'&&m==='POST'){
      const b=await readJson(req,8192);if(b.confirm!==true||typeof b.previewId!=='string')return sendJson(res,400,{error:'Confirm the exact AI preview.'});
      try{const result=await ai.diagnose({user:user.email,scope:'fleet',previewId:b.previewId});audit(user.email,'ai-fleet-diagnosis',null,'Approved fleet preview');save();return sendJson(res,200,result);}
      catch(e){return sendJson(res,503,{error:e.message});}
    }
    if(p==='/api/ops/versions'&&m==='GET')return sendJson(res,200,{approvedVersions:state.approvedVersions});
    if(p==='/api/ops/versions'&&m==='POST'){
      const b=await readJson(req,8192);
      if(!SOFTWARE.has(b.app)||typeof b.version!=='string'||!b.version.trim()||b.version.length>80)return sendJson(res,400,{error:'Choose supported software and a version.'});
      state.approvedVersions[b.app]={version:b.version.trim(),by:user.email,at:iso(),note:safeStr(b.note,300)};
      audit(user.email,'approve-version',null,b.app+' '+b.version);save();return sendJson(res,200,{approvedVersions:state.approvedVersions});
    }
    if(p==='/api/ops/audit'&&m==='GET')return sendJson(res,200,{audit:state.audit.slice(-200).reverse()});
    const roomMatch=p.match(/^\/api\/ops\/rooms\/([^/]+)(?:\/(settings|jobs|history|meraki|diagnose|preview))?$/);
    if(roomMatch){
      const id=decodeURIComponent(roomMatch[1]),agent=findRoom(id);
      if(!agent)return sendJson(res,404,{error:'Room not found.'});
      const section=roomMatch[2];
      if(!section&&m==='GET')return sendJson(res,200,publicRoom(agent));
      if(section==='meraki'&&m==='GET'){
        try{return sendJson(res,200,await meraki.roomMeraki(agent.metrics||{}));}catch(e){return sendJson(res,503,{error:e.message});}
      }
      if(section==='preview'&&m==='POST'){
        const b=await readJson(req,8192);if(!validQuestion(b))return sendJson(res,400,{error:'Choose a period and diagnostic question.'});
        if(!ai.configured)return sendJson(res,503,{error:'AI provider is not configured.'});
        let evidence=null;
        if(b.archiveId){
          const job=typeof b.archiveId==='string'&&uuid.test(b.archiveId)&&state.jobs[b.archiveId];
          if(!job||job.agentId!==agent.agentId||job.status!=='succeeded'||!job.archiveBytes||job.type!=='collect-diagnostics')return sendJson(res,404,{error:'Room diagnostic archive not available.'});
          try{evidence={hours:job.hours,category:job.category,collectedAt:job.finishedAt,...await getEvidence(job)};}catch(e){return sendJson(res,503,{error:e.message});}
        }
        try{const context={question:b.question.trim(),telemetry:buildContext(agent,await history(agent,b.hours),b.hours),logEvidence:evidence,knowledge:knowledge.retrieve(b.question,id)};
          return sendJson(res,200,ai.preview({user:user.email,scope:id,context}));}
        catch(e){return sendJson(res,503,{error:e.message});}
      }
      if(section==='diagnose'&&m==='POST'){
        const b=await readJson(req,8192);
        if(!ai.configured)return sendJson(res,503,{error:'AI provider is not configured.'});
        if(b.confirm!==true||typeof b.previewId!=='string')return sendJson(res,400,{error:'Review and confirm the exact AI preview first.'});
        try{const result=await ai.diagnose({user:user.email,scope:id,previewId:b.previewId});audit(user.email,'ai-diagnosis',id,'Approved room preview');save();return sendJson(res,200,result);}catch(e){return sendJson(res,503,{error:e.message});}
      }
      if(section==='settings'&&m==='POST'){
        const b=await readJson(req,8192),r=roomState(agent);
        if(!capable(agent))return sendJson(res,409,{error:'Update the room to Agent V2 before changing controls.'});
        const next={...r};
        try{editBoolean(b,'mediaRoutingEnabled',next);editBoolean(b,'recoveryEnabled',next);}catch(e){return sendJson(res,400,{error:e.message});}
        if(next.recoveryEnabled&&!recoveryMaster)return sendJson(res,409,{error:'Recovery pilot not enabled on the server.'});
        state.rooms[agent.agentId]=next;audit(user.email,'room-settings',id,JSON.stringify({mediaRoutingEnabled:next.mediaRoutingEnabled,recoveryEnabled:next.recoveryEnabled}));save();return sendJson(res,200,publicRoom(agent));
      }
      if(section==='history'&&m==='GET'){
        const hours=[1,24,168,720].includes(Number(url.searchParams.get('hours')))?Number(url.searchParams.get('hours')):24;
        return sendJson(res,200,{hours,samples:await history(agent,hours),ipHistory:roomState(agent).ipHistory});
      }
      if(section==='jobs'&&m==='GET')return sendJson(res,200,{jobs:Object.values(state.jobs).filter(j=>j.agentId===agent.agentId).reverse().slice(0,30).map(publicJob)});
      if(section==='jobs'&&m==='POST'){
        const b=await readJson(req,8192),type=b.type;
        if(!capable(agent))return sendJson(res,409,{error:'Agent V2 required.'});
        if(!['collect-diagnostics','launch-obs','restart-idle-obs'].includes(type))return sendJson(res,400,{error:'Unsupported action.'});
        if(Object.values(state.jobs).some(j=>j.agentId===agent.agentId&&active(j)))return sendJson(res,409,{error:'A job is already active for this room.'});
        if(type==='launch-obs'||type==='restart-idle-obs'){
          if(type==='restart-idle-obs'&&(!policy(agent).restartEnabled||!online(agent)||!idle(agent.metrics)||b.confirm!==true||b.maintenance!==true))return sendJson(res,409,{error:'Requires explicit maintenance approval and authenticated proof all OBS outputs are idle.'});
          if(type==='launch-obs'&&(!policy(agent).recoveryEnabled||!online(agent)||agent.metrics?.obsRunning!==false||b.confirm!==true))return sendJson(res,409,{error:'Requires recovery enabled, recent stopped-OBS state and explicit confirmation.'});
          if(Object.values(state.jobs).some(j=>j.agentId===agent.agentId&&['launch-obs','restart-idle-obs'].includes(j.type)&&Date.now()-Date.parse(j.createdAt)<10*60000))return sendJson(res,409,{error:'Recovery cooldown active; investigate logs.'});
        }else if(![24,168].includes(b.hours)||!categories.has(b.category))return sendJson(res,400,{error:'Select 24 or 168 hours and a supported log category.'});
        const job={id:crypto.randomUUID(),agentId:agent.agentId,roomId:id,roomName:roomName(agent),type,status:'queued',createdAt:iso(),requestedBy:user.email,expiresAt:new Date(Date.now()+(type!=='collect-diagnostics'?90000:24*3600000)).toISOString(),...(type==='collect-diagnostics'?{hours:b.hours,category:b.category}:{})};
        state.jobs[job.id]=job;audit(user.email,type,id,job.id);save();return sendJson(res,202,{job:publicJob(job)});
      }
    }
    const cancel=p.match(/^\/api\/ops\/jobs\/([^/]+)\/cancel$/);
    if(cancel&&m==='POST'){
      const job=uuid.test(cancel[1])&&state.jobs[cancel[1]];
      if(!job)return sendJson(res,404,{error:'Unknown job.'});
      if(!['queued','dispatched'].includes(job.status))return sendJson(res,409,{error:'Only jobs not yet running can be cancelled.'});
      job.status='cancelled';job.detail='Cancelled before execution.';job.finishedAt=iso();audit(user.email,'cancel-job',job.roomId,job.id);save();return sendJson(res,200,{job:publicJob(job)});
    }
    const download=p.match(/^\/api\/ops\/jobs\/([^/]+)\/download$/);
    if(download&&m==='GET'){
      const job=uuid.test(download[1])&&state.jobs[download[1]];
      if(!job||job.status!=='succeeded'||!job.archiveBytes)return sendJson(res,404,{error:'Archive not available.'});
      const target=path.join(archives,job.id+'.zip');
      const stat=await fsp.stat(target).catch(()=>null);if(!stat)return sendJson(res,404,{error:'Archive missing.'});
      audit(user.email,'download-diagnostics',job.roomId,job.id);save();
      res.writeHead(200,{'content-type':'application/zip','content-length':stat.size,'content-disposition':'attachment; filename="swish-diagnostics-'+job.id+'.zip"','cache-control':'no-store','x-content-type-options':'nosniff'});
      await pipeline(fs.createReadStream(target),res).catch(()=>{});return true;
    }
    return sendJson(res,404,{error:'Not found.'});
  }
  return {handle,policy,commands,ingest,publicRoom,cleanup};
}
module.exports={createOperations};
