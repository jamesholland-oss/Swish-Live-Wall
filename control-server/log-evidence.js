'use strict';
// Read only bounded, recognized log members. Never extract ZIP paths to disk.
// Export fixed event labels, counts, and timestamps, not arbitrary log text.
const fs=require('node:fs/promises');
const {inflateRaw}=require('node:zlib');
const {promisify}=require('node:util');
const inflate=promisify(inflateRaw);
const MiB=1048576;
const SOURCES=new Set(['obs','obs-crashes','shade','shade-data','shade-support','system-crashes','systemwide-crashes','stream-deck','obsbot']);
const RULES=[
 ['upload-stall',/upload.{0,80}(?:stall|timed?\s*out|timeout|abort|retry)|(?:stall|timed?\s*out|timeout|abort).{0,80}upload/i],
 ['curl-56',/curl(?:\s+error|:)?\s*56\b/i],
 ['http-5xx',/\bhttp(?:\/\d(?:\.\d)?)?\s+(?:status\s+)?5\d\d\b/i],
 ['disconnect',/disconnect(?:ed|ion)?|connection (?:reset|lost|closed|refused)/i],
 ['reconnect',/reconnect(?:ing|ed|ion)?/i],
 ['render-lag',/render(?:ing)?\s+lag|lagged frames due to rendering/i],
 ['encoding-lag',/encoding\s+lag|skipped frames due to encoding|encoder overloaded/i],
 ['dropped-frames',/dropped frames|frames dropped/i],
 ['crash',/\b(?:crash(?:ed)?|segmentation fault|exc_bad_access|fatal exception|uncaught exception|sigabrt)\b/i],
 ['memory-pressure',/out of memory|memory pressure|jetsam|allocation failed/i],
 ['disk-space',/no space left|disk full|insufficient disk space/i],
 ['mount-failure',/mount.{0,60}(?:fail|unavailable|disconnect)|(?:eio|enospc|estale)\b/i],
 ['authentication',/authentication (?:failed|error)|unauthorized|\bhttp\s+(?:401|403)\b/i],
 ['network-timeout',/network.{0,60}timeout|connection.{0,60}timed?\s*out|econnreset|etimedout/i],
 ['recording-failure',/recording.{0,80}(?:error|fail|abort)|failed to (?:start|stop) recording/i],
 ['stream-failure',/stream(?:ing)?.{0,80}(?:error|fail|abort)|failed to (?:start|stop) stream/i],
 ['error',/\berror\b|\bfailed\b/i]
];
const ISO=/\b(20\d{2}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})(?:[.,]\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?/;
const CLOCK=/^\s*(\d{2}:\d{2}:\d{2})(?:[.,]\d{1,6})?/;
const sourceOf=name=>{
 if(name.includes('\\')||name.split('/').some(s=>s==='..')||name.startsWith('/'))return null;
 const parts=name.split('/').filter(x=>x&&x!=='.');
 if(parts[0]?.startsWith('job-'))parts.shift(); // ditto --keepParent format
 if(parts.length===1&&parts[0]==='macos-unified.log')return 'macos-unified';
 if(parts.length<2||!SOURCES.has(parts[0])||!/(?:\.(?:log|txt|ips|crash|hang|spin|diag|jsonl)(?:\.\d+)?$|^log(?:\.\d+)?$)/i.test(parts.at(-1)))return null;
 return parts[0];
};
async function readAt(fd,size,offset,limit){
 if(!Number.isSafeInteger(size)||!Number.isSafeInteger(offset)||size<0||offset<0||offset+size>limit)throw Error('Malformed diagnostic ZIP.');
 const b=Buffer.alloc(size);const {bytesRead}=await fd.read(b,0,size,offset);if(bytesRead!==size)throw Error('Truncated diagnostic ZIP.');return b;
}
async function evidenceFromArchive(filename){
 const file=await fs.open(filename,'r');
 try{
  const {size}=await file.stat();if(size<22||size>128*MiB)throw Error('Archive outside analysis size limit.');
  const tail=await readAt(file,Math.min(size,65557),Math.max(0,size-65557),size);
  let e=-1;for(let i=tail.length-22;i>=0;i--)if(tail.readUInt32LE(i)===0x06054b50&&i+22+tail.readUInt16LE(i+20)===tail.length){e=i;break;}
  if(e<0||tail.readUInt16LE(e+4)!==0||tail.readUInt16LE(e+6)!==0)throw Error('Unsupported diagnostic ZIP.');
  const entries=tail.readUInt16LE(e+10),cdSize=tail.readUInt32LE(e+12),cdOffset=tail.readUInt32LE(e+16);
  if(entries>3000||cdSize>4*MiB||cdOffset+cdSize>size-tail.length+e)throw Error('Diagnostic ZIP directory exceeds analysis limits.');
  const central=await readAt(file,cdSize,cdOffset,size);let p=0,reviewed=0,skipped=0,bytes=0,matched=0,linesScanned=0,truncated=false;
  const counts=new Map(),timeline=[];
  for(let i=0;i<entries;i++){
   if(p+46>central.length||central.readUInt32LE(p)!==0x02014b50)throw Error('Invalid diagnostic ZIP directory.');
   const flags=central.readUInt16LE(p+8),method=central.readUInt16LE(p+10),compressed=central.readUInt32LE(p+20),uncompressed=central.readUInt32LE(p+24),nl=central.readUInt16LE(p+28),xl=central.readUInt16LE(p+30),cl=central.readUInt16LE(p+32),offset=central.readUInt32LE(p+42);
   const end=p+46+nl+xl+cl;if(end>central.length)throw Error('Invalid ZIP entry.');
   const name=central.subarray(p+46,p+46+nl).toString('utf8');p=end;
   const source=sourceOf(name);
   if(!source)continue;
   // Skip encrypted/unsupported/oversized entries; total decoded input is bounded.
   if(reviewed>=100||linesScanned>=250000||flags&1||![0,8].includes(method)||!uncompressed||uncompressed>16*MiB||compressed>16*MiB||bytes+uncompressed>32*MiB){skipped++;continue;}
   try{
    const header=await readAt(file,30,offset,cdOffset);if(header.readUInt32LE(0)!==0x04034b50||header.readUInt16LE(8)!==method)throw Error('Invalid member');
    const start=offset+30+header.readUInt16LE(26)+header.readUInt16LE(28),input=await readAt(file,compressed,start,cdOffset);
    const buf=method===0?input:await inflate(input,{maxOutputLength:uncompressed});
    if(buf.length!==uncompressed)throw Error('Length mismatch');
    bytes+=buf.length;reviewed++;
    const decoded=buf.toString('utf8');
    for(let at=0;at<decoded.length;){
     if(linesScanned>=250000){truncated=true;break;}
     const nl=decoded.indexOf('\n',at),end=nl<0?decoded.length:nl;
     const text=decoded.slice(at,Math.min(end,at+2048));at=end+1;
     if(++linesScanned%5000===0)await new Promise(resolve=>setImmediate(resolve));
     const rule=RULES.find(([,regex])=>regex.test(text));if(!rule)continue;
     const key=source+':'+rule[0];counts.set(key,(counts.get(key)||0)+1);matched++;
     const stamp=text.match(ISO)?.[1]||text.match(CLOCK)?.[1]||null;
     // A bounded rolling timeline, preserving timestamps exactly as recorded (timezone may be unknown).
     if(stamp){timeline.push({source,event:rule[0],timestamp:stamp});if(timeline.length>120)timeline.shift();}
    }
   }catch(_){skipped++;}
  }
  return {filesReviewed:reviewed,recognizedFilesSkipped:skipped,decodedBytes:bytes,linesScanned,scanLimitReached:truncated||linesScanned>=250000,matchedLines:matched,counts:[...counts].map(([key,count])=>{const [source,event]=key.split(':');return {source,event,count};}).sort((a,b)=>b.count-a.count).slice(0,100),timeline,note:'Heuristic event matches, not raw logs or confirmed causes. Timestamp timezone may be unknown; file ordering is not chronological. Oversized or unsupported files are omitted. Download the private archive for complete available source logs.'};
 }finally{await file.close();}
}
module.exports={evidenceFromArchive,sourceOf};
