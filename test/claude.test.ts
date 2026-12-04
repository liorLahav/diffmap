import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeHits } from '../src/claude.ts';

test('Claude findings: one per line (worst wins), most severe first', () => {
  const out = mergeHits([
    { path: 'a.ts', line: 3, severity: 'low', rule: 'Use const', message: 'let' },
    { path: 'b.ts', line: 9, severity: 'medium', rule: 'risk: fallback', message: 'first user' },
    { path: 'b.ts', line: 9, severity: 'high', rule: 'Never fake auth', message: 'header trusted' },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { path: 'b.ts', line: 9, severity: 'high', rule: 'Never fake auth', message: 'header trusted' });
  assert.equal(out[1].severity, 'low');
});

test('two reads of one finding: "already there" only when both say so', () => {
  const h = { path: 'a.ts', line: 1, severity: 'high' as const, rule: 'risk: fallback', message: 'm' };
  assert.equal(mergeHits([{ ...h, old: true }, h])[0].old, undefined);
  assert.equal(mergeHits([{ ...h, old: true }, { ...h, old: true }])[0].old, true);
  assert.equal(mergeHits([h, h])[0].rule, 'risk: fallback');
});
