// Go to definition and find usages, like VS Code: TypeScript's own language service (the one VS Code runs) over a branch's files.
// It runs in this worker thread: the first question on a big repo builds the whole program (seconds), and the server must not freeze for it.
import { parentPort } from 'node:worker_threads';
import { statSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { ts } from 'ts-morph';

export interface NavAsk {
  id: number; op: 'def' | 'refs'; wt: string; sig: string;
  roots?: string[]; over?: Record<string, string>; // only when sig is new for this worktree: the code files, and the text of files that differ from the disk
  file: string; line: number; name: string; before: string; // the clicked name, on this 1-based line, after this text
}
interface Repo { sig: string; roots: string[]; over: Map<string, string>; ls: ts.LanguageService; used: number }
const repos = new Map<string, Repo>();
const REPOS_MAX = 2; // a language service holds the whole program: keep the last two branches looked at

function repoFor(a: NavAsk): Repo {
  let r = repos.get(a.wt);
  if (r && r.sig === a.sig) return (r.used = Date.now(), r);
  const roots = (a.roots ?? []).map(p => join(a.wt, p));
  const over = new Map(Object.entries(a.over ?? {}).map(([p, t]) => [join(a.wt, p), t]));
  if (r) { r.sig = a.sig; r.roots = roots; r.over = over; r.used = Date.now(); return r; } // same branch, new change: the service picks up what changed
  // the repo's own tsconfig gives paths, jsx, module resolution; it is read, never trusted to list the files
  const cfgPath = ts.findConfigFile(a.wt, ts.sys.fileExists);
  let options: ts.CompilerOptions = {};
  if (cfgPath && cfgPath.startsWith(a.wt)) {
    const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
    if (!cfg.error) options = ts.parseJsonConfigFileContent(cfg.config, ts.sys, a.wt).options;
  }
  options = { ...options, allowJs: true, noEmit: true, skipLibCheck: true, jsx: options.jsx ?? ts.JsxEmit.Preserve };
  const rr: Repo = { sig: a.sig, roots, over, used: Date.now(), ls: undefined as unknown as ts.LanguageService };
  const mtime = (f: string) => { try { return String(statSync(f).mtimeMs); } catch { return '0'; } };
  const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => options,
    getScriptFileNames: () => rr.roots,
    getScriptVersion: f => rr.over.has(f) ? rr.sig : mtime(f),
    getScriptSnapshot: f => { const t = rr.over.get(f) ?? ts.sys.readFile(f); return t == null ? undefined : ts.ScriptSnapshot.fromString(t); },
    getCurrentDirectory: () => a.wt,
    getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
    fileExists: f => rr.over.has(f) || ts.sys.fileExists(f),
    readFile: f => rr.over.get(f) ?? ts.sys.readFile(f),
    readDirectory: ts.sys.readDirectory, directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories,
  };
  rr.ls = ts.createLanguageService(host, ts.createDocumentRegistry());
  repos.set(a.wt, rr);
  if (repos.size > REPOS_MAX) {
    const old = [...repos.entries()].sort((x, y) => x[1].used - y[1].used)[0];
    old[1].ls.dispose(); repos.delete(old[0]);
  }
  return rr;
}

const textOf = (r: Repo, f: string) => r.over.get(f) ?? ts.sys.readFile(f) ?? '';
// the clicked name in the real line. The screen can shorten a line, so the text before it is matched from its end, not counted
function position(text: string, line: number, name: string, before: string): number | undefined {
  const starts = [0]; for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const at = starts[line - 1]; if (at == null) return;
  const s = text.slice(at, starts[line] ?? text.length);
  const esc = name.replace(/[$]/g, '\\$');
  const hits = [...s.matchAll(new RegExp(`(?<![\\w$])${esc}(?![\\w$])`, 'g'))].map(m => m.index!);
  if (!hits.length) return;
  const tail = before.replace(/\s+/g, ' ').slice(-24);
  const best = hits.find(h => s.slice(0, h).replace(/\s+/g, ' ').endsWith(tail)) ?? hits[[...before.matchAll(new RegExp(`(?<![\\w$])${esc}(?![\\w$])`, 'g'))].length] ?? hits[0];
  return at + best;
}
function lineOf(text: string, pos: number) { let n = 1; for (let i = 0; i < pos && i < text.length; i++) if (text[i] === '\n') n++; return n; }
const outside = (wt: string, f: string) => { const rel = relative(wt, f); return rel.startsWith('..') || isAbsolute(rel) || /(^|\/)node_modules\//.test(rel); };
const shown = (wt: string, f: string) => outside(wt, f) ? f.replace(/^.*\/node_modules\//, '') : relative(wt, f);

function def(a: NavAsk, r: Repo, f: string, pos: number) {
  const ls = r.ls;
  const found = ls.getDefinitionAndBoundSpan(f, pos);
  const info = ls.getQuickInfoAtPosition(f, pos);
  const sig = info ? ts.displayPartsToString(info.displayParts) : '';
  const doc = info ? ts.displayPartsToString(info.documentation) : '';
  // the repo's own definition first; a library's .d.ts only when that is all there is
  const ds = [...(found?.definitions ?? [])].sort((x, y) => Number(outside(a.wt, x.fileName)) - Number(outside(a.wt, y.fileName)));
  const d = ds[0];
  if (!d) return { error: sig ? `${a.name}: ${sig}. TypeScript knows its type but not where it is written (a built-in, or generated).` : `TypeScript cannot tell what ${a.name} is here.`, sig };
  const text = textOf(r, d.fileName), span = d.contextSpan ?? d.textSpan;
  const line = lineOf(text, d.textSpan.start), lines = text.split('\n');
  let from = lineOf(text, span.start), to = lineOf(text, span.start + span.length);
  // a one-line thing (a field, a parameter, a const): the lines around it too, like VS Code's peek (the rest of its type, its function)
  if (to - from < 2) { from = Math.max(1, from - 6); to = Math.min(lines.length, to + 6); }
  const end = Math.min(to, from + 59); // a long class or function: its first 60 lines, the rest is in the file
  // a value (a variable, a parameter, a field): where its type is written, one click away
  const td = ['parameter', 'var', 'let', 'const', 'property', 'local var'].includes(d.kind) ? r.ls.getTypeDefinitionAtPosition(f, pos)?.find(x => !outside(a.wt, x.fileName)) : undefined;
  const type = td && !(td.fileName === d.fileName && td.textSpan.start === d.textSpan.start) ? { file: shown(a.wt, td.fileName), line: lineOf(textOf(r, td.fileName), td.textSpan.start), name: td.name } : undefined;
  return {
    file: shown(a.wt, d.fileName), lib: outside(a.wt, d.fileName), line, from, to, cut: to > end, type,
    name: d.name || a.name, kind: d.kind, container: d.containerName, sig, doc,
    code: lines.slice(from - 1, end),
    // clicked on the definition itself (a function's own name): what you want is where it is used
    self: d.fileName === f && pos >= d.textSpan.start && pos <= d.textSpan.start + d.textSpan.length,
  };
}
function refs(a: NavAsk, r: Repo, f: string, pos: number) {
  const out: { file: string; line: number; text: string; def: boolean; write: boolean }[] = [];
  const texts = new Map<string, string[]>();
  for (const s of r.ls.findReferences(f, pos) ?? []) for (const x of s.references) {
    if (outside(a.wt, x.fileName)) continue;
    const t = textOf(r, x.fileName); if (!texts.has(x.fileName)) texts.set(x.fileName, t.split('\n'));
    const line = lineOf(t, x.textSpan.start);
    out.push({ file: relative(a.wt, x.fileName), line, text: (texts.get(x.fileName)![line - 1] ?? '').trim().slice(0, 200), def: !!x.isDefinition, write: !!x.isWriteAccess });
  }
  const seen = new Set<string>();
  return { name: a.name, refs: out.filter(x => !seen.has(x.file + ':' + x.line) && seen.add(x.file + ':' + x.line)).slice(0, 500) };
}

parentPort?.on('message', (a: NavAsk) => {
  try {
    const r = repoFor(a), f = join(a.wt, a.file);
    const pos = position(textOf(r, f), a.line, a.name, a.before);
    if (pos == null) return parentPort!.postMessage({ id: a.id, error: `${a.name} is not on line ${a.line} of ${a.file} any more. Reload the page.` });
    parentPort!.postMessage({ id: a.id, ...(a.op === 'def' ? def(a, r, f, pos) : refs(a, r, f, pos)) });
  } catch (e) { parentPort!.postMessage({ id: a.id, error: 'TypeScript failed: ' + (e as Error).message }); }
});
