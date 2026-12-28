import fs from 'node:fs';
import path from 'node:path';
import { treeDiff } from './compare.js';
import { readObjects } from './git.js';
import { WIN, fsPath, toText } from './util.js';

/**
 * @typedef {{path:string, action:'write'|'create'|'delete', mode:string, oid:string}} Step
 * @typedef {{path:string, why:string}} Kept
 */

/**
 * What it takes to turn `now` into `target`. Changes nothing.
 * @param {import('./git.js').Repo} repo
 * @param {import('./store.js').Run} target
 * @param {import('./snapshot.js').Snapshot} now
 * @param {{only?:(raw:string)=>boolean, leave?:Set<string>}} [opts]
 * @returns {Promise<{steps:Step[], kept:Kept[]}>}
 */
export async function planRestore(repo, target, now, { only = () => true, leave = new Set() } = {}) {
  /** @type {Step[]} */
  const steps = [];
  /** @type {Kept[]} */
  const kept = [];
  // Where "A.js" and "a.js" are one file, a new name comes as a deletion and a creation.
  const caseless = repo.config['core.ignorecase'] === 'true';
  const going = new Set();
  const changes = await treeDiff(repo, now.tree, target.tree, { renames: false });
  for (const c of [...changes.filter((x) => x.status === 'D'), ...changes.filter((x) => x.status !== 'D')]) {
    if (!only(c.path) || leave.has(c.path)) continue;
    // Do not look through a link: what is behind it is not part of this folder.
    const disk = safeParent(repo.root, c.path) ? look(repo.root, c.path) : undefined;
    if (c.status === 'D') {
      if (target.skipped[c.path]) {
        kept.push({ path: c.path, why: 'it was there, but too big to save' });
        continue;
      }
      // Older than the green state, but not in it: it was ignored back then.
      if (target.kind === 'run' && disk && Math.max(disk.mtimeMs, disk.ctimeMs) < target.start - 2000) {
        kept.push({ path: c.path, why: 'it is older than the green state, so it was there but ignored' });
        continue;
      }
      steps.push({ path: c.path, action: 'delete', mode: '', oid: '' });
      if (caseless) going.add(toText(c.path).toLowerCase());
      continue;
    }
    // The exec bit lives only in your index there, and that is not ours to change.
    if (c.oldOid === c.newOid && repo.config['core.filemode'] === 'false') continue;
    if (now.skipped[c.path]) {
      kept.push({ path: c.path, why: 'the present file could not be saved first' });
      continue;
    }
    // Something is there that the safety copy does not have. A folder may be
    // fine: its files are about to be deleted too. If not, writeFile refuses.
    if (c.status === 'A' && disk && !disk.isDirectory() && !going.has(toText(c.path).toLowerCase())) {
      kept.push({ path: c.path, why: 'an ignored file is in its place' });
      continue;
    }
    steps.push({ path: c.path, action: c.status === 'A' ? 'create' : 'write', mode: c.newMode, oid: c.newOid });
  }
  return { steps, kept };
}

/** git does not know empty folders. They may go, but never a file. @param {string} root @param {string} raw */
function removeEmptyFolders(root, raw) {
  const dir = String(fsPath(root, raw));
  const inside = fs.readdirSync(dir, { withFileTypes: true, recursive: true });
  if (inside.some((e) => !e.isDirectory())) throw new Error('a folder with other files is in its place');
  const folders = inside.map((e) => path.join(e.parentPath ?? e.path, e.name)).sort((x, y) => y.length - x.length);
  for (const d of [...folders, dir]) fs.rmdirSync(d);
}

/** @param {string} root @param {string} raw */
function look(root, raw) {
  try {
    return fs.lstatSync(fsPath(root, raw), { throwIfNoEntry: false });
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOTDIR') return undefined;
    throw e;
  }
}

/** Is every folder above this path a real folder (not a symlink that leads elsewhere)? @param {string} root @param {string} raw */
function safeParent(root, raw) {
  const parts = raw.split('/').slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const st = look(root, parts.slice(0, i).join('/'));
    if (!st) return true;
    if (!st.isDirectory()) return false;
  }
  return true;
}

/**
 * @param {import('./git.js').Repo} repo @param {Step[]} steps
 * @returns {Promise<{done:Step[], failed:{path:string, error:string}[]}>}
 */
export async function applyRestore(repo, steps) {
  /** @type {Step[]} */
  const done = [];
  /** @type {{path:string, error:string}[]} */
  const failed = [];
  const attempt = (/** @type {Step} */ s, /** @type {()=>void} */ fn) => {
    try {
      if (!safeParent(repo.root, s.path)) throw new Error('a folder above it is now a link or a file');
      fn();
      done.push(s);
    } catch (e) {
      failed.push({ path: s.path, error: /** @type {Error} */ (e).message.split('\n')[0] });
    }
  };
  // Deletions first: a folder may have to make room for a file, or the other way round.
  for (const s of steps.filter((x) => x.action === 'delete')) {
    attempt(s, () => {
      fs.rmSync(fsPath(repo.root, s.path), { force: true });
      for (let d = path.posix.dirname(s.path); d !== '.'; d = path.posix.dirname(d)) {
        try {
          fs.rmdirSync(fsPath(repo.root, d)); // only works on an empty folder
        } catch {
          break;
        }
      }
    });
  }
  const writes = steps.filter((x) => x.action !== 'delete');
  for (let i = 0; i < writes.length; i += 200) {
    const chunk = writes.slice(i, i + 200);
    const blobs = await readObjects(repo, chunk.map((s) => s.oid));
    chunk.forEach((s, j) => attempt(s, () => writeFile(repo, s, blobs[j])));
  }
  return { done, failed };
}

/** @param {import('./git.js').Repo} repo @param {Step} s @param {Buffer|null} data */
function writeFile(repo, s, data) {
  if (!data) throw new Error('its saved copy is gone');
  const file = fsPath(repo.root, s.path);
  fs.mkdirSync(path.dirname(String(file)), { recursive: true });
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st?.isDirectory()) removeEmptyFolders(repo.root, s.path);
  if (s.mode === '120000' && repo.config['core.symlinks'] !== 'false') {
    fs.rmSync(file, { force: true });
    fs.symlinkSync(WIN ? data.toString('utf8') : data, file);
    return;
  }
  if (st?.isSymbolicLink()) fs.rmSync(file);
  else if (st?.isFile() && !(st.mode & 0o200)) fs.chmodSync(file, st.mode | 0o200);
  fs.writeFileSync(file, data);
  if (WIN) return;
  const mode = fs.statSync(file).mode & 0o777;
  const want = s.mode === '100755' ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
  if (mode !== want || (st?.isFile() && (st.mode & 0o777) !== want)) fs.chmodSync(file, want);
}
