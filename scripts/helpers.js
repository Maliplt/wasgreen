import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WIN = process.platform === 'win32';
/** Some programs behave differently under Wine than on real Windows. */
export const WINE = WIN && (Boolean(process.env.WINEPREFIX) || fs.existsSync('Z:\\usr\\lib\\wine'));
export const BIN = fileURLToPath(new URL('../bin/wasgreen.js', import.meta.url));
export const NODE = process.execPath;

const env = () => {
  const e = { ...process.env, GIT_CONFIG_GLOBAL: path.join(os.tmpdir(), 'wasgreen-no-such-config'), GIT_CONFIG_NOSYSTEM: '1', NO_COLOR: '1' };
  for (const k of ['WASGREEN_QUIET', 'FORCE_COLOR', 'GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'NODE_TEST_CONTEXT']) delete e[k];
  return e;
};

/** A temp folder that is removed after the test. @param {import('node:test').TestContext} t */
export function tmp(t, name = 'wasgreen ışık klasörü ') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch (e) {
      if (!WIN) throw e; // a virus scanner or Wine may still hold a file
    }
  });
  return dir;
}

export function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: env(), maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.toString();
}

/** @param {import('node:test').TestContext} t */
export function repo(t, { config = {}, commit = false } = {}) {
  const dir = tmp(t);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [k, v] of Object.entries({ 'user.name': 'test', 'user.email': 'test@example.invalid', 'core.autocrlf': 'false', ...config })) git(dir, 'config', k, v);
  if (commit) git(dir, 'commit', '-q', '--allow-empty', '-m', 'start');
  return dir;
}

export function write(dir, name, data = '') {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
export const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

export function wg(cwd, args, { input, extra = {} } = {}) {
  const r = spawnSync(NODE, [BIN, ...args], { cwd, input: input ?? '', env: { ...env(), ...extra }, maxBuffer: 1 << 28 });
  return { code: r.status, signal: r.signal, out: r.stdout.toString(), err: r.stderr.toString() };
}
export const wgSpawn = (cwd, args, opts = {}) => spawn(NODE, [BIN, ...args], { cwd, env: env(), ...opts });

/** A "test suite": green if the file "ok" says yes. */
export const CHECK = [NODE, '-e', 'process.exit(require("fs").readFileSync("ok","utf8").trim()==="yes"?0:1)'];
export const setOk = (dir, yes) => write(dir, 'ok', yes ? 'yes\n' : 'no\n');
export const log = (dir, ...more) => JSON.parse(wg(dir, ['log', '--json', ...more]).out);
export const diffJson = (dir, ...more) => JSON.parse(wg(dir, ['diff', '--json', ...more]).out);
