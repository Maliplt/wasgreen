import { git } from './git.js';
import { writtenByTests } from './store.js';
import { toText } from './util.js';

/**
 * @typedef {{status:string, path:string, from:string, oldMode:string, newMode:string, oldOid:string, newOid:string}} Change
 * @typedef {{path:string, add:number|null, del:number|null, eolOnly?:boolean}} Count
 * @typedef {{tree:string, skipped:Record<string,import('./snapshot.js').Skipped>, subs:Record<string,string>}} State
 * @typedef {object} Difference
 * @property {Change[]} changes what counts
 * @property {string[]} written files that the tests write themselves
 * @property {string[]} during changed while the green run was going, not since
 * @property {string[]} unsaved too big (or unreadable) to save, and different now
 * @property {string[]} subs submodules that changed
 * @property {boolean} same
 */

/** @param {import('./git.js').Repo} repo @param {string} a @param {string} b @param {{renames?:boolean}} [opts] @returns {Promise<Change[]>} */
export async function treeDiff(repo, a, b, { renames = true } = {}) {
  if (a === b) return [];
  const { out } = await git(['diff-tree', '-r', '-z', '--raw', '--no-abbrev', ...(renames ? ['-M', '-l1000'] : ['--no-renames']), a, b], { cwd: repo.root });
  const f = out.split('\0');
  /** @type {Change[]} */
  const list = [];
  for (let i = 0; i < f.length && f[i].startsWith(':'); ) {
    const [oldMode, newMode, oldOid, newOid, status] = f[i++].slice(1).split(' ');
    const from = f[i++];
    const to = status[0] === 'R' || status[0] === 'C' ? f[i++] : from;
    list.push({ status: status[0], path: to, from, oldMode, newMode, oldOid, newOid });
  }
  return list;
}

/** @param {import('./snapshot.js').Skipped|undefined} s */
const sig = (s) => (s ? `${s.why}:${s.size}:${s.mtime}` : '');

/**
 * @param {import('./git.js').Repo} repo
 * @param {State & {after?:string, during?:string[]}} was @param {State} now @param {Set<string>} [written]
 * @returns {Promise<Difference>}
 */
export async function compare(repo, was, now, written = new Set()) {
  const all = await treeDiff(repo, was.tree, now.tree);
  const duringSet = new Set(was.during);
  const sinceEnd = duringSet.size && was.after ? new Set((await treeDiff(repo, was.after, now.tree, { renames: false })).map((c) => c.path)) : null;
  /** @type {Difference} */
  const d = { changes: [], written: [], during: [], unsaved: [], subs: [], same: false };
  for (const p of new Set([...Object.keys(was.skipped), ...Object.keys(now.skipped)])) {
    if (sig(was.skipped[p]) !== sig(now.skipped[p]) && !written.has(p)) d.unsaved.push(p);
  }
  for (const p of new Set([...Object.keys(was.subs), ...Object.keys(now.subs)])) if (was.subs[p] !== now.subs[p]) d.subs.push(p);
  for (const c of all) {
    if (was.skipped[c.path] || now.skipped[c.path]) continue;
    if (written.has(c.path)) d.written.push(c.path);
    else if (sinceEnd && duringSet.has(c.path) && !sinceEnd.has(c.path)) d.during.push(c.path);
    else d.changes.push(c);
  }
  d.same = !d.changes.length && !d.during.length && !d.unsaved.length && !d.subs.length;
  return d;
}

/**
 * Compares one state with many others, with a single git process.
 * @param {import('./git.js').Repo} repo @param {[string,string][]} pairs @returns {Promise<string[][]>} changed paths per pair
 */
export async function changedPaths(repo, pairs) {
  /** @type {Map<string,string[]>} */
  const known = new Map();
  for (const [a, b] of pairs) if (a === b) known.set(`${a} ${b}`, []);
  const ask = [...new Set(pairs.map((p) => p.join(' ')))].filter((k) => !known.has(k));
  if (ask.length) {
    const { out } = await git(['diff-tree', '--stdin', '-r', '-z', '--name-only', '--no-renames'], { cwd: repo.root, input: `${ask.join('\n')}\n` });
    /** @type {string[]} */
    let current = [];
    let next = 0;
    for (const token of out.split('\0')) {
      let t = token;
      // The header of a pair ends with a newline, also with -z.
      while (next < ask.length && t.startsWith(ask[next])) {
        known.set(ask[next], (current = []));
        t = t.slice(ask[next++].length).replace(/^\n/, '');
      }
      if (t) current.push(t);
    }
  }
  return pairs.map((p) => known.get(p.join(' ')) ?? []);
}

/**
 * Files that the tests write, so they are not your change. A file that also
 * changed between two runs was edited by somebody else, and that counts.
 * @param {import('./git.js').Repo} repo @param {import('./store.js').Run[]} all every run, newest first
 * @param {import('./store.js').Run[]} mine the runs of this command @param {string} tree the files now
 */
export async function testFiles(repo, all, mine, tree) {
  const written = writtenByTests(mine);
  if (!written.size) return written;
  const oldest = Math.min(...mine.map((r) => r.end));
  const runs = all.filter((r) => r.kind === 'run' && r.end >= oldest && r.via !== 'hook');
  /** @type {[string,string][]} */
  const gaps = runs.map((r, i) => [r.after, i ? runs[i - 1].tree : tree]);
  for (const paths of await changedPaths(repo, gaps)) for (const p of paths) written.delete(p);
  return written;
}

/** @param {State} a @param {State} b */
export const sameExtras = (a, b, written = new Set()) =>
  [...new Set([...Object.keys(a.skipped), ...Object.keys(b.skipped)])].every((p) => written.has(p) || sig(a.skipped[p]) === sig(b.skipped[p])) &&
  JSON.stringify(Object.entries(a.subs).sort()) === JSON.stringify(Object.entries(b.subs).sort());

/** Finds the runs that saw exactly these files. @param {import('./git.js').Repo} repo @param {import('./store.js').Run[]} runs @param {State} now @param {Set<string>} written */
export async function runsWithSameFiles(repo, runs, now, written) {
  const list = runs.filter((r) => sameExtras(r, now, written));
  if (!written.size) return list.filter((r) => r.tree === now.tree);
  const paths = await changedPaths(repo, list.map((r) => [r.tree, now.tree]));
  return list.filter((_, i) => paths[i].every((p) => written.has(p)));
}

/** Lines added and removed per path. @param {import('./git.js').Repo} repo @param {string} a @param {string} b @returns {Promise<Map<string,Count>>} */
export async function countLines(repo, a, b) {
  const run = async (/** @type {string[]} */ extra) => {
    const { out } = await git(['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', '-M', '-l1000', ...extra, a, b], { cwd: repo.root });
    /** @type {Map<string,Count>} */
    const map = new Map();
    const f = out.split('\0');
    for (let i = 0; i < f.length && f[i]; i++) {
      const [add, del, p] = f[i].split('\t');
      let name = p;
      if (!p) {
        name = f[i + 2];
        i += 2;
      }
      map.set(name, { path: name, add: add === '-' ? null : Number(add), del: del === '-' ? null : Number(del) });
    }
    return map;
  };
  const counts = await run([]);
  // A file that was only converted between CRLF and LF shows every line twice. Say so instead.
  if ([...counts.values()].some((c) => c.add && c.add === c.del)) {
    const real = await run(['--ignore-cr-at-eol']);
    for (const c of counts.values()) {
      const r = real.get(c.path);
      if (c.add && c.add === c.del && (!r || (!r.add && !r.del))) c.eolOnly = true;
    }
  }
  return counts;
}

/** The unified diff of some files, split per file. @param {import('./git.js').Repo} repo @param {string} a @param {string} b @param {Change[]} changes */
export async function patches(repo, a, b, changes) {
  /** @type {Map<string,string[]>} */
  const map = new Map();
  await Promise.all(changes.map(async (c) => {
    const names = [...new Set([c.from, c.path])].map(toText);
    const { buf } = await git(['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M', '-U1', a, b, '--', ...names], { cwd: repo.root });
    const lines = buf.toString('utf8').split('\n');
    const first = lines.findIndex((l) => l.startsWith('@@'));
    map.set(c.path, first < 0 ? [] : lines.slice(first).filter((l, i, all) => !l.startsWith('\\ ') && (i < all.length - 1 || l)));
  }));
  return map;
}
