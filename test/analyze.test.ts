import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFile, markChanges, buildFlows, skim, describe } from '../src/analyze.ts';
import type { FileInfo, Row } from '../src/analyze.ts';
import { parseUnified } from '../src/git.ts';

const controller = `import { Controller, Post, Get, Body } from '@nestjs/common';
import { OrdersService } from './orders.service';

@Controller('orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Post()
  create(@Body() dto: any) {
    return this.ordersService.create(dto);
  }

  @Get(':id')
  find(id: string) {
    return this.ordersService.find(id);
  }
}
`;
const service = `import { Injectable } from '@nestjs/common';
import axios from 'axios';

@Injectable()
export class OrdersService {
  constructor(private prisma: PrismaService, @InjectQueue('email') private mail: Queue) {}

  async create(dto: any) {
    if (!dto.items.length) throw new Error('empty');
    const order = await this.prisma.order.create({ data: dto });
    await this.mail.add('confirm', { id: order.id });
    await axios.post('https://api.stripe.com/v1/charges', { amount: this.fmt(order.total) });
    return order;
  }

  find(id: string) {
    return this.prisma.order.findUnique({ where: { id } });
  }

  private fmt(x: number) {
    return x.toFixed(2);
  }
}
`;
const processor = `@Processor('email')
export class EmailProcessor {
  @Process('confirm')
  async handle(job: any) {
    await fetch('https://mail.example.com/send', { method: 'POST', body: JSON.stringify(job.data) });
  }
}
`;
const migration = `export class AddOrders1700000000000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(\`CREATE TABLE "orders" (id int primary key, total numeric)\`);
  }
}
`;
const express = `import { Router } from 'express';
export const router = Router();
router.get('/health', (req, res) => res.send('ok'));
`;

const added = (text: string): Row[] => text.split('\n').map((s, i) => ({ t: '+', n: i + 1, s }));
const same = (text: string): Row[] => text.split('\n').map((s, i) => ({ t: ' ', o: i + 1, n: i + 1, s }));
/** service: create() and fmt() bodies are new, find() unchanged */
const serviceRows = (): Row[] => {
  const lines = service.split('\n');
  const newLines = new Set([9, 10, 11, 12, 13, 21]);
  return lines.map((s, i) => (newLines.has(i + 1) ? { t: '+', n: i + 1, s } : { t: ' ', o: i + 1, n: i + 1, s }));
};

function analyze() {
  const files = new Map<string, FileInfo>();
  const changed = new Set<string>();
  const add = (path: string, text: string, rows: Row[], isChanged: boolean) => {
    const info = parseFile(path, text);
    markChanges(info, rows);
    files.set(path, info);
    if (isChanged) changed.add(path);
    return info;
  };
  const ctrl = add('src/orders/orders.controller.ts', controller, same(controller), false);
  const svc = add('src/orders/orders.service.ts', service, serviceRows(), true);
  const proc = add('src/jobs/email.processor.ts', processor, added(processor), true);
  const mig = add('src/migrations/1700000000000-AddOrders.ts', migration, added(migration), true);
  const exp = add('src/routes.ts', express, added(express), true);
  return { files, changed, ctrl, svc, proc, mig, exp, ...buildFlows(files, changed) };
}

const facts = (info: FileInfo, name: string) => info.units.find(u => u.name === name)!.facts.map(f => `${f.kind}:${f.target}${f.op ? ':' + f.op : ''}`);

test('detects routes, DB access, queues, outside calls, migrations', () => {
  const a = analyze();
  assert.deepEqual(facts(a.ctrl, 'OrdersController.create'), ['route:POST /orders']);
  assert.deepEqual(facts(a.ctrl, 'OrdersController.find'), ['route:GET /orders/:id']);
  assert.deepEqual(facts(a.svc, 'OrdersService.create').sort(), ['db:order:write', 'http:POST api.stripe.com', 'publish:queue email'].sort());
  assert.deepEqual(facts(a.svc, 'OrdersService.find'), ['db:order:read']);
  assert.deepEqual(facts(a.proc, 'EmailProcessor.handle').sort(), ['http:POST mail.example.com', 'trigger:queue email']);
  assert.ok(a.mig.isMigration);
  assert.ok(facts(a.mig, 'AddOrders1700000000000.up').includes('migration:orders:create'));
  assert.ok(a.exp.units.some(u => u.facts.some(f => f.kind === 'route' && f.target === 'GET /health')));
});

test('flows start at entry points and follow calls into changed code', () => {
  const a = analyze();
  const post = a.flows.find(f => f.title === 'POST /orders')!;
  assert.equal(post.status, 'affected'); // route itself unchanged, the service below it changed
  assert.deepEqual(post.units, ['src/orders/orders.controller.ts#OrdersController.create', 'src/orders/orders.service.ts#OrdersService.create', 'src/orders/orders.service.ts#OrdersService.fmt']);
  assert.ok(!a.flows.some(f => f.title === 'GET /orders/:id'), 'untouched path is not a flow');
  const job = a.flows.find(f => f.title === 'queue email')!;
  assert.equal(job.kind, 'async');
  assert.equal(job.status, 'new');
  assert.ok(a.flows.some(f => f.kind === 'migration'));
  assert.equal(a.flows.at(-1)!.status, 'affected', 'affected flows are read last');
});

test('skim keeps core logic as code and folds helpers / unchanged code', () => {
  const a = analyze();
  const { blocks } = skim(a.svc, serviceRows());
  const byUnit = (name: string) => blocks.find(b => b.unit === `src/orders/orders.service.ts#${name}`)!;
  assert.equal(byUnit('OrdersService.create').code, true);
  assert.equal(byUnit('OrdersService.fmt').code, false, 'small changed helper is folded');
  assert.equal(byUnit('OrdersService.fmt').changed, true);
  assert.equal(byUnit('OrdersService.find').code, false, 'unchanged method is folded');
  assert.equal(byUnit('imports').code, false);
  assert.match(describe(a.svc.units.find(u => u.name === 'OrdersService.find')!), /find — reads order/);
  // the whole unchanged controller class collapses into one block
  const c = skim(a.ctrl, same(controller)).blocks.filter(b => b.unit);
  assert.equal(c.length, 2); // imports + class
});

test('parses a unified diff into rows with line numbers', () => {
  const d = parseUnified(`diff --git a/x.ts b/x.ts
index 1..2 100644
--- a/x.ts
+++ b/x.ts
@@ -1,3 +1,3 @@
 a
-b
+B
 c
diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,1 @@
+hello
`);
  assert.deepEqual(d.get('x.ts')!.rows, [
    { t: ' ', o: 1, n: 1, s: 'a' }, { t: '-', o: 2, s: 'b' }, { t: '+', n: 2, s: 'B' }, { t: ' ', o: 3, n: 3, s: 'c' },
  ]);
  assert.equal(d.get('new.ts')!.status, 'A');
  assert.deepEqual(d.get('new.ts')!.rows, [{ t: '+', n: 1, s: 'hello' }]);
});

test('shortenings hide types, decorators and long literals', async () => {
  const { shortenings } = await import('../src/analyze.ts');
  const t = `export class A {
  constructor(private readonly gigs: GigsService) {}
  createGig(@Args('title') title: string, price?: number): Promise<Gig> {
    const x = y as Foo;
    return this.gigs.create({
      title,
      price,
      a: 1,
      b: 2,
      c: { d: 1 },
    });
  }
}`;
  const lines = t.split('\n');
  const got = shortenings('a.ts', t).map(s => (s.line === s.endLine ? lines[s.line - 1].slice(s.col, s.endCol) : `L${s.line}-${s.endLine}`) + ' => ' + s.text);
  assert.deepEqual(got, [
    'private readonly gigs: GigsService => gigs⋯',
    "@Args('title') title: string => title⋯",
    'price?: number => price?⋯',
    ': Promise<Gig> => ⋯',
    ' as Foo => ⋯',
    'L5-11 => { ⋯ 5 fields }',
  ]);
});

test('layerOf: schema, DTOs, routes, services, DB, jobs', async () => {
  const { layerOf } = await import('../src/analyze.ts');
  const cases: [string, string][] = [
    ['src/gigs/gigs.graphql', 'schema'], ['prisma/schema.prisma', 'schema'], ['src/user.entity.ts', 'schema'],
    ['src/gigs/dto/create-gig.input.ts', 'dto'], ['src/gigs/create-gig.dto.ts', 'dto'],
    ['src/gigs/gigs.resolver.ts', 'routes'], ['src/users/users.controller.ts', 'routes'],
    ['src/gigs/gigs.service.ts', 'services'], ['src/gigs/db/gig.repository.ts', 'db'], ['src/gigs/db/gig.mock-db.ts', 'db'],
    ['src/mail/mail.consumer.ts', 'jobs'], ['src/gigs/gigs.spec.ts', 'tests'], ['README.md', 'docs'], ['package-lock.json', 'generated'],
  ];
  for (const [p, want] of cases) assert.equal(layerOf(p), want, p);
});

test('unit.at is the declaration line, after its JSDoc', () => {
  const f = parseFile('x.ts', `import { a } from 'a';\n\n/**\n * Adds two.\n */\nexport function add(x: number, y: number) {\n  return x + y;\n}\n`);
  const u = f.units.find(u => u.name === 'add')!;
  assert.equal(u.start, 3);
  assert.equal(u.at, 6);
});

test('in-memory stores and repositories count as data', () => {
  const svc = parseFile('p.ts', `export class PayoutsService {\n  pay(id: string) { return MockPayoutsDB.append({ id }); }\n  list(w: string) { return MockPayoutsDB.byWorker(w); }\n}\n`);
  const f = (n: string, i: FileInfo) => i.units.find(u => u.name === n)!.facts.filter(x => x.kind === 'db').map(x => `${x.target}:${x.op}`);
  assert.deepEqual(f('PayoutsService.pay', svc), ['Payouts:write']);
  assert.deepEqual(f('PayoutsService.list', svc), ['Payouts:read']);
  const repo = parseFile('r.ts', `export class InMemoryGigRepository {\n  private gigs = [];\n  byCity(c: string) { return this.gigs.filter(g => g.city === c); }\n  save(g) { this.gigs.push(g); }\n}\n`);
  assert.deepEqual(f('InMemoryGigRepository.byCity', repo), ['Gig:read']);
  assert.deepEqual(f('InMemoryGigRepository.save', repo), ['Gig:write']);
});
