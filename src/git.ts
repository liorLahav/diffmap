import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, readFileSync, statSync, lstatSync, realpathSync } from 'node:fs';
import { join, resolve, basename, sep } from 'node:path';
import { createHash } from 'node:crypto';
import type { Row } from './analyze.ts';
import { NOISE } from './analyze.ts';
export { NOISE };

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EXCLUDE = ['**/package-lock.json', '**/yarn.lock', '**/pnpm-lock.yaml', '**/dist/**', '**/build/**', '**/coverage/**', '**/*.min.js', '**/*.map', '**/*.snap', '**/generated/**', '**/__generated__/**', '.diffmap/**']
  .map(g => `:(exclude,glob)${g}`);

// at most 8 git processes at once, the rest wait their turn: a scan of ~90 worktrees used to start ~180 at the same moment.
// Two lines: what you are looking at goes first; background work (rescans, the sidebar lines) waits, and never takes more than 5
// of the 8, so a click is not stuck behind a rescan of every worktree (40 ms became 1.5-2.8 s)
const SLOTS = 8, LOW_SLOTS = 5;
let running = 0, lowRunning = 0;
const hiQ: (() => void)[] = [], loQ: (() => void)[] = [];
const pump = () => {
  while (running < SLOTS) {
    if (hiQ.length) { running++; hiQ.shift()!(); }
    else if (loQ.length && lowRunning < LOW_SLOTS) { running++; lowRunning++; loQ.shift()!(); }
    else break;
  }
};
const lane = new AsyncLocalStorage<boolean>();
/** run fn's git calls in the background line */
export const inBackground = <T>(fn: () => Promise<T>) => lane.run(true, fn);
// every git call has a time limit: one stuck call (git-crypt, a filter or hook waiting for input, a hung network drive) held its slot
// for good, and 8 of them froze all of diffmap. Never asks for a password in the terminal either: there is none to answer it
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
export async function git(cwd: string, args: string[], timeout = args[0] === 'fetch' ? 300_000 : 60_000): Promise<string> {
  const low = lane.getStore() === true;
  await new Promise<void>(r => { (low ? loQ : hiQ).push(r); pump(); });
  try {
    return await new Promise((res, rej) =>
      execFile('git', ['-c', 'core.quotepath=off', ...args], { cwd, maxBuffer: 1 << 30, windowsHide: true, timeout, killSignal: 'SIGKILL', env: GIT_ENV },
        (e, out) => (e ? rej(e.killed ? new Error(`git ${args[0]} took more than ${timeout / 1000} s and was stopped`) : e) : res(out))));
  } finally { running--; if (low) lowRunning--; pump(); }
}
/** a plain file inside the folder: never a link, a pipe or a device. A branch can add a link to /dev/zero (it hung diffmap)
 *  or to ~/.ssh/id_rsa (it showed it, and sent it to Claude), and a link to a folder leads outside the same way */
const realRoots = new Map<string, string>();
export function plainFile(wt: string, rel: string): import('node:fs').Stats | undefined {
  try {
    const abs = join(wt, rel), st = lstatSync(abs);
    if (!st.isFile()) return undefined;
    let root = realRoots.get(wt);
    if (!root) { root = realpathSync(wt); realRoots.set(wt, root); }
    const real = realpathSync(abs);
    return real.startsWith(root.endsWith(sep) ? root : root + sep) ? st : undefined;
  } catch { return undefined; }
}
export const tryGit = (cwd: string, args: string[]) => git(cwd, args).catch(() => '');
const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

export interface Worktree { path: string; repo: string; branch: string; changes: number; ahead: number; /** the repo's own folder, not an added worktree: never deleted from the page */ main?: boolean }
export interface Base { from: string; to?: string; label: string }
export interface DiffFile { path: string; status: 'A' | 'M' | 'D' | 'R'; add: number; del: number; rows?: Row[]; binary?: boolean; /** over BIG_FILE bytes: listed, its text never read */ big?: boolean; /** R: its path before */ from?: string }

const SKIP_DIRS = new Set(['node_modules', 'AppData', 'Application Data', 'anaconda3', 'miniconda3', 'Library', 'OneDrive', 'Music', 'Videos', 'Pictures']);

// ponytail: scans roots 2 levels deep for repos, then asks each repo for its worktrees (so worktrees anywhere show up)
export async function scanWorktrees(roots: string[]): Promise<Worktree[]> {
  const repos = new Set<string>();
  const visit = (dir: string, depth: number) => {
    let ents: import('node:fs').Dirent[];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const dotGit = ents.find(e => e.name === '.git');
    if (dotGit) {
      // a worktree (".git" is a file: "gitdir: <repo>/.git/worktrees/<name>"): list its repo once, not once per worktree
      if (dotGit.isFile()) {
        try { const m = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/m.exec(readFileSync(join(dir, '.git'), 'utf8')); repos.add(m ? resolve(dir, m[1]) : resolve(dir)); } catch { repos.add(resolve(dir)); }
      } else repos.add(resolve(dir));
      return;
    }
    if (depth === 0) return;
    for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) visit(join(dir, e.name), depth - 1);
  };
  roots.forEach(r => visit(r, 2));
  const found = new Map<string, Worktree>();
  await Promise.all([...repos].map(async r => {
    const blocks = (await tryGit(r, ['worktree', 'list', '--porcelain'])).split(/\r?\n\r?\n/);
    const main = /^worktree (.+)$/m.exec(blocks[0] ?? '')?.[1] ?? r;
    for (const b of blocks) {
      const p = /^worktree (.+)$/m.exec(b)?.[1];
      if (!p || /^bare$/m.test(b)) continue;
      const path = resolve(p);
      found.set(path.toLowerCase(), {
        path, repo: basename(resolve(main)),
        branch: /^branch refs\/heads\/(.+)$/m.exec(b)?.[1] ?? 'detached', changes: 0, ahead: 0,
        ...(path === resolve(main) ? { main: true } : {}),
      });
    }
  }));
  const list = [...found.values()];
  await Promise.all(list.map(async w => {
    w.changes = (await tryGit(w.path, ['status', '--porcelain'])).split('\n').filter(Boolean).length;
    if (!/^(main|master)$/.test(w.branch)) for (const m of ['main', 'master']) {
      const n = (await tryGit(w.path, ['rev-list', '--count', 'HEAD', '--not', m])).trim();
      if (n) { w.ahead = +n; break; }
    }
  }));
  return list.sort((a, b) => a.repo.localeCompare(b.repo) || a.path.localeCompare(b.path));
}

/** spec: '' = auto (merge-base with main/master + working tree), 'ref' = merge-base with ref + working tree, 'a..b' = commit range */
export async function resolveBase(wt: string, spec: string): Promise<Base> {
  spec = spec.trim();
  // a spec that starts with "-" (or has a part that does) would reach git as an option, e.g. --output=FILE writes a file
  if (/(^|\.\.\.?)-/.test(spec) || /[\0\r\n]/.test(spec)) throw Object.assign(new Error('invalid compare spec'), { code: 400 });
  // pr:N = the pull request as GitHub shows it: merge-base(base branch, PR head)..PR head (refs fetched by github.ts)
  const pr = /^pr:(\d+)$/.exec(spec);
  if (pr) {
    const head = (await git(wt, ['rev-parse', `refs/diffmap/pr/${pr[1]}`]).catch(() => { throw Object.assign(new Error(`PR #${pr[1]} is not fetched yet`), { code: 400 }); })).trim();
    const from = (await tryGit(wt, ['merge-base', `refs/diffmap/pr/${pr[1]}-base`, head])).trim() || EMPTY_TREE;
    return { from, to: head, label: `pull request #${pr[1]}` };
  }
  if (spec.includes('..')) {
    const [a, b] = spec.split(/\.{2,3}/);
    const rev = (r: string) => git(wt, ['rev-parse', '--verify', '--end-of-options', r]).then(s => s.trim(), () => { throw Object.assign(new Error(`unknown revision "${r}"`), { code: 400 }); });
    return { from: await rev(a || 'HEAD'), to: await rev(b || 'HEAD'), label: spec };
  }
  let ref = spec;
  // a typo in "Compare to" must say so, not compare against nothing (every file "added")
  if (ref && !(await tryGit(wt, ['rev-parse', '--verify', '-q', '--end-of-options', ref + '^{commit}'])).trim())
    throw Object.assign(new Error(`unknown branch or commit "${ref}" (Compare to)`), { code: 400 });
  if (!ref) {
    for (const c of ['main', 'master', 'origin/main', 'origin/master']) {
      if ((await tryGit(wt, ['rev-parse', '--verify', '-q', c])).trim()) { ref = c; break; }
    }
  }
  ref ||= 'HEAD';
  const from = (await tryGit(wt, ['merge-base', 'HEAD', ref])).trim() || (await tryGit(wt, ['rev-parse', ref])).trim() || EMPTY_TREE;
  const head = (await tryGit(wt, ['rev-parse', 'HEAD'])).trim();
  return { from, label: from === head ? 'uncommitted changes' : `${ref} → working tree` };
}

const range = (b: Base) => (b.to ? [b.from, b.to] : [b.from]);

async function untracked(wt: string): Promise<string[]> {
  return (await tryGit(wt, ['ls-files', '--others', '--exclude-standard', '--', '.', ...EXCLUDE])).split('\n').map(s => s.trim()).filter(Boolean);
}

/** cheap fingerprint of the diff, used for live polling */
export async function signature(wt: string, base: Base): Promise<string> {
  // --raw: one line per file with its blob ids, not the diff text (a big file made each 3-second check read and hash megabytes).
  // A file changed on disk has no blob id yet (all zeros): its time and size stand in, like the untracked files'
  const [d, u] = await Promise.all([tryGit(wt, ['diff', '--raw', '-z', '--no-abbrev', ...range(base)]), base.to ? [] : untracked(wt)]);
  const parts = d.split('\0');
  const onDisk: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const head = parts[i];
    if (!head.startsWith(':')) continue;
    const dst = head.split(' ')[3], st = head.split(' ')[4] ?? '';
    const p = /^[RC]/.test(st) ? parts[i + 2] : parts[i + 1];
    i += /^[RC]/.test(st) ? 2 : 1;
    if (/^0+$/.test(dst ?? '') && p) onDisk.push(p);
  }
  const mark = (p: string) => { try { const s = statSync(join(wt, p)); return `${p}:${s.mtimeMs}:${s.size}`; } catch { return p; } };
  return sha1(base.from + (base.to ?? '') + d + onDisk.map(mark).join('|') + '#' + u.map(mark).join('|'));
}

export async function collectDiff(wt: string, base: Base): Promise<Map<string, DiffFile>> {
  const files = new Map<string, DiffFile>();
  // -M: a moved file is one file (its old text vs new), not a delete + an add. -z: paths come raw, no quoting
  const [names, numstat] = await Promise.all([
    git(wt, ['diff', '-M', '--name-status', '-z', ...range(base)]),
    git(wt, ['diff', '-M', '--numstat', '-z', ...range(base)]),
  ]);
  // status from git itself (binary and excluded files have no rows to tell it): "M\0path\0" or "R097\0old\0new\0"
  const ns = names.split('\0');
  for (let i = 0; i < ns.length - 1;) {
    const s = ns[i++];
    if (!s) continue;
    if (s[0] === 'R' || s[0] === 'C') { const from = ns[i++], p = ns[i++]; files.set(p, { path: p, status: s[0] === 'R' ? 'R' : 'A', from: s[0] === 'R' ? from : undefined, add: 0, del: 0 }); }
    else { const p = ns[i++]; files.set(p, { path: p, status: s[0] === 'A' ? 'A' : s[0] === 'D' ? 'D' : 'M', add: 0, del: 0 }); }
  }
  // "add\tdel\tpath\0", or for a move "add\tdel\t\0old\0new\0"
  const nm = numstat.split('\0');
  for (let i = 0; i < nm.length;) {
    const m = /^(\S+)\t(\S+)\t(.*)$/.exec(nm[i++]);
    if (!m) continue;
    const p = m[3] || (i++, nm[i++]);
    const f = files.get(p);
    if (f) Object.assign(f, { add: +m[1] || 0, del: +m[2] || 0, binary: m[1] === '-' });
  }
  // a huge file (a .har, a data dump) is listed but never read: its whole text in one diff ran the server out of memory
  const big = await bigFiles(wt, base, [...files.values()].flatMap(f => (f.from ? [f.path, f.from] : [f.path])));
  for (const f of files.values()) if (big.has(f.path) || (f.from && big.has(f.from))) f.big = true;
  const unified = await git(wt, ['diff', '-M', '--no-color', '--no-ext-diff', '-U1000000', ...range(base), '--', '.', ...EXCLUDE, ...[...big].map(p => `:(exclude,literal)${p}`)]);
  for (const [path, f] of parseUnified(unified)) {
    const cur = files.get(path) ?? { path, status: f.status, add: 0, del: 0 };
    files.set(path, { ...cur, rows: f.rows });
  }
  // a pure move has no hunks: its rows are the whole file, unchanged
  for (const f of files.values()) if (f.status === 'R' && !f.rows?.length && !f.binary && !f.big) {
    let text = '';
    if (base.to) text = await tryGit(wt, ['show', `${base.to}:${f.path}`]);
    else if (plainFile(wt, f.path)) try { text = readFileSync(join(wt, f.path), 'utf8'); } catch { /* gone meanwhile */ }
    if (!text || text.length > 1_000_000 || text.includes('\0')) continue;
    const lines = text.replace(/\r/g, '').split('\n');
    if (lines.at(-1) === '') lines.pop();
    f.rows = lines.map((s, i) => ({ t: ' ', o: i + 1, n: i + 1, s }));
  }
  if (!base.to) for (const p of await untracked(wt)) {
    let text = '';
    let size = 0;
    const st = plainFile(wt, p);
    if (!st) { files.set(p, { path: p, status: 'A', add: 0, del: 0, binary: true }); continue; } // a link, pipe or device: listed, never read
    try { size = st.size; if (size < 1_000_000) text = readFileSync(join(wt, p), 'utf8'); } catch { continue; }
    if (size >= 1_000_000) { files.set(p, { path: p, status: 'A', add: 0, del: 0, big: true }); continue; }
    if (text.includes('\0')) { files.set(p, { path: p, status: 'A', add: 0, del: 0, binary: true }); continue; }
    const lines = text.replace(/\r/g, '').split('\n');
    if (lines.at(-1) === '') lines.pop();
    files.set(p, {
      path: p, status: 'A', add: lines.length, del: 0,
      rows: NOISE.test(p) ? undefined : lines.map((s, i) => ({ t: '+', n: i + 1, s })),
    });
  }
  return files;
}

export const BIG_FILE = 2_000_000;
/** changed paths over BIG_FILE bytes on either side (base commit, or now: the commit or the working tree) */
async function bigFiles(wt: string, base: Base, paths: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < paths.length; i += 200) {
    const chunk = paths.slice(i, i + 200);
    for (const rev of base.to ? [base.from, base.to] : [base.from]) {
      // "<mode> blob <sha> <size>\t<path>"
      for (const l of (await tryGit(wt, ['ls-tree', '-l', '-z', rev, '--', ...chunk])).split('\0')) {
        const m = /^\S+ blob \S+\s+(\d+)\t(.*)$/.exec(l); if (m && +m[1] > BIG_FILE) out.add(m[2]);
      }
    }
    if (!base.to) for (const p of chunk) { const st = plainFile(wt, p); if (st && st.size > BIG_FILE) out.add(p); }
  }
  return out;
}

/** git prints paths with ", \, tab or newline as "C-style quoted"; paths with spaces get a trailing tab in ---/+++ lines */
export function unquote(s: string): string {
  if (!s.startsWith('"')) return s.replace(/\t$/, '');
  const m = /^"((?:[^"\\]|\\.)*)"/.exec(s);
  const map: Record<string, string> = { t: '\t', n: '\n', r: '\r', '"': '"', '\\': '\\', a: '\x07', b: '\b', f: '\f', v: '\v' };
  return (m ? m[1] : s.slice(1, -1)).replace(/\\([0-7]{3}|.)/g, (_, c: string) => (/^[0-7]{3}$/.test(c) ? String.fromCharCode(parseInt(c, 8)) : map[c] ?? c));
}

export function parseUnified(text: string): Map<string, { status: 'A' | 'M' | 'D'; rows: Row[] }> {
  const out = new Map<string, { status: 'A' | 'M' | 'D'; rows: Row[] }>();
  let cur: { status: 'A' | 'M' | 'D'; rows: Row[]; path: string; hunk: boolean } | undefined;
  let o = 0, n = 0;
  const unq = unquote;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('diff --git ')) { cur = { status: 'M', rows: [], path: '', hunk: false }; continue; }
    if (!cur) continue;
    if (!cur.hunk) {
      if (line.startsWith('new file mode')) cur.status = 'A';
      else if (line.startsWith('deleted file mode')) cur.status = 'D';
      else if (line.startsWith('rename to ')) { cur.path = unq(line.slice(10)); out.set(cur.path, cur); } // a pure move has no ---/+++ lines
      else if (line.startsWith('--- ') && line !== '--- /dev/null') cur.path = unq(line.slice(4)).replace(/^a\//, '');
      else if (line.startsWith('+++ ')) {
        if (line !== '+++ /dev/null') cur.path = unq(line.slice(4)).replace(/^b\//, '');
        out.set(cur.path, cur);
      } else if (line.startsWith('@@')) {
        const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)!;
        o = Math.max(1, +m[1]); n = Math.max(1, +m[2]); cur.hunk = true;
      }
      continue;
    }
    if (line.startsWith('@@')) { const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)!; o = +m[1]; n = +m[2]; continue; }
    const t = line[0], s = line.slice(1);
    if (t === ' ') cur.rows.push({ t, o: o++, n: n++, s });
    else if (t === '-') cur.rows.push({ t, o: o++, s });
    else if (t === '+') cur.rows.push({ t, n: n++, s });
  }
  for (const v of out.values()) delete (v as { hunk?: boolean }).hunk;
  return out;
}

/** path -> git blob hash of every tracked file, from the index: the same hash means the same text, in any worktree */
export async function blobs(wt: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const l of (await tryGit(wt, ['ls-files', '-s'])).split('\n')) { const m = /^\d+ ([0-9a-f]+) \d\t(.+)$/.exec(l); if (m) out.set(m[2], m[1]); }
  return out;
}
export async function listSource(wt: string): Promise<string[]> {
  return (await tryGit(wt, ['ls-files', '-co', '--exclude-standard'])).split('\n').map(s => s.trim()).filter(Boolean);
}

/** Pull: fetch, then move the branch forward to its upstream only if that is a plain step forward (--ff-only: never a merge,
 *  never over your work; uncommitted changes stay). Says what happened in words */
export async function pullBranch(wt: string): Promise<{ say?: string; error?: string; pulled?: number }> {
  const remotes = (await tryGit(wt, ['remote'])).split('\n').filter(Boolean);
  if (!remotes.length) return { say: 'This repo has no remote: nothing to pull from.' };
  try { await git(wt, ['fetch', '--prune', '--no-tags', ...(remotes.includes('origin') ? ['origin'] : ['--all'])]); }
  catch (e) { return { error: 'git fetch failed: ' + String((e as Error).message).split('\n').filter(Boolean).slice(-1)[0] }; }
  const up = (await tryGit(wt, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim();
  if (!up) return { say: 'Fetched. This branch has no upstream branch, so there is nothing to pull into it.' };
  const [behind, ahead] = (await tryGit(wt, ['rev-list', '--left-right', '--count', `@{u}...HEAD`])).trim().split(/\s+/).map(Number);
  if (!behind) return { say: `Up to date with ${up}${ahead ? ` (this branch has ${ahead} commit${ahead > 1 ? 's' : ''} ${up} does not)` : ''}.` };
  if (ahead) return { error: `Not pulled: this branch and ${up} have both moved (${ahead} here, ${behind} there). Merge or rebase it yourself.` };
  try { await git(wt, ['merge', '--ff-only', '--no-edit', '@{u}']); }
  catch (e) {
    const msg = String((e as Error).message), files = msg.split('\n').filter(l => /^\t/.test(l)).map(l => l.trim());
    if (/would be overwritten/.test(msg)) return { error: `Not pulled: your uncommitted changes in ${files.slice(0, 3).join(', ') || 'some files'}${files.length > 3 ? ` and ${files.length - 3} more` : ''} would be overwritten. Commit or stash them first.` };
    return { error: `Not pulled: ${msg.split('\n').filter(l => /^(error|fatal)/i.test(l)).slice(0, 2).join(' ') || 'git refused'}` };
  }
  return { say: `Pulled ${behind} commit${behind > 1 ? 's' : ''} from ${up}.`, pulled: behind };
}
