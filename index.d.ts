/** A git repository and where you are in it. */
export interface Repo {
  root: string;
  cwd: string;
  /** cwd relative to root, with a slash at the end, or "" */
  prefix: string;
  gitDir: string;
  commonDir: string;
  sha256: boolean;
  head: string | null;
  branch: string;
  branchName: string;
  config: Record<string, string>;
}

/** The working tree, byte for byte. Paths are latin1 strings: one character per byte. */
export interface Snapshot {
  /** id of a git tree object */
  tree: string;
  files: number;
  skipped: Record<string, { size: number; mtime: number; why: 'big' | 'unreadable' | 'repo' }>;
  subs: Record<string, string>;
}

export interface Run {
  id: string;
  kind: 'run' | 'backup';
  result: 'green' | 'red' | '';
  code: number | null;
  cmd: string;
  key: string;
  cwd: string;
  branch: string;
  branchName: string;
  head: string | null;
  start: number;
  end: number;
  tree: string;
  after: string;
  during: string[];
  skipped: Snapshot['skipped'];
  subs: Record<string, string>;
  around: Record<string, string>;
  via?: string;
  paths?: string[];
  /** Backup: which worktree, '' for the main one. */
  place?: string;
}

export interface Change {
  status: string;
  path: string;
  from: string;
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
}

export interface Difference {
  changes: Change[];
  /** files that the tests write themselves */
  written: string[];
  /** changed while the green run was going */
  during: string[];
  /** too big to save, but different */
  unsaved: string[];
  subs: string[];
  same: boolean;
}

export interface Step {
  path: string;
  action: 'write' | 'create' | 'delete';
  mode: string;
  oid: string;
}

export function openRepo(cwd: string): Promise<Repo>;
/** Saves the working tree. Does not touch your index, HEAD or files. */
export function snapshot(repo: Repo, options?: { maxFile?: number }): Promise<Snapshot>;
/** Newest first. */
export function readRuns(repo: Repo): Promise<Run[]>;
export function record(
  repo: Repo,
  run: { command: string | string[]; before: Snapshot; after: Snapshot; code: number; start: number; end: number; cwd?: string; via?: string },
): Promise<{ run: Run; runs: Run[] }>;
export function compare(repo: Repo, was: Run | Snapshot, now: Snapshot, writtenByTests?: Set<string>): Promise<Difference>;
/** Plans a restore. Changes nothing. */
export function planRestore(
  repo: Repo, target: Run, now: Snapshot, options?: { only?: (path: string) => boolean; leave?: Set<string> },
): Promise<{ steps: Step[]; kept: { path: string; why: string }[] }>;
/** Writes and deletes files. Call saveBackup first if you want to be able to undo it. */
export function applyRestore(repo: Repo, steps: Step[]): Promise<{ done: Step[]; failed: { path: string; error: string }[] }>;
export function saveBackup(repo: Repo, now: Snapshot, paths: string[], command: string): Promise<Run>;
