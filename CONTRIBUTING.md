# Contributing

If wasgreen said "nothing changed" and something had changed, or a file did not come back exactly, please open an issue. Those are the bugs that matter most.

```sh
npm test               # everything
FUZZ=60 npm test       # more random trees
npm run bench          # how much time it adds, on 5000 files
```

There is no build step and nothing to install. The code is plain JavaScript with JSDoc types.

Where things are: `src/snapshot.js` saves the files, `src/store.js` keeps the history in git refs, `src/compare.js` and `src/explain.js` work out what is different, `src/report.js` writes the text, `src/restore.js` puts files back, `src/exec.js` runs your command, `src/hook.js` is the Claude Code hook.

Set `WASGREEN_DEBUG=1` to see stack traces.

The picture in the README is real output: `node scripts/demo.js green`, then `node scripts/demo.js red <folder>` some time later.
