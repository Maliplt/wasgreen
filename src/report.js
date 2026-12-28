import { ago, clean, plural, size, toText } from './util.js';

const show = (/** @type {string} */ raw) => clean(toText(raw));

/** @param {string[]} list @param {number} max */
const some = (list, max = 4) => list.slice(0, max).map(show).join(', ') + (list.length > max ? ` and ${list.length - max} more` : '');

/** @param {import('./compare.js').Count[]} counts */
export function total(counts) {
  let add = 0;
  let del = 0;
  for (const c of counts) {
    if (c.eolOnly) continue;
    add += c.add ?? 0;
    del += c.del ?? 0;
  }
  return { add, del, lines: add + del, files: counts.length };
}

/** "14 lines in 2 files (+9 -5)" @param {import('./compare.js').Count[]} counts */
export function amount(counts) {
  const t = total(counts);
  if (!t.lines) return plural(t.files, 'file');
  return `${plural(t.lines, 'line')} in ${plural(t.files, 'file')} (+${t.add} -${t.del})`;
}

/**
 * One line per changed file.
 * @param {import('./compare.js').Change[]} changes @param {import('./compare.js').Count[]} counts
 * @param {ReturnType<typeof import('./util.js').paint>} p @param {number} [max]
 */
export function fileList(changes, counts, p, max = 10) {
  const names = changes.map((c) => (c.status === 'R' ? `${show(c.from)} -> ${show(c.path)}` : show(c.path)));
  const wide = Math.min(48, Math.max(0, ...names.slice(0, max).map((n) => n.length)));
  const out = changes.slice(0, max).map((c, i) => {
    const n = counts[i];
    const word = { A: 'new    ', D: 'deleted', R: 'renamed', T: 'type   ' }[c.status] ?? 'changed';
    const notes = [];
    if (n.eolOnly) notes.push('only the line endings');
    else if (n.add === null) notes.push('binary');
    else {
      if (n.add) notes.push(p.green(`+${n.add}`));
      if (n.del) notes.push(p.red(`-${n.del}`));
      if (c.status === 'A' && !n.add) notes.push('empty');
    }
    if (c.status !== 'A' && c.status !== 'D' && c.oldMode !== c.newMode) {
      if (c.newMode === '100755') notes.push('now executable');
      else if (c.oldMode === '100755') notes.push('no longer executable');
    }
    return `  ${word}  ${names[i].padEnd(wide)}  ${notes.join(' ')}`.trimEnd();
  });
  if (changes.length > max) out.push(`  ... and ${plural(changes.length - max, 'more file')}`);
  return out;
}

/** Things that are worth a line, but are not part of the count. @param {import('./compare.js').Difference} diff */
function asides(diff) {
  const out = [];
  if (diff.unsaved.length) out.push(`Not saved (too big, or a repository of its own), but different now: ${some(diff.unsaved)}`);
  if (diff.subs.length) out.push(`Something changed inside ${diff.subs.length > 1 ? 'the submodules' : 'the submodule'} ${some(diff.subs)}`);
  if (diff.during.length) out.push(`Changed while the green run was still going: ${some(diff.during)}`);
  return out;
}

/**
 * @param {import('./explain.js').View} view
 * @param {{p:ReturnType<typeof import('./util.js').paint>, now?:number, maxLines?:number, width?:number, hunkdiet?:boolean, prefix?:string, hints?:boolean, red?:boolean}} opts
 * @returns {string[]}
 */
export function viewLines(view, { p, now = Date.now(), maxLines = 40, width = 160, hunkdiet = false, prefix = 'wasgreen: ', hints = true, red = true }) {
  const out = [];
  const when = (/** @type {import('./store.js').Run} */ r) => ago(now - r.end);
  const { green, diff } = view;
  const say = (/** @type {string} */ s) => p.bold(`${prefix}${s}`);

  if (!green || !diff) {
    out.push(say(red ? 'red, and this command has no green run yet, so there is nothing to compare with.' : 'this command has no green run yet.'));
    if (view.other) out.push(`  ${clean(view.other.cmd)} was green ${when(view.other)}. To compare with that: npx wasgreen diff --at ${view.other.id}`);
  } else if (view.kind === 'same') {
    const place = view.otherBranch ? ` on ${clean(view.green?.branchName ?? '')}` : '';
    out.push(say(red ? `nothing changed since it was green (${when(green)}${place}).` : `same files as when it was last green (${when(green)}${place}).`));
    if (red) {
      out.push(`  Every file is identical${diff.written.length ? `, except what your tests write themselves (${some(diff.written)})` : ''} (ignored files are not compared). So look at environment, time, network, or a flaky test.`);
      for (const a of view.around) out.push(`  ${p.yellow('!')} ${clean(a)}`);
      if (view.commits) out.push(`  HEAD moved by ${plural(view.commits, 'commit')}, but the files are the same.`);
      if (view.here.red > 1) out.push(`  With exactly these files it was green ${times(view.here.green)} and red ${times(view.here.red)}.`);
      else if (!view.around.length) out.push('  Run it again: if it is green now, it is flaky.');
    }
  } else {
    const where = view.otherBranch ? `, on ${clean(green.branchName)}` : '';
    const what = diff.changes.length ? amount(view.counts) : 'no saved file';
    const commits = view.commits ? `, ${plural(view.commits, 'commit')}` : '';
    out.push(say(`changed since it was last green (${when(green)}${where}): ${what}${commits}`));
    if (red && view.around.length) out.push(...view.around.map((a) => `  ${p.yellow('!')} also: ${clean(a)}`));
    out.push(...asides(diff).map((a) => `  ${p.yellow('!')} ${a}`));
    if (diff.changes.length) out.push(...body(view, p, maxLines, width));
  }
  if (red && view.seenRed) out.push(p.yellow(`  You are back at a state that already failed ${when(view.seenRed)}.`));
  if (hints && view.kind === 'changed' && diff?.changes.length) {
    const shell = /[|&;<>]/.test(view.cmd) ? `"${view.cmd}"` : view.cmd;
    out.push(p.dim(`  all of it: npx wasgreen diff    go back: npx wasgreen restore${hunkdiet ? `    find the line: npx hunkdiet blame -- ${clean(shell)}` : ''}`));
  }
  return out;
}

const times = (/** @type {number} */ n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** The file list and as much of the diff as fits. @param {import('./explain.js').View} view @param {ReturnType<typeof import('./util.js').paint>} p @param {number} maxLines @param {number} width */
function body(view, p, maxLines, width) {
  const changes = view.diff?.changes ?? [];
  const out = [];
  const texts = changes.map((c) => view.patches.get(c.path) ?? []);
  let left = maxLines;
  /** @type {string[]} */
  const parts = [];
  let shown = 0;
  // Small changes first: they are easy to read, and one big file must not push them out.
  const order = changes.map((_, i) => i).filter((i) => texts[i].length).sort((a, b) => texts[a].length - texts[b].length || a - b);
  const take = new Map();
  for (const i of order) {
    const n = texts[i].length <= left ? texts[i].length : left >= 6 ? left : 0;
    if (n) take.set(i, n);
    left -= n;
  }
  for (const i of [...take.keys()].sort((a, b) => a - b)) {
    const c = changes[i];
    const n = take.get(i);
    parts.push('', `  ${p.bold(show(c.path))}`);
    for (const line of texts[i].slice(0, n)) {
      let l = clean(line.replace(/\r$/, '')).replace(/\t/g, '  ');
      if (l.length > width) l = `${l.slice(0, width - 3)}...`;
      const hunk = /^(@@ .*? @@)/.exec(l);
      parts.push(`  ${hunk ? p.cyan(l) : l[0] === '+' ? p.green(l) : l[0] === '-' ? p.red(l) : l}`);
    }
    if (n < texts[i].length) parts.push(p.dim(`  ... ${plural(texts[i].length - n, 'more line')}: npx wasgreen diff${quote(show(c.path))}`));
    shown++;
  }
  // With one or two files in full view the list would only say it twice.
  const full = shown === changes.length && changes.every((c) => c.status === 'M' && c.oldMode === c.newMode);
  if (!full || changes.length > 1) out.push(...fileList(changes, view.counts, p));
  out.push(...parts);
  const left2 = changes.filter((c, i) => texts[i].length && !take.has(i)).length;
  if (left2 && shown) out.push(p.dim(`  ... ${plural(left2, 'more file')} not shown here`));
  if (parts.length) out.push('');
  return out;
}

/** For a command to copy. A name that a shell could run ("$(...)") is left out. @param {string} s */
const quote = (s) => (/["$`\\%!]/.test(s) ? '' : /[\s'&|;()<>*?[\]{}#~^]/.test(s) || s.startsWith('-') ? ` "${s}"` : ` ${s}`);

/** @param {Record<string,import('./snapshot.js').Skipped>} skipped @param {Record<string,import('./snapshot.js').Skipped>} [before] */
export function skippedLine(skipped, before = {}) {
  const list = Object.entries(skipped).filter(([p]) => !before[p]);
  if (!list.length) return '';
  return `not saved: ${list.slice(0, 3).map(([p, s]) => `${show(p)} (${s.why === 'big' ? size(s.size) : s.why === 'repo' ? 'another git repository' : 'cannot be read'})`).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''}. "restore" cannot bring ${list.length > 1 ? 'them' : 'it'} back. Add ${list.length > 1 ? 'them' : 'it'} to .gitignore, or raise the limit: git config wasgreen.maxFile 50 (MB).`;
}
export { show, some };
