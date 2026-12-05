// The System map, whole system and high level first: one box per service (else top folder). Each part you open shows what is inside it,
// a level at a time (folders, then files, then functions). A level with one thing in it opens by itself
import type { Unit } from './analyze.ts';

type Graph = Map<string, Unit>;
export const MAX_EDGES = 400;
export function systemView(A: Graph, B: Graph, svc: string[], open: Set<string>, o: { skip: (file: string) => boolean; changed: (file: string) => boolean; serviceOf: (file: string) => string }) {
  const fn = (u?: Unit) => !!u && (u.kind === 'function' || u.kind === 'method') && !o.skip(u.file) && !/.constructor$/.test(u.name);
  const units = [...[...A.values()].filter(fn), ...[...B.values()].filter(u => fn(u) && !A.has(u.id) && o.changed(u.file))];
  const byId = new Map(units.map(u => [u.id, u]));
  // a function's place, from the top: its service (one step, "apps/api"), its folders, its file
  const chain = (f: string) => {
    const s = o.serviceOf(f), rest = (s ? f.slice(s.length + 1) : f).split('/'), out = s ? [s] : [];
    let at = s;
    for (const seg of rest) { at = at ? at + '/' + seg : seg; out.push(at); }
    return out;
  };
  const kids = new Map<string, Set<string>>(); // part -> the parts (or functions) right inside it
  for (const u of units) { let up = ''; for (const p of [...chain(u.file), u.id]) { (kids.get(up) ?? kids.set(up, new Set()).get(up)!).add(p); up = p; } }
  const fileOf = new Map(units.map(u => [u.id, u.file]));
  const files = new Set(units.map(u => u.file)), services = new Set(units.map(u => o.serviceOf(u.file)).filter(Boolean));
  // a folder with one folder or file inside is not a step of its own. A service and a file always are: they are what you came to see
  const lone = (p: string) => !services.has(p) && !files.has(p) && kids.get(p)?.size === 1 && !fileOf.has([...kids.get(p)!][0]);
  const parent = new Map<string, string>(); for (const [up, ks] of kids) for (const k of ks) parent.set(k, up);
  // open: opened by a click, or the only thing inside an open part (one click, not two). The top of the repo is open:
  // a repo of one service starts inside it. A folder that only holds one thing is skipped (its box is the thing inside)
  const memo = new Map<string, boolean>();
  const isOpen = (p: string): boolean => {
    if (p === '') return true;
    let v = memo.get(p); if (v != null) return v;
    const up = parent.get(p) ?? '';
    v = open.has(p) || (isOpen(up) && kids.get(up)!.size === 1);
    memo.set(p, v); return v;
  };
  const through = (p: string) => isOpen(p) || lone(p);
  const placeOf = new Map<string, string>(); // function -> the box it is in: the first part on its way down that is not open, else itself
  for (const u of units) placeOf.set(u.id, chain(u.file).find(p => !through(p)) ?? u.id);
  // a part's name: its own, with the folders above it that were skipped ("shared/money.ts" when libs and shared hold nothing else)
  const shortName = (k: string) => { const segs = k.split('/'); let n = segs.pop()!; while (segs.length && lone(segs.join('/'))) n = segs.pop() + '/' + n; return n; };
  const state = (u: Unit) => !B.has(u.id) ? 'added' : !A.has(u.id) ? 'removed' : A.get(u.id)!.change ? 'changed' : 'same';
  const parts = new Map<string, { key: string; name: string; level: string; service: string; fns: number; changed: number; added: number; removed: number; files: Set<string> }>();
  const facts = (u?: Unit) => u?.facts.filter(f => f.kind !== 'migration' && f.kind !== 'schema') ?? [];
  const nodes: Record<string, unknown>[] = [];
  for (const u of units) {
    const k = placeOf.get(u.id)!, st = state(u);
    if (k === u.id) {
      const a = A.get(u.id), b = B.get(u.id);
      nodes.push({ id: u.id, name: u.name, file: u.file, line: u.at ?? u.start, kind: u.kind, change: a?.change, state: st, doc: u.doc?.slice(0, 160), sig: u.sig?.slice(0, 200), docBefore: b?.doc?.slice(0, 160), sigBefore: b?.sig?.slice(0, 200), service: o.serviceOf(u.file), facts: facts(a), factsBefore: facts(b) });
      continue;
    }
    const s = o.serviceOf(u.file);
    const pt = parts.get(k) ?? parts.set(k, { key: k, name: k === s ? s.split('/').pop()! : shortName(k), level: k === s ? 'service' : k === u.file ? 'file' : 'folder', service: s, fns: 0, changed: 0, added: 0, removed: 0, files: new Set() }).get(k)!;
    pt.fns++; pt.files.add(u.file);
    if (st !== 'same') pt.changed++;
    if (st === 'added') pt.added++; if (st === 'removed') pt.removed++;
  }
  // calls between boxes, now and before: counted, and added / removed when only one side has them
  const ekey = new Map<string, { from: string; to: string; now: number; then: number }>();
  const at = (id: string) => { const k = placeOf.get(id); return k && (k === id ? id : 'part:' + k); };
  for (const [g, side] of [[A, 'now'], [B, 'then']] as const) for (const u of g.values()) {
    if (!byId.has(u.id)) continue;
    for (const c of u.calls) {
      const x = at(u.id), y = at(c);
      if (!x || !y || x === y) continue;
      const e = ekey.get(x + '>' + y) ?? ekey.set(x + '>' + y, { from: x, to: y, now: 0, then: 0 }).get(x + '>' + y)!;
      e[side]++;
    }
  }
  // Mermaid draws at most ~500 arrows (past that it shows an error, not the map): keep the ones the change made or removed,
  // then the busiest; the rest are counted, not drawn
  const all = [...ekey.values()].map(e => [e.from, e.to, e.now && e.then ? 'same' : e.now ? 'added' : 'removed', Math.max(e.now, e.then)] as [string, string, string, number]);
  all.sort((a, b) => Number(a[2] === 'same') - Number(b[2] === 'same') || b[3] - a[3]);
  const edges = all.slice(0, MAX_EDGES), cut = all.length - edges.length;
  // what is open, as a trail you can fold back: only the parts that are a step of their own
  const opened = [...open].filter(p => kids.has(p) && !lone(p)).sort();
  return { parts: [...parts.values()].map(p => ({ ...p, files: p.files.size })), nodes, edges, cut, opened, services: svc, total: units.length };
}
