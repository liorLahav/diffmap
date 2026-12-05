import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { collectDiff, resolveBase } from '../src/git.ts';

test('moves are one file, binaries get their real status', async () => {
  const d = mkdtempSync(join(tmpdir(), 'dm-git-'));
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.example', ...a], { cwd: d });
  g('init', '-q');
  mkdirSync(join(d, 'src'));
  const body = Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  writeFileSync(join(d, 'src/a.ts'), body);
  writeFileSync(join(d, 'src/b.ts'), body.replace(/v/g, 'w'));
  g('add', '.'); g('commit', '-qm', 'base');
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: d }).toString().trim();
  mkdirSync(join(d, 'lib'));
  g('mv', 'src/a.ts', 'lib/a.ts');
  g('mv', 'src/b.ts', 'lib/b.ts');
  writeFileSync(join(d, 'lib/b.ts'), body.replace(/v/g, 'w').replace('w3 = 3', 'w3 = 33'));
  writeFileSync(join(d, 'logo.png'), Buffer.from([137, 80, 78, 71, 0, 0, 1, 2]));
  g('add', '.'); g('commit', '-qm', 'move');
  const files = await collectDiff(d, { from: base, to: 'HEAD', label: '' });
  const a = files.get('lib/a.ts')!, b = files.get('lib/b.ts')!;
  assert.equal(files.has('src/a.ts'), false);
  assert.deepEqual([a.status, a.from, a.rows!.length, a.rows!.every(r => r.t === ' ')], ['R', 'src/a.ts', 30, true]);
  assert.deepEqual([b.status, b.from, b.add, b.del], ['R', 'src/b.ts', 1, 1]);
  assert.deepEqual([files.get('logo.png')!.status, files.get('logo.png')!.binary], ['A', true]);
});

test('a typo in Compare to is an error, not "every file added"', async () => {
  const d = mkdtempSync(join(tmpdir(), 'dm-git-'));
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.example', ...a], { cwd: d });
  g('init', '-q'); writeFileSync(join(d, 'a.ts'), 'x\n'); g('add', '.'); g('commit', '-qm', 'base');
  await assert.rejects(resolveBase(d, 'nosuchref'), /unknown branch or commit "nosuchref"/);
  assert.equal((await resolveBase(d, 'HEAD')).label, 'uncommitted changes');
});

test('a file over 2 MB (a .har) is listed but never read', async () => {
  const d = mkdtempSync(join(tmpdir(), 'dm-git-'));
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.example', ...a], { cwd: d });
  g('init', '-q'); writeFileSync(join(d, 'a.ts'), 'x\n'); g('add', '.'); g('commit', '-qm', 'base');
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: d }).toString().trim();
  writeFileSync(join(d, 'net.har'), '{"entries":[\n' + 'x'.repeat(100) + ',\n'.repeat(1) + ('{"a":1},\n').repeat(300_000) + ']}\n');
  writeFileSync(join(d, 'a.ts'), 'y\n');
  g('add', '.'); g('commit', '-qm', 'har');
  const files = await collectDiff(d, { from: base, to: 'HEAD', label: '' });
  const har = files.get('net.har')!;
  assert.deepEqual([har.status, har.big, har.rows], ['A', true, undefined]);
  assert.equal(files.get('a.ts')!.rows!.length, 2); // small files still read
  writeFileSync(join(d, 'net.har'), '{}'.repeat(1_200_000)); // working tree: big on disk
  const now = await collectDiff(d, { from: base, label: '' });
  assert.equal(now.get('net.har')!.big, true);
});
