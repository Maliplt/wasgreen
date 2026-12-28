import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { BIN, CHECK, NODE, WIN, diffJson, git, read, repo, setOk, tmp, wg, write } from '../scripts/helpers.js';

/** Every file with its bytes, exec bit and link target. */
function picture(dir) {
  /** @type {Record<string,string>} */
  const out = {};
  const walk = (/** @type {string} */ rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (p === '.git' || p === 'ignored') continue;
      const full = path.join(dir, p);
      if (e.isDirectory()) walk(p);
      else if (e.isSymbolicLink()) out[p] = `link ${fs.readlinkSync(full)}`;
      else out[p] = `${WIN ? '' : fs.statSync(full).mode & 0o111 ? 'x' : '-'} ${fs.readFileSync(full).toString('base64')}`;
    }
  };
  walk('');
  return out;
}

function random(seed) {
  let s = seed;
  const next = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  return { int: (/** @type {number} */ n) => Math.floor(next() * n), pick: (/** @type {any[]} */ a) => a[Math.floor(next() * a.length)] };
}

const NAMES = ['a.txt', 'b c.txt', 'ışık.txt', 'dir/x.bat', 'dir/y.sh', 'dir/deep/z', 'dir', 'lfs.bin', 'id.c', 'utf16.txt', '-dash', 'dir/[g].*'.replace('*', WIN ? 'g' : '*'), 'no-eol', 'dir/deep'];
const BODY = [
  'one\ntwo\n', 'one\r\ntwo\r\n', 'mixed\r\nends\nhere\r', '', '$Id$\n$Id: abc $\n', Buffer.from([0, 1, 2, 13, 10, 255]),
  Buffer.from([0xff, 0xfe, 65, 0, 13, 0, 10, 0]), 'ğüşiöç\r\n', 'no newline', Buffer.from([0xc3, 0x28, 10]), '\ufeffbom\r\n',
];

/** Changes a random part of the folder, like a person would. */
function mess(dir, r, times) {
  for (let i = 0; i < times; i++) {
    const p = path.join(dir, r.pick(NAMES));
    const what = r.int(10);
    const parent = path.dirname(p);
    // A file or a link may be where the folder should be. Top down, so nothing outside is touched.
    let d = dir;
    for (const part of path.relative(dir, parent).split(path.sep).filter(Boolean)) {
      d = path.join(d, part);
      const st = fs.lstatSync(d, { throwIfNoEntry: false });
      if (st && !st.isDirectory()) fs.rmSync(d);
      if (!st || !st.isDirectory()) break;
    }
    if (what < 3) fs.rmSync(p, { recursive: true, force: true });
    else {
      fs.mkdirSync(parent, { recursive: true });
      fs.rmSync(p, { recursive: true, force: true });
      if (what === 3 && !WIN) fs.symlinkSync(r.pick(['a.txt', 'nowhere', 'dir']), p);
      else {
        fs.writeFileSync(p, r.pick(BODY));
        if (!WIN && r.int(3) === 0) fs.chmodSync(p, 0o755);
      }
    }
    // git itself refuses some of these files (a BOM in UTF-16LE). wasgreen must save them anyway.
    try {
      if (r.int(6) === 0) git(dir, 'add', '-A');
      if (r.int(12) === 0) git(dir, 'commit', '-qam', 'x', '--allow-empty');
    } catch (e) {
      if (!/BOM|encod/.test(String(e))) throw e;
    }
  }
}

const ROUNDS = Number(process.env.FUZZ || (WIN ? 3 : 6));
for (const autocrlf of ['false', 'true', 'input']) {
  test(`random trees come back byte for byte (core.autocrlf=${autocrlf})`, (t) => {
    for (let seed = 1; seed <= Math.ceil(ROUNDS / 3); seed++) {
      const r = random(seed * 7919 + autocrlf.length);
      const dir = repo(t, { config: { 'core.autocrlf': autocrlf, 'filter.lfs.clean': 'git hash-object --stdin', 'filter.lfs.smudge': 'git --version', 'filter.lfs.required': 'true' }, commit: true });
      if (r.int(4)) write(dir, '.gitattributes', '* text=auto eol=crlf\n*.sh text eol=lf\n*.bin filter=lfs -text\n*.c ident\nutf16.txt text working-tree-encoding=UTF-16LE\n');
      write(dir, '.gitignore', 'ignored/\n');
      write(dir, 'ignored/keep', 'mine');
      mess(dir, r, 12);
      setOk(dir, true);
      const green = picture(dir);
      const g = wg(dir, CHECK);
      assert.match(g.err, /green/, g.err);
      mess(dir, r, 12);
      setOk(dir, false);
      const red = picture(dir);
      const status = git(dir, 'diff', '--cached', '--raw');
      const x = wg(dir, ['restore', '--yes']);
      assert.equal(x.code, 0, `seed ${seed}: ${x.err}`);
      assert.deepEqual(picture(dir), green, `seed ${seed}: restore`);
      assert.equal(diffJson(dir).same, true);
      const u = wg(dir, ['undo', '--yes']);
      assert.equal(u.code, 0, `seed ${seed}: ${u.err}`);
      assert.deepEqual(picture(dir), red, `seed ${seed}: undo`);
      wg(dir, ['undo', '--yes']);
      assert.deepEqual(picture(dir), green, `seed ${seed}: undo of undo`);
      assert.equal(git(dir, 'diff', '--cached', '--raw'), status, 'the index stays as it was');
      assert.equal(read(dir, 'ignored/keep'), 'mine');
    }
  });
}

test('an edit of the same size in the same moment is noticed', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  for (let i = 0; i < 4; i++) {
    write(dir, 'a', `v${i}`);
    wg(dir, CHECK);
    write(dir, 'a', `w${i}`);
    assert.deepEqual(diffJson(dir).files.map((f) => f.path), ['a'], `round ${i}`);
  }
});

test('asks first, lists deletions, and does nothing without a yes', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  write(dir, 'gone.txt', 'x');
  wg(dir, CHECK);
  setOk(dir, false);
  fs.rmSync(path.join(dir, 'gone.txt'));
  write(dir, 'made/later.txt', 'y');
  const r = wg(dir, ['restore']);
  assert.equal(r.code, 2);
  assert.match(r.err, /1 file made since then will be deleted \(a copy is kept\):\r?\n +DELETE +made\/later\.txt/);
  assert.match(r.err, /put back +ok/);
  assert.match(r.err, /bring back +gone\.txt/);
  assert.match(r.err, /add --yes/);
  assert.equal(read(dir, 'ok'), 'no\n');
  const y = wg(dir, ['restore', '--yes']);
  assert.match(y.err, /3 files changed\. To take it back: npx wasgreen undo/);
  assert.equal(fs.existsSync(path.join(dir, 'made')), false);
  assert.match(wg(dir, ['restore', '--yes']).err, /already the same/);
});

test('restores single files and folders, also from a subfolder', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  for (const f of ['src/a', 'src/b', 'src2/c']) write(dir, f, 'old');
  wg(dir, CHECK);
  setOk(dir, false);
  for (const f of ['src/a', 'src/b', 'src2/c']) write(dir, f, 'new');
  wg(path.join(dir, 'src'), ['restore', 'a', '--yes']);
  assert.deepEqual([read(dir, 'src/a'), read(dir, 'src/b'), read(dir, 'src2/c'), read(dir, 'ok')], ['old', 'new', 'new', 'no\n']);
  wg(dir, ['restore', 'src', '--yes']);
  assert.deepEqual([read(dir, 'src/b'), read(dir, 'src2/c')], ['old', 'new']);
  // Work after the restore survives an undo of it.
  write(dir, 'src2/c', 'newer');
  wg(dir, ['undo', '--yes']);
  assert.deepEqual([read(dir, 'src/a'), read(dir, 'src/b'), read(dir, 'src2/c')], ['old', 'new', 'newer']);
  assert.match(wg(dir, ['restore', '../x', '--yes']).err, /outside of this repository/);
  assert.match(wg(dir, ['restore', 'src/a', '--yes']).err, /src\/a is the same/);
});

test('never overwrites or deletes something it has no copy of', async (t) => {
  const dir = repo(t);
  setOk(dir, true);
  write(dir, 'conf', 'old');
  write(dir, '.gitignore', 'secret\n');
  write(dir, 'secret', 'was ignored');
  await new Promise((r) => setTimeout(r, 2300));
  wg(dir, CHECK);
  // "conf" is ignored now, with new content. "secret" is not ignored any more.
  write(dir, '.gitignore', 'conf\n');
  write(dir, 'conf', 'precious');
  const r = wg(dir, ['restore', '--yes']);
  assert.match(r.err, /left alone: conf \(an ignored file/);
  assert.match(r.err, /left alone: secret/);
  assert.equal(read(dir, 'conf'), 'precious');
  assert.equal(read(dir, 'secret'), 'was ignored');
});

test('an edit made while the question is open is not lost', async (t) => {
  const dir = repo(t);
  setOk(dir, true);
  write(dir, 'a', 'green');
  wg(dir, CHECK);
  write(dir, 'a', 'red');
  // There is no terminal in a test, so say that there is one.
  const child = spawn(NODE, ['--input-type=module', '-e', `process.stdin.isTTY = true; const { main } = await import(${JSON.stringify(pathToFileURL(path.join(path.dirname(BIN), '..', 'src', 'cli.js')).href)}); await main(['restore']);`], { cwd: dir });
  let err = '';
  child.stderr.on('data', (d) => {
    err += d;
    if (!/Go on\?/.test(String(err)) || child.stdin.writableEnded) return;
    write(dir, 'a', 'saved in the editor');
    child.stdin.end('y\n');
  });
  assert.equal(await new Promise((r) => child.on('close', r)), 2);
  assert.match(err, /files changed while I was asking/);
  assert.equal(read(dir, 'a'), 'saved in the editor');
});

test('undo is for restores of this worktree only', (t) => {
  const dir = repo(t, { commit: true });
  const other = path.join(tmp(t), 'wt');
  git(dir, 'worktree', 'add', '-q', other, '-b', 'other');
  setOk(dir, true);
  write(dir, 'a', 'green');
  wg(dir, CHECK);
  write(dir, 'a', 'red');
  wg(dir, ['restore', '--yes']);
  write(other, 'a', 'mine');
  assert.match(wg(other, ['undo', '--yes']).err, /no restore to undo in this folder/);
  assert.equal(read(other, 'a'), 'mine');
  wg(dir, ['undo', '--yes']);
  assert.equal(read(dir, 'a'), 'red');
});

test('still works after "git gc" removed what only a status had saved', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  write(dir, 'a', 'one');
  wg(dir, CHECK);
  write(dir, 'a', 'two');
  wg(dir, ['status']);
  git(dir, 'gc', '-q', '--prune=now');
  assert.match(wg(dir, CHECK).err, /green\. 2 files remembered/);
  write(dir, 'a', 'three');
  wg(dir, ['restore', '--yes']);
  assert.equal(read(dir, 'a'), 'two');
});

test('a file that only changed its case', (t) => {
  const dir = repo(t);
  if (!fs.existsSync(path.join(dir, '.GIT'))) return t.skip('this drive tells A from a');
  setOk(dir, true);
  write(dir, 'Cart.js', 'green');
  wg(dir, CHECK);
  fs.renameSync(path.join(dir, 'Cart.js'), path.join(dir, 'tmp'));
  fs.renameSync(path.join(dir, 'tmp'), path.join(dir, 'cart.js'));
  write(dir, 'cart.js', 'red');
  wg(dir, ['restore', '--yes']);
  assert.equal(read(dir, 'Cart.js'), 'green');
  wg(dir, ['undo', '--yes']);
  assert.equal(read(dir, 'cart.js'), 'red');
});

test('a file where a folder is now: only empty folders make room', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  write(dir, 'x', 'file');
  write(dir, '.gitignore', 'keep\n');
  wg(dir, CHECK);
  fs.rmSync(path.join(dir, 'x'));
  write(dir, 'x/y/z/keep', 'ignored');
  fs.mkdirSync(path.join(dir, 'x/empty/deep'), { recursive: true });
  let r = wg(dir, ['restore', '--yes']);
  assert.equal(r.code, 1);
  assert.match(r.err, /failed +x: a folder with other files is in its place/);
  assert.equal(read(dir, 'x/y/z/keep'), 'ignored');
  fs.rmSync(path.join(dir, 'x/y/z/keep'));
  r = wg(dir, ['restore', '--yes']);
  assert.equal(r.code, 0, r.err);
  assert.equal(read(dir, 'x'), 'file');
});

test('does not write through a link that leads out of the folder', { skip: WIN && 'needs symlinks' }, (t) => {
  const dir = repo(t);
  const outside = tmp(t);
  write(outside, 'f', 'outside');
  setOk(dir, true);
  write(dir, 'd/f', 'inside');
  wg(dir, CHECK);
  fs.rmSync(path.join(dir, 'd'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'd'));
  write(dir, '.gitignore', 'd\n');
  const r = wg(dir, ['restore', 'd', '--yes']);
  assert.equal(read(outside, 'f'), 'outside');
  assert.match(r.err, /failed +d\/f/);
  assert.equal(r.code, 1);
});

test('a read-only file, and a file nobody may read', { skip: WIN && 'needs POSIX modes' }, (t) => {
  const dir = repo(t);
  setOk(dir, true);
  write(dir, 'ro', 'old');
  fs.chmodSync(path.join(dir, 'ro'), 0o444);
  wg(dir, CHECK);
  fs.rmSync(path.join(dir, 'ro'));
  write(dir, 'ro', 'new');
  fs.chmodSync(path.join(dir, 'ro'), 0o444);
  assert.equal(wg(dir, ['restore', '--yes']).code, 0);
  assert.equal(read(dir, 'ro'), 'old');
  write(dir, 'locked', 'x');
  fs.chmodSync(path.join(dir, 'locked'), 0);
  assert.match(wg(dir, CHECK).err, /green/);
});

test('files with line endings only: says so instead of a wall of lines', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  write(dir, 'a.txt', 'a\nb\nc\n');
  wg(dir, CHECK);
  write(dir, 'a.txt', 'a\r\nb\r\nc\r\n');
  setOk(dir, false);
  const r = wg(dir, CHECK);
  assert.match(r.err, /a\.txt +only the line endings/);
  assert.match(r.err, /2 lines in 2 files/);
});

test('file names that are not UTF-8', { skip: process.platform !== 'linux' && 'needs a Linux file system' }, (t) => {
  const dir = repo(t);
  setOk(dir, true);
  const odd = Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0x66, 0xff, 0x2e, 0x74])]);
  fs.writeFileSync(odd, 'old');
  wg(dir, CHECK);
  fs.writeFileSync(odd, 'new');
  setOk(dir, false);
  assert.match(wg(dir, CHECK).err, /2 files/);
  assert.equal(wg(dir, ['restore', '--yes']).code, 0);
  assert.equal(fs.readFileSync(odd, 'utf8'), 'old');
});

test('an unfinished merge', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  write(dir, 'm', 'base\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'a');
  git(dir, 'switch', '-qc', 'b');
  write(dir, 'm', 'b\n');
  git(dir, 'commit', '-qam', 'b');
  git(dir, 'switch', '-q', 'main');
  write(dir, 'm', 'main\n');
  git(dir, 'commit', '-qam', 'c');
  assert.throws(() => git(dir, 'merge', '-q', 'b'));
  assert.match(wg(dir, CHECK).err, /2 files remembered/);
});
