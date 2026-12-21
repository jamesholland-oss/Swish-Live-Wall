'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),net=require('node:net'),{spawn,execFileSync}=require('node:child_process');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
test('isolated server: real auth, room policy, IP history, diagnostic lifecycle, safe recovery gates, portal',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'swish-ops-'));
 const listener=net.createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));const port=listener.address().port;await new Promise(r=>listener.close(r));
 const server=spawn(process.execPath,['control-server/server-wrapper.js'],{env:{PATH:process.env.PATH,HOME:dir,PORT:String(port),DATA_DIR:dir,AGENT_ENROLLMENT_KEY:'isolated-test-key',CONTROL_USERS_JSON:JSON.stringify([{email:'admin@test.invalid',password:'test',role:'admin'},{email:'viewer@test.invalid',password:'test',role:'viewer'}]),SWISH_OPS_RECOVERY_ENABLED:'1'},stdio:['ignore','pipe','pipe']});
 let logs='';server.stderr.on('data',d=>logs+=d);server.stdout.on('data',d=>logs+=d);
 const base='http://127.0.0.1:'+port;
 async function request(target,{method='GET',body,token,raw}={}){
   const response=await fetch(base+target,{method,headers:{...(body?{'content-type':raw?'application/zip':'application/json'}:{}),...(token?{authorization:'Bearer '+token}:{})},body:body?raw?body:JSON.stringify(body):undefined});return {status:response.status,data:raw&&method==='GET'?Buffer.from(await response.arrayBuffer()):await response.json().catch(()=>null)};
 }
 try{
  for(let i=0;i<100;i++){try{if((await fetch(base+'/health')).ok)break;}catch(_){}await wait(50);}
  const health=await request('/health');assert.equal(health.status,200,logs);
  const login=async email=>(await request('/api/login',{method:'POST',body:{email,password:'test'}})).data.token;
  const admin=await login('admin@test.invalid'),viewer=await login('viewer@test.invalid');
  const enroll=async name=>(await request('/api/agent/enroll',{method:'POST',token:'isolated-test-key',body:{roomName:name,hostname:name,platform:'darwin-arm64'}})).data;
  const a=await enroll('Test TT'),b=await enroll('Test FN');
  const heartbeat=async (agent,ip,obsRunning=false,capabilities=['ops-jobs-v1'])=>request('/api/agent/heartbeat',{method:'POST',token:agent.token,body:{agentId:agent.agentId,roomId:agent.roomId,capabilities,metrics:{localIp:ip,network:{uploadMbps:5,downloadMbps:2},obsRunning,uptimeSeconds:3600,recordingActive:false}}});
  assert.equal((await heartbeat(a,'192.168.2.10')).data.policy.mediaRoutingEnabled,false);
  await heartbeat(b,'192.168.2.11');
  assert.equal((await request('/api/ops/settings',{method:'POST',token:viewer,body:{globalRouting:true}})).status,403);
  const room='/api/ops/rooms/'+a.roomId;
  assert.equal((await request(room+'/settings',{method:'POST',token:admin,body:{mediaRoutingEnabled:true}})).status,200);
  assert.equal((await heartbeat(a,'192.168.2.20')).data.policy.mediaRoutingEnabled,false);
  await request('/api/ops/settings',{method:'POST',token:admin,body:{globalRouting:true}});
  assert.equal((await heartbeat(a,'192.168.2.20')).data.policy.mediaRoutingEnabled,true);
  assert.equal((await heartbeat(b,'192.168.2.11')).data.policy.mediaRoutingEnabled,false);
  const info=(await request(room,{token:admin})).data;assert.deepEqual(info.ipHistory.map(h=>h.ip),['192.168.2.10','192.168.2.20']);
  assert.equal((await request(room+'/history?hours=720',{token:admin})).data.samples.length,1);
  assert.equal((await request(room+'/jobs',{method:'POST',token:viewer,body:{type:'collect-diagnostics',hours:24,category:'full'}})).status,403);
  const queued=await request(room+'/jobs',{method:'POST',token:admin,body:{type:'collect-diagnostics',hours:168,category:'obs'}});assert.equal(queued.status,202);
  const job=(await heartbeat(a,'192.168.2.20')).data.commands[0];assert.equal(job.id,queued.data.job.id);assert.equal(job.hours,168);
  const jobUrl='/api/agent/ops/jobs/'+job.id;
  assert.equal((await request(jobUrl+'/result',{method:'POST',token:b.token,body:{status:'running'}})).status,404);
  assert.equal((await request(jobUrl+'/result',{method:'POST',token:a.token,body:{status:'running'}})).status,200);
  await fs.writeFile(path.join(dir,'test.log'),'test diagnostic contents');
  execFileSync('zip',['-j',path.join(dir,'archive.zip'),path.join(dir,'test.log')],{stdio:'ignore'});
  const archive=await fs.readFile(path.join(dir,'archive.zip'));
  assert.equal((await request(jobUrl+'/archive',{method:'POST',token:a.token,body:archive,raw:true})).status,201);
  assert.equal((await request('/api/ops/jobs/'+job.id+'/download',{token:viewer})).status,403);
  const downloaded=await request('/api/ops/jobs/'+job.id+'/download',{token:admin,raw:true});assert.deepEqual(downloaded.data,archive);
  assert.equal((await request(room+'/jobs',{method:'POST',token:admin,body:{type:'restart-shell',confirm:true}})).status,400);
  assert.equal((await request(room+'/jobs',{method:'POST',token:admin,body:{type:'launch-obs',confirm:true}})).status,409);
  await request(room+'/settings',{method:'POST',token:admin,body:{recoveryEnabled:true}});
  await heartbeat(a,'192.168.2.20',true);
  assert.equal((await request(room+'/jobs',{method:'POST',token:admin,body:{type:'launch-obs',confirm:true}})).status,409);
  await heartbeat(a,'192.168.2.20',false);
  assert.equal((await request(room+'/jobs',{method:'POST',token:admin,body:{type:'launch-obs',confirm:false}})).status,409);
  assert.equal((await request(room+'/jobs',{method:'POST',token:admin,body:{type:'launch-obs',confirm:true}})).status,202);
  assert.equal((await heartbeat(a,'192.168.2.20')).data.commands[0].type,'launch-obs');
  assert.equal((await request('/api/ops/versions',{method:'POST',token:admin,body:{app:'OBS',version:'32.0.1'}})).status,200);
  assert.equal((await request('/api/ops/versions',{token:admin})).data.approvedVersions.OBS.version,'32.0.1');
  const portal=await fetch(base+'/monitor');assert.equal(portal.status,200);assert.match(await portal.text(),/Studio monitoring/);assert.match(portal.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.equal((await request('/api/rooms')).status,401);
  assert.equal((await request('/api/ops/rooms/'+a.roomId+'/meraki',{token:admin})).data.configured,false);
  assert.equal((await request(room+'/diagnose',{method:'POST',token:admin,body:{question:'Why?',hours:24,confirm:true}})).status,503);
 }finally{server.kill('SIGTERM');await new Promise(r=>server.once('exit',r));await fs.rm(dir,{recursive:true,force:true});}
});
