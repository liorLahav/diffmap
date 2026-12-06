import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { readFileSync, writeFileSync, statSync, openSync, readSync, closeSync, existsSync, cpSync, mkdirSync, readdirSync } from 'node:fs';
import { join, normalize, extname, resolve, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { NavAsk } from './nav.worker.ts';
import { scanWorktrees, resolveBase, signature, collectDiff, listSource, blobs, NOISE, git, tryGit, plainFile, inBackground, pullBranch } from './git.ts';
import type { Worktree, DiffFile } from './git.ts';
import { parseFile, markChanges, skim, shortenings, buildFlows, describe, fileKind, layerOf, isCode, isTest } from './analyze.ts';
import type { FileInfo, Flow, Row, Block, Unit } from './analyze.ts';
import { cache, summarize, jobOf, enabled as claudeEnabled, explainLines, chat, checkRules, rulesJob, RISKS, CHECK_V, fixFinding, fixJob, writeNotes, notesJob, drawDiagram, diagramJob, usage } from './claude.ts';
import { checksFor, rulesOf, prefs, setPrefs, TOOLS } from './checks.ts';
import type { CheckRun } from './checks.ts';
import { buildTasks } from './tasks.ts';
import { systemView } from './system.ts';
import { slugOf, listPRs, prInfo, fetchPR, me } from './github.ts';
import type { Notes } from './tasks.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// the /diffmap-notes skill: shipped in skill/, installed for every Claude Code session in ~/.claude/skills
const SKILL_SRC = join(ROOT, 'skill', 'diffmap-notes'), SKILL_DST = join(homedir(), '.claude', 'skills', 'diffmap-notes');
// the agent's own chat for a branch folder: Claude Code saves each chat as ~/.claude/projects/<folder, non-alphanumerics as "-">/<id>.jsonl.
// The newest one that edited files is the agent's (diffmap's own runs save no chat). ponytail: memo by the folder's file list + mtimes
const sessMemo = new Map<string, { key: string; id?: string }>();
// does a file contain this? read 1 MB at a time and stop at the first hit (chat logs grow past 100 MB: never read one whole)
function fileHas(path: string, re: RegExp): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(1 << 20); let tail = '';
    for (let n: number; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) { const s = tail + buf.toString('utf8', 0, n); if (re.test(s)) return true; tail = s.slice(-200); }
    return false;
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}
function agentSession(wt: string): string | undefined {
  const dir = join(homedir(), '.claude', 'projects', resolve(wt).replace(/[^A-Za-z0-9]/g, '-'));
  let files: { f: string; t: number }[];
  try { files = readdirSync(dir).filter(f => /^[0-9a-f-]{36}\.jsonl$/.test(f)).map(f => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t).slice(0, 15); } catch { return undefined; }
  const key = files.map(x => x.f + x.t).join();
  if (sessMemo.get(wt)?.key === key) return sessMemo.get(wt)!.id;
  const hit = files.find(x => fileHas(join(dir, x.f), /"name":"(Edit|MultiEdit|Write)"/));
  const id = hit?.f.slice(0, 36);
  sessMemo.set(wt, { key, id });
  return id;
}
const PORT = Number(process.env.PORT ?? 4317);
const CONFIG = join(ROOT, 'config.json');
const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

const config: { roots: string[]; reviewPrompt?: string; checks?: { off: string[]; skip: string[] } } = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, 'utf8')) : { roots: [homedir()] };
setPrefs(config.checks ?? {}); // static check tools turned off, rules never reported (Settings → Static check rules)
// the Claude check's cache key: the change + rules (rulesKey) + your review prompt
const rk = (r: { rulesKey?: string }) => r.rulesKey && (config.reviewPrompt ? sha1(r.rulesKey + '0' + config.reviewPrompt) : r.rulesKey);

// one scan at a time, shared by every request that needs it: 87 sidebar requests used to start 87 scans (~23k git processes, 27s frozen)
let worktrees: Worktree[] = [];
let scannedAt = 0;
let scanning: Promise<Worktree[]> | undefined;
const rescan = () => scanning ??= inBackground(() => scanWorktrees(config.roots)).then(l => { worktrees = l; scannedAt = Date.now(); return l; }).finally(() => { scanning = undefined; });
async function getWorktrees(force = false) {
  if (force || !scannedAt) return rescan();
  if (Date.now() - scannedAt > 30_000) rescan().catch(() => {}); // stale: refresh in the background, answer from the last list
  return worktrees;
}

// ---- review building ----
interface Review {
  sig: string; model: Record<string, unknown>; diff: Map<string, DiffFile>; files: Map<string, FileInfo>; byId: Map<string, Unit>;
  skims: Map<string, { blocks: Block[]; unitRows: Record<string, [number, number]> }>;
  claudeReq: Parameters<typeof summarize>[1];
  unitKeys: Map<string, string>; flowKeys: Map<string, string>;
  run: CheckRun; local: boolean; rulesKey?: string; rulesFile?: string; rulesCode?: string; rulesText?: string; diagramKey?: string; diagramCode: string;
}
// the reviews in memory: each holds a whole repo's parsed source and its diff (~20 MB on a big repo), so only the branches
// you opened last are kept; the others are built again when you come back (their parses are still cached, so that is quick).
// 87 branches kept them all: ~2 GB
const reviews = new Map<string, Review>();
const REVIEWS_MAX = 8;
// what the sidebar needs of a branch you opened, kept after its review is let go: its problem counts
const opened = new Map<string, { run: CheckRun; deletedTests: number; rulesKey?: string }>();
function keepReview(key: string, r: Review) {
  reviews.delete(key); reviews.set(key, r); // most recently used last
  opened.set(key, { run: r.run, deletedTests: [...r.diff.values()].filter(d => d.status === 'D' && isTest(d.path)).length, rulesKey: r.rulesKey });
  while (reviews.size > REVIEWS_MAX) reviews.delete(reviews.keys().next().value!);
}
// parsed files, keyed by path + content (git blob hash, or a hash of the text): a file that is the same in two branches is parsed once,
// so 87 worktrees of one repo parse it once, not 87 times. The oldest entries go past PARSED_MAX
const parsed = new Map<string, FileInfo>();
const PARSED_MAX = 20_000;
function parseCached(path: string, content: string, text: () => string): FileInfo {
  const key = path + '\0' + content;
  let info = parsed.get(key);
  if (info) parsed.delete(key); // re-set below: most recently used last
  else {
    // one file ts-morph cannot handle (minified bundle, 3000 nested parens: stack overflow) must not fail the whole review
    try { info = parseFile(path, text()); } catch { info = { path, units: [], isMigration: false, imports: new Map(), classes: new Map() }; }
    if (parsed.size >= PARSED_MAX) parsed.delete(parsed.keys().next().value!);
  }
  parsed.set(key, info);
  // each review gets its own units: marking changes and linking calls write on them, and another branch shares the parse
  return { ...info, units: info.units.map(u => ({ ...u, calls: [], change: undefined, core: false })) };
}
// notes written by the session that made the change (/diffmap-notes skill)
function readNotes(wt: string): { notes?: Notes; mtime: number; error?: string } {
  const p = join(wt, '.diffmap', 'notes.json');
  let mtime = 0;
  try { mtime = statSync(p).mtimeMs; } catch { return { mtime }; }
  try { return { notes: cleanNotes(JSON.parse(readFileSync(p, 'utf8'))), mtime }; } catch (e) { return { mtime, error: (e as Error).message }; }
}
// notes.json is written by an LLM: wrong types ("tasks": "x", null entries) must not crash the review or the UI
function cleanNotes(raw: unknown): Notes | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const n = raw as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' ? x : undefined);
  const strs = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);
  const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
  const own = Object.create(null) as Record<string, string>;
  if (obj(n.units)) for (const [k, v] of Object.entries(n.units)) if (typeof v === 'string') own[k] = v;
  return {
    // who wrote them: the agent that made the change (its /diffmap-notes, or a copy of its chat), or diffmap's Claude reading the code
    writtenBy: n.writtenBy === 'diffmap' ? 'diffmap' : 'agent',
    goal: str(n.goal),
    tasks: (Array.isArray(n.tasks) ? n.tasks : []).filter(obj).map((t, i) => ({
      id: str(t.id), title: str(t.title) ?? `Task ${i + 1}`, why: str(t.why), summary: str(t.summary), how: str(t.how), risks: strs(t.risks),
      asked: typeof t.asked === 'boolean' ? t.asked : undefined, files: strs(t.files), units: strs(t.units),
    })),
    units: own,
    decisions: (Array.isArray(n.decisions) ? n.decisions : []).filter(obj).map(d => ({ chose: str(d.chose) ?? '', instead: str(d.instead), why: str(d.why), file: str(d.file) })),
    questions: strs(n.questions),
  };
}
const liveSig = async (wt: string, base: Awaited<ReturnType<typeof resolveBase>>) => (await signature(wt, base)) + ':' + readNotes(wt).mtime;
const newText = (rows: Row[]) => rows.filter(r => r.t !== '-').map(r => r.s).join('\n');
const oldText = (rows: Row[]) => rows.filter(r => r.t !== '+').map(r => r.s).join('\n');
// the call graph before the change: every changed file at its base version (from the diff's old lines), added files left out.
// Units are copied so resolving calls here never touches the live graph. ponytail: built once per review, on first ask
const befores = new WeakMap<Review, Map<string, Unit>>();
function beforeGraph(r: Review, wt: string): Map<string, Unit> {
  const hit = befores.get(r); if (hit) return hit;
  const files = new Map<string, FileInfo>();
  for (const [p, f] of r.files) if (!r.diff.has(p)) files.set(p, { ...f, units: f.units.map(u => ({ ...u, calls: [], change: undefined })) });
  for (const d of r.diff.values()) {
    if (!d.rows || d.status === 'A' || !isCode(d.path) || NOISE.test(d.path) || isTest(d.path)) continue;
    const text = oldText(d.rows);
    if (text.length > 400_000) continue;
    const f = parseCached(d.path, sha1(text), () => text); // the base version is usually the same in every branch: parsed once
    if (f.units.length) files.set(d.path, f); // unparsable old version: left out
  }
  const { byId } = buildFlows(files, new Set());
  befores.set(r, byId);
  return byId;
}
const rowsText = (rows: Row[]) => rows.map(r => (r.t === ' ' ? '  ' : r.t + ' ') + r.s).join('\n');

async function buildReview(wt: string, baseSpec: string): Promise<Review> {
  const base = await resolveBase(wt, baseSpec);
  const sig = await liveSig(wt, base);
  const key = wt + '|' + baseSpec;
  const prev = reviews.get(key);
  if (prev?.sig === sig) { keepReview(key, prev); return prev; }
  // the same diff asked for twice at once (the page and the 3-second check): build it once
  const going = building.get(key);
  if (going?.sig === sig) return going.p;
  const p = makeReview(wt, baseSpec, base, sig, key).finally(() => { if (building.get(key)?.p === p) building.delete(key); });
  building.set(key, { sig, p });
  return p;
}
const building = new Map<string, { sig: string; p: Promise<Review> }>();
async function makeReview(wt: string, baseSpec: string, base: Awaited<ReturnType<typeof resolveBase>>, sig: string, key: string): Promise<Review> {
  const diff = await collectDiff(wt, base);
  const files = new Map<string, FileInfo>();
  const analyzable = (p: string) => (isCode(p) || /\.(prisma|sql)$/i.test(p)) && !NOISE.test(p);
  // whole repo source so flows can start at unchanged routes that reach changed code. A file the change did not touch is keyed by its
  // git blob: the same file in another branch (or the same branch rebuilt) is not parsed again. Not in git: by its folder, time and size
  const blob = await blobs(wt);
  for (const p of (await listSource(wt)).slice(0, 6000)) {
    if (diff.has(p) || !isCode(p) || NOISE.test(p) || isTest(p)) continue;
    const abs = join(wt, p);
    const st = plainFile(wt, p);
    if (!st || st.size > 400_000) continue;
    files.set(p, parseCached(p, blob.get(p) ?? `${abs}:${st.mtimeMs}:${st.size}`, () => readFileSync(abs, 'utf8')));
  }
  const changed = new Set<string>();
  const skims = new Map<string, Review['skims'] extends Map<string, infer V> ? V : never>();
  for (const d of diff.values()) {
    if (!d.rows || d.status === 'D' || !analyzable(d.path)) continue;
    const text = newText(d.rows);
    // same cap as unchanged files: ts-morph is synchronous, a 3 MB file froze the whole server for minutes
    if (text.length > 400_000) continue;
    const info = parseCached(d.path, sha1(text), () => text);
    markChanges(info, d.rows);
    files.set(d.path, info);
    changed.add(d.path);
    skims.set(d.path, skim(info, d.rows));
  }
  const { flows, byId } = buildFlows(files, changed);

  // keys for Claude summaries: changed units keyed by their diff text, so edits re-summarize
  const unitKey = new Map<string, string>();
  const reqUnits: Review['claudeReq']['units'] = [];
  for (const p of changed) {
    const rows = diff.get(p)!.rows!, sk = skims.get(p)!;
    for (const u of files.get(p)!.units) {
      const r = sk.unitRows[u.id];
      if (!u.change || !r || u.kind === 'imports') continue;
      const slice = rows.slice(r[0], r[1] + 1);
      const k = sha1(u.id + rowsText(slice));
      unitKey.set(u.id, k);
      reqUnits.push({ key: k, name: u.name, file: u.file, code: rowsText(slice.slice(0, 80)) + (slice.length > 80 ? '\n  …' : '') });
    }
  }
  // the diagram sees every changed function's diff (old lines too), keyed by unit id so its boxes can open the code
  const diagramCode = [...changed].flatMap(p => { const rows = diff.get(p)!.rows!, sk = skims.get(p)!;
    return files.get(p)!.units.filter(u => u.change && sk.unitRows[u.id] && u.kind !== 'imports').map(u => { const r = sk.unitRows[u.id]; return `### ${u.id}\n${rowsText(rows.slice(r[0], r[1] + 1).slice(0, 120))}`; }); })
    .concat([...diff.values()].filter(d => d.status === 'D' && d.rows && analyzable(d.path)).map(d => `### (deleted file) ${d.path}\n${rowsText(d.rows!.slice(0, 120))}`))
    .join('\n\n').slice(0, 120_000);
  // v4: the red path is every real old step, in order (v3: old-way boxes built from the removed lines only); diagrams drawn before that are drawn again
  const diagramKey = diagramCode ? sha1('diagram4\n' + diagramCode) : undefined;
  const flowKey = (f: Flow) => sha1(f.id + f.units.map(id => unitKey.get(id) ?? byId.get(id)!.hash).join());
  const claudeReq = {
    headlineKey: sig.split(':')[0], units: reqUnits,
    flows: flows.map(f => ({ key: flowKey(f), title: `${f.kind} ${f.title}`, path: f.units.slice(0, 8).map(id => byId.get(id)!.name).join(' -> ') })),
  };

  const sent = new Set<string>([...[...changed].flatMap(p => files.get(p)!.units.map(u => u.id)), ...flows.flatMap(f => f.units)]);
  const units: Record<string, unknown> = {};
  for (const id of sent) {
    const u = byId.get(id)!;
    units[id] = {
      id, file: u.file, name: u.name, kind: u.kind, start: u.start, at: u.at, end: u.end, sig: u.sig, facts: u.facts,
      change: u.change, core: u.core, calls: u.calls.filter(c => sent.has(c)), summary: describe(u),
      ai: cache.units[unitKey.get(id) ?? ''],
    };
  }
  const fileList = [...diff.values()].map(d => ({
    path: d.path, status: d.status, from: d.from, add: d.add, del: d.del, binary: !!d.binary, big: !!d.big, loaded: !!d.rows,
    kind: fileKind(d.path, files.get(d.path)), layer: layerOf(d.path, files.get(d.path)),
  }));
  const prN = /^pr:(\d+)$/.exec(baseSpec.trim())?.[1];
  const slug = prN ? await slugOf(wt) : undefined;
  const pr = slug ? await prInfo(slug, +prN!).catch(() => undefined) : undefined;
  // a PR is not the working tree: session notes describe local work, so skip them
  // static checks run in the background (biome, semgrep, jscpd, tsc, knip); the repo's written rules are checked by Claude on demand
  const local = !base.to; // the diff ends at the working tree, so fixes can be written there
  const run = checksFor(key, sig, wt, [...diff.values()].filter(d => d.rows && d.status !== 'D').map(d => ({
    path: d.path, status: d.status, text: newText(d.rows!), added: new Set(d.rows!.filter(x => x.t === '+').map(x => x.n!)),
  })), local);
  const rules = rulesOf(wt);
  // what Claude checks: each changed line with 3 lines around it (a guard just above an added line matters), generated files left out
  const near = (rows: Row[]) => rows.filter((x, i) => rows.slice(Math.max(0, i - 3), i + 4).some(y => y.t !== ' '));
  const code = [...changed].filter(p => !/\b(auto-?generated|generated by|do not edit)\b/i.test(diff.get(p)!.rows!.slice(0, 12).map(x => x.s).join('\n')))
    .map(p => near(diff.get(p)!.rows!).map(x => `${p}:${x.n ?? x.o} ${x.t} ${x.s}`).join('\n')).join('\n').slice(0, 150_000);
  const { notes, mtime: notesAt, error: notesError } = prN ? { notes: undefined, mtime: 0, error: undefined } : readNotes(wt);
  // what the agent says it did, so Claude can check the code against it
  const said = [notes?.goal, ...(notes?.tasks ?? []).flatMap(t => [t.title, ...(t.risks ?? []).map(x => 'risk: ' + x)]),
    ...(notes?.decisions ?? []).map(d => `decided: ${d.chose}${d.instead ? ' instead of ' + d.instead : ''}${d.why ? ' (' + d.why + ')' : ''}`), ...(notes?.questions ?? []).map(x => 'open question: ' + x),
    // commit messages too: "Refactor: …" is a claim the code can break
    ...(prN ? [] : (await tryGit(wt, ['log', '--format=commit: %s', `${base.from}..${base.to ?? 'HEAD'}`])).split('\n').slice(0, 20))].filter(Boolean).join('\n');
  const rulesCode = code && (said ? `The agent says it did this:\n${said}\n\n` : '') + code;
  // checked even with no rules file: the common risks (RISKS) apply to every change. CHECK_V: bump when the prompt changes
  const rulesKey = rulesCode ? sha1(CHECK_V + (rules?.text ?? '') + RISKS + rulesCode) : undefined;
  for (const [id, line] of Object.entries(notes?.units ?? {})) if (units[id]) (units[id] as { note?: string }).note = line;
  const tasks = buildTasks(files, [...diff.keys()].filter(p => !NOISE.test(p)), flows, byId, notes);
  // notes are stale when a changed file was edited after they were written
  const stale = notesAt ? [...diff.keys()].filter(p => { try { return statSync(join(wt, p)).mtimeMs > notesAt + 1000; } catch { return false; } }) : [];
  const model = {
    wt, base: { label: base.label, from: base.from.slice(0, 8), to: base.to?.slice(0, 8) }, sig,
    stats: { files: fileList.length, add: fileList.reduce((s, f) => s + f.add, 0), del: fileList.reduce((s, f) => s + f.del, 0) },
    headline: cache.headlines[sig.split(':')[0]],
    flows: flows.map(f => ({ ...f, ai: cache.flows[flowKey(f)], risk: cache.risks?.[flowKey(f)] })),
    units, files: fileList, tasks, pr,
    checks: { rulesFile: rules?.file, canFix: local },
    notes: notes ? { goal: notes.goal, decisions: notes.decisions ?? [], questions: notes.questions ?? [], stale } : notesError ? { error: notesError } : undefined,
  };
  const review = { sig, model, byId, diagramKey, diagramCode, diff, files, skims, claudeReq, run, local, rulesKey, rulesFile: rules?.file, rulesCode, rulesText: rules?.text, unitKeys: unitKey, flowKeys: new Map(flows.map(f => [f.id, flowKey(f)])) };
  keepReview(key, review);
  return review;
}

// changes when THIS branch's Claude jobs, checks or diagram change (global counters made every open tab redraw on any job)
function verOf(key: string, r?: Review) {
  const st = r ? [r.run.state, r.run.findings.length, r.diagramKey && (cache.diagrams?.[r.diagramKey] ? 1 : diagramJob(r.diagramKey).state), rk(r) && rulesJob(rk(r)!).state, rk(r) && cache.rules?.[rk(r)!]?.length, fixJob(r.model.wt as string).running + (fixJob(r.model.wt as string).last ?? ''), notesJob(r.model.wt as string).state].join() : '';
  return jobOf(key).version + ':' + st;
}
function withClaude(key: string, r: Review) {
  // re-apply cached summaries (they may have arrived after the review was built)
  const m = r.model as { headline?: string; flows: { ai?: string; id: string }[]; units: Record<string, { ai?: string }> };
  m.headline = cache.headlines[r.claudeReq.headlineKey];
  for (const f of m.flows as { ai?: string; risk?: string; id: string }[]) { f.ai = cache.flows[r.flowKeys.get(f.id)!]; f.risk = cache.risks?.[r.flowKeys.get(f.id)!]; }
  for (const [id, k] of r.unitKeys) if (m.units[id]) m.units[id].ai = cache.units[k];
  const job = jobOf(key);
  const d = r.diagramKey ? { diagram: cache.diagrams?.[r.diagramKey], diagramState: diagramJob(r.diagramKey) } : {};
  const missing = (r.diagramKey && !cache.diagrams?.[r.diagramKey] ? 1 : 0) + r.claudeReq.units.filter(u => !cache.units[u.key]).length + r.claudeReq.flows.filter(f => !cache.flows[f.key]).length
    + (cache.headlines[r.claudeReq.headlineKey] ? 0 : 1) + (rk(r) && rulesJob(rk(r)!).state === 'idle' ? 1 : 0);
  const checks = { ...(m as unknown as { checks: object }).checks, state: r.run.state, tools: r.run.tools, uses: r.run.uses, findings: r.run.findings.map(f => withCode(r, f)), fixing: fixJob(r.model.wt as string), rules: rk(r) ? cache.rules?.[rk(r)!]?.map(f => withCode(r, f)) : undefined, rulesState: rk(r) ? rulesJob(rk(r)!) : undefined };
  const notesHelp = r.local && !(m as { notes?: unknown }).notes ? { skill: existsSync(join(SKILL_DST, 'SKILL.md')), agent: !!agentSession(r.model.wt as string), job: notesJob(r.model.wt as string) } : undefined;
  return { ...m, ...d, checks, notesHelp, claude: { ...job, version: verOf(key, r), enabled: claudeEnabled, missing } };
}

/** a finding plus the code around it (diff rows: 2 before, 2 after, removed lines too), so the list can show where and why */
function withCode<T extends { path: string; line: number }>(r: Review, f: T) {
  const rows = r.diff.get(f.path)?.rows ?? [];
  const i = rows.findIndex(x => x.t !== '-' && x.n === f.line);
  return { ...f, text: rows[i]?.s.trim() ?? '', code: i < 0 ? [] : rows.slice(Math.max(0, i - 3), i + 3).map(({ t, o, n, s }) => ({ t, o, n, s })) };
}

// every file in the repo, for Files > All files (git's own list: tracked + new, minus ignored)
const trees = new WeakMap<Review, Promise<string[]>>();
const treeOf = (r: Review, wt: string) => trees.get(r) ?? (trees.set(r, listSource(wt)), trees.get(r)!);
// a monorepo's services: every folder below the root that has its own manifest (package.json, go.mod, …). A file belongs to the deepest one above it
const MANIFEST = /(^|\/)(package\.json|project\.json|go\.mod|pyproject\.toml|setup\.py|requirements\.txt|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|composer\.json|Gemfile|[^/]+\.csproj)$/;
const svcs = new WeakMap<Review, Promise<string[]>>();
const servicesOf = (r: Review, wt: string) => svcs.get(r) ?? (svcs.set(r, treeOf(r, wt).then(t => [...new Set(t.filter(p => MANIFEST.test(p) && p.includes('/') && !NOISE.test(p) && !/(^|\/)(test|tests|fixtures?|examples?)\//.test(p)).map(p => p.slice(0, p.lastIndexOf('/'))))].sort((a, b) => b.length - a.length))), svcs.get(r)!);
const serviceIn = (svc: string[], file: string) => svc.find(d => file.startsWith(d + '/')) ?? '';
// Words are translated when you look: Words mode on, or a line you hover. Never ahead of time for every branch you open
// (that was most of the Claude calls, ~900 in a day, for lines nobody read)
const LINES_MAX = 400;
function fileView(r: Review, wt: string, path: string, known = false) {
  const d = r.diff.get(path);
  let rows = d?.rows;
  let sk = r.skims.get(path);
  if (!rows && !d) {
    // unchanged file reached by a flow: show it as plain context
    const info = r.files.get(path);
    if (!info && !known) return undefined;
    const st = plainFile(wt, path);
    if (!st || st.size > 1_000_000) return null; // too big: never read whole. A link, pipe or device: never read
    const text = readFileSync(join(wt, path), 'utf8');
    if ( text.includes('\0')) return null; // ponytail: binary sniff = NUL byte
    rows = text.replace(/\r/g, '').split('\n').map((s, i) => ({ t: ' ' as const, o: i + 1, n: i + 1, s }));
    if (info) sk = skim(info, rows);
  }
  rows ??= [];
  sk ??= skim(undefined, rows);
  const ext = extname(path).slice(1).toLowerCase();
  const lang = ({ ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    json: 'json', sql: 'sql', md: 'markdown', yml: 'yaml', yaml: 'yaml', graphql: 'graphql', gql: 'graphql', css: 'css', scss: 'scss', html: 'html', py: 'python' } as Record<string, string>)[ext] ?? 'plaintext';
  // what each line does (DB, queue, outside call…), keyed by new-file line number, for colouring
  const effects: Record<number, { kind: string; text: string }> = {};
  for (const u of r.files.get(path)?.units ?? []) for (const f of u.facts) effects[f.line] ??= { kind: f.kind, text: (f.op ? f.op + ' ' : '') + f.target };
  const lint: Record<number, { tool: string; rule: string; message: string; text: string }[]> = {};
  for (const f of [...r.run.findings, ...(rk(r) ? (cache.rules?.[rk(r)!] ?? []).map(h => ({ ...h, tool: h.rule.startsWith('risk: ') ? 'risk' : h.rule.startsWith('you: ') ? 'you' : 'rules' })) : [])]) if (f.path === path) (lint[f.line] ??= []).push({ ...f, text: rows.find(x => x.t !== '-' && x.n === f.line)?.s.trim() ?? '' });
  // same cap as the analyzer: ts-morph on a 680 KB file took 18s, on every open and every hover
  const text = newText(rows);
  return { path, lang, rows, ...sk, effects, lint, shorts: text.length > 400_000 ? [] : shortenings(path, text), status: d?.status ?? 'same', loaded: !!rows.length || !d };
}

// ---- go to definition / find usages: TypeScript's language service, in a worker thread (nav.worker.ts) ----
let navWorker: Worker | undefined, navId = 0;
const navWait = new Map<number, (v: Record<string, unknown>) => void>();
const navSent = new Map<string, string>(); // worktree -> the review sig the worker has its files for
function navAsk(a: Omit<NavAsk, 'id'>): Promise<Record<string, unknown>> {
  if (!navWorker) {
    navWorker = new Worker(new URL('./nav.worker.ts', import.meta.url));
    navWorker.on('message', (m: { id: number }) => { navWait.get(m.id)?.(m); navWait.delete(m.id); });
    // a crash (out of memory on a huge repo): answer every waiting click, start a fresh worker next time
    navWorker.on('error', e => { for (const f of navWait.values()) f({ error: 'Go to definition stopped: ' + e.message }); navWait.clear(); navSent.clear(); navWorker = undefined; });
    navWorker.unref();
  }
  const id = ++navId;
  return new Promise(res => {
    const timer = setTimeout(() => { navWait.delete(id); res({ error: 'TypeScript is still reading this repo. Try again in a moment.' }); }, 90_000);
    navWait.set(id, v => { clearTimeout(timer); res(v); });
    navWorker!.postMessage({ ...a, id });
  });
}
const NAV_FILE = /\.(m|c)?[jt]sx?$/;
function navFiles(r: Review, wt: string): Pick<NavAsk, 'roots' | 'over'> {
  if (navSent.get(wt) === r.sig) return {};
  navSent.set(wt, r.sig);
  const roots = [...new Set([...r.files.keys(), ...r.diff.keys()])].filter(p => NAV_FILE.test(p) && r.diff.get(p)?.status !== 'D');
  // a PR or a past commit is not what is on the disk: its changed files go to the worker as text
  const over: Record<string, string> = {};
  if (!r.local) for (const d of r.diff.values()) if (d.rows && d.status !== 'D' && NAV_FILE.test(d.path)) over[d.path] = newText(d.rows);
  return { roots, over };
}

// fixes Claude worked out and you have not applied yet, by id: the edits, and a hash of each file as it was
const fixPlans = new Map<string, { wt: string; edits: { path: string; old: string; new: string }[]; was: Map<string, string> }>();
// ---- http ----
const send = (res: ServerResponse, code: number, body: unknown, type = 'application/json') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : (body as string | Buffer));
};
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf', '.json': 'application/json', '.svg': 'image/svg+xml' };
function serveStatic(res: ServerResponse, dir: string, rel: string) {
  const file = normalize(join(dir, rel));
  if (!file.startsWith(normalize(dir))) return send(res, 403, 'forbidden', 'text/plain');
  try { send(res, 200, readFileSync(file), MIME[extname(file)] ?? 'application/octet-stream'); } catch { send(res, 404, 'not found', 'text/plain'); }
}
const readBody = (req: import('node:http').IncomingMessage) => new Promise<string>(r => { let b = ''; req.on('data', c => (b += c)); req.on('end', () => r(b)); });

async function knownWt(p: string | null): Promise<string> {
  const wt = resolve(p ?? '');
  const ok = (l: Worktree[]) => l.some(w => w.path.toLowerCase() === wt.toLowerCase());
  // a path not in the last list rescans (a new worktree), at most once every 5s: the 3s poll must never rescan every repo
  if (!ok(await getWorktrees()) && !(Date.now() - scannedAt > 5000 && ok(await getWorktrees(true)))) throw Object.assign(new Error('unknown worktree'), { code: 400 });
  return wt;
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const q = url.searchParams;
  try {
    // local tool: refuse DNS-rebinding (foreign Host) and cross-site requests (foreign Origin), e.g. a web page POSTing to /api/chat or /api/roots
    const local = (h?: string) => !h || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(h);
    const origin = req.headers.origin ? (() => { try { return new URL(req.headers.origin!).host; } catch { return 'bad'; } })() : undefined;
    if (!local(req.headers.host) || !local(origin)) return send(res, 403, { error: 'forbidden host/origin' });
    if (url.pathname === '/') return serveStatic(res, join(ROOT, 'public'), 'index.html');
    if (url.pathname.startsWith('/vs/')) return serveStatic(res, join(ROOT, 'node_modules/monaco-editor/min/vs'), url.pathname.slice(4));
    if (url.pathname === '/mermaid.min.js') return serveStatic(res, join(ROOT, 'node_modules/mermaid/dist'), 'mermaid.min.js');
    if (!url.pathname.startsWith('/api/')) return serveStatic(res, join(ROOT, 'public'), url.pathname.slice(1));

    if (url.pathname === '/api/usage') return send(res, 200, usage);
    if (url.pathname === '/api/checks-config') {
      // Settings → Static check rules: which tools run and which rules never show, for every repo. Saving checks every change again
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req));
        setPrefs({ off: Array.isArray(b.off) ? b.off : [], skip: Array.isArray(b.skip) ? b.skip : [] });
        config.checks = { off: [...prefs.off], skip: prefs.skip };
        writeFileSync(CONFIG, JSON.stringify(config, null, 2));
        reviews.clear(); // their check runs used the old settings
      }
      return send(res, 200, { tools: TOOLS, off: [...prefs.off], skip: prefs.skip });
    }
    if (url.pathname === '/api/worktrees') return send(res, 200, { roots: config.roots, worktrees: await getWorktrees(q.has('force')) });
    if (url.pathname === '/api/roots' && req.method === 'POST') {
      const roots = (JSON.parse(await readBody(req)).roots as string[]).map(r => resolve(r)).filter(r => existsSync(r));
      config.roots = roots.length ? roots : [homedir()];
      writeFileSync(CONFIG, JSON.stringify(config, null, 2));
      await scanning?.catch(() => {}); // a scan already running uses the old folders: wait for it, then scan the new ones
      return send(res, 200, { roots: config.roots, worktrees: await getWorktrees(true) });
    }
    const wt = await knownWt(q.get('wt'));
    if (url.pathname === '/api/worktree/delete' && req.method === 'POST') {
      // delete a local branch: its worktree folder (uncommitted work goes with it) and the branch. The page asks first
      // the branch as git says it is now, not as the last scan saw it: the worktree may have switched branches since (then that one goes)
      const blocks = (await git(wt, ['worktree', 'list', '--porcelain'])).split(/\r?\n\r?\n/);
      const main = /^worktree (.+)$/m.exec(blocks[0] ?? '')?.[1];
      const mine = blocks.find(b => { const p = /^worktree (.+)$/m.exec(b)?.[1]; return !!p && resolve(p).toLowerCase() === wt.toLowerCase(); });
      const branch = mine && (/^branch refs\/heads\/(.+)$/m.exec(mine)?.[1] ?? 'detached');
      if (!main || resolve(main).toLowerCase() === wt.toLowerCase()) return send(res, 400, { error: "This is the repo's main folder, not a worktree: delete it by hand if you mean it" });
      if (!branch || /^(main|master)$/.test(branch)) return send(res, 400, { error: `Will not delete the ${branch ?? 'unknown'} branch` });
      await git(main, ['worktree', 'remove', '--force', wt], 600_000); // a big folder (node_modules) takes a while to delete
      if (branch !== 'detached') await tryGit(main, ['branch', '-D', '--end-of-options', branch]);
      for (const m of [reviews, opened]) for (const k of m.keys()) if (k.startsWith(wt + '|')) m.delete(k); // its review is gone with it
      return send(res, 200, { roots: config.roots, worktrees: await getWorktrees(true) });
    }
    const baseSpec = q.get('base') ?? '';
    const key = wt + '|' + baseSpec;
    if (url.pathname === '/api/prs') {
      const slug = await slugOf(wt);
      if (!slug) return send(res, 200, { prs: [] });
      try { return send(res, 200, { slug, me: await me(wt), prs: await listPRs(slug) }); } catch (e) { return send(res, 200, { slug, prs: [], error: (e as Error).message }); }
    }
    if (url.pathname === '/api/pr/open' && req.method === 'POST') {
      const slug = await slugOf(wt);
      if (!slug) return send(res, 400, { error: 'origin is not a GitHub repo' });
      return send(res, 200, { pr: await fetchPR(wt, slug, Number(q.get('n'))) });
    }
    if (url.pathname === '/api/pull' && req.method === 'POST') {
      // Pull: get the branch again from git. A PR: fetch it again. A local branch: fetch, then move it forward to its upstream
      // only if that is a plain step forward (--ff-only: never a merge, never over your work; uncommitted changes stay)
      const prN = /^pr:(\d+)$/.exec(baseSpec.trim())?.[1];
      if (prN) {
        const slug = await slugOf(wt);
        if (!slug) return send(res, 400, { error: 'origin is not a GitHub repo' });
        await fetchPR(wt, slug, +prN);
        return send(res, 200, { say: `Fetched pull request #${prN} again.` });
      }
      const out = await pullBranch(wt);
      if (out.pulled) getWorktrees(true).catch(() => {});
      return send(res, 200, out);
    }
    if (url.pathname === '/api/sig') {
      const base = await resolveBase(wt, baseSpec);
      // ui: when app.js/css change, open tabs reload themselves instead of running the old page
      const ui = ['app.js', 'app.css', 'index.html'].map(f => statSync(join(ROOT, 'public', f)).mtimeMs).join();
      return send(res, 200, { ui, sig: await liveSig(wt, base), claude: { ...jobOf(key), version: verOf(key, reviews.get(key)) } });
    }
    if (url.pathname === '/api/triage') return inBackground(async () => {
      // one line per agent in the sidebar, cheap (no review build): what it touched, tests, notes, its last commit; problems once a review has run
      const base = await resolveBase(wt, '');
      const out = await tryGit(wt, ['diff', '--name-only', base.from]) + '\n' + await tryGit(wt, ['ls-files', '--others', '--exclude-standard']);
      const files = [...new Set(out.split('\n').map(s => s.trim()).filter(p => p && !NOISE.test(p) && !p.startsWith('.diffmap/')))];
      // list only: a branch is read in full (review, checks, Claude) when you open it, never ahead. Its problem count shows once it was opened
      const prev = opened.get(wt + '|'), rules = prev && rk(prev) ? cache.rules?.[rk(prev)!] : undefined;
      return send(res, 200, {
        // the agent's own goal says more than its last commit message ("Add diffmap notes")
        files, subject: readNotes(wt).notes?.goal || (await tryGit(wt, ['log', '-1', '--format=%s', `${base.from}..HEAD`])).trim(),
        code: files.some(p => isCode(p) && !isTest(p)), tests: files.some(p => isTest(p)), notes: existsSync(join(wt, '.diffmap', 'notes.json')),
        // counted the way the To do tab counts: static findings + Claude's serious ones (and everything your review prompt flagged) + deleted tests
        lint: prev?.run.state === 'done' ? prev.run.findings.length + prev.deletedTests : undefined,
        risks: rules?.filter(h => h.rule.startsWith('you: ') || (!h.old && h.severity !== 'low')).length,
      });
    });
    const r = await buildReview(wt, baseSpec);
    if (url.pathname === '/api/review') { return send(res, 200, { ...withClaude(key, r), services: await servicesOf(r, wt) }); }
    if (url.pathname === '/api/file') {
      const p = q.get('path') ?? '';
      const v = fileView(r, wt, p, !r.files.has(p) && !r.diff.has(p) && (await treeOf(r, wt)).includes(p));
      return v ? send(res, 200, v) : send(res, 404, { error: v === null ? 'Binary or very large file.' : 'This file is not in this change or the repo.' });
    }
    if (url.pathname === '/api/tree') return send(res, 200, { files: await treeOf(r, wt) });
    if (url.pathname === '/api/graph') {
      // the System map: the whole repo's call graph around the change (or around one function you clicked): who calls it, up to N levels, and what it calls, down to N.
      // Built twice, now and before the change (the base version of each changed file), so the map can show before, after, and the difference between them
      const focus = q.get('focus') ?? '', up = Math.min(4, Number(q.get('up') ?? 2)), down = Math.min(4, Number(q.get('down') ?? 2));
      const B = beforeGraph(r, wt), A = r.byId;
      const has = (id: string) => { const u = A.get(id) ?? B.get(id); return !!u && !isTest(u.file) && !/.constructor$/.test(u.name); }; // tests and constructors (wiring, not behaviour) are not boxes
      const callers = new Map<string, Set<string>>();
      for (const g of [A, B]) for (const u of g.values()) for (const c of u.calls) (callers.get(c) ?? callers.set(c, new Set()).get(c)!).add(u.id);
      const calls = (id: string) => [...new Set([...(A.get(id)?.calls ?? []), ...(B.get(id)?.calls ?? [])])];
      const gone = [...B.values()].filter(u => !A.has(u.id) && r.diff.has(u.file) && (u.kind === 'function' || u.kind === 'method'));
      // what changed, most telling first: edited and removed functions, then new ones in existing files, then a brand-new file's. Past 60 the map says how many it left out
      const fileNew = (u: Unit) => r.diff.get(u.file)?.status === 'A';
      const rank = (u: Unit) => (!A.has(u.id) || u.change === 'changed' ? 0 : !fileNew(u) ? 1 : 2);
      const allSeeds = [...[...A.values()].filter(u => u.change && (u.kind === 'function' || u.kind === 'method')), ...gone].filter(u => has(u.id)).sort((a, b) => rank(a) - rank(b));
      const seeds = focus && has(focus) ? [focus] : allSeeds.slice(0, 60).map(u => u.id);
      const keep = new Set(seeds);
      const walk = (next: (id: string) => string[], depth: number) => {
        let front = seeds;
        for (let d = 0; d < depth && keep.size < 90; d++) { front = [...new Set(front.flatMap(next))].filter(id => has(id) && !keep.has(id)); front.forEach(id => keep.add(id)); }
      };
      walk(id => [...(callers.get(id) ?? [])], up); walk(calls, down);
      const facts = (u?: Unit) => u?.facts.filter(f => f.kind !== 'migration' && f.kind !== 'schema') ?? [];
      const svc = await servicesOf(r, wt);
      const nodes = [...keep].map(id => {
        const u = A.get(id) ?? B.get(id)!;
        const state = !B.has(id) ? 'added' : !A.has(id) ? 'removed' : A.get(id)!.change ? 'changed' : 'same';
        return { id, name: u.name, file: u.file, line: u.at ?? u.start, kind: u.kind, change: A.get(id)?.change, state, doc: u.doc?.slice(0, 160), sig: u.sig?.slice(0, 200), docBefore: B.get(id)?.doc?.slice(0, 160), sigBefore: B.get(id)?.sig?.slice(0, 200), service: serviceIn(svc, u.file), facts: facts(A.get(id)), factsBefore: facts(B.get(id)) };
      });
      const edges = nodes.flatMap(n => calls(n.id).filter(c => keep.has(c) && c !== n.id).map(c => {
        const now = !!A.get(n.id)?.calls.includes(c), then = !!B.get(n.id)?.calls.includes(c);
        return [n.id, c, now && then ? 'same' : now ? 'added' : 'removed'];
      }));
      return send(res, 200, { focus: focus && has(focus) ? focus : '', seeds, left: focus && has(focus) ? 0 : Math.max(0, allSeeds.length - seeds.length), nodes, edges, services: svc });
    }
    if (url.pathname === '/api/system') {
      // the whole system, high level first: one box per service (else top folder); each part you open shows what is inside it,
      // a level at a time (folders, then files, then functions). A level with one thing in it opens by itself
      const open = new Set<string>(JSON.parse(q.get('open') || '[]'));
      const svc = await servicesOf(r, wt);
      return send(res, 200, systemView(r.byId, beforeGraph(r, wt), svc, open, { skip: f => isTest(f) || NOISE.test(f), changed: f => r.diff.has(f), serviceOf: f => serviceIn(svc, f) }));
    }
    if (url.pathname === '/api/goto') {
      // Ctrl+P: any function, file or DB table in the whole repo, not only the change. A table lists every function that touches it
      const s = (q.get('q') ?? '').toLowerCase().trim();
      if (!s) return send(res, 200, { hits: [] });
      const score = (n: string) => { const l = n.toLowerCase(), i = l.indexOf(s); return i < 0 ? -1 : (l === s ? 0 : i === 0 || l[i - 1] === '.' ? 1 : 2); };
      const units = [...r.files.values()].flatMap(f => f.units).filter(u => u.kind !== 'imports');
      const fns = units.map(u => ({ u, sc: score(u.name) })).filter(x => x.sc >= 0).sort((a, b) => a.sc - b.sc || a.u.name.length - b.u.name.length).slice(0, 25)
        .map(({ u }) => ({ type: u.kind === 'class' || u.kind === 'type' ? 'type' : u.kind === 'other' ? 'other' : 'fn', name: u.name, file: u.file, line: u.at ?? u.start, changed: r.diff.has(u.file) }));
      const files = [...r.files.keys()].filter(p => p.toLowerCase().includes(s)).slice(0, 10).map(p => ({ type: 'file', name: p, file: p, line: 0, changed: r.diff.has(p) }));
      const db = units.flatMap(u => u.facts.filter(f => (f.kind === 'db' || f.kind === 'migration') && f.target.toLowerCase().includes(s))
        .map(f => ({ type: 'db', name: `${f.op ? f.op + ' ' : ''}${f.target}`, fn: u.name, file: u.file, line: f.line, changed: r.diff.has(u.file) }))).slice(0, 40);
      return send(res, 200, { hits: [...db, ...fns, ...files] });
    }
    if (url.pathname === '/api/def') {
      // Ctrl+click: where a name is defined. ponytail: matched by name over the parsed repo, not a type checker; ranks this file, then the file it imports from
      const name = q.get('name') ?? '', from = q.get('from') ?? '', of = q.get('of') ?? '';
      const cls = of && of !== 'this' ? of[0].toUpperCase() + of.slice(1) : '';
      const spec = r.files.get(from)?.imports.get(name)?.replace(/^[./]+/, '').replace(/\.[jt]sx?$/, '');
      const units = [...r.files.values()].flatMap(f => f.units).filter(u => u.kind !== 'imports');
      const find = (n: string) => units.filter(u => u.name === n || u.name.endsWith('.' + n));
      // an injected field (this.usersService) has no unit of its own: its class does (UsersService)
      const all = find(name).length ? find(name) : find(name[0].toUpperCase() + name.slice(1));
      // x.list() with x a field like "repo": a class whose name holds "repo" (InMemoryGigRepository) beats a same-named method in this file
      const owner = (u: Unit) => u.name.includes('.') ? u.name.split('.')[0].toLowerCase() : '';
      const rank = (u: Unit) => (cls && u.name === `${cls}.${name}` ? 0 : cls && owner(u).includes(of.toLowerCase()) ? 1 : spec && u.file.replace(/\.[jt]sx?$/, '').endsWith(spec) ? 2 : u.file === from && !cls ? 2 : 3);
      const u = all.sort((a, b) => rank(a) - rank(b))[0];
      return send(res, 200, u ? { id: u.id, file: u.file, line: u.at ?? u.start } : { error: `No definition of ${name} found in this repo.` });
    }
    if (url.pathname === '/api/nav') {
      // a click on a name in the code: what it is (op=def) or everywhere it is used (op=refs)
      const file = q.get('path') ?? '', op = q.get('op') === 'refs' ? 'refs' : 'def';
      if (!NAV_FILE.test(file)) return send(res, 200, { error: 'Go to definition works in TypeScript and JavaScript files.' });
      return send(res, 200, await navAsk({ op, wt, sig: r.sig, ...navFiles(r, wt), file, line: Number(q.get('line')) || 0, name: q.get('name') ?? '', before: q.get('before') ?? '' }));
    }
    if (url.pathname === '/api/lines' && req.method === 'POST') {
      // English for each changed line in rows [from, to] of a file
      const { path, from, to, pseudo } = JSON.parse(await readBody(req));
      const v = fileView(r, wt, path);
      if (!v) return send(res, 404, { error: 'file not in this change' });
      if (pseudo && !isCode(path)) return send(res, 200, { lines: {} }); // README, JSON…: nothing to translate
      const rows = v.rows.slice(from, Math.min(to, from + LINES_MAX - 1) + 1);
      const got = await explainLines(path, rows, !!pseudo, true);
      return send(res, 200, { lines: Object.fromEntries(Object.entries(got).map(([i, t]) => [from + Number(i), t])) });
    }
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      const { message, session, context } = JSON.parse(await readBody(req));
      let msg = message;
      if (!session && context) {
        const goal = (r.model as { notes?: { goal?: string }; headline?: string }).notes?.goal ?? (r.model as { headline?: string }).headline;
        msg = `${goal ? `The change being reviewed: ${goal}
` : ''}The question is about ${context.path}${context.line ? ` lines ${context.line}${context.end && context.end !== context.line ? '-' + context.end : ''}` : ''}${context.unit ? ` (${context.unit})` : ''}.
Each line: line number, then "+" (added by the change), "-" (removed) or " " (not changed), then the code.

\`\`\`
${String(context.code ?? '').slice(0, 12000)}
\`\`\`

Question: ${message}`;
      }
      return send(res, 200, await chat(wt, msg, session));
    }
    if (url.pathname === '/api/review-prompt') {
      // how you review: your own instructions, added to every Claude check (a new prompt = a new check)
      if (req.method === 'POST') { config.reviewPrompt = String(JSON.parse(await readBody(req)).prompt ?? '').slice(0, 4000).trim() || undefined; writeFileSync(CONFIG, JSON.stringify(config, null, 2)); }
      return send(res, 200, { prompt: config.reviewPrompt ?? '' });
    }
    if (url.pathname === '/api/notes/skill' && req.method === 'POST') {
      cpSync(SKILL_SRC, SKILL_DST, { recursive: true });
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/notes/write' && req.method === 'POST') {
      // no notes from the agent: ?from=agent resumes a copy of the agent's own chat (it knows why); else Claude reads the code. Local worktrees only
      if (!r.local || !r.rulesCode) return send(res, 400, { error: 'Notes need a local worktree with code changes' });
      const session = q.get('from') === 'agent' ? agentSession(wt) : undefined;
      if (q.get('from') === 'agent' && !session) return send(res, 400, { error: "No Claude Code chat that edited files was found for this folder" });
      const skill = readFileSync(join(SKILL_SRC, 'SKILL.md'), 'utf8').replace(/^---[\s\S]*?---\s*/, '');
      writeNotes(wt, skill, r.rulesCode, j => { mkdirSync(join(wt, '.diffmap'), { recursive: true }); writeFileSync(join(wt, '.diffmap', 'notes.json'), JSON.stringify({ ...(j as object), writtenBy: session ? 'agent' : 'diffmap' }, null, 2)); }, session);
      return send(res, 200, notesJob(wt));
    }
    if (url.pathname === '/api/fix' && req.method === 'POST') {
      // fix one finding with Claude Code, in this worktree (never for PRs / commit ranges)
      if (!r.local) return send(res, 400, { error: 'Fixes need a local worktree diff (not a PR or a commit range)' });
      const f = JSON.parse(await readBody(req));
      if (typeof f.path !== 'string' || !r.diff.has(f.path)) return send(res, 400, { error: 'file not in this change' });
      const plan = await fixFinding(wt, { path: f.path, line: Number(f.line) || 0, tool: String(f.tool), rule: String(f.rule), message: String(f.message) });
      if (!plan.ok) return send(res, 200, { ok: false, say: plan.say });
      // check every edit against the files as they are now: inside this folder, and its old text there exactly once
      const shown: { path: string; line: number; old: string[]; new: string[] }[] = [];
      const texts = new Map<string, string>();
      for (const e of plan.edits!) {
        const abs = resolve(wt, e.path);
        const rel = relative(wt, abs).replace(/\\/g, '/');
        if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel) || rel.split('/').some(x => x.toLowerCase() === '.git')) return send(res, 200, { ok: false, say: `Claude's fix touches ${e.path}, outside this folder. Not offered.` });
        let text = texts.get(rel);
        // a plain file really inside the folder: not through a link (a link can lead anywhere, Apply would write there)
        if (text == null && !plainFile(wt, rel)) return send(res, 200, { ok: false, say: `Claude's fix is for ${rel}, which is not a plain file in this folder. Not offered.` });
        if (text == null) { try { text = readFileSync(abs, 'utf8'); } catch { return send(res, 200, { ok: false, say: `Claude's fix is for ${rel}, which is not there.` }); } }
        const at = text.indexOf(e.old);
        if (at < 0 || text.indexOf(e.old, at + 1) >= 0) return send(res, 200, { ok: false, say: `Claude's fix did not match ${rel} exactly. Press Fix again.` });
        texts.set(rel, text.slice(0, at) + e.new + text.slice(at + e.old.length));
        shown.push({ path: rel, line: text.slice(0, at).split('\n').length, old: e.old.split('\n'), new: e.new.split('\n') });
      }
      // the files before the fix, so Apply only writes onto what you saw
      const id = sha1(JSON.stringify(plan.edits) + Date.now());
      fixPlans.set(id, { wt, edits: plan.edits!, was: new Map([...texts.keys()].map(p => [p, sha1(readFileSync(join(wt, p), 'utf8'))])) });
      if (fixPlans.size > 50) fixPlans.delete(fixPlans.keys().next().value!);
      return send(res, 200, { ok: true, id, say: plan.say, edits: shown });
    }
    if (url.pathname === '/api/fix/apply' && req.method === 'POST') {
      const { id } = JSON.parse(await readBody(req)), plan = fixPlans.get(id);
      if (!plan || plan.wt !== wt) return send(res, 200, { ok: false, say: 'This fix is gone (diffmap restarted). Press Fix again.' });
      // work out every file first, write only if all of them still are what you saw (never half a fix)
      const out = new Map<string, string>();
      for (const [p, h] of plan.was) {
        let text: string | undefined;
        try { text = plainFile(wt, p) && readFileSync(join(wt, p), 'utf8'); } catch { /* gone */ }
        if (text == null || sha1(text) !== h) return send(res, 200, { ok: false, say: `${p} changed since Claude worked out this fix. Press Fix again.` });
        out.set(p, text);
      }
      for (const e of plan.edits) {
        const p = relative(wt, resolve(wt, e.path)).replace(/\\/g, '/'), text = out.get(p)!, at = text.indexOf(e.old);
        out.set(p, text.slice(0, at) + e.new + text.slice(at + e.old.length));
      }
      for (const [p, text] of out) writeFileSync(join(wt, p), text);
      fixPlans.delete(id);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/rules-check' && req.method === 'POST') {
      if (!rk(r)) return send(res, 400, { error: 'No code changed' });
      checkRules(rk(r)!, r.rulesFile ?? '', r.rulesText ?? '', r.rulesCode!, r.local ? wt : undefined, config.reviewPrompt);
      return send(res, 200, rulesJob(rk(r)!));
    }
    if (url.pathname === '/api/summarize' && req.method === 'POST') {
      summarize(key, r.claudeReq); if (r.diagramKey) drawDiagram(r.diagramKey, r.diagramCode);
      if (rk(r)) checkRules(rk(r)!, r.rulesFile ?? '', r.rulesText ?? '', r.rulesCode ?? '', r.local ? wt : undefined, config.reviewPrompt); // rules + common risks: no click needed
      return send(res, 200, jobOf(key));
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    const err = e as Error & { code?: number };
    // err.code is also a child process exit code (1, 128…): only 4xx/5xx are valid here, anything else made writeHead throw and crash the server
    send(res, typeof err.code === 'number' && err.code >= 400 && err.code < 600 ? err.code : 500, { error: err.message });
  }
}).listen(PORT, '127.0.0.1', () => {
  const link = `http://localhost:${PORT}`;
  console.log(`diffmap → ${link}  (roots: ${config.roots.join(', ')})`);
  if (!process.env.NO_OPEN) exec(process.platform === 'win32' ? `start "" "${link}"` : process.platform === 'darwin' ? `open ${link}` : `xdg-open ${link}`);
});
