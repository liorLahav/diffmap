import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lintChanged } from '../src/checks.ts';

test('lint reports only problems on added lines', async () => {
  const wt = mkdtempSync(join(tmpdir(), 'dm-wt-')); // no biome.json: default rules
  const text = 'let a = 1;\nconsole.log(a);\nif (a == 1) { console.log(a); }\n';
  const got = await lintChanged(wt, [{ path: 'src/x.ts', text, added: new Set([3]) }]);
  assert.deepEqual(got.map(f => `${f.line}:${f.rule}`), ['3:noDoubleEquals'], 'line 1 (useConst) is old code, so it is not reported');
});
