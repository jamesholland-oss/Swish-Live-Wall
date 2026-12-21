'use strict';
const fs=require('node:fs/promises');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// First pilot action: launch a stopped OBS, not terminate a running process,
// bypass crash safe-mode, modify profiles, or start a public broadcast.
async function launchStoppedObs({ isRunning, query, executable='/Applications/OBS.app', platform=process.platform, launch=() => exec('/usr/bin/open',['-a',executable],{timeout:10000}), stillApproved=()=>true, waitFn=wait }) {
  if(platform!=='darwin') throw new Error('OBS launch pilot is macOS only.');
  if(!stillApproved()) throw new Error('Recovery approval is no longer valid.');
  if(await isRunning()) throw new Error('OBS is already running; no process was terminated.');
  if(!(await fs.stat(executable).catch(()=>null))?.isDirectory()) throw new Error('Expected OBS application is not installed.');
  if(!stillApproved() || await isRunning()) throw new Error('OBS state or approval changed; action cancelled.');
  await launch();
  for(let i=0;i<10;i++){
    await waitFn(2000);
    const result=await query();
    if(result.obsWebSocketAuthenticated) return { status:'succeeded', detail:'OBS launched and WebSocket authenticated. Streaming was not started or changed.' };
  }
  return { status:'needs-review',detail:'OBS launch requested but authenticated WebSocket was not verified. Check startup prompt or crash logs; no retry or force quit performed.' };
}
function confirmedIdle(status){
 return status?.obsWebSocketAuthenticated===true&&status.streamingActive===false&&status.streamReconnecting===false&&status.recordingActive===false&&status.replayBufferActive===false&&status.virtualCameraActive===false;
}
// Maintenance-only: graceful quit, never kill, never start a broadcast. OBS
// may prompt for macOS automation permissions or refuse to quit; fail closed.
async function restartIdleObs({isRunning,query,executable='/Applications/OBS.app',platform=process.platform,quit=()=>exec('/usr/bin/osascript',['-e','tell application "/Applications/OBS.app" to quit'],{timeout:12000}),launch,stillApproved=()=>true,waitFn=wait}){
 if(platform!=='darwin')throw Error('OBS restart pilot is macOS only.');
 if(!stillApproved()||!await isRunning()||!confirmedIdle(await query()))throw Error('OBS is active or output status cannot be verified. No restart performed.');
 if(!(await fs.stat(executable).catch(()=>null))?.isDirectory())throw Error('Expected OBS application not installed.');
 if(!stillApproved()||!confirmedIdle(await query())||!await isRunning())throw Error('OBS state or approval changed. No restart performed.');
 try{await quit();}catch(_){return {status:'needs-review',detail:'Graceful quit was not confirmed. Check OBS or macOS automation permissions locally. No force quit or retry.'};}
 for(let i=0;i<10;i++){
  await waitFn(1000);
  if(!await isRunning()){
   if(!stillApproved())return {status:'needs-review',detail:'OBS stopped but approval expired. Recheck locally; no relaunch performed.'};
   return launchStoppedObs({isRunning,query,executable,platform,launch,stillApproved,waitFn});
  }
 }
 return {status:'needs-review',detail:'OBS did not exit after graceful quit. No force quit or retry performed.'};
}
module.exports={launchStoppedObs,restartIdleObs,confirmedIdle};
