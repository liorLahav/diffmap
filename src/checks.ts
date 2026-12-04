// Static checks on a change. Each tool reports only what the change is responsible for (added lines / changed files).
// Safe on any change (config is data, runs on a temp copy):  Biome lint, Semgrep (p/default rules), jscpd (copy-paste).
// Local worktrees only (they load the repo's own code/config): tsc (the repo's TypeScript), Knip (unused files/exports/deps).
// The repo's written rules (CLAUDE.md / AGENTS.md) are checked by Claude on demand (claude.ts).
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname, delimiter, relative } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

export type Tool = 'eslint' | 'biome' | 'tsc' | 'knip' | 'jscpd' | 'semgrep' | 'rules';
export interface Finding { tool: Tool; path: string; line: number; rule: string; message: string; severity: 'error' | 'warning' | 'info'; added: boolean }
export interface ChangedFile { path: string; text: string; added: Set<number> }
export interface CheckRun { state: 'running' | 'done'; findings: Finding[]; tools: Partial<Record<Tool, string>>; uses: string[]; biomeOff?: number }

const sha = (s: string) => createHash('sha1').update(s).digest('hex');
const req = createRequire(import.meta.url);
const BIOME = req.resolve('@biomejs/biome/bin/biome');
const JSCPD = join(dirname(req.resolve('jscpd/package.json')), 'run-jscpd.js');
const KNIP = join(req.resolve('@biomejs/biome/package.json'), '..', '..', '..', 'knip', 'bin', 'knip.js'); // ponytail: knip hides package.json from exports
const LINTABLE = /\.(c|m)?(j|t)sx?$|\.json$|\.css$/i;
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');

function run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string; err: string }> {
  return new Promise(res => {
    const p = spawn(cmd, args, { cwd, env: env ?? process.env, windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => (err += d));
    const t = setTimeout(() => p.kill(), 180_000);
    p.on('close', code => { clearTimeout(t); res({ code: code ?? -1, out, err }); });
    p.on('error', e => { clearTimeout(t); res({ code: -1, out, err: e.message }); });
  });
}
const json = (s: string) => { try { return JSON.parse(s.slice(s.indexOf('{'))); } catch { return undefined; } };

// ---- one run per (worktree, diff signature); results arrive in the background ----
const runs = new Map<string, CheckRun>();
export const checks = { version: 0 };
export function checksFor(key: string, wt: string, files: ChangedFile[], local: boolean): CheckRun {
  const hit = runs.get(key);
  if (hit) return hit;
  if (runs.size > 30) runs.delete(runs.keys().next().value!);
  const r: CheckRun = { state: 'running', findings: [], tools: {}, uses: [] };
  runs.set(key, r);
  runAll(wt, files, local, r).catch(e => { r.tools.biome ??= 'failed: ' + (e as Error).message; })
    .finally(() => { r.state = 'done'; checks.version++; });
  return r;
}

async function runAll(wt: string, files: ChangedFile[], local: boolean, r: CheckRun) {
  files = files.filter(f => f.text.length < 400_000).slice(0, 400); // ponytail: cap for huge changes
  const byPath = new Map(files.map(f => [f.path, f]));
  const dir = join(tmpdir(), 'diffmap-checks', sha(wt + files.map(f => f.path + f.text).join()).slice(0, 16));
  mkdirSync(dir, { recursive: true });
  try {
    // temp copy of the changed files (new text), so PRs never run code and the worktree is never touched
    for (const f of files) if (LINTABLE.test(f.path)) { const p = join(dir, f.path); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, f.text); }
    // the project's own tools and configs win over ours
    const has = (...names: string[]) => names.find(n => existsSync(join(wt, n)));
    const pkg = (() => { try { return JSON.parse(readFileSync(join(wt, 'package.json'), 'utf8')); } catch { return {}; } })();
    const cfgName = has('biome.json', 'biome.jsonc');
    const eslintCfg = has(...['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].map(e => 'eslint.config.' + e), '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml') ?? (pkg.eslintConfig ? 'package.json eslintConfig' : undefined);
    const jscpdCfg = has('.jscpd.json') ?? (pkg.jscpd ? 'package.json jscpd' : undefined);
    const semgrepCfg = has('.semgrep.yml', '.semgrep.yaml', '.semgrep');
    const knipCfg = has('knip.json', 'knip.jsonc', '.knip.json', '.knip.jsonc', 'knip.ts', 'knip.js', 'knip.config.ts', 'knip.config.js') ?? (pkg.knip ? 'package.json knip' : undefined);
    r.uses = [cfgName, eslintCfg, has('tsconfig.json'), knipCfg, jscpdCfg, semgrepCfg].filter((x): x is string => !!x);
    // a project that lints with ESLint (and has no biome.json): ESLint owns every rule it configures (on or off);
    // Biome keeps only its rules that have no ESLint twin there. Unknown project rules (PR, ESLint not installed): Biome checks complexity only.
    const owned = eslintCfg && !cfgName && local ? await eslintOwned(wt, dir, files) : undefined;
    const biomeOnlyComplexity = !!eslintCfg && !cfgName && !owned;
    if (owned) r.biomeOff = owned.length;
    writeFileSync(join(dir, cfgName ?? 'biome.json'), biomeConfig(cfgName && readFileSync(join(wt, cfgName), 'utf8'), biomeOnlyComplexity, owned));
    if (jscpdCfg === '.jscpd.json') writeFileSync(join(dir, '.jscpd.json'), readFileSync(join(wt, '.jscpd.json')));
    const jobs: [Tool, () => Promise<Finding[] | string>][] = [
      ['eslint', () => !eslintCfg ? Promise.resolve('skipped: the project does not use ESLint')
        : !local ? Promise.resolve(`skipped: the project uses ESLint (${eslintCfg}); it runs only for local worktrees`) : eslint(wt, files.filter(f => /\.(c|m)?(j|t)sx?$/i.test(f.path)).map(f => f.path))],
      ['biome', () => biome(dir)],
      ['semgrep', () => semgrep(dir, semgrepCfg && join(wt, semgrepCfg))],
      ['jscpd', () => jscpd(local ? wt : dir, byPath, !!jscpdCfg)],
      ['tsc', () => !local ? Promise.resolve('skipped: only for local worktrees') : tsc(wt)],
      ['knip', () => !local ? Promise.resolve('skipped: only for local worktrees') : knip(wt, byPath)],
    ];
    await Promise.all(jobs.map(async ([tool, fn]) => {
      try {
        const got = await fn();
        if (typeof got === 'string') { r.tools[tool] = got; return; }
        // keep what the change is responsible for: findings in changed files, on added lines (tsc / unused files: any line)
        const mine = got.map(f => ({ ...f, path: norm(f.path) })).filter(f => byPath.has(f.path))
          .map(f => ({ ...f, added: byPath.get(f.path)!.added.has(f.line) }))
          .filter(f => f.added || f.tool === 'tsc' || f.rule === 'unused-file'
            // ponytail: Biome reports complexity on the function's first line; count it when lines were added in the next 60 lines (use the unit range if this misfires)
            || (f.rule === 'noExcessiveCognitiveComplexity' && [...byPath.get(f.path)!.added].some(n => n >= f.line && n < f.line + 60)));
        r.findings.push(...mine);
        r.tools[tool] = `${mine.length} found` + (tool !== 'biome' ? '' : biomeOnlyComplexity ? ' · complexity only, the project lints with ESLint'
          : owned ? ` · ${owned.length} rules turned off: the project's ESLint sets them` : '');
      } catch (e) { r.tools[tool] = 'failed: ' + (e as Error).message.slice(0, 200); }
    }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** the repo's biome.json (or a default), plus the complexity rule: too many branches in one function */
function biomeConfig(repo: string | undefined, onlyComplexity = false, off: string[] = []) {
  // biome-ignore lint/suspicious/noExplicitAny: free-form JSON config
  let j: any;
  try { j = repo ? JSON.parse(repo) : { root: true, vcs: { enabled: false }, files: { ignoreUnknown: true }, javascript: { parser: { unsafeParameterDecoratorsEnabled: true } } }; }
  catch { return repo!; } // ponytail: JSONC with comments stays as is (no complexity rule)
  if (onlyComplexity) j.linter = { rules: { recommended: false, complexity: { noExcessiveCognitiveComplexity: 'warn' } } };
  ((((j.linter ??= {}).rules ??= {}).complexity ??= {}).noExcessiveCognitiveComplexity ??= 'warn');
  for (const g of off) { const [group, rule] = g.split('/'); (j.linter.rules[group] ??= {})[rule] = 'off'; }
  return JSON.stringify(j);
}

/** Biome rules ("group/rule") that have a twin among the ESLint rules the project configures (on or off).
 *  ESLint gives the rules (--print-config, loads repo code: local only); Biome's own "migrate eslint" maps them, run on a JSON copy in a temp folder. */
async function eslintOwned(wt: string, tmp: string, files: ChangedFile[]): Promise<string[] | undefined> {
  const bin = join(wt, 'node_modules', 'eslint', 'bin', 'eslint.js');
  const file = files.find(f => /\.(c|m)?(j|t)sx?$/i.test(f.path));
  if (!existsSync(bin) || !file) return undefined;
  const cfg = json((await run(process.execPath, [bin, '--print-config', file.path], wt)).out);
  if (!cfg?.rules) return undefined;
  const m = join(tmp, '.eslint-map');
  mkdirSync(m, { recursive: true });
  writeFileSync(join(m, '.eslintrc.json'), JSON.stringify({ rules: Object.fromEntries(Object.keys(cfg.rules).map(k => [k, 'error'])) }));
  writeFileSync(join(m, 'biome.json'), '{}');
  await run(process.execPath, [BIOME, 'migrate', 'eslint', '--include-inspired', '--include-nursery', '--write'], m);
  const rules = json(readFileSync(join(m, 'biome.json'), 'utf8'))?.linter?.rules ?? {};
  rmSync(m, { recursive: true, force: true });
  return Object.entries(rules).flatMap(([g, rs]) => (rs && typeof rs === 'object' ? Object.keys(rs).map(r => `${g}/${r}`) : []));
}

/** the project's own ESLint, with its own config and plugins (loads repo code: local worktrees only) */
async function eslint(wt: string, paths: string[]): Promise<Finding[] | string> {
  const bin = join(wt, 'node_modules', 'eslint', 'bin', 'eslint.js');
  if (!existsSync(bin)) return 'skipped: the project uses ESLint, but it is not installed (run npm install in the repo)';
  if (!paths.length) return [];
  const { out, err } = await run(process.execPath, [bin, '-f', 'json', '--no-error-on-unmatched-pattern', ...paths], wt);
  const j = (() => { try { return JSON.parse(out.slice(out.indexOf('['))); } catch { return undefined; } })();
  if (!j) throw new Error(err.split('\n').filter(Boolean).pop() ?? 'no output');
  return j.flatMap((f: { filePath: string; messages: { ruleId: string | null; line?: number; message: string; severity: number }[] }) => f.messages.map(m => ({
    tool: 'eslint' as const, path: relative(wt, f.filePath), line: m.line ?? 1, rule: m.ruleId ?? 'parse', message: m.message,
    severity: m.severity === 2 ? 'error' as const : 'warning' as const, added: false,
  })));
}

async function biome(dir: string): Promise<Finding[]> {
  const { out } = await run(process.execPath, [BIOME, 'lint', '--reporter=json', '--max-diagnostics=2000', '--no-errors-on-unmatched', '.'], dir);
  return (json(out)?.diagnostics ?? []).map((d: { category?: string; message?: string; severity?: string; location?: { path?: string; start?: { line?: number } } }) => ({
    tool: 'biome', path: String(d.location?.path ?? ''), line: d.location?.start?.line ?? 0, rule: String(d.category ?? '').split('/').pop()!,
    message: String(d.message ?? ''), severity: d.severity === 'error' ? 'error' : 'warning', added: false,
  }));
}

/** semgrep.exe needs its Scripts folder on PATH (it starts pysemgrep from there) */
function semgrepBin(): { bin: string; env: NodeJS.ProcessEnv } | undefined {
  const dirs = (process.env.PATH ?? '').split(delimiter);
  const py = join(process.env.APPDATA ?? '', 'Python');
  try { for (const v of readdirSync(py)) dirs.push(join(py, v, 'Scripts')); } catch { /* no user Python */ }
  for (const d of dirs) for (const n of ['semgrep.exe', 'semgrep']) if (d && existsSync(join(d, n))) return { bin: join(d, n), env: { ...process.env, PATH: d + delimiter + process.env.PATH } };
  return undefined;
}
async function semgrep(dir: string, projectRules?: string): Promise<Finding[] | string> {
  if (process.env.DIFFMAP_SEMGREP === 'off') return 'skipped: turned off';
  const s = semgrepBin();
  if (!s) return 'skipped: not installed (pip install semgrep)';
  // ponytail: p/default rules come from the Semgrep registry (network); set DIFFMAP_SEMGREP to a local rules file for offline
  const { out, err } = await run(s.bin, ['scan', '--config', process.env.DIFFMAP_SEMGREP ?? projectRules ?? 'p/default', '--json', '--metrics=off', '--quiet', '.'], dir, s.env);
  const j = json(out);
  if (!j) throw new Error(err.split('\n').filter(Boolean).pop() ?? 'no output');
  return (j.results ?? []).map((x: { path: string; check_id: string; start: { line: number }; extra: { message: string; severity: string } }) => ({
    tool: 'semgrep', path: x.path, line: x.start.line, rule: x.check_id.split('.').pop()!, message: x.extra.message.split('\n')[0].slice(0, 300),
    severity: x.extra.severity === 'ERROR' ? 'error' : 'warning', added: false,
  }));
}

async function jscpd(root: string, changed: Map<string, ChangedFile>, projectCfg: boolean): Promise<Finding[]> {
  const out = join(tmpdir(), 'diffmap-jscpd-' + sha(root + Date.now()).slice(0, 10));
  try {
    await run(process.execPath, [JSCPD, '.', '--silent', '--reporters', 'json', '--output', out, ...(projectCfg ? [] // the project's .jscpd.json sets the limits and ignores
      : ['--min-lines', '6', '--ignore', '**/node_modules/**,**/dist/**,**/build/**,**/*.min.js,**/generated/**,**/package-lock.json,**/*.lock,**/*.svg'])], root);
    const j = JSON.parse(readFileSync(join(out, 'jscpd-report.json'), 'utf8'));
    const found: Finding[] = [];
    for (const d of j.duplicates ?? []) {
      const sides = [d.firstFile, d.secondFile].map((s: { name: string; start: number; end: number }) => ({ path: norm(s.name), start: s.start, end: s.end }));
      sides.forEach((s, i) => {
        const f = changed.get(s.path), o = sides[1 - i];
        const line = f && [...f.added].sort((a, b) => a - b).find(n => n >= s.start && n <= s.end); // this copy is (partly) new
        if (line == null) return;
        found.push({ tool: 'jscpd', path: s.path, line, rule: 'duplicate', severity: 'warning', added: true,
          message: `Lines ${s.start}-${s.end} are the same as ${o.path}:${o.start}-${o.end} (${d.lines} lines). Keep one copy.` });
      });
    }
    return found;
  } finally { rmSync(out, { recursive: true, force: true }); }
}

async function tsc(wt: string): Promise<Finding[] | string> {
  const bin = join(wt, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(bin)) return 'skipped: run npm install in the repo first';
  const cfg = ['tsconfig.json', 'tsconfig.build.json'].find(n => existsSync(join(wt, n)));
  if (!cfg) return 'skipped: no tsconfig.json';
  const { out } = await run(process.execPath, [bin, '--noEmit', '--pretty', 'false', '-p', cfg], wt);
  return [...out.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+): (.+)$/gm)].map(m => ({
    tool: 'tsc' as const, path: m[1], line: +m[2], rule: m[3], message: m[4], severity: 'error' as const, added: false,
  }));
}

async function knip(wt: string, changed: Map<string, ChangedFile>): Promise<Finding[] | string> {
  if (!existsSync(join(wt, 'package.json'))) return 'skipped: no package.json';
  const { out, err } = await run(process.execPath, [KNIP, '--reporter', 'json', '--no-progress', '--no-exit-code'], wt);
  const j = json(out);
  if (!j) throw new Error(err.split('\n').filter(Boolean).pop() ?? 'no output');
  const found: Finding[] = [];
  const add = (path: string, line: number, rule: string, message: string) => found.push({ tool: 'knip', path, line, rule, message, severity: 'warning', added: false });
  type Item = { name: string; line?: number };
  for (const i of j.issues ?? []) {
    const file = norm(i.file);
    if ((i.files ?? []).length && changed.has(file)) add(file, 1, 'unused-file', 'Nothing imports this file. It may be a leftover copy.');
    for (const e of [...(i.exports ?? []), ...(i.types ?? [])] as Item[]) add(file, e.line ?? 1, 'unused-export', `Nothing uses the export "${e.name}".`);
    for (const d of [...(i.dependencies ?? []), ...(i.devDependencies ?? [])] as Item[]) add(file, d.line ?? 1, 'unused-dependency', `The package "${d.name}" is installed but no code uses it.`);
    for (const u of (i.unlisted ?? []) as Item[]) add(file, u.line ?? 1, 'unlisted-dependency', `The code uses "${u.name}", but package.json does not list it.`);
  }
  return found;
}

/** written rules: the repo's (CLAUDE.md / AGENTS.md…) and yours (~/.claude/CLAUDE.md). When they disagree, the repo's rule wins. */
export function rulesOf(wt: string, mine = join(homedir(), '.claude', 'CLAUDE.md')): { file: string; text: string } | undefined {
  const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8').slice(0, 20_000) : undefined);
  const f = ['CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md', '.github/copilot-instructions.md'].find(n => existsSync(join(wt, n)));
  const project = f && read(join(wt, f)), yours = read(mine);
  if (!project && !yours) return undefined;
  return {
    file: [f, yours && 'your ~/.claude/CLAUDE.md'].filter(Boolean).join(' + '),
    text: [project && `<project-rules from="${f}">\n${project}\n</project-rules>`, yours && `<your-rules from="~/.claude/CLAUDE.md">\n${yours}\n</your-rules>`].filter(Boolean).join('\n'),
  };
}
