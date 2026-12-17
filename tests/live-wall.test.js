const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Execute the actual UI logic with a minimal DOM and mocked Electron webviews.
const nodes = new Map();
const tiles = [];
const styles = new Map();
const timerQueue = [];
function classes() {
  const values = new Set();
  return { toggle(name, on) { if (on) values.add(name); else values.delete(name); }, contains: name => values.has(name), add: name => values.add(name), remove: name => values.delete(name) };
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
  document: { getElementById(id) { if (!nodes.has(id)) nodes.set(id, { classList: classes() }); return nodes.get(id); }, body: { classList: classes() } },
  window: {},
});
const run = source => vm.runInContext(source, context);
run(fs.readFileSync('renderer.js', 'utf8'));
run(fs.readFileSync('live-wall-compat.js', 'utf8'));
const names = ['Breaks FN','Hits WN','Bats','Breaks WN','Smash WN','Grails','Breaks TT','Rips','Poke','Poke WN'];
context.streamFixtures = names.map((name, i) => ({
  id: String(i + 1), name: 'Swish ' + name,
  platform: i === 0 || i === 2 ? 'Fanatics' : 'Whatnot',
  url: i === 0 || i === 2 ? 'https://www.fanatics.live/shows/' + i + '?other=1' : 'https://www.whatnot.com/live/' + i,
}));
const loads = [];
context.makeTile = stream => {
  const view = { isConnected: true, loadURL: async url => loads.push(url) };
  const tile = { dataset: { streamId: stream.id }, classList: classes(), querySelector: selector => selector === 'webview' ? view : null,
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
assert.deepEqual(tiles.map(tile => tile.dataset.streamId), ['1','2','3','4','6','7','8','9','10']);
assert.equal(styles.get('--wall-columns'), '3');
assert.equal(styles.get('--wall-rows'), '3');
const first = tiles[0];
run("appConfig.displayLayout = 'landscape-5x2'; renderWall();");
assert.equal(tiles.length, 10);
assert.equal(tiles[4].dataset.streamId, '5');
assert.equal(tiles[0], first);
run("appConfig.displayLayout = 'portrait-3x3'; renderWall(); refreshDisplayedStreams();");
assert.equal(tiles.length, 9);
assert.equal(tiles[0], first);
for (const {fn} of timerQueue.sort((a,b)=>a.delay-b.delay)) fn();
assert.equal(loads.length, 9);
assert.equal(loads.filter(url => url.includes('fanatics.live')).length, 2);
assert.ok(loads.filter(url => url.includes('fanatics.live')).every(url => url.includes('bypassstillwatching=true')));
assert.equal(nodes.get('refreshAllBtn').disabled, false);
run("appConfig.role = 'control'; renderWall();");
assert.equal(tiles.length, 10);
assert.equal(tiles.filter(tile => !tile.classList.contains('filter-hidden')).length, 9);
console.log('PASS: portrait profile, correct daytime order, refresh targets, Fanatics parameter, existing sessions retained, control room streams retained.');
