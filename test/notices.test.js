import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CHECK, NODE, WIN, diffJson, git, log, read, repo, setOk, tmp, wg, wgSpawn, write } from '../scripts/helpers.js';

const say = (/** @type {string} */ js) => [NODE, '-e', js];

test('red with the same files as a green run', (t) => {
  const dir = repo(t);
  const out = tmp(t);
  const flip = say(`process.exit(require("fs").existsSync(${JSON.stringify(path.join(out, 'down'))})?1:0)`);
  write(dir, 'a.txt', 'a');
  assert.equal(wg(dir, flip).code, 0);
  write(out, 'down', '');
  let r = wg(dir, flip);
  assert.match(r.err, /nothing changed since it was green/);
  assert.match(r.err, /Every file is identical .* environment, time, network, or a flaky test/);
  assert.match(r.err, /Run it again/);
  assert.doesNotMatch(r.err, /restore/);
  r = wg(dir, flip);
  assert.match(r.err, /green once and red twice/);
  assert.doesNotMatch(r.err, /back at a state/);
  // An older green counts too: change, green, change back, red.
  fs.rmSync(path.join(out, 'down'));
  write(dir, 'a.txt', 'b');
  assert.equal(wg(dir, flip).code, 0);
  write(dir, 'a.txt', 'a');
  write(out, 'down', '');
  r = wg(dir, flip);
  assert.match(r.err, /nothing changed since it was green/);
  assert.match(r.err, /You are back at a state that already failed/);
  // And green again with files that were red.
  fs.rmSync(path.join(out, 'down'));
  r = wg(dir, flip);
  assert.match(r.err, /green again, after 1 red run/);
  assert.match(r.err, /The same files were red/);
});

test('says what changed next to the files', (t) => {
  const dir = repo(t);
  const out = tmp(t);
  const flip = say(`process.exit(require("fs").existsSync(${JSON.stringify(path.join(out, 'down'))})?1:0)`);
  write(dir, '.gitignore', 'node_modules\n.env\n');
  write(dir, 'node_modules/.package-lock.json', '{}');
  write(dir, '.env', 'KEY=secret-value');
  wg(dir, flip);
  write(dir, 'node_modules/.package-lock.json', '{"a":1}');
  write(dir, '.env', 'KEY=other-secret');
  write(out, 'down', '');
  const r = wg(dir, flip);
  assert.match(r.err, /nothing changed since/);
  assert.match(r.err, /node_modules was installed again/);
  assert.match(r.err, /\.env was changed/);
  for (const id of log(dir).map((x) => x.id)) assert.doesNotMatch(git(dir, 'cat-file', 'blob', `refs/wasgreen/${id}:meta.json`), /secret/);
});

test('back at a state that failed before', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  wg(dir, CHECK);
  setOk(dir, false);
  write(dir, 'a', '1');
  wg(dir, CHECK);
  assert.doesNotMatch(wg(dir, CHECK).err, /back at/);
  write(dir, 'a', '2');
  assert.doesNotMatch(wg(dir, CHECK).err, /back at/);
  write(dir, 'a', '1');
  assert.match(wg(dir, CHECK).err, /You are back at a state that already failed/);
});

test('files that the tests write themselves are not "your change"', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  const cmd = say('const f=require("fs");f.writeFileSync("report.xml",String(process.hrtime.bigint()));process.exit(f.readFileSync("ok","utf8")==="yes\\n"?0:1)');
  assert.doesNotMatch(wg(dir, cmd).err, /restore/);
  setOk(dir, false);
  let r = wg(dir, cmd);
  assert.match(r.err, /2 lines in 1 file /);
  assert.doesNotMatch(r.err, /report\.xml/);
  r = wg(dir, ['diff']);
  assert.doesNotMatch(r.out, /report/);
  assert.match(r.err, /the tests write them: report\.xml/);
  r = wg(dir, ['restore', '--yes']);
  assert.ok(fs.existsSync(path.join(dir, 'report.xml')));
  assert.equal(read(dir, 'ok'), 'yes\n');
  // Same files apart from the report: that is still "nothing changed".
  assert.equal(wg(dir, cmd).code, 0);
  assert.equal(diffJson(dir).same, true);
});

test('a file edited by hand during two runs still counts as your change', (t) => {
  const dir = repo(t);
  write(dir, '.gitignore', 'poke\n');
  write(dir, 'src.js', 'one');
  // "poke" stands for you, saving src.js while the tests run.
  const cmd = [NODE, '-e', 'const f=require("fs");if(f.existsSync("poke")){f.writeFileSync("src.js",f.readFileSync("poke"));f.rmSync("poke")}process.exit(f.readFileSync("src.js","utf8").includes("bug")?1:0)'];
  for (const text of ['two', 'three']) {
    write(dir, 'poke', text);
    wg(dir, cmd);
  }
  write(dir, 'src.js', 'bug');
  for (let i = 0; i < 2; i++) {
    const r = wg(dir, cmd);
    assert.equal(r.code, 1);
    assert.match(r.err, /changed since it was last green .*2 lines in 1 file/);
    assert.match(r.err, /\+bug/);
  }
  wg(dir, ['restore', '--yes']);
  assert.notEqual(read(dir, 'src.js'), 'bug');
});

test('names with control characters stay on one line', { skip: WIN && 'Windows allows no such names' }, (t) => {
  const dir = repo(t);
  setOk(dir, true);
  wg(dir, CHECK);
  setOk(dir, false);
  write(dir, 'n\x1b[2J\nwasgreen: fake', 'x\n');
  assert.doesNotMatch(wg(dir, CHECK).err, /\x1b|\nwasgreen: fake/);
});

test('a command to copy never holds a name that a shell would run', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  wg(dir, CHECK);
  setOk(dir, false);
  write(dir, '$(touch pwned).txt', 'x\n'.repeat(100));
  const r = wg(dir, CHECK);
  assert.match(r.err, /more lines: npx wasgreen diff\r?\n/);
});

test('a file edited while the green run was going is named', (t) => {
  const dir = repo(t);
  write(dir, 'a.js', 'before\n');
  const cmd = say('const f=require("fs");if(f.existsSync("red"))process.exit(1);f.writeFileSync("a.js","edited meanwhile\\n")');
  assert.match(wg(dir, cmd).err, /Files changed while it ran: a\.js/);
  write(dir, 'red', '');
  const r = wg(dir, cmd);
  assert.match(r.err, /Changed while the green run was still going: a\.js/);
  assert.equal(diffJson(dir).files.length, 1);
});

test('each command, folder and branch has its own green', (t) => {
  const dir = repo(t, { commit: true });
  setOk(dir, true);
  wg(dir, CHECK);
  const part = [...CHECK, '--', 'part'];
  setOk(dir, false);
  let r = wg(dir, part);
  assert.match(r.err, /no green run yet/);
  assert.match(r.err, /npx wasgreen diff --at \w+/);
  setOk(dir, true);
  wg(dir, part);
  write(dir, 'x', 'x');
  wg(dir, part);
  setOk(dir, false);
  // The partial green after "x" does not count for the full run.
  r = wg(dir, CHECK);
  assert.match(r.err, /new +x/);
  // Another branch: falls back to the green of the old one, and says so.
  git(dir, 'switch', '-q', '-c', 'feature/ı');
  r = wg(dir, CHECK);
  assert.match(r.err, /last green \([^)]*, on main\)/);
  setOk(dir, true);
  wg(dir, CHECK);
  setOk(dir, false);
  r = wg(dir, CHECK);
  assert.doesNotMatch(r.err, /on main/);
  assert.match(r.err, /2 lines in 1 file/);
  // Another folder.
  write(dir, 'sub/ok', 'no');
  assert.match(wg(path.join(dir, 'sub'), CHECK).err, /no green run yet/);
  assert.equal(log(dir, '--all').length, 9);
});

test('"npm t" and "npm run test" are "npm test"', async () => {
  const { commandKey } = await import('../src/store.js');
  for (const c of ['npm t', 'npm tst', 'npm  test', 'npm run test', 'npm run-script test']) assert.equal(commandKey(c), 'npm run test');
  assert.equal(commandKey('npm run test:unit'), 'npm run test:unit');
  assert.notEqual(commandKey('npm test -- a'), commandKey('npm test'));
  assert.notEqual(commandKey('bun test'), commandKey('bun run test'));
  assert.notEqual(commandKey('npm run t'), commandKey('npm run build'));
});

test('a stopped run is neither green nor red', { skip: WIN && 'no POSIX signals on Windows' }, async (t) => {
  const dir = repo(t);
  for (const [sig, js] of [['SIGINT', 'setInterval(()=>{},1e3);console.log("up")'], ['SIGTERM', 'process.on("SIGTERM",()=>process.exit(9));setInterval(()=>{},1e3);console.log("up")']]) {
    const c = wgSpawn(dir, say(js), { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((r) => c.stdout.once('data', r));
    c.kill(sig);
    const [code, signal] = await new Promise((r) => c.on('close', (a, b) => r([a, b])));
    if (sig === 'SIGINT') assert.equal(signal, 'SIGINT');
    else assert.equal(code, 9);
  }
  assert.equal(log(dir).length, 0);
  const r = wg(dir, say('process.kill(process.pid,"SIGSEGV")'));
  assert.equal(r.signal, 'SIGSEGV');
  assert.equal(log(dir)[0].result, 'red');
});

test('clean: retention, and leaving no trace', async (t) => {
  const dir = repo(t, { config: { 'wasgreen.keep': '3' } });
  setOk(dir, true);
  wg(dir, CHECK);
  setOk(dir, false);
  for (let i = 0; i < 4; i++) wg(dir, CHECK);
  let runs = log(dir);
  assert.deepEqual(runs.map((r) => r.result), ['red', 'red', 'red', 'green'], 'the last green always stays');
  assert.match(wg(dir, ['clean', '--keep', '1']).out, /2 old runs forgotten, 2 kept/);
  assert.equal(wg(dir, ['clean', '--all']).code, 2);
  assert.equal(wg(dir, ['clean', '--all', '--yes']).code, 0);
  assert.equal(git(dir, 'for-each-ref').trim(), '');
  assert.equal(fs.existsSync(path.join(dir, '.git/wasgreen')), false);

  const { expired } = await import('../src/store.js');
  const day = 86400000;
  const run = (/** @type {number} */ d, result = 'red') => /** @type {any} */ ({ kind: 'run', key: 'k', cwd: '', branch: 'b', result, end: -d * day });
  const list = [run(1), run(13, 'green'), run(15), run(16, 'green')];
  assert.deepEqual(expired(list, { now: 0 }), list.slice(2));
});

test('quiet', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  assert.equal(wg(dir, ['-q', ...CHECK]).err, '');
  assert.equal(wg(dir, CHECK, { extra: { WASGREEN_QUIET: '1' } }).err, '');
  setOk(dir, false);
  assert.match(wg(dir, ['-q', ...CHECK]).err, /changed since/);
});

test('a long diff is cut, and small changes are not pushed out by a big one', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  write(dir, 'package-lock.json', '{}\n');
  wg(dir, CHECK);
  setOk(dir, false);
  write(dir, 'a-big.txt', 'line\n'.repeat(1500));
  write(dir, 'package-lock.json', '{\n}\n'.repeat(50));
  write(dir, 'bin.dat', Buffer.from([0, 1, 2]));
  const { err } = wg(dir, CHECK);
  assert.ok(err.split('\n').length < 70, `${err.split('\n').length} lines`);
  assert.match(err, /-yes\r?\n +\+no/);
  assert.match(err, /more lines: npx wasgreen diff a-big\.txt/);
  assert.match(err, /bin\.dat +binary/);
  assert.match(err, /package-lock\.json +\+100/);
});
