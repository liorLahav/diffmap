import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checksFor } from '../src/checks.ts';

test('checks report only problems the change made (added lines), incl. copy-paste', async () => {
  process.env.DIFFMAP_SEMGREP = 'off'; // no network in tests
  const wt = mkdtempSync(join(tmpdir(), 'dm-wt-')); // no biome.json: default rules
  const block = Array.from({ length: 8 }, (_, i) => `  total += items[${i}].price * items[${i}].qty;`).join('\n');
  const a = `let a = 1;\nconsole.log(a);\nif (a == 1) { console.log(a); }\nexport function f(items) {\n  let total = 0;\n${block}\n  return total;\n}\n`;
  const b = `export function g(items) {\n  let total = 0;\n${block}\n  return total;\n}\n`;
  const run = checksFor('t1', wt, [
    { path: 'src/a.ts', text: a, added: new Set([3]) },
    { path: 'src/b.ts', text: b, added: new Set(Array.from({ length: 12 }, (_, i) => i + 1)) },
  ], false);
  while (run.state === 'running') await new Promise(r => setTimeout(r, 50));
  const got = run.findings.map(f => `${f.tool}:${f.path}:${f.rule}`).sort();
  assert.ok(got.includes('biome:src/a.ts:noDoubleEquals'), got.join());
  assert.ok(!got.some(g => g.startsWith('biome:src/a.ts:useConst')), 'line 1 is old code, so it is not reported');
  assert.ok(got.some(g => g.startsWith('jscpd:src/b.ts:duplicate')), 'the new copy in b.ts is reported: ' + got.join());
  assert.ok(!got.some(g => g.startsWith('jscpd:src/a.ts')), 'the old copy in a.ts is not');
  assert.equal(run.tools.tsc, 'skipped: only for local worktrees');
});
