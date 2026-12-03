import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFile, markChanges, buildFlows } from '../src/analyze.ts';
import type { FileInfo, Row } from '../src/analyze.ts';
import { buildTasks, featureOf } from '../src/tasks.ts';

const added = (text: string): Row[] => text.split('\n').map((s, i) => ({ t: '+', n: i + 1, s }));
const src: Record<string, string> = {
  'src/gigs/gigs.resolver.ts': `@Resolver()\nexport class GigsResolver {\n  constructor(private gigs: GigsService) {}\n  @Mutation()\n  takeGig(id: string) {\n    return this.gigs.take(id);\n  }\n}`,
  'src/gigs/gigs.service.ts': `import { fmt } from '../common/fmt';
export class GigsService {\n  take(id: string) {\n    if (!id) throw new Error('x');\n    return fmt(id);\n  }\n}`,
  'src/users/users.service.ts': `export class UsersService {\n  me() {\n    return 1;\n  }\n}`,
  'src/common/fmt.ts': `export function fmt(x: string) {\n  return x.trim();\n}`,
  'src/main.ts': `bootstrap();`,
};
function setup() {
  const files = new Map<string, FileInfo>();
  for (const [p, t] of Object.entries(src)) { const i = parseFile(p, t); markChanges(i, added(t)); files.set(p, i); }
  const paths = [...Object.keys(src), 'README.md'];
  return { files, paths, ...buildFlows(files, new Set(Object.keys(src))) };
}

test('featureOf', () => {
  assert.equal(featureOf('src/gigs/db/x.ts'), 'gigs');
  assert.equal(featureOf('apps/api/src/orders/x.ts'), 'api/orders');
  assert.equal(featureOf('src/main.ts'), '');
  assert.equal(featureOf('src/common/fmt.ts'), '');
});

test('without notes: groups by feature folder, shared code joins its only caller', () => {
  const a = setup();
  const tasks = buildTasks(a.files, a.paths, a.flows, a.byId);
  const gigs = tasks.find(t => t.title === 'Gigs')!;
  assert.ok(gigs.files.includes('src/common/fmt.ts'), 'fmt is only used by gigs');
  assert.equal(gigs.read[0], 'src/gigs/gigs.resolver.ts#GigsResolver.takeGig', 'entry point first');
  assert.ok(tasks.some(t => t.title === 'Users'));
  assert.ok(tasks.at(-1)!.title.startsWith('App setup'), 'setup last');
  assert.equal(new Set(tasks.flatMap(t => t.files)).size, a.paths.length, 'every file in exactly one task');
});

test('with notes: uses the session tasks, unit claims beat file claims, leftovers flagged', () => {
  const a = setup();
  const tasks = buildTasks(a.files, a.paths, a.flows, a.byId, {
    tasks: [
      { id: 'take', title: 'Workers can take a gig', files: ['src/gigs/gigs.resolver.ts', 'src/gigs/gigs.service.ts'], units: ['src/common/fmt.ts#fmt'] },
      { id: 'me', title: 'Current user', files: ['src/users/users.service.ts'] },
    ],
  });
  assert.deepEqual(tasks.map(t => t.id), ['take', 'me', 'not-in-notes']);
  assert.ok(tasks[0].read.includes('src/common/fmt.ts#fmt'));
  assert.deepEqual(tasks[2].files, ['README.md', 'src/main.ts']);
});
