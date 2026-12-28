// Builds a small shop with tests in a temp folder, for the picture in the README.
//   node scripts/demo.js green         prints the folder; the tests are green there
//   node scripts/demo.js red <folder>  two edits, then the tests again (wait a while in between)
//   node scripts/demo.js same <folder> puts the files back and breaks something outside of them
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/wasgreen.js', import.meta.url));
const [step, folder] = process.argv.slice(2);
const dir = folder ?? fs.mkdtempSync(path.join(os.tmpdir(), 'wasgreen-demo-'));
const put = (/** @type {string} */ f, /** @type {string} */ s) => (fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }), fs.writeFileSync(path.join(dir, f), s));
const run = (/** @type {string[]} */ ...args) => spawnSync(process.execPath, [bin, ...args], { cwd: dir, stdio: 'inherit', env: { ...process.env, SHOP_RATES: process.env.SHOP_RATES ?? '1' } });

const cart = `import { discount } from './discount.js';

export function total(items) {
  let sum = 0;
  for (const item of items) {
    sum += item.price * item.qty;
  }
  return discount(sum);
}
`;
const discount = `export function discount(sum) {
  return sum > 100 ? sum * 0.9 : sum;
}
`;
if (step === 'green') {
  put('package.json', JSON.stringify({ name: 'shop', type: 'module', private: true, scripts: { test: 'node --test --test-reporter=dot' } }, null, 2));
  put('src/cart.js', cart);
  put('src/discount.js', discount);
  put('test/cart.test.js', `import assert from 'node:assert/strict';
import test from 'node:test';
import { total } from '../src/cart.js';

test('adds up', () => assert.equal(total([{ price: 20, qty: 2 }]), 40));
test('discount above 100', () => assert.equal(total([{ price: 100, qty: 2 }]), 180));
test('the rate service answers', () => assert.equal(process.env.SHOP_RATES, '1'));
`);
  spawnSync('git', ['init', '-q'], { cwd: dir });
  run('npm', 'test');
  console.log(dir);
} else if (step === 'red') {
  put('src/cart.js', cart.replace('  let sum = 0;\n', '  let sum = 0;\n  items = items.filter((i) => i.qty > 0);\n'));
  put('src/discount.js', discount.replace('sum > 100', 'sum >= 100').replace('0.9', '0.8'));
  run('npm', 'test');
} else if (step === 'same') {
  put('src/cart.js', cart);
  put('src/discount.js', discount);
  process.env.SHOP_RATES = '0';
  run('npm', 'test');
}
