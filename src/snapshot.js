// Saves the working tree, byte for byte, as a git tree object.
//
// "git add" would not do: it converts line endings and runs filters (LFS), so
// the bytes that come back could differ. Instead we use a git dir of our own
// inside .git, whose info/attributes switches every conversion off. It keeps
// its own index, so unchanged files are not read again. Your index, HEAD and
// files are never written.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GitError, git } from './git.js';
import { UserError, fsPath } from './util.js';

const ATTRIBUTES = '* -text -crlf -eol -ident -filter -working-tree-encoding\n';
const DEFAULT_MAX_FILE = 20 * 1024 * 1024;
const MAX_NEW_TOTAL = 200 * 1024 * 1024;

/**
 * @typedef {{size:number, mtime:number, why:'big'|'unreadable'|'repo'}} Skipped
 * @typedef {{tree:string, files:number, skipped:Record<string,Skipped>, subs:Record<string,string>}} Snapshot
 */

/** From "git config wasgreen.maxFile 50" (in MB). @param {import('./git.js').Repo} repo */
function fileLimit(repo) {
  const mb = Number(repo.config['wasgreen.maxfile']);
  return mb > 0 ? mb * 1024 * 1024 : DEFAULT_MAX_FILE;
}

/** @param {import('./git.js').Repo} repo @returns {string} */
function shadowDir(repo) {
  const dir = path.join(repo.gitDir, 'wasgreen');
  fs.mkdirSync(path.join(dir, 'info'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'refs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
  const core = Object.entries(repo.config).filter(([k]) => k.startsWith('core.')).map(([k, v]) => `\t${k.slice(5)} = ${v}\n`).join('');
  const config = `[core]\n\trepositoryformatversion = ${repo.sha256 ? 1 : 0}\n\tbare = false\n\tautocrlf = false\n${core}${repo.sha256 ? '[extensions]\n\tobjectformat = sha256\n' : ''}`;
  for (const [name, text] of [['HEAD', 'ref: refs/heads/none\n'], ['config', config], ['info/attributes', ATTRIBUTES]]) {
    const file = path.join(dir, name);
    let old = null;
    try {
      old = fs.readFileSync(file, 'utf8');
    } catch {}
    if (old === text) continue;
    // Another run may do the same right now, so never leave half a file.
    const tmp = `${file}.${process.pid}`;
    fs.writeFileSync(tmp, text);
    patiently(() => fs.renameSync(tmp, file));
  }
  return dir;
}

/** Windows refuses to replace or remove a file while another run reads it. That takes a moment only. @param {() => void} act */
function patiently(act) {
  for (let left = 50; ; left--) {
    try {
      return act();
    } catch (e) {
      const code = /** @type {NodeJS.ErrnoException} */ (e).code ?? '';
      if (process.platform !== 'win32' || !left || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** @param {string} file */
const remove = (file) => patiently(() => fs.rmSync(file, { force: true }));

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'EPERM';
  }
}

/**
 * Takes the shared index if it is free. If another run uses it, works on a
 * private copy instead of waiting.
 * @param {string} dir @returns {{index:string, release:()=>void}}
 */
function takeIndex(dir) {
  const main = path.join(dir, 'index');
  const lock = path.join(dir, 'busy');
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      fs.rmSync(`${main}.lock`, { force: true }); // left by a killed run
      return { index: main, release: () => remove(lock) };
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST') break;
      let owner = 0;
      let age = 0;
      try {
        owner = Number(fs.readFileSync(lock, 'utf8'));
        age = Date.now() - fs.statSync(lock).mtimeMs;
      } catch {}
      if (owner ? alive(owner) && age < 600_000 : age < 5000) break;
      remove(lock);
    }
  }
  const index = path.join(dir, `index.${process.pid}.${crypto.randomBytes(3).toString('hex')}`);
  try {
    const at = Math.floor(fs.statSync(main).mtimeMs / 1000) - 1;
    fs.copyFileSync(main, index);
    // git trusts size and time of a file only if the index is clearly newer.
    // A copy looks newer than it is, so date it back.
    fs.utimesSync(index, at, at);
  } catch {
    fs.rmSync(index, { force: true });
  }
  return { index, release: () => [index, `${index}.lock`].forEach(remove) };
}

/** @param {string} out ls-files -s -z @returns {Map<string,{mode:string, oid:string}>} */
function parseStage(out) {
  const map = new Map();
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, oid] = rec.slice(0, tab).split(' ');
    map.set(rec.slice(tab + 1), { mode, oid });
  }
  return map;
}

/**
 * A submodule is saved as its commit only. This tells whether something in it changed.
 * @param {string|Buffer} dir @returns {Promise<string>}
 */
async function submoduleState(dir) {
  const cwd = String(dir);
  if (!fs.existsSync(path.join(cwd, '.git'))) return 'empty';
  const [head, status] = await Promise.all([
    git(['rev-parse', '-q', '--verify', 'HEAD'], { cwd, ok: [0, 1, 128] }),
    git(['status', '--porcelain=v1', '-z', '-uall', '--no-renames'], { cwd, ok: [0, 128] }),
  ]);
  const hash = crypto.createHash('sha1').update(head.out);
  for (const line of status.out.split('\0')) {
    if (!line) continue;
    hash.update(line);
    try {
      const st = fs.statSync(fsPath(cwd, line.slice(3)));
      hash.update(`${st.size}:${st.mtimeMs}`);
    } catch {}
  }
  return hash.digest('hex').slice(0, 12);
}

/**
 * @param {import('./git.js').Repo} repo @param {{maxFile?:number}} [opts] @returns {Promise<Snapshot>}
 */
export async function snapshot(repo, { maxFile = fileLimit(repo) } = {}) {
  const dir = shadowDir(repo);
  const { index, release } = takeIndex(dir);
  try {
    const own = { cwd: repo.root, env: { GIT_DIR: dir, GIT_WORK_TREE: repo.root, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: path.join(repo.commonDir, 'objects') } };
    const [tracked, fresh, saved] = await Promise.all([
      git(['ls-files', '-s', '-z'], { cwd: repo.root }),
      git(['ls-files', '-o', '-z', '--exclude-standard'], { cwd: repo.root }),
      git(['ls-files', '-s', '-z'], own),
    ]);
    const real = parseStage(tracked.out);
    const old = parseStage(saved.out);
    /** @type {Record<string,Skipped>} */
    const skipped = {};
    /** @type {string[]} */
    const paths = [];
    /** @type {string[]} */
    const submodules = [];
    /** @type {Map<string,boolean>} a folder that is really one, not a symlink */
    const folders = new Map([['.', true]]);
    const isFolder = (/** @type {string} */ d) => {
      let ok = folders.get(d);
      if (ok === undefined) {
        ok = isFolder(path.posix.dirname(d)) && Boolean(fs.lstatSync(fsPath(repo.root, d), { throwIfNoEntry: false })?.isDirectory());
        folders.set(d, ok);
      }
      return ok;
    };
    let newBytes = 0;
    const look = (/** @type {string} */ p, /** @type {boolean} */ isNew) => {
      if (isNew && p.endsWith('/')) {
        skipped[p.slice(0, -1)] = { size: 0, mtime: 0, why: 'repo' };
        return;
      }
      let st;
      try {
        if (!isFolder(path.posix.dirname(p))) return;
        st = fs.lstatSync(fsPath(repo.root, p), { throwIfNoEntry: false });
      } catch {}
      if (!st) return;
      if (st.isDirectory()) {
        if (real.get(p)?.mode === '160000') submodules.push(p);
        return;
      }
      if (st.isFile()) {
        if (isNew) newBytes += st.size;
        if (st.size > maxFile || (isNew && newBytes > MAX_NEW_TOTAL)) {
          if (isNew) newBytes -= st.size;
          skipped[p] = { size: st.size, mtime: Math.round(st.mtimeMs), why: 'big' };
          return;
        }
      } else if (!st.isSymbolicLink()) return;
      paths.push(p);
    };
    for (const p of real.keys()) look(p, false);
    for (const p of fresh.out.split('\0')) {
      // Nobody edits node_modules on purpose. It stays out even without a .gitignore.
      if (p && !real.has(p) && !/(^|\/)node_modules\//.test(p)) look(p, true);
    }

    const once = async (/** @type {string[]} */ list) => {
      const keep = new Set(list);
      let info = '';
      const zero = '0'.repeat(repo.sha256 ? 64 : 40);
      for (const p of old.keys()) if (!keep.has(p)) info += `0 ${zero}\t${p}\0`;
      // On Windows the exec bit and symlinks exist only in the index. Take them from yours.
      if (repo.config['core.filemode'] === 'false' || repo.config['core.symlinks'] === 'false') {
        for (const p of list) {
          const r = real.get(p);
          const o = old.get(p);
          if (r && r.mode !== '160000' && r.mode !== (o?.mode ?? '100644')) info += `${r.mode} ${o?.oid ?? r.oid}\t${p}\0`;
        }
      }
      if (info) await git(['update-index', '-z', '--index-info'], { ...own, input: info });
      await git(['-c', 'core.looseCompression=1', 'update-index', '-z', '--add', '--remove', '--replace', '--stdin'], { ...own, input: list.length ? `${list.join('\0')}\0` : '' });
      return (await git(['write-tree'], own)).out.trim();
    };
    const fill = async (/** @type {string[]} */ list) => {
      for (let left = 20; ; left--) {
        try {
          return await once(list);
        } catch (e) {
          // Two runs that save the same file at the same moment: on Windows git gives up for one of them.
          const clash = process.platform === 'win32' && e instanceof GitError && /unable to (write|create|rename)[^\n]*(Permission denied|File exists)/i.test(e.stderr);
          if (!clash || !left) throw e;
          await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 80));
        }
      }
    };
    let list = paths;
    let tree;
    try {
      tree = await fill(list);
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
      // One file that nobody may read should not spoil the rest.
      list = paths.filter((p) => {
        const file = fsPath(repo.root, p);
        try {
          if (fs.lstatSync(file).isSymbolicLink()) return true;
          fs.closeSync(fs.openSync(file, 'r'));
          return true;
        } catch (e) {
          if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') skipped[p] = { size: 0, mtime: 0, why: 'unreadable' };
          return false;
        }
      });
      old.clear();
      // Every file can be read, so the index is the problem: it may name objects
      // that "git gc" has removed since. Start a new one, which reads all files again.
      if (list.length === paths.length) fs.rmSync(index, { force: true });
      else for (const [k, v] of parseStage((await git(['ls-files', '-s', '-z'], own)).out)) old.set(k, v);
      tree = await fill(list).catch((e) => {
        if (!(e instanceof GitError)) throw e;
        throw new UserError(`git could not save your files: ${e.stderr.split('\n')[0].replace(/^(error|fatal): /, '')}`);
      });
    }
    /** @type {Record<string,string>} */
    const subs = {};
    await Promise.all(submodules.map(async (p) => (subs[p] = await submoduleState(fsPath(repo.root, p)))));
    return { tree, files: list.length, skipped, subs };
  } finally {
    release();
  }
}

/** Things next to your files that often explain "nothing changed". Never their contents. @param {import('./git.js').Repo} repo */
export function surroundings(repo) {
  /** @type {Record<string,string>} */
  const out = { node: process.version };
  for (const rel of new Set(['', repo.prefix.replace(/\/$/, '')])) {
    const dir = path.join(repo.root, rel);
    for (const name of ['node_modules/.package-lock.json', 'node_modules/.modules.yaml', 'node_modules/.yarn-state.yml', 'node_modules/.yarn-integrity', '.env', '.env.local', '.env.test', '.env.test.local', '.venv/pyvenv.cfg']) {
      const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
      if (st) out[rel ? `${rel}/${name}` : name] = `${st.size}:${Math.round(st.mtimeMs)}`;
    }
  }
  return out;
}
