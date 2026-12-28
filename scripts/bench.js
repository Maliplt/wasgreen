// How much time does wasgreen add? node scripts/bench.js [files] [existing repo]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const count = Number(process.argv[2] ?? 5000);
const bin = fileURLToPath(new URL('../bin/wasgreen.js', import.meta.url));
let dir = process.argv[3];
const made = !dir;
if (!dir) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasgreen-bench-'));
  for (let i = 0; i < count; i++) {
    const d = path.join(dir, `d${i % 100}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `f${i}.js`), `// file ${i}\n${'const x = 1; // some code\n'.repeat(20 + (i % 200))}`);
  }
  for (const a of [['init', '-q'], ['add', '.'], ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'x']]) spawnSync('git', a, { cwd: dir });
}
const time = (/** @type {string[]} */ args) => {
  const t = performance.now();
  spawnSync(process.execPath, args, { cwd: dir, stdio: 'ignore' });
  return performance.now() - t;
};
const middle = (/** @type {number[]} */ list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
const plain = middle(Array.from({ length: 7 }, () => time(['-e', '0'])));
const first = time([bin, process.execPath, '-e', '0']);
const next = middle(Array.from({ length: 7 }, () => time([bin, process.execPath, '-e', '0'])));
console.log(`${spawnSync('git', ['ls-files'], { cwd: dir, maxBuffer: 1 << 28 }).stdout.toString().trim().split('\n').length} files. Command alone: ${plain.toFixed(0)} ms. First run adds ${(first - plain).toFixed(0)} ms, later runs add ${(next - plain).toFixed(0)} ms.`);
if (made) fs.rmSync(dir, { recursive: true, force: true });
