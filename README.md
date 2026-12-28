# wasgreen

[![ci](https://github.com/Maliplt/wasgreen/actions/workflows/ci.yml/badge.svg)](https://github.com/Maliplt/wasgreen/actions/workflows/ci.yml)

It worked 20 minutes ago. What changed since?

```sh
npx wasgreen npm test
```

> Not on npm yet. Until then, run it from GitHub: `npx github:Maliplt/wasgreen npm test`.

![npm test is red, and wasgreen shows the three lines that changed since it was last green](assets/demo.svg)

(Real output of a small demo shop. Only the stack trace is cut, at `[...]`.)

Put `npx wasgreen` in front of your test command. When the tests are green, it remembers your files, committed or not. Only ignored files and very big ones are left out. When they are red, it shows what changed since they were last green. If you want the green files back, `npx wasgreen restore` brings them back.

Your index, HEAD, branches and stash are never touched. No setup, no account, no dependencies.

## The other half

Sometimes nothing changed. That is worth knowing before you spend an hour in the wrong file:

```text
wasgreen: nothing changed since it was green (20 minutes ago).
  Every file is identical (ignored files are not compared). So look at environment, time, network, or a flaky test.
  With exactly these files it was green once and red twice.
```

It also tells you when:

- you are back at a state that already failed 25 minutes ago
- the same files were red a moment ago and are green now, so a test may be flaky
- `node_modules` was installed again, `.env` was changed, or you use another Node.js version since the green run
- files changed while the tests were still running

## Commands

```text
npx wasgreen npm test             run the tests, remember green, explain red
npx wasgreen pytest -q            any command. Exit code 0 is green
npx wasgreen "npm run lint && npm test"

npx wasgreen diff [file...]       the whole diff since green. A real patch when you pipe it
npx wasgreen restore [file...]    bring the green files back
npx wasgreen undo                 take back the last restore
npx wasgreen log                  the runs so far
npx wasgreen status               how far are you from the last green?
npx wasgreen clean                forget old runs. With --all: everything
```

The output of your command, its stdin and its exit code go through unchanged. What wasgreen has to say goes to stderr, after your command is done. (If saving your files takes long, it says so before.) `--quiet` before the command hides the line on green.

A few details that you may rely on:

- **Every command has its own green.** A green `npx jest cart.test.js` does not count for `npm test`. The folder and the branch count too. On a new branch it compares with the last green run on another branch, and says so.
- **`restore` asks first.** It lists every file it would delete. It saves your present files before it starts, so `undo` works. If you save something while it asks, it stops. Files it has no copy of (ignored, or too big) are left alone.
- **Reports that your tests write are not "your change".** A file that two runs of a command wrote is left out of the count, unless it also changed between runs.
- **Ctrl+C is neither green nor red.** The same goes for a command that does not exist.

```text
$ npx wasgreen log
401e67d  just now        red    npm test  same files
c705a2f  7 seconds ago   red    npm test  2 files changed
fc206c9  21 seconds ago  red    npm test  2 files changed
8455697  20 minutes ago  green  npm test
```

## With a coding agent

The easy way: tell your agent to run `npx wasgreen npm test`. It then reads the same lines as you.

Or let a hook do it for Claude Code. This prints the settings, and writes them only with `--write`:

```sh
npx wasgreen hook install --claude
```

After a test command, the hook saves the files. When the command failed, the agent gets the "changed since it was last green" text next to the test output. With `--stop` you also get a message (you, not the agent) when it stops and the tests are red. `--command "make verify"` says which command counts, if yours is not a common test runner.

The hook cannot use lines like `npm test | tail -20`, because the exit code there is the one of `tail`. It ignores them. It also sees the files only after the run, so test reports should be in your `.gitignore`.

## How it works

1. Before your command starts, wasgreen saves the working tree (tracked, staged and new files, not ignored ones) as a git tree object. It uses its own index in `.git/wasgreen`, so files that did not change are not read again.
2. The bytes are saved as they are on disk. `git add` would convert line endings and run filters such as LFS, and then a restore could give you different bytes. So conversions are switched off for this index only.
3. Your command runs, with your terminal. If something goes wrong on our side, it still runs, and you get a note.
4. It looks at the files again, to notice what changed during the run.
5. The run is stored as one ref, `refs/wasgreen/<id>`. It points to a tree and not to a commit, so `git log --all` does not show it, and a normal `git push` does not send it.

A restore has to give back the exact bytes, so a test builds random folders (CRLF, mixed line endings, LFS and `ident` filters, UTF-16, exec bits, links, files that turn into folders), changes them, and checks that `restore` and `undo` bring back every byte. More than 180 such folders were tried on Linux.

It keeps the last 50 runs of each command on each branch, for 14 days. The last green one stays for 90 days. Change that with `git config wasgreen.keep 100` and `git config wasgreen.days 30`.

## What it costs

On [prettier](https://github.com/prettier/prettier) (9,938 files) one run used about 1.3 seconds of processor time in total, for both looks at the files, on a small cloud machine. That machine was very busy with other work, so the clock said 3.5 to 3.9 seconds, and 7.4 for the first run. Expect less on a machine that is not. `npm run bench` in this repo measures it on yours.

Files that have the same bytes in git take no extra space. If your files have CRLF on disk and LF in git, the first run saves a second copy of each: 49 MB for the same repository with CRLF. Git packs that at its next `git gc`.

## Limits

- Ignored files are not saved and not compared, build output included. Only size and time of `.env`, `.env.local`, `.env.test` and of the `node_modules` lock file are looked at, never their contents.
- A new file that is not ignored is saved into your local `.git` folder. That includes a secret you forgot to ignore. `npx wasgreen clean --all` forgets everything.
- Files above 20 MB are not saved (`git config wasgreen.maxFile 50` for 50 MB). You get a warning, and wasgreen still notices when they change.
- If a file was ignored when the tests were green, is not ignored any more, and was changed since, `restore` takes it for a new file. It is on the list of files to delete, and a copy is kept.
- For submodules it says that something changed inside, not what. It does not restore them.
- `git push --mirror` sends all refs, also these. Normal pushes don't.
- A changed line counts as two: one removed, one added. Like in git.
- It needs git. In a folder without git, your command still runs and you get a note.
- The tests ran on Linux, and with Windows builds of Node.js and git under Wine. Real Windows and macOS were not tested. The hook was tested with the JSON from the Claude Code documentation, not inside a live session.

## How is this different from ...

- **[Claude Code checkpoints](https://code.claude.com/docs/en/checkpointing) (`/rewind`)** go back to a prompt. They do not know about your tests, and do not track files changed by shell commands. Use both.
- **[lastgreen](https://www.npmjs.com/package/lastgreen)** has a similar name and answers the other question: which package, Node.js version or variable broke the tests while your code stayed the same? If wasgreen says "nothing changed", try that one.
- **[TCR](https://github.com/murex/TCR)** (test && commit || revert) commits when green and throws your change away when red. That is a way of working. wasgreen only watches.
- **[JetBrains Local History](https://www.jetbrains.com/help/idea/local-history.html)** labels test runs and can go back. If you live in that IDE, you may not need this.
- **WIP commits** can do the same, if you remember to make one each time the tests are green.
- **[hunkdiet](https://www.npmjs.com/package/hunkdiet)** goes on where wasgreen stops: it runs your tests with parts of the change until it finds the lines that break them. If it is installed, wasgreen shows you the command.

## Licence

MIT
