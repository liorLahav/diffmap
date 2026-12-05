import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checksFor, rulesOf } from '../src/checks.ts';

test('checks report only problems the change made (added lines), incl. copy-paste', async () => {
  process.env.DIFFMAP_SEMGREP = 'off'; // no network in tests
  const wt = mkdtempSync(join(tmpdir(), 'dm-wt-')); // no biome.json: default rules
  const block = Array.from({ length: 8 }, (_, i) => `  total += items[${i}].price * items[${i}].qty;`).join('\n');
  const a = `let a = 1;\nconsole.log(a);\nif (a == 1) { console.log(a); }\nexport function f(items) {\n  let total = 0;\n${block}\n  return total;\n}\n`;
  const b = `export function g(items) {\n  let total = 0;\n${block}\n  return total;\n}\n`;
  const c = `export function h(x: number[]) {\n  let n = 0;\n${Array.from({ length: 6 }, (_, i) => `  for (const a of x) { if (a > ${i}) { if (a % 2) { n++; } else if (a % 3) { n--; } } }`).join('\n')}\n  return n;\n}\n`;
  const run = checksFor('t1', 's', wt, [
    { path: 'src/c.ts', text: c, added: new Set([5]) },
    { path: 'src/a.ts', text: a, added: new Set([3]) },
    { path: 'src/b.ts', text: b, added: new Set(Array.from({ length: 12 }, (_, i) => i + 1)) },
  ], false);
  while (run.state === 'running') await new Promise(r => setTimeout(r, 50));
  const got = run.findings.map(f => `${f.tool}:${f.path}:${f.rule}`).sort();
  assert.ok(got.includes('biome:src/a.ts:noDoubleEquals'), got.join());
  assert.ok(!got.some(g => g.startsWith('biome:src/a.ts:useConst')), 'line 1 is old code, so it is not reported');
  assert.ok(got.some(g => g.startsWith('jscpd:src/b.ts:duplicate')), 'the new copy in b.ts is reported: ' + got.join());
  assert.ok(!got.some(g => g.startsWith('jscpd:src/a.ts')), 'the old copy in a.ts is not');
  assert.ok(got.includes('biome:src/c.ts:noExcessiveCognitiveComplexity'), 'a too-complex function with added lines is reported: ' + got.join());
  assert.equal(run.tools.tsc, 'skipped: only for local worktrees');
});

test("the project's own tools win: with an ESLint config, Biome only checks complexity", async () => {
  process.env.DIFFMAP_SEMGREP = 'off';
  const wt = mkdtempSync(join(tmpdir(), 'dm-wt-'));
  writeFileSync(join(wt, 'eslint.config.mjs'), 'export default [];\n');
  const run = checksFor('t2', 's', wt, [{ path: 'src/a.ts', text: 'let a = 1;\nif (a == 1) { console.log(a); }\n', added: new Set([1, 2]) }], false);
  while (run.state === 'running') await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(run.findings.filter(f => f.tool === 'biome'), [], 'Biome lint rules are off');
  assert.ok(run.uses.includes('eslint.config.mjs'));
  assert.match(run.tools.eslint ?? '', /only for local worktrees/);
});

test('written rules: the project rules and yours, project first', () => {
  const wt = mkdtempSync(join(tmpdir(), 'dm-wt-')), home = mkdtempSync(join(tmpdir(), 'dm-home-'));
  writeFileSync(join(wt, 'CLAUDE.md'), 'Use tabs.');
  writeFileSync(join(home, 'mine.md'), 'Use spaces. No any.');
  const r = rulesOf(wt, join(home, 'mine.md'))!;
  assert.equal(r.file, 'CLAUDE.md + your ~/.claude/CLAUDE.md');
  assert.ok(r.text.indexOf('Use tabs.') < r.text.indexOf('Use spaces.'));
  assert.equal(rulesOf(home, join(home, 'none.md')), undefined);
});
