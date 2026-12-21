'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const exec = promisify(execFile);
const MiB = 1024 * 1024;
const MAX_RAW = 112 * MiB;
const LOG_NAME = /(?:\.(?:log|txt|ips|crash|hang|spin|diag|jsonl)(?:\.\d+)?$|^log(?:\.\d+)?$)/i;
function roots(home = os.homedir(), platform = process.platform) {
  if (platform === 'darwin') return [
    ['obs', path.join(home,'Library/Application Support/obs-studio/logs')],
    ['obs-crashes', path.join(home,'Library/Application Support/obs-studio/crashes')],
    ['system-crashes', path.join(home,'Library/Logs/DiagnosticReports')],
    ['systemwide-crashes', '/Library/Logs/DiagnosticReports'],
    ['shade', path.join(home,'Library/Logs/Shade')],
    ['shade-data', path.join(home,'.shade/logs')],
    ['shade-support', path.join(home,'Library/Application Support/Shade/logs')],
    ['stream-deck', path.join(home,'Library/Logs/ElgatoStreamDeck')],
    ['obsbot', path.join(home,'Library/Logs/OBSBOT Center')]
  ];
  return [];
}

async function collectLogTree(source, target, cutoff, budget, manifest, depth = 0) {
  if (depth > 6 || budget.files >= 1500) { manifest.omitted++; return; }
  let entries;
  try { entries = await fsp.readdir(source,{ withFileTypes:true }); }
  catch (error) { manifest.unavailable.push({ root: source, reason: error.code || 'Unreadable' }); return; }
  for (const entry of entries) {
    if (budget.files >= 1500 || budget.bytes >= MAX_RAW) { manifest.omitted++; return; }
    if (entry.isSymbolicLink()) continue;
    const input = path.join(source, entry.name), output = path.join(target, entry.name);
    if (entry.isDirectory()) { await collectLogTree(input, output, cutoff, budget, manifest, depth+1); continue; }
    if (!entry.isFile() || !LOG_NAME.test(entry.name)) continue;
    try {
      const stat = await fsp.lstat(input);
      if (!stat.isFile() || stat.mtimeMs < cutoff || stat.size === 0) continue;
      if (stat.size > MAX_RAW-budget.bytes) { manifest.omitted++; continue; }
      // Use an opened regular file, no symlink following, with a fixed end
      // offset so concurrently growing logs cannot exceed the byte budget.
      const fd = await fsp.open(input, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const current = await fd.stat();
        if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev) { manifest.omitted++; continue; }
        await fsp.mkdir(path.dirname(output),{ recursive:true,mode:0o700 });
        await pipeline(fd.createReadStream({start:0,end:stat.size-1,autoClose:false}),fs.createWriteStream(output,{mode:0o600,flags:'wx'}));
      } finally { await fd.close(); }
      budget.bytes += stat.size; budget.files++;
    } catch (error) { manifest.omitted++; manifest.errors.push({ file:path.basename(input),reason:error.code || 'Read failed' }); }
  }
}

async function unifiedLog(output, hours, bytesMax) {
  if (bytesMax < 1024) return { bytes:0, status:'budget exhausted' };
  const child = spawn('/usr/bin/nice', ['-n','15','/usr/bin/log','show','--last',hours+'h','--style','syslog','--info','--debug'], { stdio:['ignore','pipe','ignore'] });
  let bytes=0, status='complete';
  const exited=new Promise(resolve=>{child.once('error',()=>resolve(-1));child.once('close',code=>resolve(code));});
  const timer=setTimeout(()=>{status='time limit'; child.kill('SIGKILL');},120000);
  const cap = new Transform({ transform(chunk,enc,done) {
    const remaining=bytesMax-bytes;
    if (chunk.length > remaining) { status='size limit'; if(remaining>0){this.push(chunk.subarray(0,remaining));bytes+=remaining;}child.kill('SIGKILL');return done(); }
    bytes+=chunk.length; done(null,chunk);
  }});
  try {
    await pipeline(child.stdout,cap,fs.createWriteStream(output,{mode:0o600,flags:'wx'}));
    const code=await exited;
    if(code!==0 && status==='complete') status='log command unavailable or denied';
  } catch (_) { status='collection failed or interrupted'; child.kill('SIGKILL'); await exited; }
  finally { clearTimeout(timer); }
  return { bytes,status };
}

async function collectDiagnostics(stateDir, hours, { kind='full', legacy=false, metrics={}, requestedAt=Date.now(), logRoots=roots() }={}) {
  hours = Number(hours)===168 ? 168 : 24;
  if (!['full','system','obs','shade','network','crash'].includes(kind)) throw new Error('Unsupported diagnostics category.');
  const home = path.join(stateDir,'diagnostics');
  await fsp.mkdir(home,{recursive:true,mode:0o700});
  if (fsp.statfs) {
    const stat=await fsp.statfs(home);
    if(stat.bavail*stat.bsize<1024*MiB) throw new Error('Not enough free disk space for diagnostics (1 GiB required).');
  }
  const work = await fsp.mkdtemp(path.join(home,'job-'));
  const archivePath=work+'.zip';
  const budget={bytes:0,files:0}, manifest={generatedAt:new Date().toISOString(), hours, category:kind, requestedAt:new Date(requestedAt).toISOString(), unavailable:[], errors:[], omitted:0, unifiedLog:'not requested', note:'Available readable logs only. Full retention, private unified log fields and privileged logs are not guaranteed. No recording media, configs or credential files.'};
  try {
    const cutoff=Date.now()-hours*3600000;
    if (process.platform==='darwin' && ['system','full'].includes(kind) && !legacy) {
      const uni=await unifiedLog(path.join(work,'macos-unified.log'),hours,Math.min(64*MiB,MAX_RAW));
      budget.bytes+=uni.bytes; manifest.unifiedLog=uni.status;
    }
    const groups = {full:null,system:['system-crashes','systemwide-crashes'],obs:['obs','obs-crashes'],shade:['shade','shade-data','shade-support'],network:[],crash:['obs-crashes','system-crashes','systemwide-crashes']};
    const selected = groups[kind];
    // Slack's older endpoint is limited; keep its legacy bounded collector separate.
    for (const [label,source] of logRoots) if (selected===null || selected.includes(label)) await collectLogTree(source,path.join(work,label),cutoff,budget,manifest);
    // Metrics deliberately exclude credentials, profiles and arbitrary files.
    await fsp.writeFile(path.join(work,'telemetry.json'),JSON.stringify(metrics,null,2),{mode:0o600});
    await fsp.writeFile(path.join(work,'manifest.json'),JSON.stringify({...manifest,files:budget.files,uncompressedBytes:budget.bytes},null,2),{mode:0o600});
    if(process.platform==='darwin') await exec('/usr/bin/nice',['-n','15','/usr/bin/ditto','-c','-k','--keepParent',work,archivePath],{timeout:180000,maxBuffer:65536});
    else if (process.platform==='linux') await exec('zip',['-q','-r',archivePath,'.'],{cwd:work,timeout:180000,maxBuffer:65536});
    else throw new Error('Extended diagnostics pilot supports macOS only.');
    const stat=await fsp.stat(archivePath);
    if(stat.size>128*MiB) throw new Error('Archive exceeded pilot upload budget.');
    return {archivePath, files:budget.files, bytes:stat.size, hours, manifest};
  } catch(err) { await fsp.rm(archivePath,{force:true}).catch(()=>{}); throw err; }
  finally { await fsp.rm(work,{recursive:true,force:true}).catch(()=>{}); }
}
module.exports={collectDiagnostics,collectLogTree,roots};
