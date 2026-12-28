import { compare, countLines, patches, runsWithSameFiles, testFiles } from './compare.js';
import { git } from './git.js';

/**
 * @typedef {import('./store.js').Run} Run
 * @typedef {object} View
 * @property {'no-green'|'same'|'changed'} kind
 * @property {string} cmd
 * @property {Run|null} green the green state it is compared with
 * @property {boolean} otherBranch that green is from another branch
 * @property {import('./compare.js').Difference|null} diff
 * @property {import('./compare.js').Count[]} counts same order as diff.changes
 * @property {Map<string,string[]>} patches
 * @property {number} commits commits between the green state and now
 * @property {Run|null} seenRed an earlier red run with the same files, with other states in between
 * @property {{green:number, red:number}} here how often these same files were green and red
 * @property {string[]} around what changed next to the files
 * @property {Run|null} other a green run of another command, if this one has none
 */

const LOCK = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/;
export const isLockFile = (/** @type {string} */ p) => LOCK.test(p);

/** @param {Record<string,string>} was @param {Record<string,string>} now */
function aroundChanges(was, now) {
  /** @type {string[]} */
  const out = [];
  if (was.node !== now.node) out.push(`Node.js was ${was.node}, now ${now.node}`);
  const modules = new Set();
  for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (k === 'node' || was[k] === now[k]) continue;
    const at = k.indexOf('node_modules/');
    if (at >= 0) {
      const dir = k.slice(0, at + 12);
      if (!modules.has(dir)) out.push(`${dir} was ${now[k] ? 'installed again' : 'removed or reinstalled'} since then`);
      modules.add(dir);
    } else out.push(`${k} ${!was[k] ? 'is new' : !now[k] ? 'is gone' : 'was changed'}`);
  }
  return out;
}

/**
 * What is different between these files and the last green state?
 * @param {import('./git.js').Repo} repo
 * @param {Run[]} runs all runs, newest first. `now` may be one of them
 * @param {import('./compare.js').State & {around:Record<string,string>, during?:string[]}} now
 * @param {{cmd:string, key:string, cwd:string, branch:string, self?:Run|null, target?:Run|null, patchLines?:number, maxFiles?:number}} opts
 * @returns {Promise<View>}
 */
export async function explain(repo, runs, now, { cmd, key, cwd, branch, self = null, target = null, patchLines = 400, maxFiles = 12 }) {
  const mine = runs.filter((r) => r.kind === 'run' && r.key === key && r.cwd === cwd);
  const past = self ? mine.filter((r) => r !== self && r.end <= self.end) : mine;
  const written = await testFiles(repo, self ? runs.filter((r) => r.end <= self.end) : runs, mine, self ? self.after : now.tree);
  const greens = past.filter((r) => r.result === 'green');
  const same = await runsWithSameFiles(repo, past, now, written);
  /** @type {View} */
  const view = {
    kind: 'no-green', cmd, green: null, otherBranch: false, diff: null, counts: [], patches: new Map(), commits: 0, seenRed: null,
    here: { green: same.filter((r) => r.result === 'green').length, red: same.filter((r) => r.result === 'red').length + (self?.result === 'red' ? 1 : 0) },
    around: [], other: null,
  };

  // "Back at" needs something else in between. A plain second run is not news.
  const lastOther = past.findIndex((r) => !same.includes(r));
  if (lastOther >= 0) view.seenRed = past.slice(lastOther).find((r) => r.result === 'red' && same.includes(r)) ?? null;

  const green = target ?? same.find((r) => r.result === 'green') ?? greens.find((r) => r.branch === branch) ?? greens[0];
  if (!green) {
    view.other = runs.find((r) => r.kind === 'run' && r.result === 'green' && r.branch === branch) ?? null;
    return view;
  }
  view.green = green;
  view.otherBranch = green.branch !== branch;
  view.around = aroundChanges(green.around, now.around);
  const diff = await compare(repo, green, now, written);
  view.diff = diff;
  view.kind = diff.same ? 'same' : 'changed';
  if (green.head && repo.head && green.head !== repo.head) {
    const n = await git(['rev-list', '--count', `${green.head}..${repo.head}`], { cwd: repo.root, ok: [0, 128] });
    view.commits = n.code === 0 ? Number(n.out) : 0;
  }
  if (diff.changes.length) {
    const counts = await countLines(repo, green.tree, now.tree);
    view.counts = diff.changes.map((c) => counts.get(c.path) ?? { path: c.path, add: 0, del: 0 });
    // Only fetch the text of files that will be shown.
    const worth = diff.changes
      .map((c, i) => ({ c, n: view.counts[i] }))
      .filter(({ c, n }) => n.add !== null && !n.eolOnly && !isLockFile(c.path) && c.oldMode !== '120000' && c.newMode !== '120000' && (n.add ?? 0) + (n.del ?? 0) <= Math.max(patchLines * 10, 2000));
    if (patchLines > 0) view.patches = await patches(repo, green.tree, now.tree, worth.slice(0, maxFiles).map((w) => w.c));
  }
  return view;
}
