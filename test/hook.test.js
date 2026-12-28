import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { log, read, repo, setOk, wg, write } from '../scripts/helpers.js';
import { testCommand } from '../src/hook.js';

const ok = (/** @type {string} */ cwd, /** @type {string} */ command, more = {}) => JSON.stringify({ session_id: 's', cwd, permission_mode: 'default', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false }, duration_ms: 12, ...more });
const fail = (/** @type {string} */ cwd, /** @type {string} */ command, more = {}) => JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1\nAssertionError', is_interrupt: false, duration_ms: 4187, ...more });
const hook = (/** @type {string} */ dir, /** @type {string} */ input, ...args) => wg(dir, ['hook', ...args], { input });

test('which commands count', () => {
  for (const c of ['npm test', 'npm run test:unit', 'npx vitest run', 'CI=1 npm test', 'npm test 2>&1', 'pytest -q', 'python -m pytest', 'go test ./...', 'cargo test', 'node --test', 'cd app && npm test', 'cd "my app" && npm test', './gradlew test', 'bundle exec rspec', 'pnpm t']) assert.ok(testCommand(c), c);
  // The exit code of these is not the result of the tests.
  for (const c of ['npm test | tail -5', 'npm test || true', 'npm test; echo done', 'npm install', 'npm test &', 'echo npm test', 'npx wasgreen npm test', 'wasgreen npm test', 'git commit -m "npm test"', 'npm testify', 'npx vitest --help', 'npm test > out.txt', 'cd $(x) && npm test', '']) assert.equal(testCommand(c), null, c);
  assert.deepEqual(testCommand('cd "my app" && npm test 2>&1'), { cmd: 'npm test', dir: 'my app' });
  assert.ok(testCommand('make verify', ['make verify']));
  assert.equal(testCommand('npm test', ['make verify']), null);
});

test('tells the agent what changed since green', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  let r = hook(dir, ok(dir, 'npm test'));
  assert.deepEqual([r.code, r.out, r.err], [0, '', '']);
  setOk(dir, false);
  r = hook(dir, fail(dir, 'npm test'));
  const answer = JSON.parse(r.out);
  assert.equal(answer.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
  assert.match(answer.hookSpecificOutput.additionalContext, /changed since it was last green \(.*\): 2 lines in 1 file[^]*-yes\n +\+no/);
  assert.deepEqual(log(dir).map((x) => x.result), ['red', 'green']);
  setOk(dir, true);
  r = hook(dir, fail(dir, 'npm test'));
  assert.match(JSON.parse(r.out).hookSpecificOutput.additionalContext, /nothing changed since it was green/);
  // The same history as the wrapper.
  assert.match(wg(dir, ['status']).out, /npm test: red/);
});

test('does not count what says nothing about the tests', (t) => {
  const dir = repo(t);
  setOk(dir, true);
  for (const input of [
    ok(dir, 'ls'), ok(dir, 'npm test', { tool_input: { command: 'npm test', run_in_background: true } }), ok(dir, 'npm test', { tool_name: 'Read' }),
    ok(dir, 'npm test', { tool_response: { interrupted: true } }), fail(dir, 'npm test', { is_interrupt: true }), fail(dir, 'npm test', { error: 'spawn failed' }),
    fail(dir, 'npm test', { error: 'Exit code 143\nCommand timed out after 2m 0s' }), fail(dir, 'npm test', { error: 'Exit code 127\nnpm: not found' }), JSON.stringify({ hook_event_name: 'SessionStart' }),
  ]) assert.deepEqual([hook(dir, input).code, hook(dir, input).out], [0, ''], input);
  assert.equal(log(dir).length, 0);
  // Broken input is never exit code 2, which would block the agent.
  assert.equal(hook(dir, 'not json').code, 1);
  assert.equal(hook(dir, ok(path.join(dir, 'missing'), 'npm test')).code, 1);
});

test('stop: a message for the person, only when red', (t) => {
  const dir = repo(t);
  const stop = (more = {}) => JSON.stringify({ hook_event_name: 'Stop', cwd: dir, stop_hook_active: false, ...more });
  setOk(dir, true);
  hook(dir, ok(dir, 'npm test'));
  assert.equal(hook(dir, stop()).out, '');
  setOk(dir, false);
  hook(dir, fail(dir, 'npm test'));
  const a = JSON.parse(hook(dir, stop()).out);
  assert.deepEqual(Object.keys(a), ['systemMessage']);
  assert.match(a.systemMessage, /"npm test" was red[^]*2 lines in 1 file/);
  assert.equal(hook(dir, stop({ stop_hook_active: true })).out, '');
});

test('install only prints, unless --write', (t) => {
  const dir = repo(t);
  const mine = { model: 'x', hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'prettier' }] }] } };
  write(dir, '.claude/settings.json', JSON.stringify(mine));
  let r = wg(dir, ['hook', 'install', '--claude']);
  assert.equal(r.code, 0);
  assert.match(r.err, /Nothing was written/);
  const shown = JSON.parse(r.out);
  assert.deepEqual(Object.keys(shown.hooks), ['PostToolUse', 'PostToolUseFailure']);
  assert.equal(shown.hooks.PostToolUse[0].hooks[0].command, 'npx -y wasgreen hook');
  assert.deepEqual(JSON.parse(read(dir, '.claude/settings.json')), mine);

  write(dir, 'node_modules/wasgreen/bin/wasgreen.js', '');
  for (let i = 0; i < 2; i++) assert.equal(wg(dir, ['hook', 'install', '--claude', '--write', '--stop', '--command', 'npm run check']).code, 0);
  const now = JSON.parse(read(dir, '.claude/settings.json'));
  assert.equal(now.model, 'x');
  assert.equal(now.hooks.PostToolUse.length, 2, 'installing twice does not add it twice');
  assert.deepEqual(now.hooks.Stop[0].hooks[0].args, ['${CLAUDE_PROJECT_DIR}/node_modules/wasgreen/bin/wasgreen.js', 'hook', '--command', 'npm run check']);
  assert.match(wg(dir, ['hook', 'uninstall', '--claude']).err, /Would remove 3 hooks/);
  wg(dir, ['hook', 'uninstall', '--claude', '--write']);
  assert.deepEqual(JSON.parse(read(dir, '.claude/settings.json')), mine);

  write(dir, '.claude/settings.json', '{ // broken');
  r = wg(dir, ['hook', 'install', '--claude', '--write']);
  assert.equal(r.code, 2);
  assert.equal(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'), '{ // broken');
});
