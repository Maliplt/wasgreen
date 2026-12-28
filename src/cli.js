import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { changedPaths, testFiles } from './compare.js';
import { exitLike, runThrough } from './exec.js';
import { explain } from './explain.js';
import { gitInherit, openRepo } from './git.js';
import { claudeConfig, handleHook, readSettings, withHooks, withoutHooks } from './hook.js';
import { placeOf, record, retention, saveBackup } from './index.js';
import { amount, show, skippedLine, some, viewLines } from './report.js';
import { applyRestore, planRestore } from './restore.js';
import { snapshot, surroundings } from './snapshot.js';
import { commandKey, dropRuns, expired, readRuns, writtenByTests } from './store.js';
import { UserError, WIN, ago, clean, paint, plural, toRaw, toText, useColor } from './util.js';

const HELP = `wasgreen: it worked 20 minutes ago. What changed since?

  npx wasgreen npm test             run your tests as always. Green: remember the files.
                                    Red: show what changed since it was last green
  npx wasgreen -- <command>         the same, for a command named like one of these:

  npx wasgreen diff [file...]       the whole diff since the last green run
  npx wasgreen restore [file...]    bring the green files back (asks first, can be undone)
  npx wasgreen undo                 take back the last restore
  npx wasgreen log                  the runs so far, green and red
  npx wasgreen status               is it green, and how far are you from the last green?
  npx wasgreen clean [--all]        forget old runs, or everything
  npx wasgreen hook install --claude   tell Claude Code what changed since green

Options
  -q, --quiet            before the command: say nothing when it is green
      --for "<command>"  diff, restore, status: the last green run of this command
      --at <id>          diff, restore: this run from the log
  -y, --yes              restore, undo, clean --all: do not ask
      --all              log: all branches. clean: everything
      --keep <n>, --days <n>   clean: what to keep (default 50 runs per command, 14 days)
      --write            hook install: write .claude/settings.json (default: only print)
      --stop             hook install: also a message for you when the agent stops on red
      --command "<cmd>"  hook install: only this command counts (can be repeated)
      --json             diff, log, status: for scripts
  -h, --help, -v, --version

Examples
  npx wasgreen npm test
  npx wasgreen pytest -q tests/test_api.py
  npx wasgreen "npm run lint && npm test"
  npx wasgreen restore src/cart.js

Exit codes: the exit code of your command. For the other commands: 0 ok, 1 not
everything worked, 2 wrong usage or an error.

Everything stays in your .git folder. Your index, HEAD, branches and stash are never touched.
`;

const COMMANDS = new Set(['diff', 'restore', 'undo', 'log', 'status', 'clean', 'hook', 'help']);
const err = (/** @type {string} */ s) => void process.stderr.write(`${s}\n`);
const out = (/** @type {string} */ s) => void process.stdout.write(`${s}\n`);

/** @param {string[]} argv */
export async function main(argv) {
  process.stdout.on('error', (e) => { if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EPIPE') process.exit(0); });
  try {
    process.exitCode = (await dispatch(argv)) ?? process.exitCode ?? 0;
  } catch (e) {
    const p = paint(useColor(process.stderr));
    if (e instanceof UserError) {
      err(`${p.red('wasgreen:')} ${e.message}`);
      if (e.hint) err(`  ${e.hint}`);
    } else {
      err(`${p.red('wasgreen:')} something went wrong: ${/** @type {Error} */ (e).message}`);
      if (process.env.WASGREEN_DEBUG) err(String(/** @type {Error} */ (e).stack));
    }
    process.exitCode = 2;
  }
}

/** @param {string[]} argv @returns {Promise<number|undefined|void>} */
async function dispatch(argv) {
  let quiet = Boolean(process.env.WASGREEN_QUIET);
  let i = 0;
  for (; i < argv.length && argv[i].startsWith('-'); i++) {
    const a = argv[i];
    if (a === '--') return run(argv.slice(i + 1), quiet);
    if (a === '-q' || a === '--quiet') quiet = true;
    else if (a === '-h' || a === '--help') return out(HELP.trimEnd());
    else if (a === '-v' || a === '--version') return out(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    else throw new UserError(`unknown option ${a}.`, 'Put it after your command, or see npx wasgreen --help');
  }
  const [name, ...rest] = argv.slice(i);
  if (name === undefined) {
    out(HELP.trimEnd());
    return 2;
  }
  if (!COMMANDS.has(name)) return run(argv.slice(i), quiet);
  if (name === 'help') return out(HELP.trimEnd());
  const o = parse(name, rest);
  if (o.help) return out(HELP.trimEnd());
  if (name === 'diff') return cmdDiff(o);
  if (name === 'restore') return cmdRestore(o);
  if (name === 'undo') return cmdUndo(o);
  if (name === 'log') return cmdLog(o);
  if (name === 'status') return cmdStatus(o);
  if (name === 'clean') return cmdClean(o);
  return cmdHook(o);
}

/**
 * @typedef {{files:string[], yes:boolean, all:boolean, json:boolean, claude:boolean, write:boolean, stop:boolean, help:boolean,
 *   for?:string, at?:string, keep?:string, days?:string, command:string[]}} Options
 */
const FLAGS = { diff: ['json', 'for', 'at'], restore: ['yes', 'for', 'at'], undo: ['yes'], log: ['all', 'json'], status: ['json', 'for'], clean: ['all', 'yes', 'keep', 'days'], hook: ['claude', 'write', 'stop', 'command'] };
const VALUES = new Set(['for', 'at', 'keep', 'days', 'command']);

/** @param {string} name @param {string[]} args @returns {Options} */
function parse(name, args) {
  /** @type {any} */
  const o = { files: [], yes: false, all: false, json: false, claude: false, write: false, stop: false, help: false, command: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      o.files.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith('-') || a === '-') {
      o.files.push(a);
      continue;
    }
    const [flag, inline] = /** @type {[string, string|undefined]} */ (a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined]);
    const key = { '-y': 'yes', '-h': 'help' }[flag] ?? (flag.startsWith('--') ? flag.slice(2) : '');
    if (key !== 'help' && !(/** @type {any} */ (FLAGS)[name].includes(key))) throw new UserError(`"wasgreen ${name}" has no option ${flag}.`, `To run a program called ${name}: npx wasgreen -- ${name} ...`);
    if (VALUES.has(key)) {
      const v = inline ?? args[++i];
      if (v === undefined) throw new UserError(`${flag} needs a value.`);
      if (key === 'command') o.command.push(v);
      else o[key] = v;
    } else o[key] = true;
  }
  if (o.files.length && !['diff', 'restore', 'hook'].includes(name)) throw new UserError(`"wasgreen ${name}" takes no arguments.`, `To run a program called ${name}: npx wasgreen -- ${name} ${o.files.join(' ')}`);
  return o;
}

/** @param {string} cwd */
function hasHunkdiet(cwd) {
  for (let d = cwd; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'node_modules', '.bin', 'hunkdiet'))) return true;
    if (d === path.dirname(d)) break;
  }
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean);
  return dirs.some((d) => fs.existsSync(path.join(d, WIN ? 'hunkdiet.cmd' : 'hunkdiet')));
}

/** @param {string[]} command @param {boolean} quiet */
async function run(command, quiet) {
  if (!command.length) throw new UserError('which command? For example: npx wasgreen npm test');
  const p = paint(useColor(process.stderr));
  const cwd = process.cwd();
  /** Trouble on our side never stops the command, and never changes its exit code. @type {string} */
  let trouble = '';
  const note = (/** @type {unknown} */ e) => {
    trouble ||= e instanceof UserError ? `${e.message}${e.hint ? ` ${e.hint}` : ''}` : /** @type {Error} */ (e).message;
    if (process.env.WASGREEN_DEBUG) err(String(/** @type {Error} */ (e).stack));
    return null;
  };
  const slow = setTimeout(() => process.stderr.isTTY && err(p.dim('wasgreen: saving your files first. The first time takes longer.')), 1500);
  const repo = await openRepo(cwd).catch(note);
  const before = repo && (await snapshot(repo).catch(note));
  clearTimeout(slow);

  const start = Date.now();
  const result = await runThrough(command, cwd);
  const end = Date.now();

  if (result.missing) {
    err(`${p.red('wasgreen:')} could not start ${result.missing}`);
    process.exitCode = result.code;
    return result.code;
  }
  // Stopped by you, or the command does not exist: neither green nor red.
  const counts = !result.interrupted && result.code !== 127 && !(WIN && result.code === 9009);
  if (repo && before && counts) {
    try {
      const history = readRuns(repo);
      history.catch(() => {});
      const after = await snapshot(repo);
      const { run: self, runs } = await record(repo, { command, before, after, history, code: result.code, start, end });
      if (self.result === 'green') green(self, runs, p, quiet, before);
      else {
        const view = await explain(repo, runs, self, { ...self, self });
        const lines = viewLines(view, { p, now: end, hunkdiet: hasHunkdiet(cwd), width: Math.max(60, Math.min(process.stderr.columns || 160, 200)) });
        const written = writtenByTests(runs.filter((r) => r.key === self.key && r.cwd === self.cwd));
        const moved = self.during.filter((f) => !written.has(f));
        if (moved.length) lines.push(p.dim(`  Files changed while it ran, so it may have seen a mix: ${some(moved)}`));
        const skipped = view.kind === 'no-green' ? '' : skippedLine(before.skipped, view.green?.skipped);
        if (skipped) lines.push(p.dim(`  ${skipped}`));
        err(['', ...lines].join('\n'));
      }
    } catch (e) {
      note(e);
    }
  }
  if (trouble && !quiet) err(p.dim(`wasgreen: nothing was saved: ${trouble}`));
  exitLike(result);
  return result.signal ? undefined : result.code;
}

/** @param {import('./store.js').Run} self @param {import('./store.js').Run[]} runs @param {ReturnType<typeof paint>} p @param {boolean} quiet @param {import('./snapshot.js').Snapshot} before */
function green(self, runs, p, quiet, before) {
  const mine = runs.filter((r) => r !== self && r.kind === 'run' && r.key === self.key && r.cwd === self.cwd);
  const lastGreen = mine.findIndex((r) => r.result === 'green' && r.branch === self.branch);
  const reds = (lastGreen < 0 ? mine : mine.slice(0, lastGreen)).filter((r) => r.branch === self.branch && r.result === 'red');
  const sameRed = reds.find((r) => r.tree === self.tree);
  const written = writtenByTests([self, ...mine]);
  const moved = self.during.filter((f) => !written.has(f));
  const again = reds.length ? ` again, after ${plural(reds.length, 'red run')}` : '';
  const lines = [];
  if (!quiet || sameRed) lines.push(`${p.green('wasgreen:')} green${again}. ${plural(before.files, 'file')} remembered.`);
  if (sameRed) lines.push(p.yellow(`  The same files were red ${ago(self.end - sameRed.end)}. So this may be a flaky test, or something outside of the files.`));
  // Reports that tests write look the same the first time. Only say it for files that existed.
  const edited = moved.filter((f) => self.via !== 'hook' && !/(^|\/)(coverage|test-results|junit|reports?|\.nyc_output|__snapshots__)(\/|$|\.)/.test(f));
  if (edited.length && !quiet) lines.push(p.dim(`  Files changed while it ran: ${some(edited)}. The state from before the run is the one saved.`));
  const skipped = skippedLine(before.skipped, mine[0]?.skipped);
  if (skipped && !quiet) lines.push(p.dim(`  ${skipped}`));
  if (lines.length) err(lines.join('\n'));
}

/** Which green state is meant? @param {import('./git.js').Repo} repo @param {import('./store.js').Run[]} all @param {Options} o */
function choose(repo, all, o) {
  const runs = all.filter((r) => r.kind === 'run');
  if (!runs.length) throw new UserError('no runs yet.', 'Start with: npx wasgreen npm test');
  if (o.at) {
    const hits = all.filter((r) => r.id.startsWith(/** @type {string} */ (o.at)));
    if (hits.length !== 1) throw new UserError(hits.length ? `"${o.at}" fits more than one run.` : `there is no run "${o.at}".`, 'See npx wasgreen log --all');
    return { base: hits[0], target: hits[0] };
  }
  const here = repo.prefix.replace(/\/$/, '');
  const key = o.for === undefined ? null : commandKey(o.for);
  const fits = key === null ? runs : runs.filter((r) => r.key === key);
  if (!fits.length) throw new UserError(`"${o.for}" has not been run with wasgreen.`, `Known: ${[...new Set(runs.map((r) => r.cmd))].slice(0, 5).map((c) => `"${clean(c)}"`).join(', ')}`);
  const base = fits.find((r) => r.branch === repo.branch && r.cwd === here) ?? fits.find((r) => r.branch === repo.branch) ?? fits[0];
  const greens = fits.filter((r) => r.result === 'green' && r.key === base.key && r.cwd === base.cwd);
  const target = greens.find((r) => r.branch === repo.branch) ?? greens[0] ?? null;
  return { base, target };
}

/** @param {import('./store.js').Run} r */
const label = (r) => (r.kind === 'backup' ? 'the copy from before the restore' : `"${clean(r.cmd)}"${r.cwd ? ` in ${show(toRaw(r.cwd))}` : ''}`);

/** @param {import('./store.js').Run[]} runs @param {import('./store.js').Run} base */
function neverGreen(runs, base) {
  const other = runs.find((r) => r.result === 'green' && r.branch === base.branch) ?? runs.find((r) => r.result === 'green');
  return new UserError(`your last command, ${label(base)}, has not been green yet.`, other ? `${label(other)} was, ${ago(Date.now() - other.end)}. To use that one: --at ${other.id}` : '');
}

/** Turns file arguments into a filter. @param {import('./git.js').Repo} repo @param {string[]} files */
function pathFilter(repo, files) {
  const wanted = files.map((f) => {
    // Relative to where you are, through the prefix git told us: a symlinked or short (8.3) cwd would not match the root.
    const abs = path.isAbsolute(f) ? path.relative(repo.root, f) : path.join(repo.prefix, f);
    const rel = abs.split(path.sep).join('/').replace(/\/+$/, '');
    if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) throw new UserError(`${f} is outside of this repository.`);
    return { text: f, raw: rel === '.' ? '' : toRaw(rel), hit: false };
  });
  const only = (/** @type {string} */ p) => {
    let ok = false;
    for (const w of wanted) if (!w.raw || p === w.raw || p.startsWith(`${w.raw}/`)) ok = w.hit = true;
    return ok;
  };
  return { only, wanted };
}

/** @param {import('./git.js').Repo} repo */
const present = async (repo) => ({ ...(await snapshot(repo)), around: surroundings(repo) });

/** @param {Options} o */
async function cmdDiff(o) {
  const repo = await openRepo(process.cwd());
  const [runs, now] = await Promise.all([readRuns(repo), present(repo)]);
  const { base, target } = choose(repo, runs, o);
  if (!target) throw neverGreen(runs, base);
  const view = await explain(repo, runs, now, { cmd: base.cmd, key: base.key, cwd: base.cwd, branch: repo.branch, target, patchLines: 0 });
  const { only, wanted } = pathFilter(repo, o.files);
  const pick = o.files.length ? (view.diff?.changes ?? []).map((c, i) => ({ c, n: view.counts[i] })).filter(({ c }) => only(c.path) || only(c.from)) : null;
  const changes = pick ? pick.map((x) => x.c) : (view.diff?.changes ?? []);
  const counts = pick ? pick.map((x) => x.n) : view.counts;
  if (o.json) {
    out(JSON.stringify({
      since: { id: target.id, command: target.cmd, branch: target.branchName, result: target.result, at: new Date(target.end).toISOString() },
      same: changes.length === 0 && Boolean(pick || view.diff?.same),
      files: changes.map((c, i) => ({ path: toText(c.path), ...(c.status === 'R' ? { from: toText(c.from) } : {}), status: c.status, added: counts[i].add, deleted: counts[i].del, ...(counts[i].eolOnly ? { lineEndingsOnly: true } : {}) })),
      unsaved: view.diff?.unsaved.map(toText), submodules: view.diff?.subs.map(toText), changedDuringGreenRun: view.diff?.during.map(toText), writtenByTests: view.diff?.written.map(toText), surroundings: view.around,
    }, null, 2));
    return 0;
  }
  const p = paint(useColor(process.stderr));
  const verb = target.kind === 'backup' ? 'Compared with' : target.result === 'green' ? `Since ${label(target)} was green` : `Since ${label(target)} was red`;
  const when = `${ago(Date.now() - target.end)}${target.branch !== repo.branch ? `, on ${clean(target.branchName)}` : ''}`;
  if (!changes.length) {
    err(p.bold(`${verb}${target.kind === 'backup' ? ` ${label(target)}` : ''} (${when}): ${o.files.length ? `nothing changed in ${wanted.map((w) => w.text).join(', ')}` : 'no file changed'}.`));
  } else err(p.bold(`${verb}${target.kind === 'backup' ? ` ${label(target)}` : ''} (${when}): ${amount(counts)}`));
  const d = view.diff;
  if (!o.files.length && d) {
    if (d.during.length) err(`  Also changed, but while that run was still going: ${some(d.during)}`);
    if (d.written.length) err(p.dim(`  Left out, the tests write them: ${some(d.written)}`));
    if (d.unsaved.length) err(`  Not saved (too big, or a repository of its own), but different now: ${some(d.unsaved)}`);
    if (d.subs.length) err(`  Something changed inside submodules: ${some(d.subs)}`);
    for (const a of view.around) err(`  Also: ${clean(a)}`);
  }
  if (!changes.length) return 0;
  const names = [...new Set(changes.flatMap((c) => [c.from, c.path]))].map(toText);
  const args = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '-M', '-l1000', ...(useColor(process.stdout) ? ['--color'] : ['--no-color']), target.tree, now.tree];
  // A command line has a limit, about 32,000 characters on Windows.
  const list = names.join(' ').length < 20000 ? ['--', ...names] : [];
  return gitInherit([...args, ...list], repo.root);
}

/** @param {string} question */
function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let answered = false;
    rl.question(question, (a) => {
      answered = true;
      rl.close();
      resolve(/^\s*(y|yes)\s*$/i.test(a));
    });
    rl.on('close', () => answered || (err(''), resolve(false)));
  });
}

/**
 * Shows the plan, asks, saves the present files, and does it.
 * @param {import('./git.js').Repo} repo @param {import('./snapshot.js').Snapshot} now @param {import('./restore.js').Step[]} steps
 * @param {import('./restore.js').Kept[]} kept @param {{title:string, yes:boolean, cmd:string, undoText:string}} o
 */
async function carryOut(repo, now, steps, kept, { title, yes, cmd, undoText }) {
  const p = paint(useColor(process.stderr));
  for (const k of kept) err(p.dim(`  left alone: ${show(k.path)} (${k.why})`));
  if (!steps.length) return 0;
  err(p.bold(title));
  const words = { write: 'put back', create: 'bring back', delete: 'DELETE' };
  const order = { delete: 0, write: 1, create: 2 };
  const sorted = [...steps].sort((a, b) => order[a.action] - order[b.action]);
  // Every deletion is listed. The rest may be shortened.
  const dels = sorted.filter((s) => s.action === 'delete');
  const others = sorted.filter((s) => s.action !== 'delete');
  if (dels.length) err(`  ${plural(dels.length, 'file')} made since then will be deleted (a copy is kept):`);
  for (const s of dels) err(`  ${p.red(words.delete)}      ${show(s.path)}`);
  for (const s of others.slice(0, 30)) err(`  ${words[s.action].padEnd(10)}  ${show(s.path)}`);
  if (others.length > 30) err(`  ... and ${others.length - 30} more`);
  if (!yes) {
    if (!process.stdin.isTTY) throw new UserError('nothing was changed, because there is nobody to ask.', 'If the list above is right, add --yes');
    if (!(await ask('Go on? [y/N] '))) {
      err('Nothing was changed.');
      return 1;
    }
    // You may have saved something in the editor before you answered. The copy would not have it.
    if ((await snapshot(repo)).tree !== now.tree) throw new UserError('your files changed while I was asking, so nothing was done.', 'Run it again to see the new list.');
  }
  await saveBackup(repo, now, steps.map((s) => s.path), cmd);
  // Ctrl+C in the middle would leave a mix. It takes a moment only, so finish.
  const hold = () => {};
  process.on('SIGINT', hold);
  const { done, failed } = await applyRestore(repo, steps).catch((e) => {
    throw new UserError(`stopped half way: ${e.message}`, 'Your files from before are saved. To get them back: npx wasgreen undo');
  }).finally(() => process.off('SIGINT', hold));
  for (const f of failed) err(`  ${p.red('failed')}  ${show(f.path)}: ${f.error}`);
  err(`${plural(done.length, 'file')} changed. ${undoText}`);
  return failed.length ? 1 : 0;
}

/** @param {Options} o */
async function cmdRestore(o) {
  const repo = await openRepo(process.cwd());
  const [runs, now] = await Promise.all([readRuns(repo), snapshot(repo)]);
  const { base, target } = choose(repo, runs, o);
  if (!target) throw neverGreen(runs, base);
  const { only, wanted } = pathFilter(repo, o.files);
  // What the tests write, or wrote during the green run, is not your change. Name it to get it back.
  const leave = o.files.length ? new Set() : await testFiles(repo, runs, runs.filter((r) => r.kind === 'run' && r.key === base.key && r.cwd === base.cwd), now.tree);
  if (!o.files.length && target.during.length) {
    const [since] = await changedPaths(repo, [[target.after, now.tree]]);
    const still = new Set(since);
    for (const f of target.during) if (!still.has(f)) leave.add(f);
  }
  const { steps, kept } = await planRestore(repo, target, now, { only: o.files.length ? only : undefined, leave });
  if (leave.size) for (const p of (await changedPaths(repo, [[target.tree, now.tree]]))[0]) if (leave.has(p)) kept.push({ path: p, why: 'it is written while the tests run. Name it to get it back' });
  const missed = wanted.filter((w) => !w.hit);
  const what = target.kind === 'backup' ? label(target) : `${label(target)}, ${target.result} ${ago(Date.now() - target.end)}${target.branch !== repo.branch ? ` on ${clean(target.branchName)}` : ''}`;
  for (const w of missed) err(`  ${w.text} is the same as in ${what}.`);
  if (!steps.length && !kept.length && !missed.length) err(`Your files are already the same as in ${what}.`);
  return carryOut(repo, now, steps, kept, { title: `Back to the files of ${what}:`, yes: o.yes, cmd: `restore ${o.files.join(' ')}`.trim(), undoText: 'To take it back: npx wasgreen undo' });
}

/** @param {Options} o */
async function cmdUndo(o) {
  const repo = await openRepo(process.cwd());
  const [runs, now] = await Promise.all([readRuns(repo), snapshot(repo)]);
  // Other worktrees share the history, but their restores are not yours to undo.
  const last = runs.find((r) => r.kind === 'backup' && r.place === placeOf(repo));
  if (!last) throw new UserError('there is no restore to undo in this folder.');
  const touched = new Set(last.paths);
  const { steps, kept } = await planRestore(repo, last, now, { only: (p) => touched.has(p) });
  if (!steps.length && !kept.length) err('Your files are already as they were before the last restore.');
  return carryOut(repo, now, steps, kept, { title: `Back to the files from before "${clean(last.cmd)}" (${ago(Date.now() - last.end)}${last.branch !== repo.branch ? `, on ${clean(last.branchName)}` : ''}):`, yes: o.yes, cmd: 'undo', undoText: 'Run "npx wasgreen undo" again to go the other way.' });
}

/** @param {Options} o */
async function cmdLog(o) {
  const repo = await openRepo(process.cwd());
  const all = await readRuns(repo);
  const runs = all.filter((r) => o.all || r.branch === repo.branch);
  const pairs = runs.map((r, i) => {
    const prev = r.kind === 'run' && runs.slice(i + 1).find((x) => x.kind === 'run' && x.key === r.key && x.cwd === r.cwd);
    return prev ? { r, prev } : null;
  });
  const known = /** @type {{r:import('./store.js').Run, prev:import('./store.js').Run}[]} */ (pairs.filter(Boolean));
  const diffs = await changedPaths(repo, known.map((x) => [x.prev.tree, x.r.tree]));
  const changed = new Map(known.map((x, i) => [x.r, diffs[i].length]));
  if (o.json) {
    out(JSON.stringify(runs.map((r) => ({ id: r.id, kind: r.kind, result: r.result || null, command: r.cmd, cwd: r.cwd, branch: r.branchName, at: new Date(r.end).toISOString(), ms: r.end - r.start, exitCode: r.code, filesChangedSincePreviousRun: changed.get(r) ?? null })), null, 2));
    return 0;
  }
  if (!runs.length) {
    err(all.length ? 'No runs on this branch yet. See npx wasgreen log --all' : 'No runs yet. Start with: npx wasgreen npm test');
    return 0;
  }
  const p = paint(useColor(process.stdout));
  const now = Date.now();
  const rows = runs.slice(0, o.all ? 200 : 30).map((r) => {
    const n = changed.get(r);
    const result = r.kind === 'backup' ? 'saved' : r.result;
    const text = r.kind === 'backup' ? `files from before "${clean(r.cmd)}"` : `${clean(r.cmd)}${r.cwd ? `  (${show(toRaw(r.cwd))})` : ''}`;
    const since = n === undefined ? '' : n ? `${plural(n, 'file')} changed` : 'same files';
    return { r, cols: [r.id, ago(now - r.end), result, text, since, o.all ? clean(r.branchName) : ''] };
  });
  const wide = [0, 1, 2, 3, 4].map((i) => Math.min(60, Math.max(...rows.map((x) => x.cols[i].length))));
  for (const { r, cols } of rows) {
    const c = cols.map((s, i) => (i < 5 ? s.padEnd(wide[i]) : s));
    c[0] = p.dim(c[0]);
    c[2] = r.result === 'green' ? p.green(c[2]) : r.result === 'red' ? p.red(c[2]) : p.dim(c[2]);
    c[4] = p.dim(c[4]);
    out(c.join('  ').trimEnd());
  }
  if (runs.length > rows.length) out(p.dim(`... and ${runs.length - rows.length} older`));
  return 0;
}

/** @param {Options} o */
async function cmdStatus(o) {
  const repo = await openRepo(process.cwd());
  const [runs, now] = await Promise.all([readRuns(repo), present(repo)]);
  const p = paint(useColor(process.stdout));
  /** @type {Map<string,import('./store.js').Run>} */
  const latest = new Map();
  const key = o.for === undefined ? null : commandKey(o.for);
  for (const r of runs) {
    const k = `${r.key}\n${r.cwd}`;
    if (r.kind === 'run' && r.branch === repo.branch && !latest.has(k) && (key === null || r.key === key)) latest.set(k, r);
  }
  const list = [];
  for (const r of [...latest.values()].slice(0, 10)) {
    const view = await explain(repo, runs, now, { cmd: r.cmd, key: r.key, cwd: r.cwd, branch: repo.branch, patchLines: 0 });
    list.push({ r, view });
  }
  if (o.json) {
    out(JSON.stringify({
      branch: repo.branchName,
      commands: list.map(({ r, view }) => ({
        command: r.cmd, cwd: r.cwd, last: { result: r.result, at: new Date(r.end).toISOString() },
        lastGreen: view.green ? { id: view.green.id, at: new Date(view.green.end).toISOString(), branch: view.green.branchName } : null,
        sameAsGreen: view.green ? view.kind === 'same' : null,
        changedFiles: view.diff?.changes.map((c) => toText(c.path)) ?? null,
      })),
    }, null, 2));
    return 0;
  }
  if (!list.length) {
    out(runs.length ? `No runs${o.for ? ` of "${o.for}"` : ''} on ${clean(repo.branchName)} yet.` : 'No runs yet. Start with: npx wasgreen npm test');
    return 0;
  }
  const at = Date.now();
  for (const { r, view } of list) {
    const word = r.result === 'green' ? p.green('green') : p.red('red');
    out(`${p.bold(clean(r.cmd))}${r.cwd ? ` (${show(toRaw(r.cwd))})` : ''}: ${word} ${ago(at - r.end)}`);
    if (!view.green) out('  not green yet');
    else out(`  ${viewLines(view, { p: paint(false), maxLines: 0, red: false, hints: false, prefix: '', now: at })[0]}`);
  }
  return 0;
}

/** @param {Options} o */
async function cmdClean(o) {
  const repo = await openRepo(process.cwd());
  const runs = await readRuns(repo);
  const num = (/** @type {string|undefined} */ s, /** @type {string} */ name) => {
    if (s === undefined) return undefined;
    if (!/^\d+$/.test(s)) throw new UserError(`--${name} needs a whole number.`);
    return Number(s);
  };
  const auto = retention(repo);
  if (!o.all) {
    const gone = expired(runs, { keep: num(o.keep, 'keep') ?? auto.keep, days: num(o.days, 'days') ?? auto.days });
    await dropRuns(repo, gone);
    out(`${plural(gone.length, 'old run')} forgotten, ${runs.length - gone.length} kept. git frees the space at its next "git gc".`);
    return 0;
  }
  if (!o.yes) {
    err(`This forgets all ${plural(runs.length, 'saved state')} (also the copies from before a restore). Your files stay as they are. It cannot be undone.`);
    if (!process.stdin.isTTY) throw new UserError('nothing was changed, because there is nobody to ask.', 'Add --yes to go on.');
    if (!(await ask('Go on? [y/N] '))) {
      err('Nothing was changed.');
      return 1;
    }
  }
  await dropRuns(repo, runs);
  fs.rmSync(path.join(repo.gitDir, 'wasgreen'), { recursive: true, force: true });
  out(`${plural(runs.length, 'saved state')} forgotten. Nothing of wasgreen is left in this repository.`);
  return 0;
}

/** @param {Options} o */
async function cmdHook(o) {
  const [action, ...more] = o.files;
  if (more.length || (action && action !== 'install' && action !== 'uninstall')) throw new UserError(`unknown: hook ${o.files.join(' ')}`, 'npx wasgreen hook install --claude');
  if (!action) {
    if (process.stdin.isTTY) throw new UserError('"wasgreen hook" is what Claude Code calls. To install it: npx wasgreen hook install --claude');
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    try {
      const answer = await handleHook(input, { commands: o.command });
      if (answer) out(JSON.stringify(answer));
    } catch (e) {
      // A hook must not get in the way of the agent. Exit code 1 is a note, not a block.
      err(`wasgreen: ${/** @type {Error} */ (e).message}`);
      return 1;
    }
    return 0;
  }
  if (!o.claude) throw new UserError('which agent? For now there is one: --claude', 'npx wasgreen hook install --claude');
  const root = await openRepo(process.cwd()).then((r) => r.root, () => process.cwd());
  const { file, settings, exists } = readSettings(root);
  const shown = path.relative(process.cwd(), file).split(path.sep).join('/');
  if (action === 'uninstall') {
    const { settings: next, removed } = withoutHooks(settings);
    if (!removed) {
      err(`No wasgreen hook in ${shown}.`);
      return 0;
    }
    if (!o.write) {
      err(`Would remove ${plural(removed, 'hook')} from ${shown}. Add --write to do it.`);
      return 0;
    }
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    err(`Removed ${plural(removed, 'hook')} from ${shown}.`);
    return 0;
  }
  const config = claudeConfig(root, { commands: o.command, stop: o.stop });
  if (!o.write) {
    out(JSON.stringify(config, null, 2));
    err(`\nNothing was written. Put this into ${shown} yourself, or run the same command with --write.`);
    return 0;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(withHooks(settings, config), null, 2)}\n`);
  err(`${exists ? 'Added to' : 'Wrote'} ${shown}. Your other settings are still there.\nTo remove it: npx wasgreen hook uninstall --claude --write`);
  return 0;
}
