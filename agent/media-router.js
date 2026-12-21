'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const VIDEO = /\.(?:mp4|mov|mkv|flv|ts|m4v|webm)$/i;

function resolveTarget(source, kind) {
  if (!path.isAbsolute(source) || !VIDEO.test(source)) return null;
  const parent = path.dirname(source);
  const base = path.basename(parent);
  const root = /^content$/i.test(base) ? parent :
    /^(?:vods?|clips)$/i.test(base) && /^content$/i.test(path.basename(path.dirname(parent))) ? path.dirname(parent) : null;
  if (!root || path.dirname(root) === path.parse(root).root) return null;
  return { root, folder: kind === 'clip' || /replay/i.test(path.basename(source)) ? 'CLIPS' : 'VODS' };
}

async function exclusiveRename(source, target, helper) {
  if (process.platform !== 'darwin' || !helper) throw new Error('Atomic no-overwrite rename helper unavailable; source retained.');
  await run(helper, [source, target], { timeout: 10000, maxBuffer: 4096 });
}

async function routeFinalizedMedia({ source, kind, sourceStat, enabled, stillEnabled = () => enabled, helper, rename = exclusiveRename }) {
  const result = (status, extra = {}) => ({ status, attempted: false, verified: false, destinationPath: '', sourceStat, ...extra });
  const location = resolveTarget(source, kind);
  if (!location) return result('blocked', { error: 'Expected ROOM/CONTENT, ROOM/CONTENT/VODS or ROOM/CONTENT/CLIPS. Source retained.' });
  const predicted = path.join(location.root, location.folder, path.basename(source));
  if (!enabled || !stillEnabled()) return result('disabled', { plannedPath: predicted });
  try {
    const rootReal = await fs.realpath(location.root);
    if (rootReal !== path.resolve(location.root)) throw new Error('CONTENT is redirected by a symbolic link; source retained.');
    const actualSource = await fs.realpath(source);
    if (actualSource !== path.resolve(source)) throw new Error('Source is redirected by a symbolic link.');
    const stat = await fs.lstat(source);
    if (!stat.isFile() || !sourceStat || stat.size !== sourceStat.size || stat.mtimeMs !== sourceStat.mtimeMs) throw new Error('Source changed after finalization check.');
    const folders = (await fs.readdir(location.root, { withFileTypes: true })).filter(item => item.name.toUpperCase() === location.folder);
    if (folders.length > 1 || folders.some(item => !item.isDirectory() || item.isSymbolicLink())) throw new Error('Ambiguous or redirected destination folder.');
    const directory = path.join(location.root, folders[0]?.name || location.folder);
    const destinationPath = path.join(directory, path.basename(source));
    if (actualSource === destinationPath) return result('already-organized', { verified: true, destinationPath });
    if (!stillEnabled()) return result('disabled', { plannedPath: destinationPath });
    await fs.mkdir(directory, { recursive: false }).catch(err => { if (err.code !== 'EEXIST') throw err; });
    const destinationDirStat = await fs.lstat(directory);
    if (!destinationDirStat.isDirectory() || destinationDirStat.isSymbolicLink() || await fs.realpath(directory) !== directory) throw new Error('Destination directory is not a direct directory.');
    if (stat.dev !== destinationDirStat.dev) throw new Error('Cross-volume move refused; source retained.');
    try {
      await fs.lstat(destinationPath);
      return result('blocked', { plannedPath: destinationPath, error: 'Destination already exists. No overwrite or copy performed.' });
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (!stillEnabled()) return result('disabled', { plannedPath: destinationPath });
    await rename(source, destinationPath, helper);
    // The exclusive rename itself must succeed before doing any bookkeeping.
    return result('moved', { attempted: true, verified: true, destinationPath });
  } catch (err) {
    return result('error', { attempted: true, plannedPath: predicted, error: String(err.message || err).slice(0, 300) });
  }
}
module.exports = { resolveTarget, routeFinalizedMedia };
