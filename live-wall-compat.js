// Swish Control V2 Live Wall compatibility layer.
//
// The Live Wall is treated as a long-lived V1.3-style module. The public
// stream webviews remain mounted for the life of the app so navigating through
// Overview / Rooms / Incidents or changing filters cannot wipe site login or
// in-page state. V2 may decorate tiles with health data, but telemetry never
// owns the stream lifecycle.

const FANATICS_SHOP_URL = 'https://www.fanatics.live/shops/swish-breaks';

const liveWallCompatState = {
  configSignature: '',
  exitButton: null,
  audioMutedByStream: new Map(),
  roomPortal: null,
  fanaticsResolveTimers: new Map()
};

function wallConfigSignature() {
  // Room assignment is metadata only. Do not include roomId here because
  // linking a stream to a monitored room must never recreate the provider
  // webview/session.
  return appConfig.role + '|' + streams.map((stream) => [
    stream.id,
    stream.name,
    stream.url,
    stream.platform
  ].join('::')).join('|');
}

function wallViews() {
  return [...els.wallGrid.querySelectorAll('.stream-tile webview')];
}

function restorePortaledWallStream() {
  const portal = liveWallCompatState.roomPortal;
  if (!portal) return;

  const { frame, placeholder } = portal;
  try {
    frame.classList.remove('room-phone-frame', 'room-linked-wall-frame');
    delete frame.dataset.platform;
    if (placeholder?.parentNode) {
      placeholder.parentNode.insertBefore(frame, placeholder);
      placeholder.remove();
    }
  } catch (_) {}

  liveWallCompatState.roomPortal = null;
  if (currentPage === 'wall') resumeView(frame.querySelector('webview'));
}

function mountLinkedWallStreamInRoom(stream, stage) {
  if (!stream?.id || !stage) return false;

  const current = liveWallCompatState.roomPortal;
  if (current?.streamId === stream.id && current.frame?.isConnected) {
    if (current.frame.parentNode !== stage) stage.append(current.frame);
    current.frame.classList.add('room-phone-frame', 'room-linked-wall-frame');
    current.frame.dataset.platform = platformFor(stream);
    resumeView(current.frame.querySelector('webview'));
    return true;
  }

  restorePortaledWallStream();

  const tile = els.wallGrid.querySelector(
    `.stream-tile[data-stream-id="${CSS.escape(stream.id)}"]`
  );
  const frame = tile?.querySelector('.phone-frame');
  const originalStage = frame?.parentNode;
  if (!frame || !originalStage) return false;

  const placeholder = document.createComment(`swish-room-portal:${stream.id}`);
  originalStage.insertBefore(placeholder, frame);

  frame.classList.add('room-phone-frame', 'room-linked-wall-frame');
  frame.dataset.platform = platformFor(stream);
  stage.append(frame);

  liveWallCompatState.roomPortal = {
    streamId: stream.id,
    frame,
    placeholder
  };

  resumeView(frame.querySelector('webview'));
  return true;
}

function streamMuted(streamId) {
  return liveWallCompatState.audioMutedByStream.has(streamId)
    ? liveWallCompatState.audioMutedByStream.get(streamId)
    : true;
}

function applyStreamAudioState(view, muted) {
  if (!view) return;
  try { view.setAudioMuted(Boolean(muted)); } catch (_) {}
  try {
    view.executeJavaScript(`
      (() => {
        document.querySelectorAll('video,audio').forEach((media) => {
          media.muted = ${muted ? 'true' : 'false'};
          if (!${muted ? 'true' : 'false'} && media.volume === 0) media.volume = 1;
          if (media instanceof HTMLVideoElement) media.disablePictureInPicture = true;
        });
      })();
    `).catch(() => {});
  } catch (_) {}
}

function updateAudioButton(tile, muted) {
  const button = tile?.querySelector('.audio-toggle');
  if (!button) return;
  button.textContent = muted ? '🔇' : '🔊';
  button.title = muted ? 'Unmute this stream' : 'Mute this stream';
  button.setAttribute('aria-label', button.title);
}

function setStreamMuted(streamId, muted) {
  liveWallCompatState.audioMutedByStream.set(streamId, Boolean(muted));
  const tile = els.wallGrid.querySelector(`.stream-tile[data-stream-id="${CSS.escape(streamId)}"]`);
  const view = tile?.querySelector('webview');
  applyStreamAudioState(view, Boolean(muted));
  updateAudioButton(tile, Boolean(muted));
}

function streamTelemetryState(stream) {
  if (!stream?.roomId) return 'unknown';
  const status = statusForRoom(stream.roomId);

  if (status?.agentOnline === false) return 'unknown';
  if (status?.streamingActive === true) return 'live';
  if (status?.streamingActive === false) return 'off';

  const streamName = String(stream?.name || '').trim().toLowerCase();
  const isSwishPokeTikTok =
    platformFor(stream) === 'TikTok' &&
    streamName.includes('swish') &&
    streamName.includes('poke');

  if (isSwishPokeTikTok && status?.agentOnline !== false) return 'live';
  if (status?.allowUnverifiedProviderDisplay === true) return 'live';

  return 'unknown';
}

function ensureOffAirOverlay(tile, stream, title = 'NO STREAM RIGHT NOW', subtitle = '') {
  let overlay = tile?.querySelector('.stream-off-air');
  const stage = tile?.querySelector('.phone-stage');
  if (!stage) return null;

  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = 'stream-off-air';
    stage.append(overlay);
  }

  const fallbackSubtitle = `${stream.name} will return here automatically when OBS goes live.`;
  overlay.innerHTML = `
    <div class="stream-off-air-inner">
      <div class="stream-off-air-kicker">SWISH CONTROL</div>
      <div class="stream-off-air-title">${escapeHtml(title)}</div>
      <div class="stream-off-air-subtitle">${escapeHtml(subtitle || fallbackSubtitle)}</div>
    </div>
  `;
  return overlay;
}

function fanaticsChannelCode(stream) {
  const name = String(stream?.name || '').toLowerCase();
  if (name.includes('wax')) return 'SW';
  if (name.includes('bats')) return 'SB';
  if (name.includes('breaks') || name.includes('main')) return 'SM';
  return '';
}

function currentViewUrl(view) {
  try { return String(view?.getURL?.() || ''); }
  catch (_) { return ''; }
}

function fanaticsUrlWithBypass(rawUrl) {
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

// Office playback watchdog. No recording, network probes, or media copying.
// Keep retries bounded and only touch webviews on the Display Only wall.
const officePlaybackState = new WeakMap();

function playbackState(view) {
  if (!officePlaybackState.has(view)) {
    officePlaybackState.set(view, { failed: false, lastTime: null, stalled: 0, played: false, lastRefresh: 0, busy: false, offAir: false, endSamples: 0, liveSamples: 0, lastUrl: '', generation: 0 });
  }
  return officePlaybackState.get(view);
}

function configuredViewerUrl(stream) {
  const url = safeUrl(stream?.url);
  return platformFor(stream || {}) === 'Fanatics' ? fanaticsUrlWithBypass(url) : url;
}

function refreshWallStream(view, stream) {
  if (!view?.isConnected) return;
  const state = playbackState(view);
  state.lastRefresh = Date.now();
  state.generation += 1;
  state.endSamples = 0;
  state.liveSamples = 0;
  state.lastUrl = '';
  state.stalled = 0;
  state.lastTime = null;
  state.played = false;
  state.failed = false;
  try {
    // On the office wall, return to the correct configured channel, rather
    // than reloading a page the provider may have redirected us to.
    const url = appConfig.role === 'wall' ? configuredViewerUrl(stream) : '';
    if (url) Promise.resolve(view.loadURL(url)).catch(() => { state.failed = true; });
    else view.reload();
  } catch (_) { state.failed = true; }
}

function refreshDisplayedStreams() {
  const tiles = [...els.wallGrid.querySelectorAll('.stream-tile:not(.filter-hidden)')];
  const targets = tiles.map((tile) => ({
    view: tile.querySelector('webview'),
    stream: streams.find((stream) => stream.id === tile.dataset.streamId)
  })).filter(({ view, stream }) => view && stream);
  if (!targets.length || els.refreshAllBtn.disabled) return;
  els.refreshAllBtn.disabled = true;
  els.refreshAllBtn.textContent = 'Refreshing…';
  // Stagger connection requests so nine players don't all reconnect at once.
  targets.forEach(({ view, stream }, i) => setTimeout(() => {
    refreshWallStream(view, stream);
  }, i * 400));
  setTimeout(() => {
    els.refreshAllBtn.disabled = false;
    els.refreshAllBtn.textContent = '↻ Refresh Streams';
  }, targets.length * 400);
}

// Treat only explicit end-of-stream presentation as offline. Absence of a
// video element, a stalled player, a login prompt, or a network error is NOT
// evidence that the broadcast ended.
function officePlayerProbe(mayResume, detectEnd = true) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && r.right > 0 && r.bottom > 0 &&
      r.left < innerWidth && r.top < innerHeight && style.display !== 'none' &&
      style.visibility !== 'hidden' && Number(style.opacity) > 0 &&
      !el.closest('[hidden],[aria-hidden="true"]');
  };
  const host = location.hostname.toLowerCase();
  const isFanatics = host === 'fanatics.live' || host.endsWith('.fanatics.live');
  const supportedProvider = isFanatics || host === 'whatnot.com' || host.endsWith('.whatnot.com') ||
    host === 'tiktok.com' || host.endsWith('.tiktok.com');
  if (isFanatics) {
    const buttons = [...document.querySelectorAll('button,[role="button"]')];
    const confirm = buttons.find((button) => {
      if (!visible(button) || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
      const label = (button.getAttribute('aria-label') || button.innerText || '').trim().toLowerCase().replace(/[’]/g, "'");
      if (/^(yes,? )?i('m| am) still watching[.!]?$/.test(label)) return true;
      const dialog = button.closest('[role="dialog"],[aria-modal="true"],dialog');
      return /^(continue watching|keep watching)[.!]?$/.test(label) &&
        dialog && /still (watching|there)/i.test(dialog.innerText || '');
    });
    if (confirm) confirm.click();
  }

  let explicitEnd = false;
  if (supportedProvider && detectEnd) {
    // Restrict to recognizable, short player/status messages, not every
    // occurrence of "offline" or "ended" in the page or live chat.
    const exactEnd = /^(?:(?:(?:this |the )?(?:live broadcast|live stream|livestream|live|stream|broadcast|show|event) (?:has ended|has finished|is finished|is over|is offline|is currently offline|is not live|is no longer live|ended))|(?:(?:this |the )?(?:creator|seller|host|channel|user) (?:is not live|is currently offline|is currently not live))|(?:not currently live|no live stream right now|live has ended|show ended|stream ended|broadcast ended))[.!]?$/i;
    const isEndLabel = (el, label) => {
      if (!el || label.length > 100 || !exactEnd.test(label)) return false;
      if (el.closest('[role="log"],[role="listitem"],[data-testid*="chat" i],[data-e2e*="chat" i],[class*="chat-message" i],[class*="comment" i]')) return false;
      return visible(el);
    };
    const candidates = document.querySelectorAll('h1,h2,h3,h4,p,[role="heading"],[role="status"],[role="alert"],[role="dialog"],[data-testid*="ended" i],[data-testid*="offline" i],[data-e2e*="ended" i],[data-e2e*="offline" i],[class*="live-ended" i],[class*="stream-ended" i],[class*="liveEnded" i],[class*="offline" i]');
    for (const el of candidates) {
      const label = String(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
      if (isEndLabel(el, label)) { explicitEnd = true; break; }
    }
    // Some provider players use plain div/span labels rather than semantic
    // headings. Check exact text nodes, without walking styles on every node.
    if (!explicitEnd && document.body) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node, count = 0;
      while ((node = walker.nextNode()) && ++count <= 6000) {
        const label = String(node.nodeValue || '').trim().replace(/\s+/g, ' ');
        if (isEndLabel(node.parentElement, label)) { explicitEnd = true; break; }
      }
    }
  }

  const video = [...document.querySelectorAll('video')].filter((el) => visible(el) && el.videoWidth > 0)
    .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!video) return { explicitEnd, url: location.href, time: null, paused: true, ended: false };
  if (!explicitEnd && mayResume && video.paused && !video.ended && video.readyState >= 2) {
    video.play().catch(() => {});
  }
  return { explicitEnd, url: location.href, time: video.currentTime, paused: video.paused, ended: video.ended };
}

function redirectedToAnotherShow(stream, currentUrl) {
  try {
    const expected = new URL(configuredViewerUrl(stream));
    const current = new URL(currentUrl);
    const platform = platformFor(stream);
    const pathPattern = platform === 'Fanatics' ? /^\/shows\/([^/]+)/i :
      platform === 'Whatnot' ? /^\/live\/([^/]+)/i : null;
    if (!pathPattern || expected.hostname.replace(/^www\./, '') !== current.hostname.replace(/^www\./, '')) return false;
    const expectedId = expected.pathname.match(pathPattern)?.[1];
    const currentId = current.pathname.match(pathPattern)?.[1];
    return Boolean(expectedId && currentId && expectedId !== currentId);
  } catch (_) { return false; }
}

function updateOfficePlaybackState(state, sample, stream) {
  if (!sample) {
    state.endSamples = 0;
    state.liveSamples = 0;
    state.lastTime = null;
    state.stalled = 0;
    state.played = false;
    return;
  }
  const redirected = redirectedToAnotherShow(stream, sample.url);
  const validVideo = Number.isFinite(sample.time) && !sample.ended;
  const samePage = !state.lastUrl || sample.url === state.lastUrl;
  const advancing = validVideo && samePage && state.lastTime !== null &&
    sample.time > state.lastTime + 0.1 && !sample.paused;
  state.lastUrl = sample.url || '';
  state.lastTime = validVideo ? sample.time : null;

  // Two consecutive, explicit signals are needed. A moving video on the
  // configured page takes precedence over a possible stale end message.
  if (sample.explicitEnd === true && !advancing && !redirected) {
    state.endSamples += 1;
    state.liveSamples = 0;
    state.played = false;
    state.stalled = 0;
    if (state.endSamples >= 2 && !state.offAir) {
      state.offAir = true;
      state.lastRefresh = Date.now();
    }
    return;
  }
  state.endSamples = 0;
  if (state.offAir) {
    state.liveSamples = advancing && !redirected ? state.liveSamples + 1 : 0;
    if (state.liveSamples >= 2) {
      state.offAir = false;
      state.liveSamples = 0;
      state.played = true;
    }
  }
  if (!validVideo) {
    state.played = false;
    state.stalled = 0;
    return;
  }
  if (advancing) state.played = true;
  state.stalled = state.played && !advancing ? state.stalled + 1 : 0;
}

function renderSlateBrand(container) {
  const logo = String(appConfig.offlineLogoData || '');
  const logoKey = logo || 'wordmark';
  if (container.swishLogoKey === logoKey) return;
  container.swishLogoKey = logoKey;
  container.replaceChildren();
  const brand = document.createElement(logo ? 'img' : 'div');
  brand.className = logo ? 'office-slate-logo' : 'office-slate-wordmark';
  if (logo) {
    brand.src = logo;
    brand.alt = 'Swish';
    brand.addEventListener('error', () => {
      const fallback = document.createElement('div');
      fallback.className = 'office-slate-wordmark';
      fallback.textContent = 'SWISH';
      if (brand.parentNode === container) brand.replaceWith(fallback);
    });
  } else brand.textContent = 'SWISH';
  container.append(brand);
}

function syncOfficeSlates() {
  const enabled = appConfig.role === 'wall' && appConfig.officeSlateEnabled !== false;
  const tiles = [...els.wallGrid.querySelectorAll('.stream-tile:not(.filter-hidden)')];
  let offAirCount = 0;
  tiles.forEach(tile => {
    const view = tile.querySelector('webview');
    const offAir = Boolean(enabled && view && playbackState(view).offAir);
    const previous = tile.classList.contains('office-off-air');
    tile.classList.toggle('office-off-air', offAir);
    let slate = tile.querySelector('.office-off-air-slate');
    if (offAir) {
      offAirCount++;
      if (!slate) {
        slate = document.createElement('div');
        slate.className = 'office-off-air-slate';
        slate.setAttribute('aria-label', 'Stream off air');
        tile.querySelector('.phone-stage')?.append(slate);
      }
      renderSlateBrand(slate);
      // Do not let an unrelated autoplaying show become audible under the slate.
      if (!previous) applyStreamAudioState(view, true);
    } else {
      slate?.remove();
      if (previous) applyStreamAudioState(view, streamMuted(tile.dataset.streamId));
    }
  });
  const allOffAir = enabled && tiles.length > 0 && offAirCount === tiles.length;
  els.wallIdleSlate.classList.toggle('hidden', !allOffAir);
  if (allOffAir) renderSlateBrand(els.wallIdleSlate);
}

async function checkOfficePlayback(view, stream) {
  if (!view?.isConnected || appConfig.role !== 'wall') return;
  const state = playbackState(view);
  if (appConfig.officeSlateEnabled === false) {
    state.offAir = false;
    state.endSamples = 0;
    state.liveSamples = 0;
  }
  if (state.busy) return;
  const mayRefresh = () => Date.now() - state.lastRefresh >= 120000;
  if (state.failed) {
    if (mayRefresh()) refreshWallStream(view, stream);
    return;
  }
  const generation = state.generation;
  state.busy = true;
  try {
    if (view.isLoading()) return;
    const sample = await view.executeJavaScript(
      '(' + officePlayerProbe.toString() + ')(' + JSON.stringify(state.played) + ',' + JSON.stringify(appConfig.officeSlateEnabled !== false) + ')'
    );
    if (appConfig.role !== 'wall' || !view.isConnected || generation !== state.generation) return;
    updateOfficePlaybackState(state, sample, stream);
    syncOfficeSlates();
    // An offline tile is still checked periodically so it can recover without
    // an agent. Network stalls are handled separately and never mark offline.
    if ((state.offAir || state.stalled >= 3) && mayRefresh()) refreshWallStream(view, stream);
  } catch (_) {
    // A navigating or not-yet-ready guest is normal; do not invent off-air status.
  } finally { state.busy = false; }
}

setInterval(() => {
  if (appConfig.role !== 'wall') return;
  els.wallGrid.querySelectorAll('.stream-tile:not(.filter-hidden)').forEach((tile, index) => {
    const stream = streams.find((candidate) => candidate.id === tile.dataset.streamId);
    if (stream) setTimeout(() => checkOfficePlayback(tile.querySelector('webview'), stream), index * 400);
  });
}, 20000);

function loadFanaticsShop(view) {
  if (!view?.isConnected) return;
  const current = currentViewUrl(view);
  if (current.startsWith(FANATICS_SHOP_URL)) return;
  try {
    view.dataset.swishFanaticsResolvedUrl = '';
    view.loadURL(FANATICS_SHOP_URL);
  } catch (_) {}
}

function scheduleFanaticsResolution(view, stream, tile, delayMs = 500) {
  if (!view || !stream?.id) return;
  const existing = liveWallCompatState.fanaticsResolveTimers.get(stream.id);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    liveWallCompatState.fanaticsResolveTimers.delete(stream.id);
    resolveFanaticsCurrentShow(view, stream, tile).catch(() => {});
  }, delayMs);
  liveWallCompatState.fanaticsResolveTimers.set(stream.id, timer);
}

async function resolveFanaticsCurrentShow(view, stream, tile) {
  // Display Only should always show the configured provider page directly.
  if (appConfig.role === 'wall') {
    tile?.querySelector('.stream-off-air')?.remove();
    resumeView(view);
    return;
  }

  if (!view?.isConnected || platformFor(stream) !== 'Fanatics' || !stream.roomId) return;

  const liveState = streamTelemetryState(stream);
  if (liveState !== 'live') {
    const title = liveState === 'unknown' ? 'CHECKING LIVE STATUS' : 'NO STREAM RIGHT NOW';
    const subtitle = liveState === 'unknown'
      ? 'Waiting for the room agent before showing a Fanatics stream.'
      : `${stream.name} will appear automatically when this room goes live.`;
    ensureOffAirOverlay(tile, stream, title, subtitle);
    loadFanaticsShop(view);
    pauseView(view);
    return;
  }

  const resolvedUrl = String(view.dataset.swishFanaticsResolvedUrl || '');
  const current = currentViewUrl(view);

  if (resolvedUrl && current && current.split('?')[0] === resolvedUrl.split('?')[0]) {
    tile.querySelector('.stream-off-air')?.remove();
    resumeView(view);
    return;
  }

  ensureOffAirOverlay(
    tile,
    stream,
    'FINDING LIVE STREAM',
    `Looking for the current ${stream.name} show on Fanatics.`
  );

  if (!current.startsWith(FANATICS_SHOP_URL)) {
    loadFanaticsShop(view);
    return;
  }

  const code = fanaticsChannelCode(stream);
  if (!code) {
    ensureOffAirOverlay(tile, stream, 'NO STREAM RIGHT NOW', 'No Fanatics channel mapping is configured for this room.');
    return;
  }

  if (view.dataset.swishFanaticsResolving === '1') return;
  view.dataset.swishFanaticsResolving = '1';

  try {
    const match = await view.executeJavaScript(`
      (() => {
        const code = ${JSON.stringify(code)};
        const codePattern = new RegExp('\\\\(' + code + '\\\\)|\\\\b' + code + '\\\\b', 'i');
        const items = Array.from(document.querySelectorAll('[data-role="show-item"]'));

        for (const item of items) {
          const id = item.getAttribute('id') || '';
          if (!id.startsWith('live-show-')) continue;

          const titleNode = item.querySelector('[class*="line-clamp-2"][class*="break-words"]');
          const ariaLabel = item.getAttribute('aria-label') || '';
          const title = (titleNode?.textContent || ariaLabel || '').trim();
          if (!codePattern.test(title)) continue;

          const href = item.getAttribute('href') || item.href || '';
          if (!href) continue;
          return new URL(href, location.origin).href;
        }

        return '';
      })();
    `);

    const showUrl = fanaticsUrlWithBypass(match);
    if (!showUrl) {
      ensureOffAirOverlay(
        tile,
        stream,
        'NO STREAM RIGHT NOW',
        `OBS is live, but Fanatics has not published a live ${stream.name} show yet.`
      );
      scheduleFanaticsResolution(view, stream, tile, 4000);
      return;
    }

    view.dataset.swishFanaticsResolvedUrl = showUrl;
    try { view.loadURL(showUrl); } catch (_) {}
  } catch (_) {
    scheduleFanaticsResolution(view, stream, tile, 4000);
  } finally {
    view.dataset.swishFanaticsResolving = '';
  }
}

function updateStreamLivePresentation(tile, stream) {
  if (!tile || !stream) return;
  const next = streamTelemetryState(stream);
  const previous = tile.dataset.liveState || 'unknown';
  const view = tile.querySelector('webview');
  const linkedRoom = Boolean(stream.roomId);
  tile.dataset.liveState = next;

  // Office Display Only is presentation-first: always show the provider page.
  // Never cover tiles with CHECKING LIVE STATUS / off-air messaging.
  if (appConfig.role === 'wall') {
    tile.querySelector('.stream-off-air')?.remove();

    // If Fanatics was previously parked on the shop page by live-status logic,
    // return it to the stream's configured URL for the public multiview.
    if (platformFor(stream) === 'Fanatics') {
      const configuredUrl = configuredViewerUrl(stream);
      const current = currentViewUrl(view);
      if (configuredUrl && current.startsWith(FANATICS_SHOP_URL)) {
        try { view?.loadURL(configuredUrl); } catch (_) {}
      }
    }

    resumeView(view);
    return;
  }

  // Every linked room is agent-gated. If the room is not streaming, the Wall
  // and Room View show a clean off-air state instead of stale provider content.
  if (linkedRoom && next === 'unknown') {
    ensureOffAirOverlay(
      tile,
      stream,
      'CHECKING LIVE STATUS',
      'Waiting for the room agent before showing this stream.'
    );
    pauseView(view);
    return;
  }

  if (linkedRoom && next === 'off') {
    ensureOffAirOverlay(
      tile,
      stream,
      'NO STREAM RIGHT NOW',
      `${stream.name} will return here automatically when this room goes live.`
    );

    if (platformFor(stream) === 'Fanatics') {
      view && (view.dataset.swishFanaticsResolvedUrl = '');
      loadFanaticsShop(view);
    }

    pauseView(view);
    return;
  }

  // Linked Fanatics rooms need one extra step while live: resolve the current
  // matching show from the Swish Fanatics shop and block random redirects.
  if (platformFor(stream) === 'Fanatics' && linkedRoom) {
    resolveFanaticsCurrentShow(view, stream, tile).catch(() => {});
    return;
  }

  if (next === 'live') {
    tile.querySelector('.stream-off-air')?.remove();

    // A provider page can be stale after an off-air period. Reload once when
    // the room transitions back to live, then leave the webview alone.
    if (linkedRoom && previous !== 'live') {
      try { view?.reload(); } catch (_) {}
    } else {
      resumeView(view);
    }
    return;
  }

  // Unlinked streams still behave like the legacy wall because there is no
  // room agent to tell us whether they are actually live.
  tile.querySelector('.stream-off-air')?.remove();
  resumeView(view);
}

const CLEAN_WHATNOT_GUEST_CSS = [
  'html, body {',
  '  scrollbar-width: none !important;',
  '  -ms-overflow-style: none !important;',
  '}',
  '* {',
  '  scrollbar-width: none !important;',
  '  -ms-overflow-style: none !important;',
  '}',
  '*::-webkit-scrollbar {',
  '  width: 0 !important;',
  '  height: 0 !important;',
  '  display: none !important;',
  '  background: transparent !important;',
  '}',
  '*::-webkit-scrollbar-thumb,',
  '*::-webkit-scrollbar-track {',
  '  background: transparent !important;',
  '}'
].join('\n');

async function applyWhatnotCleanPresentation(view, stream) {
  if (!view || platformFor(stream) !== 'Whatnot') return;

  try {
    if (typeof view.insertCSS === 'function') {
      await view.insertCSS(CLEAN_WHATNOT_GUEST_CSS);
    }
  } catch (_) {}

  try {
    await view.executeJavaScript(`
      (() => {
        const id = 'swish-control-whatnot-clean';
        let style = document.getElementById(id);
        if (!style) {
          style = document.createElement('style');
          style.id = id;
          (document.head || document.documentElement).appendChild(style);
        }
        style.textContent = ${JSON.stringify(CLEAN_WHATNOT_GUEST_CSS)};
      })();
    `);
  } catch (_) {}
}

function createLegacyStreamWebview(stream) {
  const url = configuredViewerUrl(stream);
  if (!url) return null;

  const view = document.createElement('webview');
  const initialUrl =
    appConfig.role === 'wall'
      ? url
      : (platformFor(stream) === 'Fanatics' && stream.roomId ? FANATICS_SHOP_URL : url);
  view.src = initialUrl;
  view.setAttribute('partition', 'persist:swish-live-wall');

  const ua = userAgentFor(url);
  view.setAttribute('useragent', ua);
  view.setAttribute(
    'webpreferences',
    'contextIsolation=yes,nodeIntegration=no,sandbox=yes,spellcheck=no,backgroundThrottling=' + (appConfig.role === 'wall' ? 'no' : 'yes')
  );

  const applyProviderPresentation = () => {
    try {
      // Keep the proven V1.3 user agent/session behavior, but scale Fanatics
      // slightly smaller so its native auction UI fits like Whatnot on the
      // standard three-column wall.
      const platform = platformFor(stream);
      view.setZoomFactor(platform === 'Fanatics' ? 0.72 : platform === 'TikTok' ? 1.12 : 1);
    } catch (_) {}
  };

  view.addEventListener('dom-ready', () => {
    try {
      view.setUserAgent(ua);
      applyProviderPresentation();
      applyStreamAudioState(view, streamMuted(stream.id));
      applyWhatnotCleanPresentation(view, stream).catch(() => {});
      if (appConfig.role !== 'wall' && platformFor(stream) === 'Fanatics' && stream.roomId) {
        const tile = view.closest('.stream-tile');
        scheduleFanaticsResolution(view, stream, tile, 800);
      }
    } catch (_) {}
  });

  view.addEventListener('did-fail-load', (event) => {
    if (event.isMainFrame && event.errorCode !== -3) playbackState(view).failed = true;
  });
  view.addEventListener('render-process-gone', () => { playbackState(view).failed = true; });
  view.addEventListener('did-finish-load', () => {
    playbackState(view).failed = false;
    applyProviderPresentation();
    applyStreamAudioState(view, streamMuted(stream.id));
    applyWhatnotCleanPresentation(view, stream).catch(() => {});

    if (appConfig.role !== 'wall' && platformFor(stream) === 'Fanatics' && stream.roomId) {
      const tile = view.closest('.stream-tile');
      const resolvedUrl = String(view.dataset.swishFanaticsResolvedUrl || '');
      const current = currentViewUrl(view);

      if (resolvedUrl && current.split('?')[0] === resolvedUrl.split('?')[0]) {
        if (streamTelemetryState(stream) === 'live') {
          tile?.querySelector('.stream-off-air')?.remove();
          resumeView(view);
        }
      } else {
        scheduleFanaticsResolution(view, stream, tile, 800);
      }
    }
  });

  view.addEventListener('did-navigate', (event) => {
    applyWhatnotCleanPresentation(view, stream).catch(() => {});
    if (appConfig.role === 'wall') return;
    if (platformFor(stream) !== 'Fanatics' || !stream.roomId) return;
    const resolvedUrl = String(view.dataset.swishFanaticsResolvedUrl || '');
    const nextUrl = String(event.url || '');

    // Fanatics redirects ended shows to unrelated live sellers. If that
    // happens, immediately return to our shop resolver instead of displaying it.
    if (
      resolvedUrl &&
      nextUrl.includes('/shows/') &&
      nextUrl.split('?')[0] !== resolvedUrl.split('?')[0]
    ) {
      view.dataset.swishFanaticsResolvedUrl = '';
      loadFanaticsShop(view);
    }
  });

  view.addEventListener('did-navigate-in-page', () => {
    applyWhatnotCleanPresentation(view, stream).catch(() => {});
  });

  return view;
}

// Use the proven V1.3 webview constructor for both the wall and the selected
// room preview.
createStreamWebview = createLegacyStreamWebview;

// The three platform marks are bundled with the app, so their presence
// does not depend on extra network calls or the third-party player DOM.
const WALL_PLATFORM_MARKS = {
  Whatnot: { file:'whatnot.svg', short:'WN', name:'Whatnot' },
  Fanatics: { file:'fanatics.svg', short:'FN', name:'Fanatics Live' },
  TikTok: { file:'tiktok.svg', short:'TT', name:'TikTok' }
};

function platformLogoHtml(stream) {
  const mark = WALL_PLATFORM_MARKS[platformFor(stream)];
  if (!mark) return '';
  return `<span class="platform-brand" title="${mark.name}"><img class="platform-logo" src="assets/platforms/${mark.file}" alt="${mark.short}" /></span>`;
}

function buildLegacyWallTile(stream) {
  const status = statusForRoom(stream.roomId);
  const tile = document.createElement('section');
  tile.className = `stream-tile health-${status.health}${shouldPulse(status) ? ' new-critical' : ''}`;
  tile.dataset.streamId = stream.id;
  tile.dataset.roomId = stream.roomId || '';
  tile.dataset.platform = platformFor(stream);

  const header = document.createElement('div');
  header.className = 'stream-head';

  const identity = document.createElement('div');
  identity.className = 'stream-identity';
  identity.innerHTML = `
    <span class="status-dot ${escapeHtml(status.health)}"></span>
    ${platformLogoHtml(stream)}
    <span class="stream-name">${escapeHtml(stream.name)}</span>
  `;

  identity.addEventListener('click', (event) => {
    const currentStream = streams.find((candidate) => candidate.id === tile.dataset.streamId);
    if (!currentStream?.roomId || !authToken || typeof userCan !== 'function' || !userCan('rooms:view')) return;
    event.stopPropagation();
    selectedRoomId = currentStream.roomId;
    switchPage('rooms');
  });

  const controls = document.createElement('div');
  controls.className = 'stream-controls';

  const audio = document.createElement('button');
  audio.className = 'micro-btn audio-toggle';
  updateAudioButton({ querySelector: () => audio }, streamMuted(stream.id));
  audio.addEventListener('click', (event) => {
    event.stopPropagation();
    setStreamMuted(stream.id, !streamMuted(stream.id));
  });

  const refresh = document.createElement('button');
  refresh.className = 'micro-btn';
  refresh.textContent = '↻';
  refresh.title = 'Refresh this stream';
  refresh.addEventListener('click', (event) => {
    event.stopPropagation();
    refreshWallStream(tile.querySelector('webview'), stream);
  });

  // Standard wall only for now: keep the controls minimal and avoid
  // switching into a separate focus layout.
  controls.append(audio, refresh);
  header.append(identity, controls);
  tile.append(header);

  const url = safeUrl(stream.url);
  if (url) {
    const stage = document.createElement('div');
    stage.className = 'phone-stage';

    const frame = document.createElement('div');
    frame.className = 'phone-frame';

    const view = createLegacyStreamWebview(stream);
    if (view) frame.append(view);

    stage.append(frame);
    tile.append(stage);
  } else {
    const empty = document.createElement('div');
    empty.className = 'empty-stream';
    empty.textContent = 'NO STREAM URL';
    tile.append(empty);
  }

  if (['warning', 'critical', 'offline'].includes(status.health) && status.issue) {
    const issue = document.createElement('div');
    issue.className = `wall-issue ${status.health}`;
    issue.textContent = status.issue;
    tile.append(issue);
  }

  updateStreamLivePresentation(tile, stream);
  return tile;
}

function tileMatchesActiveFilter(tile) {
  if (activeFilter === 'All') return true;

  const stream = streams.find((candidate) => candidate.id === tile.dataset.streamId);
  if (!stream) return false;

  if (activeFilter === 'Critical') {
    const status = statusForRoom(stream.roomId);
    return status.health === 'critical' || status.health === 'offline';
  }

  return platformFor(stream) === activeFilter;
}

function applyWallFilterWithoutReload() {
  let visibleCount = 0;
  const displayIds = new Map(streamsForDisplayLayout(streams).map((stream, index) => [stream.id, index]));

  els.wallGrid.querySelectorAll('.stream-tile').forEach((tile) => {
    const visible = displayIds.has(tile.dataset.streamId) &&
      (appConfig.role === 'wall' || tileMatchesActiveFilter(tile));
    tile.classList.toggle('filter-hidden', !visible);
    if (tile.style) tile.style.order = visible ? String(displayIds.get(tile.dataset.streamId)) : '';
    if (visible) visibleCount += 1;
  });

  let empty = els.wallGrid.querySelector('.wall-filter-empty');
  if (!visibleCount) {
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'empty-state wall-filter-empty';
      empty.textContent = 'No streams match this filter.';
      els.wallGrid.append(empty);
    }
  } else {
    empty?.remove();
  }
}

function syncWallRoomBindings() {
  els.wallGrid.querySelectorAll('.stream-tile').forEach((tile) => {
    const stream = streams.find((candidate) => candidate.id === tile.dataset.streamId);
    if (!stream) return;

    tile.dataset.roomId = stream.roomId || '';

    const identity = tile.querySelector('.stream-identity');
    const canOpenRoom = Boolean(
      stream.roomId &&
      authToken &&
      typeof userCan === 'function' &&
      userCan('rooms:view')
    );

    identity?.classList.toggle('stream-room-link', canOpenRoom);
    if (identity) identity.title = canOpenRoom ? 'Open room dashboard' : '';
  });
}

// Render/recreate webviews only when stream configuration itself changes.
// Navigating tabs, receiving health updates, room assignment and changing
// filters do not rebuild the provider webviews.
renderWall = function renderWallCompat() {
  const signature = wallConfigSignature();
  const displayStreams = streamsForDisplayLayout(streams);
  // Display Only does not mount unused streams, saving a whole guest player.
  // Control Center retains its other webviews for Room View.
  const mountedStreams = appConfig.role === 'wall' ? displayStreams : streams;
  if (['wall', 'control'].includes(appConfig.role)) {
    const visibleCount = appConfig.role === 'wall'
      ? displayStreams.length
      : displayStreams.filter((stream) => tileMatchesActiveFilter({ dataset: { streamId: stream.id } })).length;
    applyDisplayOnlyGrid(visibleCount || displayStreams.length);
  }

  if (signature !== liveWallCompatState.configSignature) {
    restorePortaledWallStream();
    exitCompatFullscreen(false);
    els.wallGrid.innerHTML = '';
    liveWallCompatState.configSignature = signature;
  }

  // Layout changes alone must not tear down the other nine sessions.
  const mountedIds = new Set(mountedStreams.map((stream) => stream.id));
  const existing = new Map();
  els.wallGrid.querySelectorAll('.stream-tile').forEach((tile) => {
    if (!mountedIds.has(tile.dataset.streamId)) tile.remove();
    else existing.set(tile.dataset.streamId, tile);
  });
  mountedStreams.forEach((stream, index) => {
    if (existing.has(stream.id)) return;
    const next = mountedStreams.slice(index + 1).find((candidate) => existing.has(candidate.id));
    const tile = buildLegacyWallTile(stream);
    els.wallGrid.insertBefore(tile, next ? existing.get(next.id) : null);
    existing.set(stream.id, tile);
  });

  syncWallRoomBindings();
  applyWallFilterWithoutReload();
  syncDaytimeSlotButton();
  syncOfficeSlates();
  updateWallStatusDecorations();
};

updateWallStatusDecorations = function updateWallStatusCompat() {
  els.wallGrid.querySelectorAll('.stream-tile').forEach((tile) => {
    const stream = streams.find((candidate) => candidate.id === tile.dataset.streamId);
    if (!stream) return;

    const status = statusForRoom(stream.roomId);
    ['healthy', 'warning', 'critical', 'offline', 'unmonitored'].forEach((health) => {
      tile.classList.remove(`health-${health}`);
    });
    tile.classList.add(`health-${status.health}`);
    tile.classList.toggle('new-critical', shouldPulse(status));

    const dot = tile.querySelector('.status-dot');
    if (dot) dot.className = `status-dot ${status.health}`;

    updateStreamLivePresentation(tile, stream);

    tile.querySelector('.wall-issue')?.remove();
    if (['warning', 'critical', 'offline'].includes(status.health) && status.issue) {
      const issue = document.createElement('div');
      issue.className = `wall-issue ${status.health}`;
      issue.textContent = status.issue;
      tile.append(issue);
    }
  });

  // Health can change membership of the Critical filter. Hide/show only.
  if (activeFilter === 'Critical') applyWallFilterWithoutReload();
};

// No backend configured means simply no status data yet. Never touch webviews.
refreshWallStatuses = async function refreshWallStatusesCompat() {
  if (!appConfig.serverUrl) {
    if (wallStatuses.size) {
      wallStatuses = new Map();
      updateWallStatusDecorations();
    }
    return;
  }

  try {
    const data = await fetchJson('/api/wall-status', { auth: false }, 4000);
    wallStatuses = new Map((data.rooms || []).map((room) => [room.roomId, room]));
    renderRoomOptions();
    updateWallStatusDecorations();
    if (currentPage === 'overview' && authToken) renderOverview();
  } catch (_) {
    // Status server failure must never interrupt public streams.
  }
};

function ensureCompatExitButton() {
  if (liveWallCompatState.exitButton?.isConnected) return liveWallCompatState.exitButton;

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '← EXIT FULLSCREEN';
  button.title = 'Return to Live Wall';
  button.style.cssText = [
    'position:fixed',
    'top:68px',
    'left:14px',
    'z-index:1000',
    'height:34px',
    'padding:0 12px',
    'border:1px solid rgba(255,255,255,.2)',
    'border-radius:8px',
    'background:rgba(7,9,13,.94)',
    'color:white',
    'font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
    'font-size:10px',
    'font-weight:800',
    'letter-spacing:.04em',
    'cursor:pointer',
    'box-shadow:0 8px 30px rgba(0,0,0,.4)'
  ].join(';');
  button.addEventListener('click', () => exitCompatFullscreen(true));
  document.body.append(button);
  liveWallCompatState.exitButton = button;
  return button;
}

function exitCompatFullscreen(resume = true) {
  fullscreenStreamId = null;
  document.body.classList.remove('focus-mode');
  els.wallGrid?.querySelectorAll('.stream-tile').forEach((tile) => tile.classList.remove('fullscreen'));
  liveWallCompatState.exitButton?.remove();
  liveWallCompatState.exitButton = null;
  if (resume) wallViews().forEach(resumeView);
}

toggleFullscreen = function toggleFullscreenCompat(streamId) {
  const tiles = [...els.wallGrid.querySelectorAll('.stream-tile')];

  if (fullscreenStreamId === streamId) {
    exitCompatFullscreen(true);
    return;
  }

  exitCompatFullscreen(false);
  fullscreenStreamId = streamId;
  document.body.classList.add('focus-mode');

  tiles.forEach((tile) => {
    const selected = tile.dataset.streamId === streamId;
    tile.classList.toggle('fullscreen', selected);
    const view = tile.querySelector('webview');
    if (!view) return;
    if (selected) resumeView(view);
    else pauseView(view);
  });

  ensureCompatExitButton();
};

// Replace V2 page rendering so the wall DOM is never cleared while the app is
// open. We only hide its page and pause its media while another control page is
// visible. Returning to Live Wall resumes the same webviews and page sessions.
renderCurrentPage = function renderCurrentPageCompat() {
  if (currentPage === 'wall') {
    restorePortaledWallStream();
    renderFilters();
    renderWall();
    wallViews().forEach(resumeView);
    return;
  }

  if (currentPage === 'rooms') {
    // Mount the selected Live Wall webview into the Room View first, while it
    // is still actively playing. Only pause the remaining wall feeds after the
    // selected feed has been portaled. This avoids the visible pause/rebuffer
    // that made room switching feel slow.
    renderRooms();
    wallViews().forEach(pauseView);
    const activeRoomView = liveWallCompatState.roomPortal?.frame?.querySelector('webview');
    if (activeRoomView) resumeView(activeRoomView);
    return;
  }

  restorePortaledWallStream();
  wallViews().forEach(pauseView);

  if (currentPage === 'overview') renderOverview();
  if (currentPage === 'reports' && typeof renderReports === 'function') renderReports();
  if (currentPage === 'incidents') renderIncidents();
};
