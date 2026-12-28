import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CHECK, NODE, WINE, diffJson, git, log, read, repo, setOk, tmp, wg, wgSpawn, write } from '../scripts/helpers.js';

const say = (/** @type {string} */ js) => [NODE, '-e', js];

test('output, stdin and exit code go through unchanged', (t) => {
  const dir = repo(t);
  const js = 'process.stdin.pipe(process.stdout);process.stderr.write("e1\\n");process.on("exit",()=>{process.exitCode=7})';
  const r = wg(dir, ['--', ...say(js)], { input: Buffer.from([0, 255, 10, 13, 195]) });
  assert.equal(r.code, 7);
  assert.equal(Buffer.from(r.out).toString('hex'), Buffer.from(Buffer.from([0, 255, 10, 13, 195]).toString()).toString('hex'));
  assert.match(r.err, /^e1\r?\n/);
  assert.equal(wg(dir, say('process.exit(0)')).code, 0);
});

test('arguments arrive exactly', (t) => {
  const dir = repo(t);
  const args = ['a b', '', '"q"', '%PATH%', 'x&y', '$HOME', "it's", 'ışık', '*', '\\', 'a\\"b'];
  const r = wg(dir, [...say('console.log(JSON.stringify(process.argv.slice(1)))'), '--', ...args]);
  assert.deepEqual(JSON.parse(r.out), args);
});

test('a script in a package.json runs through npm, also as a .cmd shim', { skip: WINE && 'the npm.cmd shim does not run under Wine' }, (t) => {
  const dir = repo(t);
  write(dir, 'package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(4)"' } }));
  const r = wg(dir, ['npm', 'test']);
  assert.notEqual(r.code, 0);
  assert.equal(log(dir)[0].command, 'npm test');
});

test('one quoted argument is a shell line', (t) => {
  const dir = repo(t);
  const r = wg(dir, ['echo one&& echo two']);
  assert.match(r.out, /one\s+two/);
  assert.equal(r.code, 0);
});

test('green, then red: shows exactly what changed', (t) => {
  const dir = repo(t, { commit: true });
  setOk(dir, true);
  write(dir, 'src/a.js', 'one\ntwo\nthree\n');
  git(dir, 'add', 'src/a.js');
  let r = wg(dir, CHECK);
  assert.match(r.err, /wasgreen: green\. 2 files remembered/);
  setOk(dir, false);
  write(dir, 'src/a.js', 'one\nTWO\nthree\n');
  write(dir, 'src/yeni dosya.js', 'new\n');
  r = wg(dir, CHECK);
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.match(r.err, /changed since it was last green \(.*\): 5 lines in 3 files \(\+3 -2\)/);
  assert.match(r.err, /new +src\/yeni dosya\.js/);
  assert.match(r.err, /-two\r?\n +\+TWO/);
  assert.match(r.err, /npx wasgreen restore/);
  assert.doesNotMatch(r.err, /hunkdiet/);
  // The full diff on stdout is a real patch.
  const d = wg(dir, ['diff', 'src']);
  assert.match(d.out, /^diff --git a\/src\/a\.js/);
  assert.doesNotMatch(d.out, /b\/ok/);
  assert.match(d.err, /3 lines in 2 files/);
});

test('index, HEAD, branch, stash and files are not touched', (t) => {
  const dir = repo(t, { commit: true });
  setOk(dir, true);
  write(dir, 'staged.txt', 'staged\n');
  git(dir, 'add', 'staged.txt');
  write(dir, 'staged.txt', 'staged, then edited\n');
  const index = fs.readFileSync(path.join(dir, '.git/index'));
  const state = () => [git(dir, 'status', '--porcelain=v2', '-b', '--show-stash'), git(dir, 'rev-parse', 'HEAD'), git(dir, 'branch', '-a')].join();
  const before = state();
  const mine = fs.readFileSync(path.join(dir, '.git/index'));
  assert.ok(index.length === mine.length);
  wg(dir, CHECK);
  setOk(dir, false);
  wg(dir, CHECK);
  assert.deepEqual(fs.readFileSync(path.join(dir, '.git/index')), mine);
  setOk(dir, true);
  assert.equal(state(), before);
  assert.equal(git(dir, 'log', '--all', '--oneline').trim().split('\n').length, 1, 'git log --all shows nothing of ours');
  assert.equal(git(dir, 'fsck', '--strict').trim(), '');
});

test('refs are not pushed by a normal git push', (t) => {
  const dir = repo(t, { commit: true, config: { 'push.default': 'current' } });
  const other = tmp(t);
  git(other, 'init', '-q', '--bare');
  setOk(dir, true);
  wg(dir, CHECK);
  git(dir, 'remote', 'add', 'origin', other);
  git(dir, 'push', '-q', 'origin');
  git(dir, 'push', '-q', '--all', 'origin');
  assert.equal(git(other, 'for-each-ref', 'refs/wasgreen').trim(), '');
  assert.match(git(dir, 'for-each-ref', 'refs/wasgreen'), /tree/);
});

test('no git repository: the command still runs', (t) => {
  const dir = tmp(t);
  const r = wg(dir, say('console.log("hi");process.exit(3)'), { extra: { GIT_CEILING_DIRECTORIES: path.dirname(dir) } });
  assert.equal(r.code, 3);
  assert.equal(r.out.trim(), 'hi');
  assert.match(r.err, /nothing was saved: this folder is not inside a git repository.*git init/);
  const d = wg(dir, ['diff'], { extra: { GIT_CEILING_DIRECTORIES: path.dirname(dir) } });
  assert.equal(d.code, 2);
  assert.doesNotMatch(d.err, /at .*\.js/);
});

test('no git at all: the command still runs', (t) => {
  const dir = tmp(t);
  const r = wg(dir, say('process.exit(5)'), { extra: { PATH: dir, Path: dir } });
  assert.equal(r.code, 5);
  assert.match(r.err, /git was not found/);
});

test('wrong usage', (t) => {
  const dir = repo(t);
  for (const args of [[], ['--nope'], ['diff', '--nope'], ['diff'], ['undo'], ['restore'], ['log', 'x'], ['hook', 'install'], ['--']]) {
    const r = wg(dir, args);
    assert.equal(r.code, 2, args.join(' '));
    assert.doesNotMatch(r.err, /something went wrong|node:internal/);
  }
  assert.equal(wg(dir, ['--help']).code, 0);
  assert.match(wg(dir, ['--version']).out, /^\d+\.\d+\.\d+/);
  const r = wg(dir, ['no-such-program-xyz', 'a']);
  assert.equal(r.code, 127);
  assert.match(r.err, /could not start no-such-program-xyz/);
  assert.equal(log(dir).length, 0, 'a missing program is not a red run');
});

test('a program with the name of one of our commands', (t) => {
  const dir = repo(t);
  assert.match(wg(dir, ['log', 'x']).err, /npx wasgreen -- log x/);
});

test('works before the first commit, with a detached HEAD, and in a worktree', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  assert.match(wg(dir, CHECK).err, /green/);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'one');
  git(dir, 'checkout', '-q', '--detach');
  setOk(dir, false);
  assert.match(wg(dir, CHECK).err, /on main/);
  setOk(dir, true);
  wg(dir, CHECK);
  setOk(dir, false);
  git(dir, 'commit', '-qam', 'two');
  assert.match(wg(dir, CHECK).err, /2 lines in 1 file \(\+1 -1\), 1 commit/);
  const tree = `${dir}-wt`;
  t.after(() => fs.rmSync(tree, { recursive: true, force: true }));
  git(dir, 'worktree', 'add', '-q', tree, '-b', 'side');
  setOk(tree, true);
  assert.match(wg(tree, CHECK).err, /green\. 1 file/);
  setOk(tree, false);
  assert.match(wg(tree, CHECK).err, /2 lines in 1 file/);
  assert.equal(wg(tree, ['restore', '--yes']).code, 0);
  assert.equal(read(tree, 'ok'), 'yes\n');
  assert.equal(read(dir, 'ok'), 'no\n');
  assert.equal(git(tree, 'diff', '--cached'), '');
});

test('says so when something changed inside a submodule', { skip: WINE && '"git submodule add" hangs under Wine' }, (t) => {
  const lib = repo(t);
  write(lib, 'lib.js', '1\n');
  git(lib, 'add', '.');
  git(lib, 'commit', '-qm', 'lib');
  const dir = repo(t);
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'lib');
  setOk(dir, true);
  wg(dir, CHECK);
  assert.equal(diffJson(dir).same, true);
  write(dir, 'lib/lib.js', '2\n');
  assert.deepEqual(diffJson(dir).submodules, ['lib']);
  setOk(dir, false);
  assert.match(wg(dir, CHECK).err, /changed inside the submodule lib/);
});

test('huge new files are left out, with a warning, and a change is still noticed', (t) => {
  const dir = repo(t, { config: { 'wasgreen.maxFile': '1' } });
  setOk(dir, true);
  write(dir, 'big.bin', Buffer.alloc(3 * 1024 * 1024));
  const r = wg(dir, CHECK);
  assert.match(r.err, /not saved: big\.bin \(3\.0 MB\)/);
  assert.equal(diffJson(dir).same, true);
  assert.doesNotMatch(wg(dir, CHECK).err, /big\.bin/, 'only said once');
  fs.appendFileSync(path.join(dir, 'big.bin'), 'x');
  assert.deepEqual(diffJson(dir).unsaved, ['big.bin']);
  fs.rmSync(path.join(dir, 'big.bin'));
  assert.deepEqual(diffJson(dir).unsaved, ['big.bin']);
  // It shrinks below the limit: restore must not delete it.
  write(dir, 'big.bin', 'small');
  wg(dir, ['restore', '--yes']);
  assert.equal(read(dir, 'big.bin'), 'small');
});

test('several runs at the same time', async (t) => {
  const dir = repo(t);
  setOk(dir, true);
  for (let i = 0; i < 40; i++) write(dir, `f${i}`, String(i));
  const codes = await Promise.all(Array.from({ length: 5 }, (_, i) => new Promise((done) => {
    const c = wgSpawn(dir, [...CHECK, '--', String(i)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => (err += d));
    c.on('close', (code) => done([code, /41 files remembered/.test(err) || err]));
  })));
  assert.deepEqual(codes, Array(5).fill([0, true]));
  assert.equal(log(dir).length, 5);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.git/wasgreen')).filter((f) => /busy|index\./.test(f)), []);
});

test('leftovers of a killed run do not block the next one', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  wg(dir, CHECK);
  write(dir, '.git/wasgreen/busy', '999999999');
  write(dir, '.git/wasgreen/index.lock', '');
  write(dir, 'b', 'b');
  assert.match(wg(dir, CHECK).err, /2 files remembered/);
  assert.equal(fs.existsSync(path.join(dir, '.git/wasgreen/busy')), false);
});

test('git variables from a git hook do not confuse it', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  const r = wg(dir, CHECK, { extra: { GIT_DIR: path.join(dir, '.git'), GIT_INDEX_FILE: path.join(dir, 'nope') } });
  assert.match(r.err, /1 file remembered/);
  const seen = wg(dir, say('console.log(process.env.GIT_INDEX_FILE)'), { extra: { GIT_INDEX_FILE: 'x' } });
  assert.equal(seen.out.trim(), 'x', 'but the command still sees them');
});
