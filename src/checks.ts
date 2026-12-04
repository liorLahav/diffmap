// Static checks on the changed lines of a review:
// 1) Biome lint (bundled with diffmap; uses the repo's biome.json if it has one). Biome config is JSON, so a PR can't run code here.
// 2) The repo's own written rules (CLAUDE.md / AGENTS.md), checked by Claude on demand.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

export interface Finding { path: string; line: number; rule: string; message: string; severity: 'error' | 'warning' | 'info'; source: 'lint' | 'rules' }
const sha = (s: string) => createHash('sha1').update(s).digest('hex');
const BIOME = createRequire(import.meta.url).resolve('@biomejs/biome/bin/biome');
const LINTABLE = /\.(c|m)?(j|t)sx?$|\.json$|\.css$/i;

const lintCache = new Map<string, Promise<Finding[]>>();
/** lint the new text of changed files; keep only findings on added lines */
export function lintChanged(wt: string, files: { path: string; text: string; added: Set<number> }[]): Promise<Finding[]> {
  files = files.filter(f => LINTABLE.test(f.path) && f.added.size && f.text.length < 400_000).slice(0, 300); // ponytail: cap; huge changes lint the first 300 files
  if (!files.length) return Promise.resolve([]);
  const cfgName = ['biome.json', 'biome.jsonc'].find(n => existsSync(join(wt, n)));
  const cfg = cfgName ? readFileSync(join(wt, cfgName), 'utf8') : '';
  const key = sha(cfg + files.map(f => f.path + '\0' + f.text).join('\0'));
  if (!lintCache.has(key)) {
    const p = runBiome(key, files, cfgName, cfg).catch(() => [] as Finding[]);
    if (lintCache.size > 50) lintCache.clear();
    lintCache.set(key, p);
  }
  return lintCache.get(key)!;
}

async function runBiome(key: string, files: { path: string; text: string; added: Set<number> }[], cfgName: string | undefined, cfg: string): Promise<Finding[]> {
  const dir = join(tmpdir(), 'diffmap-lint', key.slice(0, 16));
  mkdirSync(dir, { recursive: true });
  try {
    // files are written under a copy so the review works for PRs and never touches the worktree
    for (const f of files) { const p = join(dir, f.path); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, f.text); }
    writeFileSync(join(dir, cfgName ?? 'biome.json'), cfg || JSON.stringify({ root: true, vcs: { enabled: false }, files: { ignoreUnknown: true }, javascript: { parser: { unsafeParameterDecoratorsEnabled: true } } })); // parameter decorators on: NestJS-style @Args()
    const out = await new Promise<string>(res => {
      const p = spawn(process.execPath, [BIOME, 'lint', '--reporter=json', '--max-diagnostics=2000', '--no-errors-on-unmatched', '.'], { cwd: dir, windowsHide: true });
      let o = '';
      p.stdout.on('data', d => (o += d));
      p.on('close', () => res(o));
      p.on('error', () => res(''));
    });
    const j = JSON.parse(/\{[\s\S]*\}/.exec(out)?.[0] ?? '{}');
    const byPath = new Map(files.map(f => [f.path, f]));
    const found: Finding[] = [];
    for (const d of j.diagnostics ?? []) {
      const path = String(d.location?.path ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
      const f = byPath.get(path), line = d.location?.start?.line;
      if (!f?.added.has(line)) continue;
      found.push({ path, line, rule: String(d.category ?? '').split('/').pop()!, message: d.message, severity: d.severity === 'error' ? 'error' : d.severity === 'information' ? 'info' : 'warning', source: 'lint' });
    }
    return found;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** the repo's written rules for agents and developers */
export function rulesOf(wt: string): { file: string; text: string } | undefined {
  for (const f of ['CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md', '.github/copilot-instructions.md']) {
    const p = join(wt, f);
    if (existsSync(p)) return { file: f, text: readFileSync(p, 'utf8').slice(0, 20_000) };
  }
  return undefined;
}
