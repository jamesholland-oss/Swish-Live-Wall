'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),os=require('node:os'),path=require('node:path'),fs=require('node:fs/promises');
const {routeFinalizedMedia,resolveTarget}=require('../agent/media-router');
const {parseMacNetstat,rates}=require('../agent/telemetry');
const {collectDiagnostics}=require('../agent/diagnostics-v2');
const {launchStoppedObs}=require('../agent/recovery');
const {matchClient}=require('../control-server/meraki-readonly');
const {buildContext}=require('../control-server/ai-diagnostics');
test('media routing is opt-in, same-directory-root, non-overwriting, never copy fallback',async()=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'swish-route-'));
  try{
    const root=path.join(await fs.realpath(temp),'TT Grails','CONTENT');await fs.mkdir(root,{recursive:true});
    const source=path.join(root,'Replay 1.mov');await fs.writeFile(source,'original');
    const stat=()=>fs.stat(source);
    let moves=0;
    const rename=async(a,b)=>{moves++;await fs.rename(a,b);}; // test-only stand-in for macOS exclusive rename.
    const off=await routeFinalizedMedia({source,kind:'clip',sourceStat:await stat(),enabled:false,rename});
    assert.equal(off.status,'disabled');assert.equal(moves,0);assert.equal((await fs.readdir(root)).length,1);
    const target=path.join(root,'CLIPS','Replay 1.mov');
    await fs.mkdir(path.dirname(target));await fs.writeFile(target,'different contents');
    const collision=await routeFinalizedMedia({source,kind:'clip',sourceStat:await stat(),enabled:true,rename});
    assert.equal(collision.status,'blocked');assert.equal(moves,0);assert.equal(await fs.readFile(target,'utf8'),'different contents');assert.equal(await fs.readFile(source,'utf8'),'original');
    await fs.unlink(target);
    const failure=await routeFinalizedMedia({source,kind:'clip',sourceStat:await stat(),enabled:true,rename:async()=>{throw new Error('EXDEV');}});
    assert.equal(failure.status,'error');assert.equal(await fs.readFile(source,'utf8'),'original');await assert.rejects(fs.stat(target));
    const result=await routeFinalizedMedia({source,kind:'clip',sourceStat:await stat(),enabled:true,rename});
    assert.equal(result.status,'moved');assert.equal(await fs.readFile(target,'utf8'),'original');await assert.rejects(stat());assert.equal(moves,1);
    const organized=await routeFinalizedMedia({source:target,kind:'clip',sourceStat:await fs.stat(target),enabled:true,rename});
    assert.equal(organized.status,'already-organized');assert.equal(moves,1);
    assert.equal(resolveTarget(path.join(temp,'Replay.mov'),'clip'),null);
    assert.equal(resolveTarget(path.join(root,'secret.txt'),'vod'),null);
    const vod=path.join(root,'stream.mp4');await fs.writeFile(vod,'vod');
    const v=await routeFinalizedMedia({source:vod,kind:'vod',sourceStat:await fs.stat(vod),enabled:true,rename});
    assert.equal(v.status,'moved');assert.equal(v.destinationPath,path.join(root,'VODS','stream.mp4'));
    const s=path.join(root,'Replay 2.mov');await fs.writeFile(s,'other');
    const lease=await routeFinalizedMedia({source:s,kind:'clip',sourceStat:await fs.stat(s),enabled:true,stillEnabled:()=>false,rename});
    assert.equal(lease.status,'disabled');assert.equal(await fs.readFile(s,'utf8'),'other');
  }finally{await fs.rm(temp,{recursive:true,force:true});}
});
test('network counters compute real deltas and reject resets or interface changes',()=>{
  const raw='Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\nen0 1500 <Link#4> aa:bb:cc:dd:ee:ff 100 0 1000000 200 0 5000000 0\nen0 1500 192.168.1 192.168.1.2 100 - 1000000 200 - 5000000 -';
  assert.deepEqual(parseMacNetstat(raw,'en0'),{rx:1000000,tx:5000000});
  assert.deepEqual(rates({name:'en0',at:0,rx:1000000,tx:5000000},{name:'en0',rx:2000000,tx:10000000},1000),{downloadMbps:8,uploadMbps:40});
  assert.equal(rates({name:'en0',at:0,rx:1000000,tx:5000000},{name:'en1',rx:2000000,tx:10000000},1000).uploadMbps,null);
  assert.equal(rates({name:'en0',at:0,rx:1000000,tx:5000000},{name:'en0',rx:0,tx:0},1000).uploadMbps,null);
});
test('Meraki joins by MAC only and AI context omits device identifiers and paths',()=>{
  const m={interfaces:[{mac:'aa:bb:cc:dd:ee:ff',ip:'10.0.0.1'}],localIp:'10.0.0.1',recordingDirectory:'/secret/path',cpuPercent:10,obsRunning:true};
  assert.equal(matchClient([{id:'wrong',ip:'10.0.0.1',mac:'11:22:33:44:55:66'}],m),null);
  assert.equal(matchClient([{id:'correct',ip:'10.0.0.8',mac:'AA:BB:CC:DD:EE:FF'}],m).id,'correct');
  const context=JSON.stringify(buildContext({hostname:'private',metrics:m},[{at:new Date().toISOString(),cpuPercent:20,localIp:'10.0.0.1'}],24));
  for(const forbidden of ['10.0.0.1','private','/secret/path','aa:bb:cc'])assert.ok(!context.includes(forbidden));
});
test('recovery never terminates running OBS and does not start broadcasting',async()=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'swish-obs-'));
  let launches=0;
  const args={platform:'darwin',executable:temp,launch:async()=>launches++,query:async()=>({obsWebSocketAuthenticated:true}),waitFn:async()=>{}};
  try{
    await assert.rejects(launchStoppedObs({...args,isRunning:async()=>true}),/already running/);assert.equal(launches,0);
    await assert.rejects(launchStoppedObs({...args,isRunning:async()=>false,stillApproved:()=>false}),/approval/);assert.equal(launches,0);
    const result=await launchStoppedObs({...args,isRunning:async()=>false});assert.equal(launches,1);assert.equal(result.status,'succeeded');assert.match(result.detail,/Streaming was not started/);
  }finally{await fs.rm(temp,{recursive:true,force:true});}
});
test('diagnostics archive includes allowed logs and manifest but excludes credentials/video', {skip:process.platform!=='linux'},async()=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'swish-diagnostics-'));
  const {execFileSync}=require('node:child_process');
  try{const input=path.join(temp,'inputs');await fs.mkdir(input);await fs.writeFile(path.join(input,'obs.log'),'OBS log');await fs.writeFile(path.join(input,'credential.json'),'DO NOT INCLUDE');await fs.writeFile(path.join(input,'movie.mp4'),'large media');await fs.symlink(path.join(input,'credential.json'),path.join(input,'link.log'));
    const bundle=await collectDiagnostics(temp,24,{kind:'obs',logRoots:[['obs',input]],metrics:{cpuPercent:1}});
    const names=execFileSync('unzip',['-Z1',bundle.archivePath],{encoding:'utf8'});
    assert.match(names,/obs\.log/);assert.match(names,/manifest\.json/);assert.doesNotMatch(names,/credential|movie|link\.log/);
  }finally{await fs.rm(temp,{recursive:true,force:true});}
});
test('version bot parses explicit approvals and rejects unsigned, stale and ambiguous messages',()=>{
  const {parseVersionMessage,verifySlack}=require('../control-server/version-message');
  const crypto=require('node:crypto');
  assert.deepEqual(parseVersionMessage('Stream Deck 7.2.0 | holiday update'),{app:'Stream Deck',version:'7.2.0',note:'holiday update'});
  assert.equal(parseVersionMessage('please update every computer'),null);
  assert.equal(parseVersionMessage('OBS 32.0.1; restart'),null);
  const now=Date.now(),timestamp=String(Math.floor(now/1000)),raw='text=OBS+32.0.1',secret='isolated-test-secret';
  const signature='v0='+crypto.createHmac('sha256',secret).update('v0:'+timestamp+':'+raw).digest('hex');
  const headers={'x-slack-request-timestamp':timestamp,'x-slack-signature':signature};
  assert.equal(verifySlack({raw,headers,secret,now}),true);
  assert.equal(verifySlack({raw:raw+'x',headers,secret,now}),false);
  assert.equal(verifySlack({raw,headers,secret,now:now+400000}),false);
});
test('OBS lag alert is based on interval deltas, not cumulative counts',()=>{
  const {createLagSampler}=require('../agent/telemetry');const sample=createLagSampler();
  const stats=(bad,total,active=true)=>({streamingActive:active,obsStats:{renderSkippedFrames:bad,renderTotalFrames:total,outputSkippedFrames:0,outputTotalFrames:total}});
  assert.equal(sample(stats(100,10000)).renderLagPercent,null);
  assert.equal(sample(stats(100,10100)).renderLagPercent,0);
  assert.equal(sample(stats(104,10200)).consecutiveLagSamples,1);
  assert.equal(sample(stats(108,10300)).consecutiveLagSamples,2);
  assert.equal(sample(stats(0,0)).consecutiveLagSamples,0);
  assert.equal(sample(stats(0,100,false)).renderLagPercent,null);
});
