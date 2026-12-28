import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { UserError, toText } from './util.js';

const SCOPED = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX|NAMESPACE|EXTERNAL_DIFF|DIFF_OPTS|LITERAL_PATHSPECS|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS|ATTR_SOURCE|TRACE\w*)$/;

/** The environment without variables that tie git to one repository. */
export function cleanEnv(env = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!SCOPED.test(k)) out[k] = v;
  return out;
}

const CONFIG = ['core.fsmonitor=false', 'core.longpaths=true', 'core.safecrlf=false', 'core.quotepath=false', 'core.splitIndex=false', 'gc.auto=0'].flatMap((c) => ['-c', c]);

export class GitError extends Error {
  /** @param {string} message @param {string} stderr */
  constructor(message, stderr) {
    super(message);
    this.stderr = stderr;
  }
}

/**
 * @param {string[]} args
 * @param {{cwd:string, input?:string|Buffer, env?:Record<string,string>, ok?:number[]}} opts
 * @returns {Promise<{code:number, buf:Buffer, out:string}>} `out` is latin1: one character per byte
 */
export function git(args, { cwd, input, env = {}, ok = [0] }) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...CONFIG, ...args], {
      cwd,
      env: { ...cleanEnv(), LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    /** @type {Buffer[]} */
    const out = [];
    /** @type {Buffer[]} */
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => {
      const missing = /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT' && fs.existsSync(cwd);
      reject(missing ? new UserError('git was not found.', 'Install git and make sure it is on your PATH.') : e);
    });
    child.on('close', (code) => {
      const buf = Buffer.concat(out);
      if (ok.includes(code ?? -1)) return resolve({ code: code ?? -1, buf, get out() { return buf.toString('latin1'); } });
      const text = Buffer.concat(err).toString('utf8').trim();
      reject(new GitError(`git ${args.find((a) => !a.startsWith('-')) ?? ''} failed: ${text.split('\n')[0]}`, text));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(typeof input === 'string' ? Buffer.from(input, 'latin1') : input);
  });
}

/**
 * @typedef {{root:string, cwd:string, prefix:string, gitDir:string, commonDir:string, sha256:boolean,
 *   head:string|null, branch:string, branchName:string, config:Record<string,string>}} Repo
 */

/** @param {string} cwd @returns {Promise<Repo>} */
export async function openRepo(cwd) {
  const top = git(['rev-parse', '--show-toplevel', '--show-prefix', '--absolute-git-dir', '--git-common-dir', '--show-object-format'], { cwd });
  const rest = [
    git(['symbolic-ref', '-q', 'HEAD'], { cwd, ok: [0, 1, 128] }),
    git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd, ok: [0, 1, 128] }),
    git(['config', '--get-regexp', '^(core\\.(filemode|symlinks|ignorecase|precomposeunicode|trustctime|checkstat)|wasgreen\\..*)$'], { cwd, ok: [0, 1, 128] }),
  ];
  for (const p of rest) p.catch(() => {});
  let info;
  try {
    info = await top;
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    if (/dubious ownership/.test(err.stderr)) throw new UserError('git refuses to read this repository (dubious ownership).', err.stderr.split('\n').pop()?.trim());
    throw new UserError('this folder is not inside a git repository.', 'wasgreen keeps your green states in git. Run "git init" first (no commit needed).');
  }
  const [root, prefix, gitDir, common, format] = toText(info.out).split('\n');
  const [sym, head, conf] = await Promise.all(rest);
  const ref = toText(sym.out).trim();
  /** @type {Record<string,string>} */
  const config = {};
  for (const line of conf.out.split('\n')) if (line) config[line.split(' ')[0]] = line.slice(line.indexOf(' ') + 1);
  const dir = path.resolve(gitDir);
  return {
    root: path.resolve(root), cwd, prefix, gitDir: dir,
    commonDir: path.resolve(cwd, common),
    sha256: format === 'sha256',
    head: head.code === 0 ? head.out.trim() : null,
    // Two worktrees can both have a detached HEAD, but never the same branch.
    branch: ref || `detached:${path.basename(dir)}`,
    branchName: ref ? ref.replace(/^refs\/heads\//, '') : 'detached HEAD',
    config,
  };
}

/** Runs git and lets it use the terminal (colours, pager). @param {string[]} args @param {string} cwd @returns {Promise<number>} */
export function gitInherit(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', '-c', 'core.whitespace=cr-at-eol', ...args], { cwd, env: cleanEnv(), stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** Reads blobs with one process. @param {Repo} repo @param {string[]} names @returns {Promise<(Buffer|null)[]>} */
export async function readObjects(repo, names) {
  if (!names.length) return [];
  const { buf } = await git(['cat-file', '--batch'], { cwd: repo.root, input: `${names.join('\n')}\n` });
  /** @type {(Buffer|null)[]} */
  const out = [];
  let at = 0;
  for (let i = 0; i < names.length; i++) {
    const eol = buf.indexOf(10, at);
    const head = buf.toString('latin1', at, eol);
    const m = / (?:blob|tree|commit|tag) (\d+)$/.exec(head);
    at = eol + 1;
    if (!m) out.push(null);
    else {
      out.push(buf.subarray(at, at + Number(m[1])));
      at += Number(m[1]) + 1;
    }
  }
  return out;
}
