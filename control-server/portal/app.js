'use strict';
const $=id=>document.getElementById(id);
const el=(tag,cls='',txt='')=>{const n=document.createElement(tag);n.className=cls;n.textContent=txt;return n;};
let token='',user=null,rooms=[],selected='',timer=null,generation=0,refreshing=false,settings=null;
const can=p=>user?.permissions?.includes('*')||user?.permissions?.includes(p);
const admin=()=>can('settings:manage');
const nice=(v,unit='')=>v!==null&&v!==undefined&&v!==''&&Number.isFinite(Number(v))?Number(v).toLocaleString(undefined,{maximumFractionDigits:1})+unit:'—';
const date=v=>v?new Date(v).toLocaleString():'—';
const duration=v=>v===null||v===undefined?'—':Math.floor(v/86400)+'d '+Math.floor(v%86400/3600)+'h';
const status=(msg,error=false)=>{$('status').textContent=msg;$('status').className='status'+(error?' error':'');};
const button=(label,click,cls='quiet')=>{const b=el('button',cls,label);b.addEventListener('click',async()=>{b.disabled=true;try{await click();}catch(e){status(e.message,true);}finally{b.disabled=false;}});return b;};
const badge=(text,state='')=>el('span','pill '+(['healthy','live','warning','critical','offline'].includes(state)?state:''),text);
const line=(label,value)=>{const n=el('div','line row');n.append(el('span','',label),el('strong','',String(value??'—')));return n;};
async function api(path,opts={}){
  const res=await fetch(path,{...opts,cache:'no-store',headers:{...(opts.body?{'content-type':'application/json'}:{}),...(token?{authorization:'Bearer '+token}:{}),...opts.headers}});
  if(res.status===401&&token){signOut();throw new Error('Session expired. Sign in again.');}
  if(!res.ok){const data=await res.json().catch(()=>({}));throw new Error(data.error||'Request failed: '+res.status);}
  return res.json();
}
function signOut(){token='';user=null;selected='';rooms=[];generation++;clearInterval(timer);$('dashboard').classList.add('hidden');$('login').classList.remove('hidden');$('logout').classList.add('hidden');$('connection').textContent='Not signed in';$('detail').replaceChildren();$('rooms').replaceChildren();$('admin').classList.add('hidden');$('fleet-admin').replaceChildren();$('knowledge-admin').replaceChildren();}
async function signedIn(data){token=data.token;user=data.user;if(!can('rooms:view')){signOut();throw new Error('This account does not have room monitoring access.');}$('login').classList.add('hidden');$('dashboard').classList.remove('hidden');$('logout').classList.remove('hidden');$('connection').textContent=user.name||user.email;clearInterval(timer);await refresh(true);timer=setInterval(()=>refresh(false).catch(()=>{}),15000);}
$('logout').addEventListener('click',signOut);
$('form').addEventListener('submit',async e=>{e.preventDefault();const data=new FormData(e.target);try{const resp=await api('/api/login',{method:'POST',body:JSON.stringify(Object.fromEntries(data))});e.target.reset();await signedIn(resp);}catch(err){$('loginError').textContent=err.message;}});
$('google').addEventListener('click',async()=>{
  // Create the tab synchronously to satisfy mobile browser popup restrictions.
  const popup=window.open('about:blank','swish-google','popup');
  if(!popup){$('loginError').textContent='Allow the Google sign-in window, then try again.';return;}
  try{
    const start=await api('/api/auth/google/start',{method:'POST',body:'{}'});
    const target=new URL(start.authUrl);if(target.origin!=='https://accounts.google.com')throw new Error('Unexpected Google sign-in URL.');
    popup.location.href=target.href;
    const end=Date.now()+120000;
    while(Date.now()<end){await new Promise(r=>setTimeout(r,1500));const data=await api('/api/auth/google/status?flowId='+encodeURIComponent(start.flowId));if(data.status==='complete'){popup.close();await signedIn(data);return;}if(data.status!=='pending')throw new Error(data.error||'Sign-in not completed.');}
    throw new Error('Google sign-in timed out.');
  }catch(e){popup.close();$('loginError').textContent=e.message;}
});
$('refresh').addEventListener('click',()=>refresh(true).catch(e=>status(e.message,true)));
async function refresh(full){
  if(!token||refreshing)return;refreshing=true;const g=generation;
  try{
    const data=await api('/api/rooms');if(g!==generation)return;
    user=data.user||user;rooms=data.rooms||[];
    if(can('technical:view'))settings=await api('/api/ops/settings').catch(()=>null);
    if(g!==generation)return;
    $('connection').textContent='Connected';status('Updated '+new Date().toLocaleTimeString());
    renderList();
    if(selected&&!rooms.some(r=>r.roomId===selected))selected='';
    if(selected){if(full)await renderDetail();else {updateLiveMetrics();await updateJobs();}}
    if(admin()&&settings&&full)renderAdmin();
  }catch(err){if(g===generation){$('connection').textContent='Connection unavailable';status(err.message,true);}}
  finally{refreshing=false;}
}
function renderList(){
  const stats=[['Rooms',rooms.length],['Healthy',rooms.filter(r=>r.health==='healthy').length],['Needs attention',rooms.filter(r=>['warning','critical','offline'].includes(r.health)).length]];
  $('summary').replaceChildren(...stats.map(([name,value])=>{const box=el('div','stat');box.append(el('strong','',String(value)),el('small','',name));return box;}));
  $('roomCount').textContent=rooms.length+' registered';
  $('rooms').replaceChildren(...rooms.map(room=>{const b=el('button','room-row'+(room.roomId===selected?' selected':''));const text=el('div');text.append(el('strong','',room.roomName),el('small','',room.issue||room.hostname||'—'));b.append(text,badge(room.health||'unknown',room.health));b.addEventListener('click',()=>{selected=room.roomId;renderList();renderDetail().catch(e=>status(e.message,true));if(innerWidth<741)$('detail').scrollIntoView({block:'start'});});return b;}));
}
function metricList(room){
 const m=room.metrics||{},n=m.network||{},o=m.obsStats||{},apps=m.productionApps||{};
 return [['CPU',nice(m.cpuPercent,'%')],['Memory pressure',nice(m.memoryPressurePercent,'%')],['Memory used',nice(m.memoryUsedGb,' GB')],['Disk free',nice(m.diskFreeGb,' GB')],['Uptime',duration(m.uptimeSeconds)],['Swap',nice(m.swapUsedMb,' MB')],['Upload',nice(n.uploadMbps,' Mbps')],['Download',nice(n.downloadMbps,' Mbps')],['Thermal',m.thermalStatus||'—'],['OBS',m.obsRunning===true?'Running':m.obsRunning===false?'Stopped':'—'],['Streaming',m.streamingActive===true?'Live':m.streamingActive===false?'Idle':'Unknown'],['Recording',m.recordingActive===true?'Active':m.recordingActive===false?'Idle':'Unknown'],['Render lag',nice(m.obsLag?.renderLagPercent,'%')],['Encoding lag',nice(m.obsLag?.encodingLagPercent,'%')],['Stream skipped',nice(m.streamOutput?.skippedFrames)],['Agent RAM',nice(m.agentRssMb,' MB')],['Agent CPU',nice(m.agentCpuPercent,'%')],['Shade',apps.shade?.running===true?'Running':apps.shade?.running===false?'Stopped':'—']];
}
function updateLiveMetrics(){const room=rooms.find(r=>r.roomId===selected);if(!room)return;const grid=$('liveMetrics');if(grid){grid.replaceChildren(...metricList(room).map(([name,value])=>{const b=el('div','metric');b.append(el('small','',name),el('strong','',value));return b;}));const live=$('liveRoomStatus');if(live){live.textContent=room.health;live.className='pill '+room.health;}}}
async function renderDetail(){
  const room=rooms.find(r=>r.roomId===selected);if(!room)return;
  const root=$('detail');root.replaceChildren();
  const title=el('div','row');title.append(el('h2','',room.roomName));const state=badge(room.health,room.health);state.id='liveRoomStatus';title.append(state);root.append(title,el('p','sub',room.hostname+' · Agent '+(room.appVersion||'unknown')+' · Last seen '+date(room.lastSeenIso)));
  if(!can('technical:view')){root.append(el('p','sub','Your account can view room status but not technical details.'));return;}
  const m=room.metrics||{},ops=room.operations||{};
  const metrics=el('div','metrics');metrics.id='liveMetrics';root.append(metrics);updateLiveMetrics();
  root.append(el('h3','','Network and device'),line('Current IP',m.localIp),line('Interface',m.network?.interface),line('Agent mode',m.agentMode||'legacy'));
  const history=el('details');history.append(el('summary','','IP address history'));for(const h of (ops.ipHistory||[]).slice().reverse())history.append(line(date(h.at),h.ip));if(!ops.ipHistory?.length)history.append(el('p','sub','No address changes recorded yet.'));root.append(history);
  const merakiBox=el('details');merakiBox.append(el('summary','','Meraki network telemetry'));
  merakiBox.append(el('p','sub','Read-only IT policy reference: Shade low / 500 Mbps per endpoint; room non-Shade high / 100 Mbps per room; office normal / 170 Mbps; guests normal / 50 Mbps. Actual configuration is managed by IT.'));
  if(settings?.merakiConfigured){
    const output=el('div','history-scroll');merakiBox.append(button('Read this device from Meraki',async()=>{const d=await api('/api/ops/rooms/'+encodeURIComponent(room.roomId)+'/meraki');output.replaceChildren();if(!d.matched){output.append(el('p','sub',d.reason||'No device matched'));return;}output.append(line('Matched MAC',d.client.mac),line('Reported status',d.client.status),line('Policy',d.policy?.devicePolicy||'Unavailable'),line('Policy ID',d.policy?.groupPolicyId||'—'),el('p','sub','Traffic records are provider-reported, may be partial, and are not real-time per-process speeds.'));for(const t of d.traffic.slice(0,30))output.append(line(t.application||'Unknown application',t.destination||'Unknown destination'));if(d.trafficUnavailable)output.append(el('p','sub','Traffic history unavailable.'));}),output);
  }else merakiBox.append(el('p','sub','Meraki connection not configured on server.'));
  root.append(merakiBox);
  const inventory=el('details');inventory.append(el('summary','','Installed software'));const installed={'macOS':m.macOSVersion,'OBS':m.productionApps?.obs?.version,'Shade':m.productionApps?.shade?.version,'Stream Deck':m.productionApps?.streamDeck?.version,'OBSBOT Center':m.productionApps?.cameraControl?.version,'Swish Agent':room.appVersion};for(const [name,v] of Object.entries(installed)){const approved=settings?.approvedVersions?.[name]?.version;inventory.append(line(name,(v||'Unknown')+(approved?' · Approved: '+approved:'')));}root.append(inventory);
  const historyBox=el('details');historyBox.append(el('summary','','Performance history'));const range=el('select');for(const [v,t] of [[1,'Last hour'],[24,'Last 24 hours'],[168,'Last 7 days'],[720,'Last 30 days']]){const option=el('option','',t);option.value=String(v);range.append(option);}range.value='24';const historyResult=el('div','history-scroll');historyBox.append(range,button('Load history',async()=>{const d=await api('/api/ops/rooms/'+encodeURIComponent(room.roomId)+'/history?hours='+range.value);const table=el('table','data-table');const header=el('tr');for(const h of ['Time','CPU','Memory','Up','Down'])header.append(el('th','',h));table.append(header);for(const s of d.samples.slice().reverse().slice(0,300)){const row=el('tr');for(const v of [date(s.at),nice(s.cpuPercent,'%'),nice(s.memoryPercent,'%'),nice(s.uploadMbps),nice(s.downloadMbps)])row.append(el('td','',v));table.append(row);}historyResult.replaceChildren(el('p','sub',d.samples.length+' stored samples · showing latest 300 · Mbps'),table);}),historyResult);root.append(historyBox);
  root.append(el('h3','','Media routing'),line('OBS recording path',m.recordingDirectory||'Unavailable'),line('Effective state',m.routing?.enabled?'Enabled':ops.supported?'Disabled':'Legacy agent — update required'),line('Rename helper',m.routing?.helperAvailable?'Ready':'Unavailable'),line('Queued recordings',m.routing?.pending??'—'),line('Moved this session',m.routing?.routed??'—'),line('Blocked this session',m.routing?.blocked??'—'),line('Last routing result',m.routing?.lastStatus||'—'));if(m.routing?.lastError)root.append(el('p','error',m.routing.lastError));
  if(can('clips:view')){
    const activity=el('details');activity.append(el('summary','','Recent recording destinations'));const output=el('div','history-scroll');activity.append(button('Load recording events',async()=>{const d=await api('/api/rooms/'+encodeURIComponent(room.roomId)+'/media?limit=20');output.replaceChildren();for(const item of d.media){const row=el('div','job');row.append(el('strong','',item.fileName),line('Event',item.kind+' · '+(item.routingStatus||'legacy')),line('Source',item.sourcePath||'Not recorded'),line('Destination / planned path',item.routedPath||item.shadePath||'Not recorded'));if(item.error)row.append(el('p','error',item.error));output.append(row);}if(!d.media.length)output.append(el('p','sub','No recordings reported.'));}),output);root.append(activity);
  }
  if(can('incidents:view')){
    const events=el('details');events.append(el('summary','','Recent incidents'));const output=el('div','history-scroll');events.append(button('Load incidents',async()=>{const d=await api('/api/incidents');const items=(d.incidents||[]).filter(i=>i.roomId===room.roomId).slice(0,25);output.replaceChildren(...items.map(i=>line(date(i.startedAt||i.createdAt),i.issue||i.message||i.type||'Incident')));if(!items.length)output.append(el('p','sub','No incidents reported.'));}),output);root.append(events);
  }
  if(admin()&&ops.supported){
    root.append(button((ops.mediaRoutingEnabled?'Disable':'Enable')+' routing for this room',async()=>{await api('/api/ops/rooms/'+encodeURIComponent(room.roomId)+'/settings',{method:'POST',body:JSON.stringify({mediaRoutingEnabled:!ops.mediaRoutingEnabled})});await refresh(true);}));
    root.append(el('p','sub','Both global and room switches must be enabled. Changes reach an online agent on its next heartbeat.'));
    const diagnostics=el('div','sep');diagnostics.append(el('h3','','Diagnostics'));
    const form=el('div','form-row'),period=el('select'),category=el('select');
    for(const [v,t] of [['24','Last 24 hours'],['168','Last 7 days']]){const option=el('option','',t);option.value=v;period.append(option);} for(const [v,t] of [['full','Complete available logs'],['system','macOS system'],['obs','OBS'],['shade','Shade'],['network','Network telemetry'],['crash','Crash reports']]){const option=el('option','',t);option.value=v;category.append(option);}form.append(period,category);diagnostics.append(form,button('Request diagnostic archive',async()=>{await api('/api/ops/rooms/'+encodeURIComponent(room.roomId)+'/jobs',{method:'POST',body:JSON.stringify({type:'collect-diagnostics',hours:Number(period.value),category:category.value})});await refresh(true);},'primary'));diagnostics.append(el('p','sub','An offline room queues the request for up to 24 hours. Archive covers the available period at collection time; manifest lists omissions.'));
    const jobs=el('div');jobs.id='room-jobs';diagnostics.append(jobs);root.append(diagnostics);
    const assist=el('div','sep');assist.append(el('h3','','Swish AI diagnostics'),el('p','sub','Ask about this room only. Select a completed diagnostic archive to include fixed log-event evidence. Review the exact provider input before sending.'));
    if(settings?.aiConfigured){
      const archive=el('select');const none=el('option','','Telemetry only');none.value='';archive.append(none);
      const fill=async()=>{const d=await api('/api/ops/rooms/'+encodeURIComponent(room.roomId)+'/jobs');const selectedArchive=archive.value;archive.replaceChildren(none);for(const j of d.jobs.filter(j=>j.archiveBytes&&j.status==='succeeded')){const opt=el('option','',j.category+' · '+(j.hours===168?'7 days':'24 hours')+' · '+date(j.finishedAt));opt.value=j.id;archive.append(opt);}archive.value=selectedArchive;if(!archive.value)archive.value='';};
      assist.append(el('p','sub','Completed diagnostic archive'),archive,button('Reload available archives',fill));
      fill().catch(()=>{});
      assist.append(aiConversation('/api/ops/rooms/'+encodeURIComponent(room.roomId),()=>({archiveId:archive.value}),archive));
    }else assist.append(el('p','sub','AI API connection not configured.'));root.append(assist);
    const recovery=el('div','sep');recovery.append(el('h3','','Assisted recovery'),el('p','sub','Launch stopped OBS. Maintenance restart is available only with every output confirmed idle. No force quit, safe-mode bypass or stream start.'));
    if(ops.recoveryMaster){recovery.append(button((ops.recoveryEnabled?'Disable':'Enable')+' assisted recovery',async()=>{await api('/api/ops/rooms/'+encodeURIComponent(room.roomId)+'/settings',{method:'POST',body:JSON.stringify({recoveryEnabled:!ops.recoveryEnabled})});await refresh(true);}));const launch=button('Approve launch OBS',async()=>{if(!confirm('Launch OBS on '+room.roomName+'? No live stream will start.'))return;await api('/api/ops/rooms/'+encodeURIComponent(room.roomId)+'/jobs',{method:'POST',body:JSON.stringify({type:'launch-obs',confirm:true})});await refresh(true);},'primary');launch.disabled=!ops.recoveryEnabled||!ops.online||m.obsRunning!==false;recovery.append(launch);
      if(ops.restartMaster){const restart=button('Approve idle OBS restart',async()=>{if(!confirm('Only in a maintenance window: restart OBS on '+room.roomName+'? Confirm a local operator will not start any outputs during restart.'))return;await api('/api/ops/rooms/'+encodeURIComponent(room.roomId)+'/jobs',{method:'POST',body:JSON.stringify({type:'restart-idle-obs',confirm:true,maintenance:true})});await refresh(true);});restart.disabled=!ops.policy?.restartEnabled||!ops.online||m.obsRunning!==true||m.obsWebSocketAuthenticated!==true||[m.streamingActive,m.streamReconnecting,m.recordingActive,m.replayBufferActive,m.virtualCameraActive].some(v=>v!==false);recovery.append(restart);}
    }else recovery.append(el('p','sub','Disabled by server pilot configuration.'));root.append(recovery);
    await updateJobs();

  }
}
async function updateJobs(){
  const jobs=$('room-jobs'),roomId=selected;if(!jobs||!roomId||!admin())return;
  try{const list=await api('/api/ops/rooms/'+encodeURIComponent(roomId)+'/jobs');if(selected!==roomId||!jobs.isConnected)return;
    const cards=list.jobs.map(job=>{const b=el('div','job');const header=el('div','row');header.append(el('strong','',job.type==='collect-diagnostics'?'Diagnostic archive':job.type==='restart-idle-obs'?'Maintenance OBS restart':'Launch OBS'),badge(job.status));b.append(header,el('p','',date(job.createdAt)+' · '+(job.detail||'Requested')));if(['queued','dispatched'].includes(job.status))b.append(button('Cancel request',async()=>{await api('/api/ops/jobs/'+encodeURIComponent(job.id)+'/cancel',{method:'POST',body:'{}'});await updateJobs();}));if(job.archiveBytes)b.append(button('Download ZIP',async()=>{const response=await fetch('/api/ops/jobs/'+encodeURIComponent(job.id)+'/download',{headers:{authorization:'Bearer '+token},cache:'no-store'});if(!response.ok)throw new Error('Archive unavailable');const blob=await response.blob(),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='swish-diagnostics-'+job.id+'.zip';a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);}));return b;});jobs.replaceChildren(...cards);
  }catch(e){if(jobs.isConnected)jobs.replaceChildren(el('p','error',e.message));}
}
function renderAdmin(){
  $('admin').classList.remove('hidden');$('global').replaceChildren(el('h3','','Global media routing'),line('Global switch',settings.globalRouting?'Enabled':'Disabled'),button(settings.globalRouting?'Disable all routing':'Enable eligible rooms',async()=>{if(!confirm('Change the global media routing switch?'))return;await api('/api/ops/settings',{method:'POST',body:JSON.stringify({globalRouting:!settings.globalRouting})});await refresh(true);}));
  renderFleetAndKnowledge();
  const v=$('versions');v.replaceChildren(el('h3','','Approved software versions'));
  for(const [app,entry] of Object.entries(settings.approvedVersions||{}))v.append(line(app,entry.version+' · '+date(entry.at)));
  const select=el('select');for(const app of ['macOS','OBS','Shade','Stream Deck','OBSBOT Center','Insta360 Link Controller','Swish Agent']){const option=el('option','',app);option.value=app;select.append(option);}const version=el('input');version.placeholder='Approved version';const note=el('input');note.placeholder='Change note (optional)';v.append(select,version,note,button('Record approved version',async()=>{await api('/api/ops/versions',{method:'POST',body:JSON.stringify({app:select.value,version:version.value,note:note.value})});await refresh(true);}));
}

function selectPeriod(){const select=el('select');for(const [v,t] of [['24','Last 24 hours'],['168','Last 7 days']]){const opt=el('option','',t);opt.value=v;select.append(opt);}return select;}
function aiConversation(base,extra=()=>({}),dependency=null){
 const root=el('div','ai-conversation'),q=el('textarea');q.placeholder='What happened and what should I check?';q.maxLength=1500;
 const range=selectPeriod();const preview=el('div','ai-preview'),answers=el('div','ai-thread');
 let version=0;const clear=()=>{version++;preview.replaceChildren();};
 q.addEventListener('input',clear);range.addEventListener('change',clear);dependency?.addEventListener('change',clear);
 root.append(q,range,button('Prepare AI analysis',async()=>{
   const question=q.value.trim();if(!question)throw Error('Enter a diagnostic question.');
   clear();const stamp=version;
   const d=await api(base+'/preview',{method:'POST',body:JSON.stringify({question,hours:Number(range.value),...extra()})});
   if(stamp!==version||!root.isConnected)return;
   const detail=el('details');detail.open=true;detail.append(el('summary','','Review exact question and evidence'),el('pre','ai-payload',JSON.stringify(d.context,null,2)));
   preview.replaceChildren(el('h4','','Confirm AI request'),el('p','sub','Includes your question, scoped evidence and relevant approved knowledge. Remove sensitive identifiers from the question. Estimated maximum reservation: $'+d.estimatedMaximumUsd.toFixed(4)+'. Preview expires in 5 minutes.'),detail);
   if(d.aliases){const map=el('div','history-scroll');for(const a of d.aliases)map.append(line(a.alias,a.roomName));preview.append(map);}
   preview.append(button('Approve and analyze',async()=>{
     if(stamp!==version)return;
     if(!confirm('Send the displayed question and evidence to OpenAI?'))return;
     const reply=el('div','ai-entry');reply.append(el('strong','','You'),el('p','',question),el('strong','','Swish AI'));const answer=el('p','ai-answer','Analyzing…');reply.append(answer);answers.prepend(reply);preview.replaceChildren();
     try{const result=await api(base+'/diagnose',{method:'POST',body:JSON.stringify({previewId:d.id,confirm:true})});answer.textContent=result.answer;reply.append(el('p','sub','Estimated month usage: $'+result.usage.estimatedUsd.toFixed(3)+' / $'+result.usage.budgetUsd.toFixed(2)));if(d.aliases){const mapping=el('details');mapping.append(el('summary','','Room alias key'));for(const a of d.aliases)mapping.append(line(a.alias,a.roomName));reply.append(mapping);}}catch(e){answer.textContent=e.message;}
   },'primary'));
 }),preview,answers);
 return root;
}
function renderFleetAndKnowledge(){
 const root=$('fleet-admin');root.replaceChildren(el('h3','','Fleet report and Swish AI'));
 const usage=el('div');root.append(usage);
 api('/api/ops/ai/settings').then(d=>{if(!usage.isConnected)return;usage.replaceChildren(line('Provider',d.configured?d.model:'Not configured'),line('Estimated monthly usage','$'+d.estimatedUsd.toFixed(3)+' / $'+d.budgetUsd.toFixed(2)),line('Requests this month',d.requests),el('p','sub','Server-side estimated cap and request limit. Provider billing may differ.'));
   const cap=el('input');cap.type='number';cap.min='0';cap.max=String(d.maxBudgetUsd);cap.step='0.01';cap.value=String(d.budgetUsd);
   usage.append(el('p','sub','Monthly limit (maximum $'+d.maxBudgetUsd+' set by server)'),cap,button('Save AI budget',async()=>{if(cap.value==='')throw Error('Enter a budget.');await api('/api/ops/ai/settings',{method:'POST',body:JSON.stringify({budgetUsd:Number(cap.value)})});await refresh(true);}));
 }).catch(e=>usage.append(el('p','error',e.message)));
 const range=selectPeriod();range.value='168';const result=el('div','fleet-results');root.append(range,button('Load operations report',async()=>{
   const d=await api('/api/ops/fleet/report?hours='+range.value);result.replaceChildren(el('p','sub',d.note));
   const table=el('table','data-table');const head=el('tr');for(const t of ['Room','Status','Incidents','CPU peak','Upload peak','Samples'])head.append(el('th','',t));table.append(head);
   for(const r of d.rooms){const tr=el('tr');for(const t of [r.roomName,r.health,r.incidentCount,nice(r.peakCpu,'%'),nice(r.peakUploadMbps,' Mbps'),r.sampleCount])tr.append(el('td','',String(t)));table.append(tr);}const scroll=el('div','fleet-scroll');scroll.append(table);result.append(scroll);
   result.append(button('Export CSV',()=>{const cell=v=>'"'+String(v??'').replace(/^[=+@-]/,"'$&").replaceAll('"','""')+'"';const headers=['Room','Status','Incidents','CPU peak %','Memory pressure peak %','Upload peak Mbps','Download peak Mbps','Samples'];const lines=[headers,...d.rooms.map(r=>[r.roomName,r.health,r.incidentCount,r.peakCpu,r.peakMemoryPressure,r.peakUploadMbps,r.peakDownloadMbps,r.sampleCount])].map(row=>row.map(cell).join(',')).join('\r\n');const url=URL.createObjectURL(new Blob([lines],{type:'text/csv'})),a=document.createElement('a');a.href=url;a.download='swish-fleet-report.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}));
 }),result);
 if(settings?.aiConfigured)root.append(aiConversation('/api/ops/fleet'));else root.append(el('p','sub','AI analysis will become available after provisioning.'));
 const knowledge=$('knowledge-admin');knowledge.replaceChildren(el('h3','','Approved troubleshooting knowledge'),el('p','sub','Saved SOPs and confirmed fixes may be selected as AI evidence. Never include stream keys, passwords or tokens.'));
 const title=el('input');title.placeholder='Title';title.maxLength=120;
 const text=el('textarea');text.placeholder='Procedure or confirmed resolution';text.maxLength=3000;
 const kind=el('select');for(const k of ['sop','incident','policy','configuration']){const o=el('option','',k);o.value=k;kind.append(o);}
 const scope=el('select');const global=el('option','','All rooms');global.value='';scope.append(global);for(const room of rooms){const o=el('option','',room.roomName);o.value=room.roomId;scope.append(o);}
 const list=el('div','knowledge-list');let editId='';
 const load=async()=>{const d=await api('/api/ops/knowledge');if(!list.isConnected)return;list.replaceChildren();for(const item of d.entries){const box=el('details','job');box.append(el('summary','',item.title+' · '+item.kind),el('p','sub',item.roomId?(rooms.find(r=>r.roomId===item.roomId)?.roomName||'Retired room'):'All rooms'),el('p','knowledge-text',item.text),button('Edit',()=>{editId=item.id;title.value=item.title;text.value=item.text;kind.value=item.kind;scope.value=item.roomId||'';}),button('Delete',async()=>{if(!confirm('Delete this knowledge entry?'))return;await api('/api/ops/knowledge/delete',{method:'POST',body:JSON.stringify({id:item.id})});if(editId===item.id){editId='';title.value='';text.value='';}await load();}));list.append(box);}};
 knowledge.append(title,kind,scope,text,button('Save approved knowledge',async()=>{if(!confirm('Confirm this note is approved for AI retrieval and contains no credentials or sensitive data?'))return;await api('/api/ops/knowledge',{method:'POST',body:JSON.stringify({id:editId,title:title.value,text:text.value,kind:kind.value,roomId:scope.value,approved:true})});editId='';title.value='';text.value='';await load();},'primary'),button('Clear editor',()=>{editId='';title.value='';text.value='';}),list);
 load().catch(e=>list.append(el('p','error',e.message)));
}
