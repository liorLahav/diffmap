import { test } from 'node:test';
import assert from 'node:assert/strict';
import { systemView } from '../src/system.ts';
import type { Unit } from '../src/analyze.ts';

// a monorepo: two services and a shared folder; orders calls billing and shared
const U = (id: string, calls: string[] = [], change?: 'added' | 'changed') => {
  const [file, name] = id.split('#');
  return { id, file, name, kind: 'function', start: 1, end: 2, sig: '', doc: '', facts: [], raw: [], calls, branching: false, boiler: false, hash: '', change } as Unit;
};
const now = [
  U('apps/orders/src/api/create.ts#create', ['apps/orders/src/db/save.ts#save', 'apps/billing/src/charge.ts#charge', 'libs/shared/money.ts#cents'], 'changed'),
  U('apps/orders/src/api/list.ts#list', ['apps/orders/src/db/save.ts#load']),
  U('apps/orders/src/db/save.ts#save'),
  U('apps/orders/src/db/save.ts#load'),
  U('apps/billing/src/charge.ts#charge', ['libs/shared/money.ts#cents']),
  U('apps/billing/src/refund.ts#refund', [], 'added'),
  U('libs/shared/money.ts#cents'),
  U('apps/orders/src/api/create.test.ts#t'),
];
const before = now.filter(u => u.change !== 'added').map(u => u.id === 'apps/orders/src/api/create.ts#create' ? { ...u, calls: ['apps/orders/src/db/save.ts#save'] } : u);
const A = new Map(now.map(u => [u.id, u])), B = new Map(before.map(u => [u.id, u]));
const svc = ['apps/orders', 'apps/billing'];
const o = { skip: (f: string) => f.includes('.test.'), changed: (f: string) => f.includes('create') || f.includes('refund'), serviceOf: (f: string) => svc.find(s => f.startsWith(s + '/')) ?? '' };
const view = (open: string[]) => systemView(A, B, svc, new Set(open), o);

test('starts with one box per service, and the top folder of the rest', () => {
  const v = view([]);
  // libs and libs/shared hold one thing each: the box is the file, named with them
  assert.deepEqual(v.parts.map(p => [p.key, p.name, p.level, p.fns, p.changed]).sort(), [['apps/billing', 'billing', 'service', 2, 1], ['apps/orders', 'orders', 'service', 4, 1], ['libs/shared/money.ts', 'libs/shared/money.ts', 'file', 1, 0]]);
  assert.equal(v.nodes.length, 0);
  assert.equal(v.total, 7, 'the test file is left out');
  const e = Object.fromEntries(v.edges.map(([a, b, st, n]) => [`${a}>${b}`, [st, n]]));
  assert.deepEqual(e['part:apps/orders>part:apps/billing'], ['added', 1], 'orders calls billing only now');
  assert.deepEqual(e['part:apps/billing>part:libs/shared/money.ts'], ['same', 1]);
});

test('opening a service shows its folders; one-folder levels open by themselves', () => {
  const v = view(['apps/orders']);
  // apps/orders holds only src: src opens with it, so the boxes are api and db (db holds one file: the box is that file, "db/save.ts")
  assert.deepEqual(v.parts.map(p => [p.key, p.name]).sort(), [['apps/billing', 'billing'], ['apps/orders/src/api', 'api'], ['apps/orders/src/db/save.ts', 'db/save.ts'], ['libs/shared/money.ts', 'libs/shared/money.ts']]);
  assert.equal(v.nodes.length, 0);
  assert.deepEqual(v.opened, ['apps/orders']);
});

test('opening down to a file shows its functions, with their calls to the boxes around them', () => {
  const v = view(['apps/orders', 'apps/orders/src/db/save.ts']);
  assert.deepEqual(v.nodes.map(n => n.id).sort(), ['apps/orders/src/db/save.ts#load', 'apps/orders/src/db/save.ts#save']);
  const e = v.edges.map(([a, b]) => `${a}>${b}`);
  assert.ok(e.includes('part:apps/orders/src/api>apps/orders/src/db/save.ts#save'));
  assert.ok(e.includes('part:apps/orders/src/api>apps/orders/src/db/save.ts#load'));
});

test('a big system never draws more arrows than Mermaid can: the changed ones are kept, the rest counted', () => {
  // 20 services x 10 folders x 3 files, every file calling one in each other service: thousands of arrows once two levels are open
  const svcs = Array.from({ length: 20 }, (_, i) => `apps/s${i}`);
  const us: Unit[] = [];
  for (const s of svcs) for (let f = 0; f < 10; f++) for (let k = 0; k < 3; k++)
    us.push(U(`${s}/src/f${f}/m${k}.ts#run`, svcs.filter(t => t !== s).map(t => `${t}/src/f${(f + k) % 10}/m${k}.ts#run`)));
  us.push(U('apps/s0/src/f0/m0.ts#neu', ['apps/s19/src/f9/m2.ts#run'], 'added'));
  const G = new Map(us.map(u => [u.id, u])), Bf = new Map(us.filter(u => u.change !== 'added').map(u => [u.id, u]));
  const v = systemView(G, Bf, svcs, new Set([...svcs, ...svcs.map(s => s + '/src')]), { skip: () => false, changed: f => f.startsWith('apps/s0/'), serviceOf: f => svcs.find(s => f.startsWith(s + '/')) ?? '' });
  assert.ok(v.edges.length <= 400, `${v.edges.length} arrows`);
  assert.ok(v.cut > 0);
  assert.ok(v.edges.some(e => e[2] === 'added'), 'the arrow the change added is kept');
});
