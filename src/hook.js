// The hook for Claude Code. Input and output follow
// https://code.claude.com/docs/en/hooks (PostToolUse, PostToolUseFailure, Stop).
import fs from 'node:fs';
import path from 'node:path';
import { explain } from './explain.js';
import { openRepo } from './git.js';
import { record } from './index.js';
import { viewLines } from './report.js';
import { snapshot, surroundings } from './snapshot.js';
import { commandKey, readRuns } from './store.js';
import { UserError, paint } from './util.js';

const TEST = [
  /^(npm|pnpm|yarn|bun) (run |run-script )?(t|tst|test)([:-][\w:-]*)?( |$)/,
  /^((npx|pnpx|bunx|pnpm|yarn|pnpm exec|yarn exec|npm exec)( --?\S+)* )?(vitest|jest|mocha|ava|tap|jasmine|karma start)( |$)/,
  /^((npx|pnpm|yarn|bunx) )?(playwright test|cypress run)( |$)/,
  /^node (--\S+ )*--test( |$)/,
  /^((python3?|uv run|poetry run|pipenv run|uv run python) (-m )?)?(pytest|unittest|tox|nox)( |$)/,
  /^(go|cargo|dotnet|swift|deno|mix|flutter|dart|zig build|bazel) test( |$)/,
  /^cargo nextest run( |$)/,
  /^(\.\/)?(mvnw?|gradlew?)( \S+)* (test|check|verify)( |$)/,
  /^(make|just|task) (test|check)( |$)/,
  /^((bundle exec|bin\/rails|rails|rake) )?(rspec|test|phpunit|\.\/vendor\/bin\/phpunit|vendor\/bin\/phpunit)( |$)/,
];

/**
 * Finds the test command in a line that an agent typed. Returns null when the
 * exit code would not tell whether the tests passed (pipes, "||", ";").
 * @param {string} line @param {string[]} [extra] more commands that count
 * @returns {{cmd:string, dir:string}|null}
 */
export function testCommand(line, extra = []) {
  let s = line.trim();
  let dir = '';
  const cd = /^cd ("[^"$`]*"|'[^']*'|[^\s"'$`;&|]+) && /.exec(s);
  if (cd) {
    dir = cd[1].replace(/^(["'])(.*)\1$/, '$2');
    s = s.slice(cd[0].length);
  }
  s = s.replace(/\s+(2>&1|2?>\s*\/dev\/null|&>\s*\/dev\/null)/g, '').trim();
  if (/[|;&<>\n`]|\$\(/.test(s)) return null;
  const bare = s.replace(/^((?:env )?(?:[A-Za-z_]\w*=\S* )+)/, '');
  if (/^((npx|pnpm|yarn|bunx)( -\S+)* )?wasgreen( |$)/.test(bare)) return null; // it reports by itself
  const wanted = extra.map(commandKey);
  if (wanted.length ? !wanted.includes(commandKey(s)) : !TEST.some((re) => re.test(bare)) || / --(watch|help|version|listTests|collect-only|list)( |=|$)/.test(`${bare} `)) return null;
  return { cmd: s, dir };
}

/**
 * @param {string} input the JSON from Claude Code @param {{commands?:string[]}} [opts]
 * @returns {Promise<object|null>} what to print, or null for nothing
 */
export async function handleHook(input, { commands = [] } = {}) {
  let e;
  try {
    e = JSON.parse(input);
  } catch {
    throw new UserError('"wasgreen hook" reads hook JSON from stdin. To install it: npx wasgreen hook install --claude');
  }
  const event = e.hook_event_name;
  const p = paint(false);
  if (event === 'Stop') {
    if (e.stop_hook_active) return null;
    const repo = await openRepo(e.cwd || process.cwd());
    const runs = await readRuns(repo);
    const last = runs.find((r) => r.kind === 'run' && r.branch === repo.branch);
    if (!last || last.result !== 'red') return null;
    const now = await snapshot(repo);
    const view = await explain(repo, runs, { ...now, around: surroundings(repo) }, { ...last, patchLines: 0 });
    if (view.kind === 'no-green') return null;
    // A message for the person. It does not make the agent go on.
    return { systemMessage: [`"${last.cmd}" was red in its last run.`, ...viewLines(view, { p, maxLines: 0, red: false })].join('\n').slice(0, 4000) };
  }
  if (event !== 'PostToolUse' && event !== 'PostToolUseFailure') return null;
  if (e.tool_name !== 'Bash' && e.tool_name !== 'PowerShell') return null;
  const found = testCommand(String(e.tool_input?.command ?? ''), commands);
  if (!found || e.tool_input?.run_in_background || e.is_interrupt) return null;
  let code = 0;
  if (event === 'PostToolUseFailure' || typeof e.tool_response === 'string') {
    const text = String(e.error ?? e.tool_response ?? '');
    const m = /^(?:Error: )?Exit code (\d+)/.exec(text);
    // Not started, stopped or timed out: that says nothing about the tests.
    if (!m || /Command timed out after/.test(text)) return null;
    code = Number(m[1]);
    if (code === 126 || code === 127 || code === 130 || code === 143 || code === 137) return null;
  } else if (e.tool_response?.interrupted) return null;

  const cwd = path.resolve(e.cwd || process.cwd(), found.dir);
  const repo = await openRepo(cwd);
  const state = await snapshot(repo);
  const end = Date.now();
  const { run, runs } = await record(repo, { command: found.cmd, before: state, after: state, code, start: end - (Number(e.duration_ms) || 0), end, via: 'hook' });
  if (code === 0) return null;
  const view = await explain(repo, runs, run, { ...run, self: run, patchLines: 60 });
  if (view.kind === 'no-green') return null;
  const text = viewLines(view, { p, maxLines: 60, now: end }).join('\n').trimEnd();
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text.slice(0, 9000) } };
}

/** @param {string} root @param {{commands?:string[], stop?:boolean}} opts */
export function claudeConfig(root, { commands = [], stop = false } = {}) {
  const extra = commands.flatMap((c) => ['--command', c]);
  const local = fs.existsSync(path.join(root, 'node_modules', 'wasgreen', 'bin', 'wasgreen.js'));
  // node plus a script path works everywhere. A .cmd shim cannot be started without a shell.
  const run = local
    ? { type: 'command', command: 'node', args: ['${CLAUDE_PROJECT_DIR}/node_modules/wasgreen/bin/wasgreen.js', 'hook', ...extra], timeout: 60 }
    : { type: 'command', command: ['npx -y wasgreen hook', ...extra.map((a) => (/^[\w-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`))].join(' '), timeout: 60 };
  /** @type {Record<string, object[]>} */
  const hooks = {
    PostToolUse: [{ matcher: 'Bash|PowerShell', hooks: [run] }],
    PostToolUseFailure: [{ matcher: 'Bash|PowerShell', hooks: [run] }],
  };
  if (stop) hooks.Stop = [{ hooks: [run] }];
  return { hooks };
}

const isOurs = (/** @type {any} */ h) => /\bwasgreen(\.js)?\b/.test([h?.command, ...(h?.args ?? [])].join(' ')) && /\bhook\b/.test([h?.command, ...(h?.args ?? [])].join(' '));

/** Settings without our hooks. @param {any} settings */
export function withoutHooks(settings) {
  const out = structuredClone(settings);
  let removed = 0;
  for (const [event, groups] of Object.entries(out.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    out.hooks[event] = groups.flatMap((g) => {
      if (!Array.isArray(g?.hooks)) return [g];
      const hooks = g.hooks.filter((/** @type {any} */ h) => !isOurs(h));
      removed += g.hooks.length - hooks.length;
      return hooks.length || !g.hooks.length ? [{ ...g, hooks }] : [];
    });
    if (!out.hooks[event].length) delete out.hooks[event];
  }
  if (out.hooks && removed && !Object.keys(out.hooks).length) delete out.hooks;
  return { settings: out, removed };
}

/** @param {any} settings @param {{hooks:Record<string,object[]>}} config */
export function withHooks(settings, config) {
  const out = withoutHooks(settings).settings;
  out.hooks ??= {};
  for (const [event, groups] of Object.entries(config.hooks)) out.hooks[event] = [...(out.hooks[event] ?? []), ...groups];
  return out;
}

/** @param {string} root */
export function readSettings(root) {
  const file = path.join(root, '.claude', 'settings.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    // Anything else (a lock, no rights) must not look like "no settings yet": they would be overwritten.
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw new UserError(`could not read ${file}, so I left it alone.`, /** @type {Error} */ (e).message);
    return { file, settings: {}, exists: false };
  }
  try {
    const settings = JSON.parse(text.replace(/^\uFEFF/, '') || '{}');
    if (settings && typeof settings === 'object' && !Array.isArray(settings)) return { file, settings, exists: true };
  } catch {}
  throw new UserError(`${file} is not valid JSON, so I left it alone.`);
}
