const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { execFile } = require('child_process');
const { createTelemetry, createLagSampler } = require('./telemetry');
const { routeFinalizedMedia } = require('./media-router');
const { collectDiagnostics } = require('./diagnostics-v2');
const { launchStoppedObs, restartIdleObs } = require('./recovery');

const AGENT_VERSION = '1.0.0-dev.2';
const MAX_DIAGNOSTIC_BYTES = 25 * 1024 * 1024;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function normalizeServerUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function primaryLocalIp() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      const score = /^en\d+$/.test(name) ? 0 : /^eth\d+$/.test(name) ? 1 : 2;
      candidates.push({ score, address: item.address });
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  return candidates[0]?.address || '';
}

function execFilePromise(command, args, timeout = 2500) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout }, (error, stdout = '', stderr = '') => {
      resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr), error });
    });
  });
}

async function processSnapshot() {
  if (process.platform === 'win32') {
    const result = await execFilePromise('tasklist', ['/FO', 'CSV', '/NH']);
    return result.stdout.toLowerCase();
  }
  const result = await execFilePromise('ps', ['-axo', 'command=']);
  return result.stdout.toLowerCase();
}

function processHas(snapshot, names) {
  return names.some((name) => snapshot.includes(String(name).toLowerCase()));
}

async function obsRunning(snapshot = null) {
  const processes = snapshot ?? await processSnapshot();
  if (process.platform === 'win32') return processHas(processes, ['obs64.exe']);
  return processHas(processes, ['/obs.app/', 'obs.app/contents/macos/obs', '/contents/macos/obs']);
}

async function appVersion(paths) {
  if (process.platform !== 'darwin') return '';
  for (const appPath of paths) {
    const plist = path.join(appPath, 'Contents', 'Info.plist');
    if (!fs.existsSync(plist)) continue;
    const result = await execFilePromise('/usr/bin/defaults', ['read', plist, 'CFBundleShortVersionString']);
    if (result.ok && result.stdout.trim()) return result.stdout.trim();
  }
  return '';
}

async function shadeMountStatus() {
  if (process.platform !== 'darwin') return { mounted: null, mountPath: '' };
  const mountResult = await execFilePromise('/sbin/mount', []);
  const matchingLine = mountResult.stdout.split('\n').find((line) => /(shade|swish drive)/i.test(line));
  if (matchingLine) {
    const match = matchingLine.match(/ on (.+?) \(/);
    return { mounted: true, mountPath: match?.[1] || '' };
  }
  try {
    const volumes = fs.readdirSync('/Volumes', { withFileTypes: true });
    const shadeVolume = volumes.find((entry) => /(shade|swish drive)/i.test(entry.name));
    if (shadeVolume) return { mounted: true, mountPath: path.join('/Volumes', shadeVolume.name) };
  } catch (_) {}
  return { mounted: false, mountPath: '' };
}

async function waitForStableFile(filePath, attempts = 24, delayMs = 500) {
  let lastSize = -1, lastModified = -1;
  let stableReads = 0;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const stat = await fs.promises.stat(filePath);
      if (stat.isFile() && stat.size > 0) {
        if (stat.size === lastSize && stat.mtimeMs === lastModified) stableReads += 1;
        else stableReads = 0;
        lastSize = stat.size; lastModified = stat.mtimeMs;
        if (stableReads >= 2) return stat;
      }
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return null;
}

async function productionAppMetrics(snapshot, cachedVersions, cachedMount) {
  const obs = processHas(snapshot, ['/obs.app/', 'obs.app/contents/macos/obs', '/contents/macos/obs', 'obs64.exe']);
  const shade = processHas(snapshot, ['/shade.app/', 'shade.app/contents', '\\shade.exe', ' shade ']);
  const obsbot = processHas(snapshot, ['obsbot center', 'obsbot_center', '/obsbot']);
  const insta360 = processHas(snapshot, ['insta360 link controller', 'insta360 link', '/insta360']);
  const streamDeck = processHas(snapshot, ['stream deck', 'streamdeck']);
  const mount = cachedMount || await shadeMountStatus();
  return {
    checkedAt: new Date().toISOString(),
    obs: { running: obs, version: cachedVersions.obs || '' },
    shade: { running: shade, mounted: mount.mounted, mountPath: mount.mountPath, version: cachedVersions.shade || '' },
    cameraControl: {
      running: obsbot || insta360,
      app: obsbot ? 'OBSBOT Center' : insta360 ? 'Insta360 Link Controller' : '',
      version: obsbot ? (cachedVersions.obsbot || '') : insta360 ? (cachedVersions.insta360 || '') : ''
    },
    streamDeck: { running: streamDeck, version: cachedVersions.streamDeck || '' }
  };
}

async function diskMetrics() {
  if (process.platform === 'win32') return { diskFreePercent: null, diskFreeGb: null, diskTotalGb: null };
  const result = await execFilePromise('df', ['-Pk', '/']);
  if (!result.ok) return { diskFreePercent: null, diskFreeGb: null, diskTotalGb: null };
  const lines = result.stdout.trim().split('\n');
  if (lines.length < 2) return { diskFreePercent: null, diskFreeGb: null, diskTotalGb: null };
  const parts = lines[lines.length - 1].trim().split(/\s+/);
  const totalKb = Number(parts[1]);
  const availableKb = Number(parts[3]);
  if (!totalKb || Number.isNaN(availableKb)) return { diskFreePercent: null, diskFreeGb: null, diskTotalGb: null };
  return {
    diskFreePercent: Math.round((availableKb / totalKb) * 1000) / 10,
    diskFreeGb: Math.round((availableKb / 1024 / 1024) * 10) / 10,
    diskTotalGb: Math.round((totalKb / 1024 / 1024) * 10) / 10
  };
}

async function memoryMetrics() {
  const totalMemory = os.totalmem();
  const rawUsedMemory = totalMemory - os.freemem();
  const rawPercent = Math.round((rawUsedMemory / totalMemory) * 1000) / 10;
  const base = {
    memoryPercent: rawPercent,
    memoryPressurePercent: null,
    memoryRawUsedPercent: rawPercent,
    memoryMetric: 'used',
    memoryUsedGb: Math.round((rawUsedMemory / 1024 ** 3) * 10) / 10,
    memoryTotalGb: Math.round((totalMemory / 1024 ** 3) * 10) / 10
  };
  if (process.platform !== 'darwin') return base;
  const result = await execFilePromise('/usr/bin/memory_pressure', ['-Q'], 3000);
  const output = `${result.stdout}\n${result.stderr}`;
  const match = output.match(/System-wide memory free percentage:\s*([0-9.]+)%/i);
  if (!match) return base;
  const freePercent = Number(match[1]);
  if (!Number.isFinite(freePercent)) return base;
  const pressurePercent = Math.max(0, Math.min(100, Math.round((100 - freePercent) * 10) / 10));
  return { ...base, memoryPercent: pressurePercent, memoryPressurePercent: pressurePercent, memoryMetric: 'pressure' };
}

function tcpReachable(host, port, timeout = 1200) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port: Number(port) });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function obsAuthentication(password, challenge, salt) {
  const secret = crypto.createHash('sha256').update(`${password}${salt}`).digest('base64');
  return crypto.createHash('sha256').update(`${secret}${challenge}`).digest('base64');
}

async function queryObsWebSocket({ host, port, password }) {
  const base = { obsWebSocketReachable:false,obsWebSocketAuthenticated:false,streamingActive:null,streamReconnecting:null,recordingActive:null,replayBufferActive:null,virtualCameraActive:null,obsStats:null,recordingDirectory:null };
  if (typeof WebSocket === 'undefined') return base;
  return new Promise(resolve => {
    let socket,finished=false,identified=false,reachable=false;
    const pending=new Map(), results={...base};
    const finish=()=>{if(finished)return;finished=true;clearTimeout(timer);try{socket?.close();}catch(_){} resolve({...results,obsWebSocketReachable:reachable,obsWebSocketAuthenticated:identified});};
    const timer=setTimeout(finish,3500);
    try{socket=new WebSocket(`ws://${host}:${Number(port)}`);}catch(_){finish();return;}
    socket.addEventListener('open',()=>reachable=true);
    socket.addEventListener('message',event=>{
      try{
        const message=JSON.parse(String(event.data)),d=message.d||{};
        if(message.op===0){
          const auth=d.authentication;if(auth&&!password){finish();return;}
          const identify={op:1,d:{rpcVersion:1,eventSubscriptions:0}};
          if(auth)identify.d.authentication=obsAuthentication(password,auth.challenge,auth.salt);
          socket.send(JSON.stringify(identify));return;
        }
        if(message.op===2){
          identified=true;
          for(const name of ['GetStreamStatus','GetRecordStatus','GetReplayBufferStatus','GetVirtualCamStatus','GetStats','GetRecordDirectory']){
            const requestId=crypto.randomUUID();pending.set(requestId,name);
            socket.send(JSON.stringify({op:6,d:{requestType:name,requestId,requestData:{}}}));
          }return;
        }
        if(message.op!==7||!pending.has(d.requestId))return;
        const name=pending.get(d.requestId);pending.delete(d.requestId);
        if(d.requestStatus?.result){
          const value=d.responseData||{};
          const bool=x=>typeof x==='boolean'?x:null;
          const num=x=>typeof x==='number'&&Number.isFinite(x)?x:null;
          if(name==='GetStreamStatus'){
            results.streamingActive=bool(value.outputActive);results.streamReconnecting=bool(value.outputReconnecting);
            results.streamOutput={bytes:num(value.outputBytes),skippedFrames:num(value.outputSkippedFrames),totalFrames:num(value.outputTotalFrames),durationMs:num(value.outputDuration)};
          }
          if(name==='GetRecordStatus')results.recordingActive=bool(value.outputActive);
          if(name==='GetReplayBufferStatus')results.replayBufferActive=bool(value.outputActive);
          if(name==='GetVirtualCamStatus')results.virtualCameraActive=bool(value.outputActive);
          if(name==='GetRecordDirectory')results.recordingDirectory=typeof value.recordDirectory==='string'?value.recordDirectory.slice(0,2048):null;
          if(name==='GetStats')results.obsStats=Object.fromEntries(['activeFps','averageFrameRenderTime','renderSkippedFrames','renderTotalFrames','outputSkippedFrames','outputTotalFrames','cpuUsage','memoryUsage'].map(key=>[key,num(value[key])]));
        }
        if(!pending.size)finish();
      }catch(_){}
    });
    socket.addEventListener('error',finish);socket.addEventListener('close',finish);
  });
}

function createCpuSampler() {
  let previous = os.cpus();
  return () => {
    const current = os.cpus();
    let idleDelta = 0;
    let totalDelta = 0;
    current.forEach((cpu, index) => {
      const old = previous[index] || cpu;
      const currentTotal = Object.values(cpu.times).reduce((a, b) => a + b, 0);
      const previousTotal = Object.values(old.times).reduce((a, b) => a + b, 0);
      idleDelta += cpu.times.idle - old.times.idle;
      totalDelta += currentTotal - previousTotal;
    });
    previous = current;
    if (!totalDelta) return 0;
    return Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 1000) / 10));
  };
}

function diagnosticRoots() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return [
      ['obs-logs', path.join(home, 'Library', 'Application Support', 'obs-studio', 'logs')],
      ['obs-crashes', path.join(home, 'Library', 'Application Support', 'obs-studio', 'crashes')],
      ['diagnostic-reports', path.join(home, 'Library', 'Logs', 'DiagnosticReports')],
      ['stream-deck-logs', path.join(home, 'Library', 'Logs', 'ElgatoStreamDeck')],
      ['obsbot-logs', path.join(home, 'Library', 'Logs', 'OBSBOT Center')]
    ];
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      ['obs-logs', path.join(appData, 'obs-studio', 'logs')],
      ['obs-crashes', path.join(appData, 'obs-studio', 'crashes')],
      ['stream-deck-logs', path.join(appData, 'Elgato', 'StreamDeck', 'logs')],
      ['obsbot-logs', path.join(localAppData, 'OBSBOT Center', 'logs')]
    ];
  }
  return [];
}

function copyRecentDiagnostics(source, target, cutoffMs, budget) {
  if (!fs.existsSync(source) || budget.bytes >= MAX_DIAGNOSTIC_BYTES) return;
  let entries = [];
  try { entries = fs.readdirSync(source, { withFileTypes: true }); } catch (_) { return; }
  for (const entry of entries) {
    if (budget.bytes >= MAX_DIAGNOSTIC_BYTES) break;
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    if (entry.isDirectory()) { copyRecentDiagnostics(sourcePath, targetPath, cutoffMs, budget); continue; }
    if (!entry.isFile()) continue;
    let stat;
    try { stat = fs.statSync(sourcePath); } catch (_) { continue; }
    if (stat.mtimeMs < cutoffMs || stat.size <= 0 || stat.size > 8 * 1024 * 1024 || budget.bytes + stat.size > MAX_DIAGNOSTIC_BYTES) continue;
    try {
      ensureDir(path.dirname(targetPath));
      fs.copyFileSync(sourcePath, targetPath);
      budget.bytes += stat.size;
      budget.files += 1;
    } catch (_) {}
  }
}

async function buildDiagnosticsBundle(stateDir, hours = 24) {
  const safeHours = Math.max(1, Math.min(168, Number(hours) || 24));
  const diagnosticsDir = path.join(stateDir, 'diagnostics');
  ensureDir(diagnosticsDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const workDir = path.join(diagnosticsDir, `swish-diagnostics-${stamp}`);
  const archivePath = `${workDir}.zip`;
  const cutoffMs = Date.now() - safeHours * 3600000;
  const budget = { bytes: 0, files: 0 };
  ensureDir(workDir);
  for (const [label, root] of diagnosticRoots()) copyRecentDiagnostics(root, path.join(workDir, label), cutoffMs, budget);
  fs.writeFileSync(path.join(workDir, 'README.txt'), [
    'Swish Control diagnostics bundle',
    `Generated: ${new Date().toISOString()}`,
    `Hostname: ${os.hostname()}`,
    `Platform: ${process.platform}-${process.arch}`,
    `Window: last ${safeHours} hour(s)`,
    `Files: ${budget.files}`,
    '',
    'This bundle is limited to predefined production-app log/crash locations.',
    'Agent credentials, browser data, personal documents and arbitrary files are excluded.'
  ].join('\n'));
  let zipped = false;
  if (process.platform === 'darwin') {
    const result = await execFilePromise('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', workDir, archivePath], 30000);
    zipped = result.ok && fs.existsSync(archivePath);
  } else if (process.platform === 'win32') {
    const escapedSource = workDir.replace(/'/g, "''");
    const escapedTarget = archivePath.replace(/'/g, "''");
    const command = `Compress-Archive -Path '${escapedSource}\\*' -DestinationPath '${escapedTarget}' -Force`;
    const result = await execFilePromise('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], 30000);
    zipped = result.ok && fs.existsSync(archivePath);
  }
  try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  if (!zipped) throw new Error('Unable to create diagnostics archive.');
  return { archivePath, files: budget.files, bytes: budget.bytes, hours: safeHours };
}

function canonicalAgentRoomName(value) {
  const raw = String(value || '').trim();
  const normalized = raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  if (
    normalized === 'sandbox' ||
    normalized === 'sandbox agent' ||
    normalized === 'the sandbox'
  ) return 'SWISH WAX';

  if (
    normalized === 'swish wax' ||
    normalized === 'swish wax fn' ||
    normalized === 'swish wax agent'
  ) return 'SWISH HITS';

  return raw;
}

function startAgent(options = {}) {
  const serverUrl = normalizeServerUrl(options.serverUrl || process.env.SWISH_CONTROL_URL);
  const roomName = String(options.roomName || process.env.SWISH_ROOM_NAME || os.hostname()).trim();
  const stateDir = options.stateDir || path.join(os.homedir(), '.swish-control');
  const credentialsFile = path.join(stateDir, 'agent-credentials.json');
  const heartbeatMs = Math.max(5000, Number(options.heartbeatMs || process.env.SWISH_HEARTBEAT_MS || 10000));
  const obsHost = String(options.obsWebSocketHost || '127.0.0.1');
  const obsPort = Number(options.obsWebSocketPort || 4455);
  const obsPassword = String(options.obsWebSocketPassword || '');
  const extractClipPlayer = typeof options.extractClipPlayer === 'function' ? options.extractClipPlayer : null;
  let enrollmentKey = String(options.enrollmentKey || process.env.SWISH_AGENT_ENROLLMENT_KEY || '');
  let credentials = readJson(credentialsFile, null);
  let stopped = false;
  let timer = null;
  let versionCacheAt = 0;
  let versionCache = { obs: '', shade: '', obsbot: '', insta360: '', streamDeck: '' };
  let obsEventSocket = null;
  let obsEventReconnectTimer = null;
  let obsEventConnecting = false;
  const seenMediaEvents = new Set();
  const sampleCpu = createCpuSampler();
  const telemetry = createTelemetry(execFilePromise);
  const sampleLag=createLagSampler();
  const routingStats={routed:0,blocked:0,lastAt:null,lastStatus:null,lastError:null};
  const renameHelper = options.renameHelper || process.env.SWISH_RENAME_HELPER || (process.resourcesPath ? path.join(process.resourcesPath,'swish-rename-exclusive') : '');
  const routerAvailable = process.platform === 'darwin' && Boolean(renameHelper) && fs.existsSync(renameHelper);
  let policy = { mediaRoutingEnabled:false,recoveryEnabled:false,restartEnabled:false,leaseUntil:0 };
  let lastMetrics = {}, slowMetrics = null, slowAt = 0;
  let activeJob = null, legacyJob = null;
  const seenJobsFile = path.join(stateDir,'completed-job-ids.json');
  const seenJobs = new Set(readJson(seenJobsFile,[]));
  const routingAllowed = () => !stopped && routerAvailable && policy.mediaRoutingEnabled === true && Date.now()<policy.leaseUntil;
  const recoveryAllowed = () => !stopped && policy.recoveryEnabled === true && Date.now()<policy.leaseUntil && ['127.0.0.1','localhost','::1'].includes(obsHost);
  function applyPolicy(next) {
    const ttl = next && Number(next.leaseMs);
    policy={mediaRoutingEnabled:next?.mediaRoutingEnabled===true,recoveryEnabled:next?.recoveryEnabled===true,restartEnabled:next?.restartEnabled===true,leaseUntil:Date.now()+Math.min(45000,Math.max(0,Number.isFinite(ttl)?ttl:0))};
  }
  let mediaQueue = Promise.resolve(), queuedMedia=0;
  function enqueueMedia(kind, source) {
    if (queuedMedia>=20) { routingStats.blocked++;routingStats.lastStatus='queue-full';routingStats.lastError='Media queue limit; source retained.';routingStats.lastAt=new Date().toISOString();console.warn('[Swish Agent] Media queue limit; file retained.'); return; }
    queuedMedia++;
    mediaQueue=mediaQueue.then(()=>reportMedia(kind,source)).catch(err=>console.error('[Swish Agent] Media event failed:',err.message)).finally(()=>queuedMedia--);
  }


  async function refreshVersions() {
    if (Date.now() - versionCacheAt < 24 * 60 * 60 * 1000) return versionCache;
    versionCacheAt = Date.now();
    versionCache = {
      obs: await appVersion(['/Applications/OBS.app']),
      shade: await appVersion(['/Applications/Shade.app']),
      obsbot: await appVersion(['/Applications/OBSBOT Center.app', '/Applications/OBSBOT_Center.app']),
      insta360: await appVersion(['/Applications/Insta360 Link Controller.app', '/Applications/Insta360 Link Controller 2.app']),
      streamDeck: await appVersion(['/Applications/Stream Deck.app'])
    };
    return versionCache;
  }

  async function enroll() {
    if (credentials?.agentId && credentials?.token) return credentials;
    if (!serverUrl || !enrollmentKey) throw new Error('Agent needs server URL and enrollment key for first registration.');
    const response = await fetch(`${serverUrl}/api/agent/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${enrollmentKey}` },
      body: JSON.stringify({ roomName, hostname: os.hostname(), platform: `${process.platform}-${process.arch}` }), signal:AbortSignal.timeout(12000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Enrollment failed (${response.status})`);
    credentials = { agentId: data.agentId, roomId: data.roomId, token: data.token, enrolledAt: new Date().toISOString() };
    writeJson(credentialsFile, credentials);
    enrollmentKey = '';
    if (typeof options.onEnrolled === 'function') options.onEnrolled(credentials);
    return credentials;
  }

  async function reportMedia(kind, sourcePath) {
    const fileName = path.basename(String(sourcePath || ''));
    if (!fileName) return;

    const stableStat = await waitForStableFile(sourcePath);
    if (!stableStat) {
      routingStats.blocked++;routingStats.lastStatus='unstable';routingStats.lastError='Recording was not stable and readable; source retained.';routingStats.lastAt=new Date().toISOString();
      console.error(`[Swish Agent] Saved media was not readable: ${sourcePath}`);
      return;
    }

    const eventId = crypto
      .createHash('sha256')
      .update(`${kind}:${sourcePath}:${stableStat.size}:${stableStat.mtimeMs}`)
      .digest('hex')
      .slice(0, 40);

    if (seenMediaEvents.has(eventId)) return;
    seenMediaEvents.add(eventId);
    if (seenMediaEvents.size > 250) {
      const first = seenMediaEvents.values().next().value;
      if (first) seenMediaEvents.delete(first);
    }

    const routeKind = kind === 'clip' || /replay/i.test(fileName) ? 'clip' : 'vod';
    const route = await routeFinalizedMedia({source:sourcePath,kind:routeKind,sourceStat:stableStat,enabled:routingAllowed(),stillEnabled:routingAllowed,helper:renameHelper});
    if(route.status==='moved')routingStats.routed++;else if(['blocked','error'].includes(route.status))routingStats.blocked++;
    routingStats.lastAt=new Date().toISOString();routingStats.lastStatus=route.status;routingStats.lastError=route.error||null;
    const finalPath=route.destinationPath||sourcePath;
    const mount=await shadeMountStatus();
    const shadeLocal=mount.mounted && mount.mountPath && (finalPath.startsWith(mount.mountPath+path.sep));
    const organized=route.verified || (route.status==='disabled' && route.plannedPath===sourcePath);
    const shade={attempted:route.attempted,verified:Boolean(shadeLocal&&organized),destinationPath:shadeLocal&&organized?finalPath:'',error:route.error||''};
    const auth = await enroll();

    let playerRecognition = null;
    if (kind === 'clip' && extractClipPlayer) {
      try {
        playerRecognition = await extractClipPlayer(finalPath);
      } catch (err) {
        console.error(`[Swish Agent] Local player OCR failed: ${err.message}`);
        playerRecognition = {
          status: 'error',
          player: '',
          confidence: 0,
          source: 'apple-vision-ocr',
          error: String(err.message || err).slice(0, 300)
        };
      }
    }

    try {
      const response = await fetch(`${serverUrl}/api/agent/media`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${auth.token}`
        },
        body: JSON.stringify({
          eventId,
          kind: routeKind,
          fileName,
          createdAt: new Date(stableStat.mtimeMs || Date.now()).toISOString(),
          sourceBytes: stableStat.size,
          localSaved: true,
          shadeAttempted: shade.attempted,
          shadeVerified: shade.verified,
          shadePath: shade.destinationPath || '',
          sourcePath, routingStatus:route.status, routedPath:route.destinationPath||route.plannedPath||'',
          error: shade.error || '',
          trigger: kind === 'clip' ? 'obs-replay-buffer' : 'obs-recording',
          playerRecognition: routeKind === 'clip' ? playerRecognition : null
        }), signal:AbortSignal.timeout(12000)
      });
      if (!response.ok) console.error(`[Swish Agent] Media event upload failed (${response.status})`);
    } catch (err) {
      console.error(`[Swish Agent] Media event upload failed: ${err.message}`);
    }
  }

  function scheduleObsEventReconnect() {
    if (stopped || obsEventReconnectTimer) return;
    obsEventReconnectTimer = setTimeout(() => {
      obsEventReconnectTimer = null;
      connectObsEventSocket();
    }, 5000);
  }

  function connectObsEventSocket() {
    if (stopped || obsEventConnecting || (obsEventSocket && obsEventSocket.readyState <= 1)) return;
    if (typeof WebSocket === 'undefined') return;

    obsEventConnecting = true;
    let identified = false;
    let socket;
    try {
      socket = new WebSocket(`ws://${obsHost}:${obsPort}`);
      obsEventSocket = socket;
    } catch (_) {
      obsEventConnecting = false;
      scheduleObsEventReconnect();
      return;
    }

    socket.addEventListener('open', () => {
      obsEventConnecting = false;
    });

    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.op === 0) {
          const hello = message.d || {};
          const auth = hello.authentication;
          if (auth && !obsPassword) {
            try { socket.close(); } catch (_) {}
            return;
          }
          const identify = { op: 1, d: { rpcVersion: 1, eventSubscriptions: 64 } };
          if (auth) identify.d.authentication = obsAuthentication(obsPassword, auth.challenge, auth.salt);
          socket.send(JSON.stringify(identify));
          return;
        }

        if (message.op === 2) {
          identified = true;
          return;
        }

        if (message.op !== 5 || !identified) return;
        const eventType = String(message.d?.eventType || '');
        const eventData = message.d?.eventData || {};

        if (eventType === 'ReplayBufferSaved' && eventData.savedReplayPath) {
          enqueueMedia('clip',String(eventData.savedReplayPath)); return;
        }
        if (eventType === 'RecordStateChanged' && eventData.outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED' && eventData.outputActive === false && eventData.outputPath) {
          enqueueMedia('vod',String(eventData.outputPath));
        }
      } catch (_) {}
    });

    socket.addEventListener('error', () => {});
    socket.addEventListener('close', () => {
      if (obsEventSocket === socket) obsEventSocket = null;
      obsEventConnecting = false;
      scheduleObsEventReconnect();
    });
  }

  async function collectMetrics() {
    const processes = await processSnapshot();
    const running = await obsRunning(processes);
    if (!slowMetrics || Date.now()-slowAt>=60000) {
      slowAt=Date.now();
      const [disk,memory,versions]=await Promise.all([diskMetrics(),memoryMetrics(),refreshVersions()]);
      slowMetrics={disk,memory,versions,mount:await shadeMountStatus()};
    }
    const rawMemory = Math.round((1-os.freemem()/os.totalmem())*1000)/10;
    const memory={...slowMetrics.memory,memoryRawUsedPercent:rawMemory,memoryUsedGb:Math.round((os.totalmem()-os.freemem())/1024**3*10)/10};
    if(memory.memoryMetric==='used')memory.memoryPercent=rawMemory;
    const productionApps=await productionAppMetrics(processes,slowMetrics.versions,slowMetrics.mount);
    const [extra,obs]=await Promise.all([telemetry.sample(),running?queryObsWebSocket({host:obsHost,port:obsPort,password:obsPassword}):Promise.resolve({obsWebSocketReachable:false,obsWebSocketAuthenticated:false,streamingActive:null,recordingActive:null,streamReconnecting:null})]);
    productionApps.obs.running=running;
    return {cpuPercent:sampleCpu(),...memory,uptimeSeconds:Math.round(os.uptime()),localIp:primaryLocalIp(),obsRunning:running,productionApps,...obs,...slowMetrics.disk,...extra,
      obsLag:sampleLag(obs),routing:{enabled:routingAllowed(),helperAvailable:routerAvailable,pending:queuedMedia,...routingStats}, recovery:{enabled:recoveryAllowed()}, agentMode:options.standalone?'standalone':'embedded'};
  }
  async function ackJob(auth,job,result) {
    const resp=await fetch(`${serverUrl}/api/agent/ops/jobs/${encodeURIComponent(job.id)}/result`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${auth.token}`},body:JSON.stringify(result),signal:AbortSignal.timeout(15000)});
    if(!resp.ok)throw new Error('Could not report job status ('+resp.status+').');
  }
  async function runJob(job,auth) {
    if(!['collect-diagnostics','launch-obs','restart-idle-obs'].includes(job.type)||!job.id||Date.now()>=Date.parse(job.expiresAt||0))return;
    if(seenJobs.has(job.id))return;
    // Persist a unique ID before execution; after a restart never replay an approved recovery.
    seenJobs.add(job.id);
    while(seenJobs.size>300)seenJobs.delete(seenJobs.values().next().value);
    writeJson(seenJobsFile,[...seenJobs]);
    let bundle;
    try {
      await ackJob(auth,job,{status:'running'});
      if(job.type==='collect-diagnostics'){
        bundle=await collectDiagnostics(stateDir,job.hours,{kind:job.category,metrics:lastMetrics});
        const response=await fetch(`${serverUrl}/api/agent/ops/jobs/${encodeURIComponent(job.id)}/archive`,{method:'POST',headers:{'content-type':'application/zip','content-length':String(bundle.bytes),authorization:`Bearer ${auth.token}`},body:fs.createReadStream(bundle.archivePath),duplex:'half',signal:AbortSignal.timeout(10*60*1000)});
        if(!response.ok)throw new Error('Archive upload failed ('+response.status+').');
      }else{
        if(!recoveryAllowed())throw new Error('Recovery is not enabled on this device.');
        if(job.type==='restart-idle-obs'&&!policy.restartEnabled)throw Error('Maintenance restart is not enabled.');
        const action=job.type==='restart-idle-obs'?restartIdleObs:launchStoppedObs;
        const result=await action({isRunning:async()=>{const r=await execFilePromise('/bin/ps',['-axo','comm=']);if(!r.ok||!r.stdout.trim())throw new Error('Cannot verify OBS process state.');return obsRunning(r.stdout.toLowerCase());},query:()=>queryObsWebSocket({host:obsHost,port:obsPort,password:obsPassword}),stillApproved:()=>recoveryAllowed()&&(job.type!=='restart-idle-obs'||policy.restartEnabled)&&Date.now()<Date.parse(job.expiresAt)});
        await ackJob(auth,job,result);
      }
    }catch(err){await ackJob(auth,job,{status:'failed',detail:String(err.message||err).slice(0,300)}).catch(()=>{});}
    finally{if(bundle?.archivePath)await fs.promises.unlink(bundle.archivePath).catch(()=>{});}
  }
  function handleCommands(commands, auth) {
    if(!Array.isArray(commands)||activeJob||legacyJob)return;
    const job=commands.find(c=>c&&c.opsVersion===1&&['collect-diagnostics','launch-obs','restart-idle-obs'].includes(c.type)&&!seenJobs.has(c.id));
    if(job){activeJob=runJob(job,auth).catch(err=>console.error('[Swish Agent] Job failed:',err.message)).finally(()=>activeJob=null);return;}
    // Preserve existing Slack diagnostics workflow; upload via stream, not readFileSync.
    const old=commands.find(c=>c?.type==='collect-diagnostics'&&c.id&&!c.opsVersion);
    if(!old)return;
    legacyJob=(async()=>{
      let bundle;
      try{
        bundle=await buildDiagnosticsBundle(stateDir,old.hours||24);
        const stat=await fs.promises.stat(bundle.archivePath);
        const result=await fetch(`${serverUrl}/api/agent/diagnostics/${encodeURIComponent(old.id)}`,{method:'POST',headers:{'content-type':'application/zip','content-length':String(stat.size),'x-swish-file-name':path.basename(bundle.archivePath),authorization:`Bearer ${auth.token}`},body:fs.createReadStream(bundle.archivePath),duplex:'half',signal:AbortSignal.timeout(120000)});
        if(!result.ok)throw new Error('Legacy diagnostics upload failed: '+result.status);
      }finally{if(bundle?.archivePath)await fs.promises.unlink(bundle.archivePath).catch(()=>{});}
    })().catch(err=>console.error('[Swish Agent] Diagnostics:',err.message)).finally(()=>legacyJob=null);
  }

  async function heartbeat() {
    if (stopped) return;
    try {
      const auth = await enroll();
      const response = await fetch(`${serverUrl}/api/agent/heartbeat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${auth.token}` },
        body: JSON.stringify({
          agentId: auth.agentId,
          roomId: auth.roomId,
          roomName,
          hostname: os.hostname(),
          platform: `${process.platform}-${process.arch}`,
          appVersion: AGENT_VERSION,
          metrics: (lastMetrics = await collectMetrics()),
          capabilities: [
            'production-app-health',
            'shade-mount-health',
            'mac-memory-pressure',
            'diagnostics-bundle-v1',
            'obs-output-events-v1',
            'media-routing-v2',
            ...(process.platform==='darwin' || process.platform==='linux' ? ['ops-jobs-v1'] : []),
            ...(process.platform==='darwin'?['ops-restart-idle-obs-v1']:[]),
            ...(extractClipPlayer?['local-apple-vision-ocr-v1']:[])
          ]
        }), signal:AbortSignal.timeout(12000)
      });
      if (response.status === 401) {
        credentials = null;
        try { fs.unlinkSync(credentialsFile); } catch (_) {}
        throw new Error('Agent credentials rejected; re-enrollment required.');
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Heartbeat failed (${response.status})`);
      applyPolicy(data.policy);
      handleCommands(data.commands, auth);
    } catch (err) {
      console.error(`[Swish Agent] ${err.message}`);
    } finally {
      if (!stopped) timer = setTimeout(heartbeat, heartbeatMs);
    }
  }

  ensureDir(stateDir);
  connectObsEventSocket();
  heartbeat();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (obsEventReconnectTimer) clearTimeout(obsEventReconnectTimer);
    try { obsEventSocket?.close(); } catch (_) {}
  };
}

if (require.main === module) {
  const stop = startAgent({
    serverUrl: process.env.SWISH_CONTROL_URL,
    roomName: process.env.SWISH_ROOM_NAME,
    enrollmentKey: process.env.SWISH_AGENT_ENROLLMENT_KEY,
    obsWebSocketHost: process.env.SWISH_OBS_HOST,
    obsWebSocketPort: process.env.SWISH_OBS_PORT,
    obsWebSocketPassword: process.env.SWISH_OBS_PASSWORD
  });
  const shutdown = () => { stop(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { startAgent, buildDiagnosticsBundle };
