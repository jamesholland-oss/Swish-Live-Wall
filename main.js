const { app, BrowserWindow, ipcMain, session, net, shell, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { startAgent } = require('./agent/agent');

// Keep existing Swish Live Wall settings/cookies when an installed V1 app is upgraded
// to the Swish Control product name. Fresh installs use the normal Swish Control path.
const legacyUserData = path.join(app.getPath('appData'), 'Swish Live Wall');
if (fs.existsSync(legacyUserData)) app.setPath('userData', legacyUserData);

app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));
app.commandLine.appendSwitch('media-cache-size', String(32 * 1024 * 1024));
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('disable-features', 'MediaRouter,Translate');

const SWISH_POKE_URL = 'https://www.tiktok.com/@swishpoke/live?enter_from_merge=others_homepage&enter_method=others_photo';
const SWISH_GRAILS_URL = 'https://www.tiktok.com/@swishgrails/live?enter_from_merge=others_homepage&enter_method=others_photo';
const SWISH_HITS_URL = 'https://www.whatnot.com/live/84f6aeba-efa9-4a2f-8c39-793c45d19ac6?referringSource=profile';

const DEFAULT_STREAMS = [
  { id: 'stream-1', name: 'Swish Breaks FN', url: 'https://www.fanatics.live/shows/2fbba9a5-da47-443e-9944-e7f578aae30b?bypassstillwatching=true', platform: 'Fanatics', roomId: '' },
  { id: 'stream-2', name: 'Swish Hits WN', url: SWISH_HITS_URL, platform: 'Whatnot', roomId: '' },
  { id: 'stream-3', name: 'Swish Bats', url: 'https://www.fanatics.live/shows/debdca0f-bc98-4810-a2d1-e1e421787c26?bypassstillwatching=true', platform: 'Fanatics', roomId: '' },
  { id: 'stream-4', name: 'Swish Breaks WN', url: 'https://www.whatnot.com/live/ca5f2818-97f2-4814-88f8-b05d1a6226ef?referringSource=profile', platform: 'Whatnot', roomId: '' },
  { id: 'stream-5', name: 'Swish Smash WN', url: 'https://www.whatnot.com/live/620075d2-709d-4eba-a931-2b1208b9567f?referringSource=profile', platform: 'Whatnot', roomId: '' },
  { id: 'stream-6', name: 'Swish Grails', url: SWISH_GRAILS_URL, platform: 'TikTok', roomId: '' },
  { id: 'stream-7', name: 'Swish Breaks TT', url: 'https://www.tiktok.com/@swishbreaks/live?enter_from_merge=others_homepage&enter_method=others_photo', platform: 'TikTok', roomId: '' },
  { id: 'stream-8', name: 'Swish Rips', url: 'https://www.tiktok.com/@swish.rips/live?enter_from_merge=others_homepage&enter_method=others_photo', platform: 'TikTok', roomId: '' },
  { id: 'stream-9', name: 'Swish Poke', url: SWISH_POKE_URL, platform: 'TikTok', roomId: '' },
  { id: 'stream-10', name: 'Poke Swish', url: 'https://www.whatnot.com/live/031440c2-d8f3-48e2-b3f6-0d9ab1b55352?referringSource=autocomplete', platform: 'Whatnot', roomId: '' }
];

const DEFAULT_APP_CONFIG = {
  role: '',
  serverUrl: '',
  roomName: '',
  agentEnrollmentKey: '',
  obsWebSocketHost: '127.0.0.1',
  obsWebSocketPort: 4455,
  obsWebSocketPassword: '',
  displayLayout: 'auto',
  daytimeSlot: 'poke',
  officeSlateEnabled: true,
  offlineLogoData: ''
};

let mainWindow = null;
let stopAgent = null;
let displayPowerBlocker = null;

function syncDisplayPlayback(role) {
  const displayOnly = role === 'wall' && mainWindow && !mainWindow.isDestroyed();
  if (displayOnly) {
    if (displayPowerBlocker === null) {
      displayPowerBlocker = powerSaveBlocker.start('prevent-display-sleep');
    }
    mainWindow.webContents.backgroundThrottling = false;
    mainWindow.setMinimumSize(480, 500);
  } else {
    if (displayPowerBlocker !== null) {
      powerSaveBlocker.stop(displayPowerBlocker);
      displayPowerBlocker = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.backgroundThrottling = true;
      mainWindow.setMinimumSize(role === 'agent' ? 460 : 1100, role === 'agent' ? 320 : 650);
    }
  }
}

function jsonPath(name) {
  return path.join(app.getPath('userData'), name);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (_) { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function normalizeServerUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function loadAppConfig() {
  return { ...DEFAULT_APP_CONFIG, ...readJson(jsonPath('app-config.json'), {}) };
}

function saveAppConfig(patch) {
  const current = loadAppConfig();
  const next = {
    ...current,
    ...patch,
    serverUrl: normalizeServerUrl(patch.serverUrl ?? current.serverUrl),
    obsWebSocketPort: Number(patch.obsWebSocketPort ?? current.obsWebSocketPort) || 4455
  };
  writeJson(jsonPath('app-config.json'), next);
  return next;
}

function inferPlatform(url) {
  const value = String(url || '').toLowerCase();
  if (value.includes('fanatics.live')) return 'Fanatics';
  if (value.includes('whatnot.com')) return 'Whatnot';
  if (value.includes('tiktok.com')) return 'TikTok';
  return 'Other';
}

function withFanaticsStillWatchingBypass(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return '';

  try {
    const url = new URL(value);
    if (url.hostname === 'fanatics.live' || url.hostname.endsWith('.fanatics.live')) {
      url.searchParams.set('bypassstillwatching', 'true');
      return url.toString();
    }
  } catch (_) {}

  return value;
}

function normalizeStream(stream, index) {
  const platform = ['Fanatics', 'Whatnot', 'TikTok', 'Other'].includes(stream.platform)
    ? stream.platform
    : inferPlatform(stream.url);
  const rawUrl = String(stream.url || '').trim();
  const url = platform === 'Fanatics' ? withFanaticsStillWatchingBypass(rawUrl) : rawUrl;

  return {
    id: String(stream.id || `stream-${Date.now()}-${index}`).trim(),
    name: String(stream.name || `Stream ${index + 1}`).trim(),
    url,
    platform,
    roomId: String(stream.roomId || '').trim()
  };
}

function loadStreams() {
  const streamsFile = jsonPath('streams.json');
  const saved = readJson(streamsFile, null);
  if (Array.isArray(saved) && saved.length >= 1 && saved.length <= 150) {
    let normalized = saved.map(normalizeStream);
    let changed = normalized.some((stream, index) =>
      stream.url !== String(saved[index]?.url || '').trim()
    );

    // Display-wall slot order: Hits in slot 2, Grails in slot 6, Poke WN in slot 10.
    const streamTwo = normalized.find((stream) => stream.id === 'stream-2') || normalized[1];
    if (streamTwo) {
      if (
        streamTwo.id !== 'stream-2' ||
        streamTwo.name !== 'Swish Hits WN' ||
        streamTwo.url !== SWISH_HITS_URL ||
        streamTwo.platform !== 'Whatnot'
      ) {
        streamTwo.id = 'stream-2';
        streamTwo.name = 'Swish Hits WN';
        streamTwo.url = SWISH_HITS_URL;
        streamTwo.platform = 'Whatnot';
        changed = true;
      }
    }

    const streamSix = normalized.find((stream) => stream.id === 'stream-6') || normalized[5];
    if (streamSix) {
      if (
        streamSix.id !== 'stream-6' ||
        streamSix.name !== 'Swish Grails' ||
        streamSix.url !== SWISH_GRAILS_URL ||
        streamSix.platform !== 'TikTok'
      ) {
        streamSix.id = 'stream-6';
        streamSix.name = 'Swish Grails';
        streamSix.url = SWISH_GRAILS_URL;
        streamSix.platform = 'TikTok';
        changed = true;
      }
    }

    const streamNine = normalized.find((stream) => stream.id === 'stream-9');
    if (streamNine) {
      const needsSwishPoke = streamNine.name !== 'Swish Poke' || streamNine.url !== SWISH_POKE_URL || streamNine.platform !== 'TikTok';
      if (needsSwishPoke) {
        streamNine.name = 'Swish Poke';
        streamNine.url = SWISH_POKE_URL;
        streamNine.platform = 'TikTok';
        changed = true;
      }
    }

    // Poke Swish (Whatnot) is the canonical 10th wall slot.
    let streamTen = normalized.find((stream) => stream.id === 'stream-10') || normalized[9];

    if (!streamTen && normalized.length < 150) {
      streamTen = normalizeStream({
        id: 'stream-10',
        name: 'Poke Swish',
        url: 'https://www.whatnot.com/live/031440c2-d8f3-48e2-b3f6-0d9ab1b55352?referringSource=autocomplete',
        platform: 'Whatnot',
        roomId: ''
      }, 9);
      normalized.push(streamTen);
      changed = true;
    }

    if (streamTen) {
      if (
        streamTen.id !== 'stream-10' ||
        streamTen.name !== 'Poke Swish' ||
        streamTen.url !== 'https://www.whatnot.com/live/031440c2-d8f3-48e2-b3f6-0d9ab1b55352?referringSource=autocomplete' ||
        streamTen.platform !== 'Whatnot'
      ) {
        streamTen.id = 'stream-10';
        streamTen.name = 'Poke Swish';
        streamTen.url = 'https://www.whatnot.com/live/031440c2-d8f3-48e2-b3f6-0d9ab1b55352?referringSource=autocomplete';
        streamTen.platform = 'Whatnot';
        changed = true;
      }
    }


    if (changed) writeJson(streamsFile, normalized);
    return normalized;
  }
  return DEFAULT_STREAMS.map(normalizeStream);
}

function saveStreams(streams) {
  if (!Array.isArray(streams) || streams.length < 1 || streams.length > 150) {
    throw new Error('Stream list must contain between 1 and 150 entries.');
  }
  const normalized = streams.map(normalizeStream);
  writeJson(jsonPath('streams.json'), normalized);
  return normalized;
}

function configureStreamSession() {
  const streamSession = session.fromPartition('persist:swish-live-wall');
  streamSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  streamSession.setPermissionCheckHandler(() => false);
}

async function controlFetch(request = {}) {
  const configuredUrl = normalizeServerUrl(loadAppConfig().serverUrl);
  if (!configuredUrl) throw new Error('Server URL is not configured.');

  let target;
  let allowed;
  try {
    target = new URL(String(request.url || ''));
    allowed = new URL(configuredUrl);
  } catch (_) {
    throw new Error('Invalid control server URL.');
  }

  if (!['http:', 'https:'].includes(target.protocol) || target.origin !== allowed.origin) {
    throw new Error('Control request was blocked.');
  }

  const method = String(request.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'DELETE', 'OPTIONS'].includes(method)) {
    throw new Error('Unsupported control request method.');
  }

  const headers = {};
  for (const [key, value] of Object.entries(request.headers || {})) {
    headers[String(key)] = String(value);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);

  try {
    const response = await net.fetch(target.href, {
      method,
      headers,
      body: ['GET', 'HEAD'].includes(method) ? undefined : request.body,
      signal: controller.signal
    });
    const body = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      body
    };
  } catch (err) {
    if (err?.name === 'AbortError') throw new Error('Control server request timed out.');
    throw new Error(err?.message || 'Control server request failed.');
  } finally {
    clearTimeout(timer);
  }
}

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }

  const role = loadAppConfig().role;
  const isAgent = role === 'agent';
  if (isAgent && process.platform === 'darwin' && app.dock) app.dock.show();

  mainWindow = new BrowserWindow({
    width: isAgent ? 560 : 1920,
    height: isAgent ? 390 : 1080,
    minWidth: isAgent ? 460 : role === 'wall' ? 480 : 1100,
    minHeight: isAgent ? 320 : role === 'wall' ? 500 : 650,
    resizable: true,
    backgroundColor: '#07090d',
    title: 'Swish Control',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      spellcheck: false,
      backgroundThrottling: role !== 'wall',
      devTools: true
    }
  });

  mainWindow.webContents.on('will-attach-webview', (_event, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.spellcheck = false;
    webPreferences.backgroundThrottling = loadAppConfig().role !== 'wall';
  });

  syncDisplayPlayback(role);
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
    syncDisplayPlayback('');
    if (loadAppConfig().role === 'agent' && process.platform === 'darwin' && app.dock) app.dock.hide();
  });
  mainWindow.loadFile('index.html');
  return mainWindow;
}

function standaloneRegistered() {
  return process.platform==='darwin' && fs.existsSync(path.join(app.getPath('home'),'Library','LaunchAgents','com.swishbreaks.agent.plist'));
}

function configureLoginItem(role) {
  if (!app.isPackaged) return;
  try {
    app.setLoginItemSettings({ openAtLogin: role === 'agent' && !standaloneRegistered(), openAsHidden: role === 'agent' && !standaloneRegistered() });
  } catch (err) {
    console.error('Unable to update login item:', err.message);
  }
}

function extractClipPlayer(videoPath) {
  const helperPath=app.isPackaged?path.join(process.resourcesPath,'vision-ocr'):path.join(__dirname,'native','vision-ocr');
  return require('./agent/clip-ocr').extractClipPlayer(videoPath,helperPath);
}

async function startAgentMode(config) {
  if (standaloneRegistered()) { console.log('Standalone Swish Agent registered; embedded agent will not start.'); return; }
  if (stopAgent) return;
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
  stopAgent = startAgent({
    serverUrl: config.serverUrl,
    roomName: config.roomName,
    enrollmentKey: config.agentEnrollmentKey,
    obsWebSocketHost: config.obsWebSocketHost,
    obsWebSocketPort: config.obsWebSocketPort,
    obsWebSocketPassword: config.obsWebSocketPassword,
    stateDir: path.join(app.getPath('userData'), 'agent'),
    heartbeatMs: 10000,
    extractClipPlayer,
    onEnrolled: () => {
      const latest = loadAppConfig();
      if (latest.agentEnrollmentKey) saveAppConfig({ agentEnrollmentKey: '' });
    }
  });
}

function registerIpc() {
  ipcMain.handle('streams:get', () => loadStreams());
  ipcMain.handle('streams:save', (_event, streams) => saveStreams(streams));
  ipcMain.handle('app:get-config', () => loadAppConfig());
  ipcMain.handle('control:fetch', (_event, request) => controlFetch(request));
  ipcMain.handle('app:open-external', async (_event, rawUrl) => {
    const url = new URL(String(rawUrl || ''));
    if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com') {
      throw new Error('External sign-in URL was blocked.');
    }
    await shell.openExternal(url.href);
    return true;
  });
  ipcMain.handle('app:open-monitor', async () => {
    const config=loadAppConfig();
    if(config.role!=='control')throw new Error('Monitoring portal requires Control Center mode.');
    const url=new URL(normalizeServerUrl(config.serverUrl));
    if(url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname)))throw new Error('Use a secure server URL.');
    if(url.username||url.password)throw new Error('Invalid server URL.');
    await shell.openExternal(new URL('/monitor',url.origin).href);
    return true;
  });
  ipcMain.handle('app:save-config', (_event, patch) => {
    const allowed = {
      role: ['wall', 'control', 'agent'].includes(patch?.role) ? patch.role : (patch?.role === '' ? '' : undefined),
      serverUrl: patch?.serverUrl,
      roomName: patch?.roomName,
      agentEnrollmentKey: patch?.agentEnrollmentKey,
      obsWebSocketHost: patch?.obsWebSocketHost,
      obsWebSocketPort: patch?.obsWebSocketPort,
      obsWebSocketPassword: patch?.obsWebSocketPassword,
      displayLayout: ['auto', 'landscape-5x2', 'portrait-3x4', 'portrait-3x3'].includes(patch?.displayLayout)
        ? patch.displayLayout
        : undefined,
      daytimeSlot: ['poke','smash'].includes(patch?.daytimeSlot) ? patch.daytimeSlot : undefined,
      officeSlateEnabled: typeof patch?.officeSlateEnabled === 'boolean' ? patch.officeSlateEnabled : undefined,
      offlineLogoData: typeof patch?.offlineLogoData === 'string' &&
        patch.offlineLogoData.length <= 2800000 &&
        (patch.offlineLogoData === '' || /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(patch.offlineLogoData))
        ? patch.offlineLogoData : undefined
    };
    Object.keys(allowed).forEach((key) => allowed[key] === undefined && delete allowed[key]);
    const config = saveAppConfig(allowed);
    configureLoginItem(config.role);
    syncDisplayPlayback(config.role);
    return config;
  });
  ipcMain.handle('app:restart', () => {
    const cleanArgs = process.argv.slice(1).filter((arg) => arg !== '--reset-role');
    app.relaunch({ args: cleanArgs });
    app.exit(0);
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    if (Array.isArray(commandLine) && commandLine.includes('--reset-role')) {
      const cleanArgs = process.argv.slice(1).filter((arg) => arg !== '--reset-role');
      app.relaunch({ args: [...cleanArgs, '--reset-role'] });
      app.exit(0);
      return;
    }

    createWindow();
  });

  app.whenReady().then(async () => {
    configureStreamSession();
    registerIpc();
    app.on('web-contents-created', (_event, contents) => {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.backgroundThrottling = loadAppConfig().role !== 'wall';
    });

    let config = loadAppConfig();
    if (process.argv.includes('--reset-role')) config = saveAppConfig({ role: '' });
    configureLoginItem(config.role);

    if (config.role === 'agent') await startAgentMode(config);
    else createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('before-quit', () => {
  if (displayPowerBlocker !== null) {
    powerSaveBlocker.stop(displayPowerBlocker);
    displayPowerBlocker = null;
  }
  if (stopAgent) stopAgent();
});

app.on('window-all-closed', () => {
  const config = loadAppConfig();
  if (config.role === 'agent') return;
  if (process.platform !== 'darwin') app.quit();
});

