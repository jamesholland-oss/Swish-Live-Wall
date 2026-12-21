'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {startAgent}=require('./agent/agent');
const {extractClipPlayer}=require('./agent/clip-ocr');
process.umask(0o077);
const directory=path.join(os.homedir(),'Library','Application Support','Swish Agent');
const configPath=path.join(directory,'config.json');
const lock=path.join(directory,'running.pid');
if(process.platform!=='darwin')throw new Error('Standalone pilot supports macOS.');
const config=JSON.parse(fs.readFileSync(configPath,'utf8'));
if(!config.serverUrl||!config.roomName)throw new Error('Run setup-agent first.');
// Never run two standalone instances. PID check does not kill other processes.
function acquire(){
  try{fs.writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});}
  catch(e){
    if(e.code!=='EEXIST')throw e;
    const pid=Number(fs.readFileSync(lock,'utf8'));
    if(Number.isInteger(pid)&&pid>0){try{process.kill(pid,0);throw new Error('Swish standalone agent already running.');}catch(err){if(err.code!=='ESRCH')throw err;}}
    fs.unlinkSync(lock);fs.writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});
  }
}
acquire();
const logDir=path.join(directory,'logs');
function boundLogs(){for(const name of ['agent.out.log','agent.err.log']){const file=path.join(logDir,name);try{if(fs.statSync(file).size>2*1024*1024)fs.truncateSync(file,0);}catch(_){}}}
boundLogs();const logTimer=setInterval(boundLogs,60000);logTimer.unref();
const stop=startAgent({...config,extractClipPlayer:config.enableClipOcr===true&&fs.existsSync(path.join(__dirname,'vision-ocr'))?(file)=>extractClipPlayer(file,path.join(__dirname,'vision-ocr'),true):undefined,stateDir:directory,heartbeatMs:15000,standalone:true,renameHelper:path.join(__dirname,'swish-rename-exclusive'),onEnrolled:()=>{
  delete config.enrollmentKey;
  const tmp=configPath+'.tmp';fs.writeFileSync(tmp,JSON.stringify(config,null,2),{mode:0o600});fs.renameSync(tmp,configPath);
}});
function shutdown(){stop();clearInterval(logTimer);try{fs.unlinkSync(lock);}catch(_){}process.exit(0);}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
