const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Execute the actual UI logic with a minimal DOM and mocked Electron webviews.
const nodes = new Map();
const tiles = [];
const styles = new Map();
const visibleTiles = () => tiles.filter(tile => !tile.classList.contains('filter-hidden')).sort((a,b) => Number(a.style.order) - Number(b.style.order));
const visibleIds = () => visibleTiles().map(tile => tile.dataset.streamId);
const sharedSlot = () => visibleTiles()[6];
const commonTiles = () => visibleTiles().filter(tile => !['5','10'].includes(tile.dataset.streamId));
const timerQueue = [];
function classes() {
  const values = new Set();
  return { toggle(name, on) { if (on) values.add(name); else values.delete(name); }, contains: name => values.has(name), add: name => values.add(name), remove: name => values.delete(name) };
}
function makeElement() {
  return { classList: classes(), children: [], style: {}, setAttribute() {}, addEventListener() {},
    append(child) { child.parentNode = this; this.children.push(child); },
    replaceChildren() { this.children = []; },
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); }
  };
}
const grid = {
  dataset: {},
  style: { setProperty: (key, value) => styles.set(key, value), removeProperty: key => styles.delete(key) },
  querySelectorAll(selector) {
    if (selector.includes(':not')) return tiles.filter(tile => !tile.classList.contains('filter-hidden'));
    return [...tiles];
  },
  querySelector: () => null,
  set innerHTML(value) { tiles.length = 0; },
  insertBefore(tile, next) { tiles.splice(next ? tiles.indexOf(next) : tiles.length, 0, tile); }
};
nodes.set('wallGrid', grid);
const context = vm.createContext({
  URL, console, setInterval: () => 0, clearInterval() {}, clearTimeout() {},
  setTimeout(fn, delay) { timerQueue.push({fn, delay}); },
  document: { createElement: makeElement, getElementById(id) { if (!nodes.has(id)) nodes.set(id, makeElement()); return nodes.get(id); }, body: { classList: classes() } },
  window: {},
});
const run = source => vm.runInContext(source, context);
run(fs.readFileSync('renderer.js', 'utf8'));
run(fs.readFileSync('live-wall-compat.js', 'utf8'));
const names = ['Breaks FN','Hits WN','Bats','Breaks WN','Smash WN','Grails','Breaks TT','Rips','Poke','Poke WN'];
context.streamFixtures = names.map((name, i) => ({
  id: String(i + 1), name: 'Swish ' + name,
  platform: i === 0 || i === 2 ? 'Fanatics' : i >= 5 && i <= 8 ? 'TikTok' : 'Whatnot',
  url: i === 0 || i === 2 ? 'https://www.fanatics.live/shows/' + i + '?other=1' : 'https://www.whatnot.com/live/' + i,
}));
const loads = [];
context.makeTile = stream => {
  const view = { isConnected: true, loadURL: async url => loads.push(url), setAudioMuted() {}, executeJavaScript: async () => null };
  const stage = makeElement();
  const tile = { dataset: { streamId: stream.id }, style: {}, classList: classes(), querySelector: selector => selector === 'webview' ? view : selector === '.phone-stage' ? stage : selector === '.office-off-air-slate' ? stage.children.find(c => c.className === 'office-off-air-slate') : null,
    remove() { view.isConnected = false; tiles.splice(tiles.indexOf(tile), 1); } };
  return tile;
};
run(`
  streams = streamFixtures;
  appConfig = { role: 'wall', displayLayout: 'portrait-3x3' };
  buildLegacyWallTile = makeTile;
  syncWallRoomBindings = () => {};
  updateWallStatusDecorations = () => {};
  renderWall();
`);
assert.equal(tiles.length, 9);
assert.deepEqual(visibleIds(), ['4','1','7','2','3','6','10','8','9']);
assert.equal(styles.get('--wall-columns'), '3');
assert.equal(styles.get('--wall-rows'), '3');
const first = visibleTiles()[0];
run("appConfig.displayLayout = 'landscape-5x2'; renderWall();");
assert.equal(tiles.length, 10);
assert.deepEqual(visibleIds(), ['1','2','3','4','5','6','7','8','9','10']);
assert.equal(visibleTiles()[3], first);
run("appConfig.displayLayout = 'portrait-3x3'; renderWall(); refreshDisplayedStreams();");
assert.equal(tiles.length, 9);
assert.equal(visibleTiles()[0], first);
for (const {fn} of timerQueue.sort((a,b)=>a.delay-b.delay)) fn();
assert.equal(loads.length, 9);
assert.equal(loads.filter(url => url.includes('fanatics.live')).length, 2);
assert.ok(loads.filter(url => url.includes('fanatics.live')).every(url => url.includes('bypassstillwatching=true')));
assert.equal(nodes.get('refreshAllBtn').disabled, false);
run("appConfig.role = 'control'; renderWall();");
assert.equal(tiles.length, 10);
assert.equal(tiles.filter(tile => !tile.classList.contains('filter-hidden')).length, 9);
run("appConfig.role = 'wall'; appConfig.daytimeSlot = 'poke'; renderWall();");
const eight = commonTiles();
run("appConfig.daytimeSlot = 'smash'; renderWall();");
assert.deepEqual(visibleIds(), ['4','1','7','2','3','6','5','8','9']);
assert.deepEqual(commonTiles(), eight);
assert.equal(nodes.get('daytimeSlotBtn').textContent, '⇄ Show Poke WN');
run("appConfig.daytimeSlot = 'poke'; renderWall();");
assert.equal(sharedSlot().dataset.streamId, '10');
assert.deepEqual(commonTiles(), eight);
context.testView = tiles[0].querySelector('webview');
run(`
  const state = playbackState(testView);
  const stream = streams[0];
  const end = {explicitEnd:true,url:stream.url,time:null,ended:false,paused:true};
  const buffering = {explicitEnd:false,url:stream.url,time:null,ended:false,paused:true};
  updateOfficePlaybackState(state, buffering, stream);
  updateOfficePlaybackState(state, buffering, stream);
  if (state.offAir) throw Error('buffering became offline');
  updateOfficePlaybackState(state, end, stream);
  if (state.offAir) throw Error('one end signal became offline');
  updateOfficePlaybackState(state, end, stream);
  if (!state.offAir) throw Error('two end signals did not become offline');
  syncOfficeSlates();
`);
assert.ok(tiles[0].classList.contains('office-off-air'));
assert.ok(tiles[0].querySelector('.office-off-air-slate'));
assert.ok(nodes.get('wallIdleSlate').classList.contains('hidden'));
run(`
  for (const tile of els.wallGrid.querySelectorAll('.stream-tile')) playbackState(tile.querySelector('webview')).offAir = true;
  syncOfficeSlates();
`);
assert.ok(!nodes.get('wallIdleSlate').classList.contains('hidden'));
run(`
  updateOfficePlaybackState(state, {...buffering, time:1, paused:false}, stream);
  updateOfficePlaybackState(state, {...buffering, time:2, paused:false}, stream);
  updateOfficePlaybackState(state, {...buffering, time:3, paused:false}, stream);
  syncOfficeSlates();
`);
assert.ok(!tiles[0].classList.contains('office-off-air'));
assert.ok(nodes.get('wallIdleSlate').classList.contains('hidden'));
run("appConfig.officeSlateEnabled = false; syncOfficeSlates();");
assert.ok(tiles.every(tile => !tile.classList.contains('office-off-air')));
assert.ok(nodes.get('wallIdleSlate').classList.contains('hidden'));
console.log('PASS: portrait layout/refresh, Poke–Smash swap in same slot with eight sessions preserved, repeated end confirmation, buffering does not count as offline, tile and full-wall slate, recovery, disable option.');

// Probe recognizable UI text without requesting or depending on a live site.
const viewUrl = context.streamFixtures[0].url;
function labelNode(text, { hidden = false, chat = false } = {}) {
  return { innerText: text, textContent: text,
    getBoundingClientRect: () => ({ width:100,height:20,right:100,bottom:20,left:0,top:0 }),
    closest(selector) { return (hidden && selector.includes('aria-hidden')) || (chat && selector.includes('chat')) ? {} : null; },
    style: { display:'block',visibility:'visible',opacity:'1' }
  };
}
context.location = new URL(viewUrl);
context.innerWidth = 300;
context.innerHeight = 600;
context.getComputedStyle = node => node.style;
context.NodeFilter = { SHOW_TEXT: 4 };
context.document.createTreeWalker = () => {
  const textNodes = [...(context.textNodes || [])];
  return { nextNode: () => textNodes.shift() || null };
};
context.document.querySelectorAll = selector => selector.startsWith('button') || selector === 'video' ? [] : context.labels;
context.labels = [labelNode('This show has ended')];
assert.equal(run('officePlayerProbe(false)').explicitEnd,true);
context.labels = [labelNode('The show has ended', {chat:true}), labelNode('This show has ended', {hidden:true}), labelNode('Reconnecting…'),labelNode('Are you still watching?')];
assert.equal(run('officePlayerProbe(false)').explicitEnd,false);
context.location = new URL('https://www.tiktok.com/@swishpoke/live');
context.labels = [labelNode('LIVE has ended')];
assert.equal(run('officePlayerProbe(false)').explicitEnd,true);
context.location = new URL('https://www.whatnot.com/live/1');
context.labels = [labelNode('This seller is not live')];
assert.equal(run('officePlayerProbe(false)').explicitEnd,true);
context.labels = [];
context.textNodes = [{nodeValue:'This show has ended',parentElement:labelNode('This show has ended')}];
assert.equal(run('officePlayerProbe(false)').explicitEnd,true);
console.log('PASS: explicit provider labels, chat and hidden labels excluded, reconnect and inactivity prompts not classified as ended.');

context.window.swish = { saveAppConfig: async patch => ({ role:'wall', displayLayout:'portrait-3x3', officeSlateEnabled:false, ...patch }) };
const beforeSwap = commonTiles();
run('swapDaytimeSlot()').then(() => {
  assert.equal(run('appConfig.daytimeSlot'), 'smash');
  assert.equal(sharedSlot().dataset.streamId, '5');
  assert.deepEqual(commonTiles(), beforeSwap);
  console.log('PASS: manual swap button persists selected slot.');
}).catch(error => { console.error(error); process.exitCode = 1; });

// Verify all official platform identification marks have offline package assets.
for (const [platform,file,short] of [['Whatnot','whatnot.svg','WN'],['Fanatics','fanatics.svg','FN'],['TikTok','tiktok.svg','TT']]) {
  context.logoFixture = {platform};
  const html = run('platformLogoHtml(logoFixture)');
  assert.ok(html.includes('assets/platforms/' + file) && html.includes('alt="' + short + '"'));
  const artwork = fs.readFileSync('assets/platforms/' + file, 'utf8');
  assert.ok(artwork.includes('<svg') && artwork.includes('<path') && !artwork.includes('<script'));
}
assert.ok(JSON.parse(fs.readFileSync('package.json','utf8')).build.files.includes('assets/platforms/**/*'));
console.log('PASS: locally bundled Whatnot, Fanatics and TikTok marks, included in distribution.');
