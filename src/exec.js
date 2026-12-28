import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WIN } from './util.js';

/** Quotes one argument for a Windows program (the CommandLineToArgvW rules). @param {string} a */
export function quoteWinArg(a) {
  if (a !== '' && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

const META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * A command line for cmd.exe. A .cmd shim is parsed twice by cmd, so its
 * arguments are escaped twice.
 * @param {string} file @param {string[]} args @param {boolean} shim
 */
export function cmdLine(file, args, shim) {
  const esc = (/** @type {string} */ a) => {
    let s = quoteWinArg(a).replace(META, '^$1');
    if (shim) s = s.replace(META, '^$1');
    return s;
  };
  return [quoteWinArg(file).replace(META, '^$1'), ...args.map(esc)].join(' ');
}

/** @param {string} name @param {string} cwd @param {NodeJS.ProcessEnv} env */
function findOnWindows(name, cwd, env) {
  const exts = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const dirs = /[\\/]/.test(name) ? [cwd] : [cwd, ...(env[pathKey] ?? '').split(';').filter(Boolean)];
  for (const dir of dirs) {
    const full = path.resolve(dir, name);
    const tries = path.extname(name) ? [full, ...exts.map((e) => full + e)] : exts.map((e) => full + e);
    for (const t of tries) {
      try {
        if (fs.statSync(t).isFile()) return t;
      } catch {}
    }
  }
  return null;
}

/** One quoted argument like "npm test && npm run lint" is a shell line. @param {string[]} command @param {string} cwd */
const isShellLine = (command, cwd) => command.length === 1 && /[\s|&;<>()$`"'*?~%]/.test(command[0]) && !fs.existsSync(path.resolve(cwd, command[0]));

/**
 * @param {string[]} command @param {string} cwd @param {NodeJS.ProcessEnv} env
 * @returns {{file:string, args:string[], options:import('node:child_process').SpawnOptions}|null}
 */
export function plan(command, cwd, env) {
  const cmd = env.ComSpec || env.COMSPEC || 'cmd.exe';
  if (isShellLine(command, cwd)) {
    if (!WIN) return { file: '/bin/sh', args: ['-c', command[0]], options: {} };
    return { file: cmd, args: ['/d', '/s', '/c', `"${command[0]}"`], options: { windowsVerbatimArguments: true } };
  }
  const [name, ...args] = command;
  if (!WIN) return { file: name, args, options: {} };
  const found = findOnWindows(name, cwd, env);
  if (found && !/\.(cmd|bat)$/i.test(found)) return { file: found, args, options: {} };
  // Not a file: "echo" and "dir" are built into cmd.
  if (!found && !/^(echo|dir|type|exit|call|copy|del|move|ren|set|ver|vol|cd|md|rd|mkdir|rmdir)$/i.test(name)) return null;
  const line = cmdLine(found ?? name, args, Boolean(found));
  return { file: cmd, args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
}

/** The command as you would type it. @param {string[]} command */
export function showCommand(command) {
  if (command.length === 1) return command[0];
  return command.map((a) => (/^[\w./:=@,+\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)).join(' ');
}

/**
 * @typedef {{code:number, signal:NodeJS.Signals|null, interrupted:boolean, missing:string}} Result
 * Runs a command with your terminal: same stdin, stdout, stderr and signals.
 * @param {string[]} command @param {string} cwd @returns {Promise<Result>}
 */
export function runThrough(command, cwd) {
  return new Promise((resolve) => {
    const how = plan(command, cwd, process.env);
    if (!how) return resolve({ code: 127, signal: null, interrupted: false, missing: command[0] });
    let interrupted = false;
    /** @type {import('node:child_process').ChildProcess|undefined} */
    let child;
    const running = () => child && child.exitCode === null && child.signalCode === null;
    // Ctrl+C reaches the command by itself, because it shares our terminal. We
    // only have to stay alive until it is done. Without a terminal, pass it on.
    const onInt = () => {
      interrupted = true;
      if (!process.stdin.isTTY && !process.stdout.isTTY && !process.stderr.isTTY) setTimeout(() => running() && child?.kill('SIGINT'), 300).unref();
    };
    const pass = (/** @type {NodeJS.Signals} */ sig) => {
      interrupted = true;
      if (running()) child?.kill(sig);
    };
    /** @type {NodeJS.Signals[]} */
    const passed = WIN ? ['SIGTERM', 'SIGBREAK'] : ['SIGTERM', 'SIGHUP', 'SIGQUIT'];
    process.on('SIGINT', onInt);
    for (const s of passed) process.on(s, pass);
    const stop = () => {
      process.off('SIGINT', onInt);
      for (const s of passed) process.off(s, pass);
    };
    let done = false;
    const finish = (/** @type {Result} */ r) => {
      if (done) return;
      done = true;
      stop();
      resolve(r);
    };
    try {
      child = spawn(how.file, how.args, { ...how.options, cwd, stdio: 'inherit' });
    } catch (e) {
      return finish({ code: 126, signal: null, interrupted, missing: `${command[0]} (${/** @type {Error} */ (e).message})` });
    }
    child.on('error', (e) => {
      const code = /** @type {NodeJS.ErrnoException} */ (e).code;
      finish({ code: code === 'ENOENT' ? 127 : 126, signal: null, interrupted, missing: code === 'ENOENT' ? command[0] : `${command[0]} (${code})` });
    });
    child.on('exit', (code, signal) => {
      // 0xC000013A: a Windows program that was stopped with Ctrl+C.
      if (signal === 'SIGINT' || signal === 'SIGTERM' || signal === 'SIGHUP' || code === 0xc000013a) interrupted = true;
      finish({ code: code ?? 128 + (os.constants.signals[/** @type {NodeJS.Signals} */ (signal)] ?? 0), signal, interrupted, missing: '' });
    });
  });
}

/** Ends this process the way the command ended. @param {Result} r */
export function exitLike(r) {
  if (r.signal && !WIN) {
    process.kill(process.pid, r.signal);
    setTimeout(() => process.exit(r.code), 200);
    return;
  }
  process.exitCode = r.code;
}
