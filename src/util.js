import path from 'node:path';

export const WIN = process.platform === 'win32';

/** A problem the user can fix. Shown as one line, without a stack trace. */
export class UserError extends Error {
  /** @param {string} message @param {string} [hint] */
  constructor(message, hint = '') {
    super(message);
    this.hint = hint;
  }
}

// Paths travel through the program as latin1 strings: one character is one
// byte. So file names that are not valid UTF-8 survive.
/** @param {string} raw */
export const toText = (raw) => Buffer.from(raw, 'latin1').toString('utf8');
/** @param {string} text */
export const toRaw = (text) => Buffer.from(text, 'utf8').toString('latin1');

/** The path to give to node:fs. @param {string} root @param {string} raw @returns {string|Buffer} */
export function fsPath(root, raw) {
  const text = toText(raw);
  if (WIN) return path.join(root, text);
  if (toRaw(text) === raw) return `${root}/${text}`;
  return Buffer.concat([Buffer.from(`${root}/`), Buffer.from(raw, 'latin1')]);
}

/** @param {number} n @param {string} one @param {string} [many] */
export const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** @param {number} ms */
export function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return 'just now';
  if (s < 90) return `${s} seconds ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** @param {number} bytes */
export const size = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(bytes < 10485760 ? 1 : 0)} MB`);

/** @param {NodeJS.WriteStream} stream */
export function useColor(stream, env = process.env) {
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '') return env.FORCE_COLOR !== '0' && env.FORCE_COLOR !== 'false';
  if (env.NO_COLOR || env.TERM === 'dumb') return false;
  return Boolean(stream.isTTY);
}

/** @param {boolean} on */
export function paint(on) {
  const c = (/** @type {number} */ a, /** @type {number} */ b) => (/** @type {string} */ s) => (on && s ? `\x1b[${a}m${s}\x1b[${b}m` : s);
  return { bold: c(1, 22), dim: c(2, 22), red: c(31, 39), green: c(32, 39), yellow: c(33, 39), cyan: c(36, 39) };
}

/** Control characters in file names and source lines must not reach the terminal. @param {string} s */
export const clean = (s) => s.replace(/[\x00-\x08\x0a-\x1f\x7f\x80-\x9f]/g, (ch) => (ch === '\r' ? '' : '?'));
