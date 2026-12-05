// Groups a change by task (what the user was working on), not by file type.
// 1) notes written by the Claude Code session that made the change (.diffmap/notes.json), else
// 2) feature folders (src/gigs, src/users…) merged along call edges.
import type { FileInfo, Flow, Unit } from './analyze.ts';
import { isTest } from './analyze.ts';

export interface Notes {
  writtenBy?: 'agent' | 'diffmap';
  goal?: string;
  tasks?: { id?: string; title: string; why?: string; summary?: string; how?: string; risks?: string[]; asked?: boolean; files?: string[]; units?: string[] }[];
  units?: Record<string, string>;
  decisions?: { chose: string; instead?: string; why?: string; file?: string }[];
  questions?: string[];
}
export interface Task {
  id: string; title: string; why?: string; summary?: string; how?: string; risks?: string[]; asked?: boolean; source: 'notes' | 'auto';
  files: string[];   // every changed file in the task (code or not)
  read: string[];    // changed code units, in reading order (entry points first, then call order)
  flows: string[];   // flow ids that run this task's code
}

const GENERIC = new Set(['db', 'common', 'shared', 'utils', 'util', 'lib', 'helpers', 'types', 'dto', 'dtos', 'entities', 'models', 'config', 'core', 'generated', 'interfaces']);
const ROOTS = /^(src|lib|app|server)$/;

/** feature key of a path: src/gigs/db/x.ts -> gigs; apps/api/src/orders/x.ts -> api/orders; src/main.ts -> '' */
export function featureOf(p: string): string {
  let parts = p.split('/');
  const pre: string[] = [];
  if (/^(apps|packages|services|libs)$/.test(parts[0]) && parts.length > 2) { pre.push(parts[1]); parts = parts.slice(2); }
  while (parts.length > 1 && ROOTS.test(parts[0])) parts = parts.slice(1);
  if (/^(test|tests|__tests__|e2e)$/.test(parts[0])) return 'tests';
  if (/^(migrations?|prisma)$/.test(parts[0])) return 'database';
  const f = parts.length > 1 && !GENERIC.has(parts[0]) ? parts[0] : '';
  return [...pre, f].filter(Boolean).join('/');
}
const titleOf = (key: string) => key === '' ? 'App setup & shared code' : key === 'tests' ? 'Tests' : key === 'database' ? 'Database'
  : key.split('/').map(s => s.replace(/[-_]/g, ' ').replace(/^\w/, c => c.toUpperCase())).join(' · ');

export function buildTasks(files: Map<string, FileInfo>, changedPaths: string[], flows: Flow[], byId: Map<string, Unit>, notes?: Notes): Task[] {
  const changedUnits = (p: string) => (files.get(p)?.units ?? []).filter(u => u.change && u.kind !== 'imports');
  const groups = new Map<string, { task: Omit<Task, 'read' | 'flows' | 'files'>; files: Set<string>; units: Set<string> }>();
  const fileOwner = new Map<string, string>(), fileTasks = new Map<string, string[]>();

  if (notes?.tasks?.length) {
    const claimedUnit = new Map<string, string>();
    notes.tasks.forEach((t, i) => {
      const id = t.id || `task-${i + 1}`;
      groups.set(id, { task: { id, title: t.title, why: t.why, summary: t.summary, how: t.how, risks: t.risks, asked: t.asked, source: 'notes' }, files: new Set(), units: new Set() });
      for (const u of t.units ?? []) if (byId.has(u)) claimedUnit.set(u, id);
    });
    notes.tasks.forEach((t, i) => {
      const g = groups.get(t.id || `task-${i + 1}`)!;
      for (const f of t.files ?? []) if (changedPaths.includes(f)) { g.files.add(f); if (!fileOwner.has(f)) fileOwner.set(f, g.task.id); (fileTasks.get(f) ?? fileTasks.set(f, []).get(f)!).push(g.task.id); }
      for (const [u, id] of claimedUnit) if (id === g.task.id) { g.units.add(u); g.files.add(byId.get(u)!.file); }
    });
    // a file two tasks both list: each function goes to the task whose words match its name (cancelGig → "Customer cancels a gig"), else the first task
    const stems = (x: string) => new Set(x.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(w => w.length > 2).map(w => w.slice(0, 4)));
    const fit = (u: Unit, id: string) => { const g = groups.get(id)!, t = stems(`${g.task.title} ${g.task.summary ?? ''}`); return [...stems(u.name.split('.').pop()!)].filter(w => t.has(w)).length; };
    for (const f of fileOwner.keys()) for (const u of changedUnits(f)) if (!claimedUnit.has(u.id)) {
      const ids = fileTasks.get(f)!, best = ids.reduce((a, b) => (fit(u, b) > fit(u, a) ? b : a));
      groups.get(best)!.units.add(u.id);
    }
    const left = changedPaths.filter(p => !fileOwner.has(p) && !changedUnits(p).some(u => claimedUnit.has(u.id)));
    if (left.length) {
      groups.set('not-in-notes', { task: { id: 'not-in-notes', title: 'Not covered by the notes', why: 'The session that wrote the notes did not mention these files.', source: 'notes' }, files: new Set(left), units: new Set(left.flatMap(p => changedUnits(p).map(u => u.id))) });
    }
  } else {
    // union-find over changed files: same feature folder, or a generic/root file only called from one feature
    const parent = new Map<string, string>(changedPaths.map(p => [p, p]));
    const find = (p: string): string => (parent.get(p) === p ? p : find(parent.get(p)!));
    const union = (a: string, b: string) => parent.set(find(a), find(b));
    const byKey = new Map<string, string>();
    for (const p of changedPaths) {
      let k = featureOf(p);
      if (isTest(p)) k = changedPaths.map(featureOf).find(f => f && f !== 'tests' && p.toLowerCase().includes(f.split('/').pop()!.replace(/s$/, ''))) ?? 'tests';
      if (k === '') continue; // shared/root code: placed below
      if (byKey.has(k)) union(p, byKey.get(k)!); else byKey.set(k, p);
    }
    for (const p of changedPaths) {
      if (featureOf(p) !== '' || isTest(p)) continue;
      // shared code used by exactly one changed feature belongs to it; otherwise "App setup & shared code"
      const callers = new Set<string>();
      for (const u of byId.values()) if (u.change && u.file !== p && u.calls.some(c => byId.get(c)?.file === p)) callers.add(featureOf(u.file));
      callers.delete('');
      const k = callers.size === 1 && byKey.has([...callers][0]) ? [...callers][0] : '';
      if (byKey.has(k)) union(p, byKey.get(k)!); else byKey.set(k, p);
    }
    for (const p of changedPaths) {
      const root = find(p);
      const key = featureOf(root) === '' && featureOf(p) !== '' ? featureOf(p) : featureOf(root);
      const id = 'auto:' + root;
      if (!groups.has(id)) groups.set(id, { task: { id, title: titleOf(key), source: 'auto' }, files: new Set(), units: new Set() });
      const g = groups.get(id)!;
      g.files.add(p);
      if (featureOf(p) !== '' && featureOf(p) !== 'tests') g.task.title = titleOf(featureOf(p));
      changedUnits(p).forEach(u => g.units.add(u.id));
    }
  }

  const tasks: Task[] = [];
  for (const g of groups.values()) {
    if (!g.files.size && !g.units.size) continue;
    const mine = g.units;
    const tf = flows.filter(f => f.units.some(id => mine.has(id)));
    const read: string[] = [];
    const add = (id: string) => { const u = byId.get(id); if (mine.has(id) && !read.includes(id) && u && u.kind !== 'type') read.push(id); };
    tf.filter(f => f.status !== 'affected').forEach(f => f.units.forEach(add));
    [...mine].sort((a, b) => byId.get(a)!.file.localeCompare(byId.get(b)!.file) || byId.get(a)!.start - byId.get(b)!.start).forEach(add);
    tasks.push({ ...g.task, files: [...g.files].sort(), read, flows: tf.map(f => f.id) });
  }
  // features with entry points first, "App setup", tests and leftovers last
  const rank = (t: Task) => (t.id === 'not-in-notes' ? 3 : t.title === 'Tests' ? 2 : t.title.startsWith('App setup') ? 1 : 0);
  // notes: keep the session's order
  return tasks.sort((a, b) => rank(a) - rank(b) || (a.source === 'notes' ? 0 : b.flows.length - a.flows.length || b.read.length - a.read.length));
}
