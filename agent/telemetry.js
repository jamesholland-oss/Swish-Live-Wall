'use strict';
const os = require('node:os');
const fs = require('node:fs/promises');
const { performance } = require('node:perf_hooks');

function interfaces() {
  const items = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const item of entries || []) if (!item.internal && (item.family === 'IPv4' || item.family === 4)) {
      items.push({ name, ip: item.address, mac: item.mac === '00:00:00:00:00:00' ? '' : item.mac });
    }
  }
  return items.slice(0, 12);
}

function parseMacNetstat(text, name) {
  const lines = text.trim().split(/\r?\n/);
  const header = lines.shift()?.trim().split(/\s+/) || [];
  const i = header.indexOf('Ibytes'), o = header.indexOf('Obytes');
  if (i < 0 || o < 0) return null;
  for (const line of lines) {
    const p = line.trim().split(/\s+/);
    // Link row avoids counting multiple addresses for the same interface.
    if (p[0] !== name || !/^<Link#\d+>$/i.test(p[2])) continue;
    // Link rows may omit the address field on interfaces without a MAC.
    const offset = p.length === header.length - 1 ? -1 : 0;
    const rx = Number(p[i+offset]), tx = Number(p[o+offset]);
    if (Number.isSafeInteger(rx) && Number.isSafeInteger(tx) && rx >= 0 && tx >= 0) return { rx, tx };
  }
  return null;
}
function rates(previous, next, at) {
  if (!previous || !next || previous.name !== next.name || at <= previous.at ||
      next.rx < previous.rx || next.tx < previous.tx) return { downloadMbps: null, uploadMbps: null };
  const seconds = (at - previous.at) / 1000;
  return { downloadMbps: Math.round((next.rx - previous.rx) * 8 / 1e6 / seconds * 100) / 100, uploadMbps: Math.round((next.tx - previous.tx) * 8 / 1e6 / seconds * 100) / 100 };
}
function createTelemetry(exec) {
  let previous = null, routeAt = 0, primary = '', slowAt = 0, slow = {};
  let perfAt = performance.now(), previousCPU = process.cpuUsage(), previousELU = performance.eventLoopUtilization();
  async function sample() {
    const adapters = interfaces();
    const now = Date.now();
    if (now - routeAt > 60000) {
      routeAt = now;
      if (process.platform === 'darwin') {
        const route = await exec('/sbin/route', ['-n', 'get', 'default'], 1500);
        primary = route.stdout.match(/^\s*interface:\s*(\S+)/m)?.[1] || '';
      } else primary = adapters[0]?.name || '';
    }
    if (!adapters.some(i => i.name === primary)) primary = adapters[0]?.name || '';
    let counters = null;
    if (primary && process.platform === 'darwin') {
      const result = await exec('/usr/sbin/netstat', ['-ibn', '-I', primary], 1500);
      if (result.ok) counters = parseMacNetstat(result.stdout, primary);
    } else if (primary && process.platform === 'linux') {
      try {
        const row = (await fs.readFile('/proc/net/dev', 'utf8')).split('\n').find(line => line.split(':')[0].trim() === primary);
        const fields = row?.split(':')[1].trim().split(/\s+/).map(Number);
        if (fields?.length >= 9) counters = { rx: fields[0], tx: fields[8] };
      } catch (_) {}
    }
    const at = Date.now(), next = counters && { ...counters, name: primary, at };
    const network = rates(previous, next, at);
    previous = next;
    if (now - slowAt > 60000) {
      slowAt = now;
      slow = { swapUsedMb: null, thermalStatus: null, macOSVersion: null };
      if (process.platform === 'darwin') {
        const [swap,thermal,version] = await Promise.all([
          exec('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], 2000),
          exec('/usr/bin/pmset', ['-g', 'therm'], 2000),
          exec('/usr/bin/sw_vers', ['-productVersion'], 1500)
        ]);
        const m = swap.stdout.match(/used\s*=\s*([\d.]+)([MGT])?/i);
        if (m) slow.swapUsedMb = Math.round(Number(m[1]) * ({ G:1024,T:1048576 }[m[2]?.toUpperCase()] || 1));
        const speed = thermal.stdout.match(/CPU_Speed_Limit\s*=\s*(\d+)/);
        slow.thermalStatus = speed ? (Number(speed[1]) < 100 ? 'limited' : 'normal') : /no thermal warning level has been recorded/i.test(thermal.stdout) ? 'no warning reported' : null;
        slow.macOSVersion = version.ok ? version.stdout.trim().slice(0,40) : null;
      }
    }
    const currentPerf = performance.now(), usage = process.cpuUsage(previousCPU);
    const elapsedMs = currentPerf - perfAt;
    previousCPU = process.cpuUsage(); perfAt = currentPerf;
    const util = performance.eventLoopUtilization(previousELU); previousELU = performance.eventLoopUtilization();
    return { network: { interface: primary, ...network, receivedBytes: counters?.rx ?? null, sentBytes: counters?.tx ?? null }, interfaces: adapters, localIp: adapters.find(i => i.name === primary)?.ip || '', ...slow,
      agentRssMb: Math.round(process.memoryUsage().rss / 1048576), agentCpuPercent: elapsedMs > 0 ? Math.round((usage.user + usage.system) / elapsedMs / 10 * 100) / 100 : null,
      agentEventLoopBusyPercent: Math.round(util.utilization*1000)/10 };
  }
  return { sample };
}
function skippedPercent(old, next, skipped, total) {
  if(!old||!next||![old[skipped],next[skipped],old[total],next[total]].every(v=>typeof v==='number'&&Number.isFinite(v)))return null;
  const d=next[total]-old[total],bad=next[skipped]-old[skipped];
  if(d<=0||bad<0||bad>d)return null;
  return Math.round(bad/d*10000)/100;
}
function createLagSampler(){
  let previous=null, streak=0;
  return obs=>{
    const current=obs?.obsStats, active=obs?.streamingActive===true||obs?.recordingActive===true;
    const render=active?skippedPercent(previous,current,'renderSkippedFrames','renderTotalFrames'):null;
    const encode=active?skippedPercent(previous,current,'outputSkippedFrames','outputTotalFrames'):null;
    previous=active?current:null;
    streak=(render!==null&&render>=2||encode!==null&&encode>=2)?streak+1:0;
    return {renderLagPercent:render,encodingLagPercent:encode,consecutiveLagSamples:streak};
  };
}
module.exports = { interfaces, parseMacNetstat, rates, createTelemetry, createLagSampler, skippedPercent };
