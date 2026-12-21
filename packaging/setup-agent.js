'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {execFileSync}=require('node:child_process');
const {createInterface}=require('node:readline/promises');
const HOME=os.homedir(), SUPPORT=path.join(HOME,'Library','Application Support'), DEST=path.join(SUPPORT,'Swish Agent'),
  PLIST=path.join(HOME,'Library','LaunchAgents','com.swishbreaks.agent.plist'), ID='com.swishbreaks.agent';
const root=__dirname;
const xml=v=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const read=p=>{try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch(_){return null;}};
const write=(p,v)=>{const tmp=p+'.tmp';fs.writeFileSync(tmp,JSON.stringify(v,null,2),{mode:0o600});fs.chmodSync(tmp,0o600);fs.renameSync(tmp,p);};
const run=(cmd,args)=>execFileSync(cmd,args,{stdio:'pipe',encoding:'utf8'});
async function setup(){
  if(process.platform!=='darwin'||process.getuid()===0)throw new Error('Run as the signed-in studio user, not sudo.');
  const uid=process.getuid(),domain='gui/'+uid,service=domain+'/'+ID;
  if(process.argv.includes('--uninstall')){
    try{run('/bin/launchctl',['bootout',service]);}catch(_){}
    fs.rmSync(PLIST,{force:true});
    console.log('Standalone service stopped. Configuration and credentials retained for rollback.');return;
  }
  // Beta 38 does not know about this separate service; avoid duplicate
  // media processing. User must turn off the old app's login item before setup.
  let oldRunning=false;
  try{const found=run('/usr/bin/pgrep',['-x','Swish Control']);oldRunning=Boolean(found.trim());}catch(_){}
  try{oldRunning=oldRunning||Boolean(run('/usr/bin/pgrep',['-x','Swish Live Wall']).trim());}catch(_){}
  if(oldRunning)throw new Error('Quit Swish Control and disable its Login Item first. Do not run two agents.');
  fs.mkdirSync(DEST,{recursive:true,mode:0o700});fs.chmodSync(DEST,0o700);
  fs.mkdirSync(path.join(DEST,'logs'),{recursive:true,mode:0o700});
  fs.mkdirSync(path.dirname(PLIST),{recursive:true,mode:0o700});
  const legacy=['Swish Live Wall','Swish Control'].map(n=>path.join(SUPPORT,n)).find(p=>read(path.join(p,'app-config.json'))?.role==='agent');
  const old=legacy&&read(path.join(legacy,'app-config.json'));
  let configured=read(path.join(DEST,'config.json'));
  if(!configured&&process.argv.includes('--migrate')&&old?.serverUrl&&old?.roomName){
    configured={serverUrl:old.serverUrl,roomName:old.roomName,enrollmentKey:old.agentEnrollmentKey||'',obsWebSocketHost:old.obsWebSocketHost||'127.0.0.1',obsWebSocketPort:old.obsWebSocketPort||4455,obsWebSocketPassword:old.obsWebSocketPassword||''};
    const prior=read(path.join(legacy,'agent','agent-credentials.json'));
    if(prior?.agentId&&prior?.token&&!fs.existsSync(path.join(DEST,'agent-credentials.json')))write(path.join(DEST,'agent-credentials.json'),prior);
    console.log('Existing room enrollment imported: '+configured.roomName+'. Original settings left intact.');
  }
  if(!configured){
    if(!process.stdin.isTTY)throw new Error('Interactive studio account setup required.');
    const rl=createInterface({input:process.stdin,output:process.stdout,terminal:false});
    const ask=async q=>(await rl.question(q)).trim();
    try{
      const serverUrl=await ask('Swish server HTTPS URL: '),roomName=await ask('Room name: ');
      const secret=async q=>{
        // stty needs its stdin attached to the TTY.
        const restore=()=>{try{execFileSync('/bin/stty',['echo'],{stdio:['inherit','ignore','ignore']});}catch(_){}};
        const interrupted=()=>{restore();process.exit(130);};
        process.once('SIGINT',interrupted);
        execFileSync('/bin/stty',['-echo'],{stdio:['inherit','ignore','ignore']});
        try{return await ask(q);}finally{restore();process.removeListener('SIGINT',interrupted);console.log();}
      };
      configured={serverUrl,roomName,enrollmentKey:await secret('Enrollment key: '),obsWebSocketHost:'127.0.0.1',obsWebSocketPort:4455,obsWebSocketPassword:await secret('OBS WebSocket password (blank if disabled): ')};
    }finally{rl.close();}
  }
  const url=new URL(configured.serverUrl);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/'||!configured.roomName)throw new Error('Use the existing HTTPS server origin and a valid room name.');
  configured.serverUrl=url.origin;
  if(process.argv.includes('--enable-ocr'))configured.enableClipOcr=true;
  if(process.argv.includes('--disable-ocr'))configured.enableClipOcr=false;
  write(path.join(DEST,'config.json'),configured);
  const stdOut=path.join(DEST,'logs','agent.out.log'),stdErr=path.join(DEST,'logs','agent.err.log');
  for(const f of [stdOut,stdErr]){fs.closeSync(fs.openSync(f,'a',0o600));fs.chmodSync(f,0o600);}
  const plist='<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>'+ID+'</string><key>ProgramArguments</key><array><string>'+xml(path.join(root,'node'))+'</string><string>'+xml(path.join(root,'standalone.js'))+'</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer><key>ProcessType</key><string>Background</string><key>StandardOutPath</key><string>'+xml(stdOut)+'</string><key>StandardErrorPath</key><string>'+xml(stdErr)+'</string></dict></plist>\n';
  try{run('/bin/launchctl',['bootout',service]);}catch(_){}
  fs.writeFileSync(PLIST,plist,{mode:0o600});run('/usr/bin/plutil',['-lint',PLIST]);run('/bin/launchctl',['bootstrap',domain,PLIST]);run('/bin/launchctl',['kickstart',service]);
  console.log('Standalone service registered. Check the test dashboard for agent version and heartbeat. Routing and recovery remain disabled until approved on the server.');
}
setup().catch(e=>{console.error(e.message);process.exitCode=1;});
