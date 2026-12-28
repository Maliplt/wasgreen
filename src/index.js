import path from 'node:path';
import { keyOf, commandKey, addRun, dropRuns, expired, readRuns } from './store.js';
import { showCommand } from './exec.js';
import { snapshot, surroundings } from './snapshot.js';
import { treeDiff } from './compare.js';

export { openRepo } from './git.js';
export { snapshot } from './snapshot.js';
export { readRuns } from './store.js';
export { compare } from './compare.js';
export { planRestore, applyRestore } from './restore.js';

/**
 * Writes a finished run into the history, and forgets what is too old.
 * @param {import('./git.js').Repo} repo
 * @param {{command:string[]|string, before:import('./snapshot.js').Snapshot, after:import('./snapshot.js').Snapshot, code:number, start:number, end:number, via?:string, cwd?:string, history?:Promise<import('./store.js').Run[]>}} r
 */
export async function record(repo, { command, before, after, code, start, end, via, cwd = repo.prefix.replace(/\/$/, ''), history = readRuns(repo) }) {
  const [old, during] = await Promise.all([
    history,
    treeDiff(repo, before.tree, after.tree, { renames: false }),
  ]);
  const text = Array.isArray(command) ? showCommand(command) : command;
  const run = await addRun(repo, {
    kind: 'run', result: code === 0 ? 'green' : 'red', code, cmd: text, key: Array.isArray(command) ? keyOf(command) : commandKey(text), cwd,
    branch: repo.branch, branchName: repo.branchName, head: repo.head, start, end,
    tree: before.tree, after: after.tree, during: during.map((c) => c.path),
    skipped: before.skipped, subs: before.subs, around: surroundings(repo), ...(via ? { via } : {}),
  });
  const runs = [run, ...old];
  const gone = new Set(expired(runs, retention(repo)));
  await dropRuns(repo, [...gone]);
  return { run, runs: runs.filter((r) => !gone.has(r)) };
}

/** @param {import('./git.js').Repo} repo */
export function retention(repo) {
  const n = (/** @type {string} */ k) => (Number(repo.config[k]) > 0 ? Number(repo.config[k]) : undefined);
  return { keep: n('wasgreen.keep'), days: n('wasgreen.days') };
}

/** Which worktree is this? '' for the main one. @param {import('./git.js').Repo} repo */
export const placeOf = (repo) => path.relative(repo.commonDir, repo.gitDir).split(path.sep).join('/');

/** Saves the present files before a restore. @param {import('./git.js').Repo} repo @param {import('./snapshot.js').Snapshot} now @param {string[]} paths @param {string} cmd */
export function saveBackup(repo, now, paths, cmd) {
  const at = Date.now();
  return addRun(repo, {
    kind: 'backup', result: '', code: null, cmd, key: '', cwd: '', branch: repo.branch, branchName: repo.branchName, head: repo.head,
    start: at, end: at, tree: now.tree, after: now.tree, during: [], skipped: now.skipped, subs: now.subs, around: {}, paths, place: placeOf(repo),
  });
}
