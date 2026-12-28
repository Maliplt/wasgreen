// The history. Every run is one ref: refs/wasgreen/<id>. It points to a tree
// (not a commit, so "git log --all" does not show it) that holds the state of
// your files and a small meta.json. No separate database, nothing to lock.
import crypto from 'node:crypto';
import { git, readObjects } from './git.js';
import { showCommand } from './exec.js';

export const PREFIX = 'refs/wasgreen/';
export const KEEP = 50;
export const DAYS = 14;
const DAY = 86_400_000;

/**
 * @typedef {object} Run
 * @property {string} id
 * @property {'run'|'backup'} kind
 * @property {'green'|'red'|''} result
 * @property {number|null} code
 * @property {string} cmd as typed
 * @property {string} key the command in a normal form
 * @property {string} cwd folder, relative to the top of the repository
 * @property {string} branch
 * @property {string} branchName
 * @property {string|null} head
 * @property {number} start
 * @property {number} end
 * @property {string} tree the files before the run
 * @property {string} after the files after the run
 * @property {string[]} during files that changed while it ran
 * @property {Record<string,import('./snapshot.js').Skipped>} skipped
 * @property {Record<string,string>} subs
 * @property {Record<string,string>} around
 * @property {string} [via]
 * @property {string[]} [paths] backup: what the restore touched
 * @property {string} [place] backup: which worktree, '' for the main one
 */

const SHORT = { t: 'test', tst: 'test' };

/** "npm t", "npm run test" and "npm test" are the same command. @param {string} cmd */
export function commandKey(cmd) {
  let s = cmd.trim().replace(/\s+/g, ' ');
  s = s.replace(/^(npm|pnpm|yarn|bun)(\.cmd)?(?: (?:run|run-script))? (\S+)/, (m, pm, _x, script) => {
    const name = pm === 'npm' || pm === 'pnpm' ? SHORT[/** @type {'t'} */ (script)] ?? script : script;
    if (pm === 'bun' && !/ run /.test(m)) return m; // "bun test" is not "bun run test"
    return / (run|run-script) /.test(m) || name === 'test' ? `${pm} run ${name}` : m;
  });
  return s;
}

/** @param {string[]} command */
export const keyOf = (command) => commandKey(showCommand(command));

/** @param {import('./git.js').Repo} repo @returns {Promise<Run[]>} newest first */
export async function readRuns(repo) {
  const { out } = await git(['for-each-ref', '--format=%(refname)', PREFIX], { cwd: repo.root });
  const refs = out.split('\n').filter(Boolean);
  const metas = await readObjects(repo, refs.map((r) => `${r}:meta.json`));
  /** @type {Run[]} */
  const runs = [];
  metas.forEach((buf, i) => {
    try {
      const run = JSON.parse(String(buf));
      if (run?.v === 1) runs.push({ ...run, id: refs[i].slice(PREFIX.length) });
    } catch {}
  });
  return runs.sort((a, b) => b.end - a.end || b.start - a.start);
}

/** @param {import('./git.js').Repo} repo @param {Omit<Run,'id'>} run @returns {Promise<Run>} */
export async function addRun(repo, run) {
  const meta = JSON.stringify({ v: 1, ...run });
  const blob = (await git(['hash-object', '-w', '--stdin'], { cwd: repo.root, input: Buffer.from(meta) })).out.trim();
  const rows = [`040000 tree ${run.after}\tafter`, `040000 tree ${run.tree}\tfiles`, `100644 blob ${blob}\tmeta.json`];
  const tree = (await git(['mktree', '-z'], { cwd: repo.root, input: `${rows.join('\0')}\0` })).out.trim();
  const id = crypto.randomBytes(4).toString('hex').slice(0, 7);
  await git(['update-ref', `${PREFIX}${id}`, tree], { cwd: repo.root });
  return { ...run, id };
}

/** @param {import('./git.js').Repo} repo @param {Run[]} runs */
export async function dropRuns(repo, runs) {
  if (!runs.length) return;
  await git(['update-ref', '--stdin'], { cwd: repo.root, input: runs.map((r) => `delete ${PREFIX}${r.id}\n`).join('') });
}

/**
 * What may go: more than `keep` runs per command, or older than `days`. The
 * last green of each command and branch stays for 90 days.
 * @param {Run[]} runs newest first @param {{keep?:number, days?:number, now?:number}} [opts]
 */
export function expired(runs, { keep = KEEP, days = DAYS, now = Date.now() } = {}) {
  /** @type {Map<string,number>} */
  const count = new Map();
  const greens = new Set();
  return runs.filter((r) => {
    const group = r.kind === 'backup' ? 'backup' : `${r.key}\n${r.cwd}\n${r.branch}`;
    const n = (count.get(group) ?? 0) + 1;
    count.set(group, n);
    const old = now - r.end > days * DAY;
    if (r.result === 'green' && !greens.has(group)) {
      greens.add(group);
      return old && now - r.end > 90 * DAY;
    }
    return n > keep || old;
  });
}

/**
 * Files that two or more runs of the command wrote themselves: reports, caches.
 * May hold a file that you edited during two runs. See testFiles in compare.js.
 * @param {Run[]} runs
 */
export function writtenByTests(runs) {
  /** @type {Map<string,number>} */
  const seen = new Map();
  for (const r of runs) for (const p of new Set(r.during)) seen.set(p, (seen.get(p) ?? 0) + 1);
  return new Set([...seen].filter(([, n]) => n > 1).map(([p]) => p));
}
