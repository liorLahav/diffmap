// Static analysis of a change: code units, what they touch (facts), who calls whom, and flows from entry points.
import { Project, Node, SyntaxKind } from 'ts-morph';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export interface Row { t: ' ' | '+' | '-'; o?: number; n?: number; s: string }
export type FactKind = 'route' | 'trigger' | 'publish' | 'db' | 'http' | 'migration' | 'schema';
export interface Fact { kind: FactKind; target: string; op?: string; line: number }
export type UnitKind = 'function' | 'method' | 'class' | 'type' | 'imports' | 'other';
export interface RawCall { self?: string; prop?: string; ident?: string; method?: string }
export interface Unit {
  id: string; file: string; name: string; kind: UnitKind; start: number; end: number; classEnd?: number; at?: number;
  sig: string; doc: string; facts: Fact[]; raw: RawCall[]; calls: string[];
  branching: boolean; boiler: boolean; className?: string; hash: string;
  change?: 'added' | 'changed'; core?: boolean;
}
export interface FileInfo {
  path: string; units: Unit[]; isMigration: boolean;
  imports: Map<string, string>;   // local name -> module specifier
  classes: Map<string, ClassCtx>; // class name -> decorators/injections context
}
export interface Flow {
  id: string; kind: 'route' | 'async' | 'migration' | 'schema' | 'logic';
  title: string; entry: string; status: 'new' | 'changed' | 'affected';
  units: string[]; edges: [string, string][]; facts: (Fact & { unit: string })[];
}
export interface Block { code: boolean; from: number; to: number; unit?: string; label: string; changed: boolean; hidden?: boolean }

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const CODE = /\.(m|c)?(t|j)sx?$/i;
export const isCode = (p: string) => CODE.test(p) && !/\.d\.[mc]?ts$/.test(p);
/** lock files, build output, generated code: listed, never analyzed */
export const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|npm-shrinkwrap\.json)$|(^|\/)(dist|build|coverage|\.next|out|node_modules|_*generated_*)\/|\.min\.(js|css)$|\.map$|\.snap$|\.generated\./;
export const isTest =(p: string) => /\.(test|spec|e2e-spec)\.[mc]?[jt]sx?$|(^|\/)(__tests__|__mocks__|test|tests)\//.test(p);
const MIGRATION_PATH = /(^|\/)(migrations?|migrate)\//i;
const BRANCH = new Set([SyntaxKind.IfStatement, SyntaxKind.SwitchStatement, SyntaxKind.ForStatement, SyntaxKind.ForOfStatement,
  SyntaxKind.ForInStatement, SyntaxKind.WhileStatement, SyntaxKind.DoStatement, SyntaxKind.TryStatement, SyntaxKind.ConditionalExpression]);

const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { allowJs: true, jsx: 1 } });

// ---------- parsing ----------

export function parseFile(path: string, text: string): FileInfo {
  const info: FileInfo = { path, units: [], isMigration: MIGRATION_PATH.test(path), imports: new Map(), classes: new Map() };
  if (/\.prisma$/.test(path)) return prismaUnits(info, text);
  if (/\.sql$/i.test(path)) {
    const u = mk(info, posix.basename(path), 'other', 1, text.split('\n').length, posix.basename(path));
    u.facts = dedupe(sqlFacts(text, 1).map(f => ({ ...f, kind: f.kind === 'db' && info.isMigration ? 'migration' : f.kind })));
    u.hash = sha1(text);
    info.units.push(u);
    return info;
  }
  if (!isCode(path)) return info;
  if (/implements\s+MigrationInterface|\bexports\.up\s*=|export\s+(async\s+)?function\s+up\s*\(|export\s+const\s+up\s*=/.test(text)) info.isMigration = true;
  const sf = project.createSourceFile('/f/' + path, text, { overwrite: true });
  try {
    let imp: Unit | undefined;
    const specs: string[] = [];
    for (const st of sf.getStatements()) {
      if (Node.isImportDeclaration(st)) {
        const spec = st.getModuleSpecifierValue();
        specs.push(spec);
        if (!st.isTypeOnly()) {
          const d = st.getDefaultImport(); if (d) info.imports.set(d.getText(), spec);
          const ns = st.getNamespaceImport(); if (ns) info.imports.set(ns.getText(), spec);
          for (const n of st.getNamedImports()) if (!n.isTypeOnly()) info.imports.set((n.getAliasNode() ?? n.getNameNode()).getText(), spec);
        }
        if (imp && st.getStartLineNumber(true) <= imp.end + 2) imp.end = st.getEndLineNumber();
        else { imp = mk(info, 'imports', 'imports', st.getStartLineNumber(true), st.getEndLineNumber(), ''); info.units.push(imp); }
        continue;
      }
      if (Node.isClassDeclaration(st)) addClass(info, st);
      else if (Node.isFunctionDeclaration(st)) addNode(info, st, st.getName() ?? 'default', 'function');
      else if (Node.isInterfaceDeclaration(st)) addNode(info, st, st.getName(), 'type').doc ||= 'fields: ' + st.getProperties().map(p => p.getName()).join(', ');
      else if (Node.isEnumDeclaration(st)) addNode(info, st, st.getName(), 'type').doc ||= 'values: ' + st.getMembers().map(m => m.getName()).join(', ');
      else if (Node.isTypeAliasDeclaration(st) || Node.isModuleDeclaration(st)) addNode(info, st, st.getName(), 'type');
      else if (Node.isVariableStatement(st)) {
        const ds = st.getDeclarations();
        addNode(info, st, ds.map(d => d.getName()).join(', '), isFnInit(ds[0]?.getInitializer()) ? 'function' : 'other');
      } else addNode(info, st, st.getText().split('\n')[0].trim().slice(0, 50), 'other');
    }
    for (const u of info.units) if (u.kind === 'imports') {
      const n = specs.length;
      u.sig = `${n} import${n === 1 ? '' : 's'}`;
      u.doc = 'from ' + [...new Set(specs)].slice(0, 5).join(', ') + (new Set(specs).size > 5 ? ', …' : '');
      u.hash = sha1(specs.join());
    }
  } finally {
    project.removeSourceFile(sf);
  }
  return info;
}

function mk(info: FileInfo, name: string, kind: UnitKind, start: number, end: number, sig: string): Unit {
  const base = `${info.path}#${name}`;
  let id = base, i = 2;
  while (info.units.some(u => u.id === id)) id = `${base}~${i++}`;
  return { id, file: info.path, name, kind, start, end, sig, doc: '', facts: [], raw: [], calls: [], branching: false, boiler: false, hash: '' };
}

function isFnInit(i?: Node): boolean {
  return !!i && (Node.isArrowFunction(i) || Node.isFunctionExpression(i)
    || (Node.isCallExpression(i) && i.getArguments().some(a => Node.isArrowFunction(a) || Node.isFunctionExpression(a))));
}

function sigOf(node: Node): string {
  let body: Node | undefined;
  if (Node.isVariableStatement(node) || Node.isPropertyDeclaration(node)) {
    const init = Node.isVariableStatement(node) ? node.getDeclarations()[0]?.getInitializer() : node.getInitializer();
    if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) body = init.getBody();
  } else if (Node.isClassDeclaration(node)) body = node.getFirstChildByKind(SyntaxKind.OpenBraceToken);
  else body = (node as unknown as { getBody?: () => Node | undefined }).getBody?.();
  const text = node.getSourceFile().getFullText();
  const start = node.getStart();
  const end = body ? body.getStart() : text.indexOf('\n', start) === -1 ? node.getEnd() : Math.min(node.getEnd(), text.indexOf('\n', start));
  return text.slice(start, end).replace(/\s+/g, ' ').trim().slice(0, 220);
}

function docOf(node: Node): string {
  if (!Node.isJSDocable(node)) return '';
  return node.getJsDocs()[0]?.getDescription().trim().split(/(?<=\.)\s|\n/)[0] ?? '';
}

function addNode(info: FileInfo, node: Node, name: string, kind: UnitKind, cls?: string): Unit {
  const u = mk(info, name, kind, node.getStartLineNumber(true), node.getEndLineNumber(), sigOf(node));
  u.className = cls;
  u.at = node.getStartLineNumber(); // the declaration itself; start includes its JSDoc
  u.doc = docOf(node);
  u.hash = sha1(node.getText());
  scan(node, u, cls ? info.classes.get(cls) : undefined, info.isMigration);
  info.units.push(u);
  return u;
}

interface ClassCtx {
  name: string; prefix: string; queue: string; resolver: boolean;
  props: Map<string, string>; queues: Map<string, string>; repos: Map<string, string>; models: Map<string, string>;
  implements: string[];
}

function addClass(info: FileInfo, c: import('ts-morph').ClassDeclaration) {
  const name = c.getName() ?? 'default';
  const ctx: ClassCtx = { name, prefix: '', queue: '', resolver: false, props: new Map(), queues: new Map(), repos: new Map(), models: new Map(),
    implements: c.getImplements().map(i => i.getExpression().getText()) };
  const classFacts: Fact[] = [];
  for (const d of c.getDecorators()) {
    const n = d.getName(), a = d.getArguments()[0];
    const s = lit(a) ?? (a ? /(?:path|name)\s*:\s*['"`]([^'"`]+)/.exec(a.getText())?.[1] : undefined);
    const line = d.getStartLineNumber();
    if (n === 'Controller') ctx.prefix = s ?? '';
    if (n === 'Resolver') ctx.resolver = true;
    if (n === 'Processor') ctx.queue = s ?? '?';
    if (n === 'Entity' || n === 'Table') classFacts.push({ kind: 'schema', target: s ?? name, line });
    if (n === 'Schema') classFacts.push({ kind: 'schema', target: name, line });
  }
  for (const p of [...(c.getConstructors()[0]?.getParameters() ?? []), ...c.getProperties()]) {
    const pn = p.getName(), t = p.getTypeNode()?.getText() ?? '';
    for (const d of p.getDecorators()) {
      const a = d.getArguments()[0];
      const at = a ? (lit(a) ?? a.getText().replace(/\.name$/, '')) : '';
      if (d.getName() === 'InjectRepository') ctx.repos.set(pn, at);
      if (d.getName() === 'InjectModel') ctx.models.set(pn, at);
      if (d.getName() === 'InjectQueue') ctx.queues.set(pn, at);
    }
    const g = /^(\w*Repository|Model)<\s*(\w+)/.exec(t);
    if (g && g[1] !== 'Model' && !ctx.repos.has(pn)) ctx.repos.set(pn, g[2]);
    if (g && g[1] === 'Model' && !ctx.models.has(pn)) ctx.models.set(pn, g[2].replace(/Document$/, ''));
    if (/^\w+$/.test(t)) ctx.props.set(pn, t);
  }
  info.classes.set(name, ctx);

  const members = c.getMembers();
  const isFn = (m: Node) => Node.isMethodDeclaration(m) || Node.isConstructorDeclaration(m) || Node.isGetAccessorDeclaration(m)
    || Node.isSetAccessorDeclaration(m) || (Node.isPropertyDeclaration(m) && isFnInit(m.getInitializer()));
  if (!members.some(isFn)) {
    const u = addNode(info, c, name, 'type');
    u.facts.push(...classFacts);
    u.doc ||= 'fields: ' + members.map(m => (m as unknown as { getName?: () => string }).getName?.()).filter(Boolean).join(', ');
    return;
  }
  const header = mk(info, name, 'class', c.getStartLineNumber(true), Math.max(c.getStartLineNumber(true), members[0].getStartLineNumber(true) - 1), sigOf(c));
  Object.assign(header, { classEnd: c.getEndLineNumber(), doc: docOf(c), facts: classFacts, hash: sha1(c.getText()), className: name });
  info.units.push(header);
  let fields: Unit | undefined;
  for (const m of members) {
    const mName = Node.isConstructorDeclaration(m) ? 'constructor' : (m as unknown as { getName?: () => string }).getName?.() ?? 'member';
    if (!isFn(m)) {
      if (fields && m.getStartLineNumber(true) <= fields.end + 2) { fields.end = m.getEndLineNumber(); fields.doc += ', ' + mName; }
      else {
        fields = mk(info, `${name} fields`, 'type', m.getStartLineNumber(true), m.getEndLineNumber(), 'fields');
        Object.assign(fields, { className: name, doc: 'fields: ' + mName, hash: sha1(m.getText()) });
        info.units.push(fields);
      }
      continue;
    }
    fields = undefined;
    const u = addNode(info, m, `${name}.${mName}`, 'method', name);
    if (Node.isConstructorDeclaration(m)) {
      u.boiler = true;
      u.doc ||= 'injects ' + m.getParameters().map(p => p.getTypeNode()?.getText() ?? p.getName()).join(', ');
    }
    if (ctx.queue && mName === 'process' && !u.facts.some(f => f.kind === 'trigger')) u.facts.push({ kind: 'trigger', target: `queue ${ctx.queue}`, line: u.start });
  }
}

function prismaUnits(info: FileInfo, text: string): FileInfo {
  const lines = text.split('\n');
  let cur: Unit | undefined;
  lines.forEach((l, i) => {
    const m = /^\s*(model|enum|view|type)\s+(\w+)\s*\{/.exec(l);
    if (m) {
      cur = mk(info, m[2], 'type', i + 1, i + 1, l.trim().replace(/\s*\{$/, ''));
      cur.facts.push({ kind: 'schema', target: m[2], line: i + 1 });
      cur.doc = 'fields: ';
      info.units.push(cur);
    } else if (cur && /^\s*\}/.test(l)) {
      cur.end = i + 1;
      cur.hash = sha1(lines.slice(cur.start - 1, i + 1).join('\n'));
      cur.doc = cur.doc.replace(/, $/, '');
      cur = undefined;
    } else if (cur) {
      const f = /^\s*(\w+)\s/.exec(l)?.[1];
      if (f) cur.doc += f + ', ';
    }
  });
  return info;
}

// ---------- facts: routes, jobs, DB, outside calls ----------

function lit(a?: Node): string | undefined {
  if (!a) return;
  if (Node.isStringLiteral(a) || Node.isNoSubstitutionTemplateLiteral(a)) return a.getLiteralText();
  if (Node.isTemplateExpression(a)) return a.getText().slice(1, -1);
}
const dedupe = (fs: Fact[]) => fs.filter((f, i) => fs.findIndex(x => x.kind === f.kind && x.target === f.target && x.op === f.op) === i);

function scan(node: Node, u: Unit, ctx: ClassCtx | undefined, isMig: boolean) {
  const add = (f?: Fact) => {
    if (!f) return;
    if (isMig && f.kind === 'db') f = { ...f, kind: 'migration' };
    if (!u.facts.some(x => x.kind === f!.kind && x.target === f!.target && x.op === f!.op)) u.facts.push(f);
  };
  if (Node.isDecoratable(node)) for (const d of node.getDecorators()) add(decoFact(d, ctx, u.name));
  const raw = new Set<string>();
  const pushRaw = (r: RawCall) => { const k = JSON.stringify(r); if (!raw.has(k)) { raw.add(k); u.raw.push(r); } };
  node.forEachDescendant(d => {
    const k = d.getKind();
    if (Node.isCallExpression(d)) {
      const f = callFact(d, ctx);
      add(f);
      const r = rawOf(d.getExpression());
      if (r) pushRaw(r);
      if (f?.kind === 'route') for (const a of d.getArguments().slice(1)) { const ra = rawOf(a); if (ra) pushRaw(ra); }
    } else if (Node.isNewExpression(d)) add(newFact(d));
    else if (k === SyntaxKind.StringLiteral || k === SyntaxKind.NoSubstitutionTemplateLiteral || k === SyntaxKind.TemplateExpression) {
      for (const f of sqlFacts(d.getText(), d.getStartLineNumber())) add(f);
    } else if (BRANCH.has(k)) u.branching = true;
  });
  // a repository / store class with no ORM call inside (in-memory, mock, or a wrapper we can't see into) is still the data layer
  const store = ctx && u.kind === 'method' && !/constructor$/.test(u.name) && STORE.exec(ctx.name);
  if (store && !u.facts.some(f => f.kind === 'db')) add({ kind: isMig ? 'migration' : 'db', target: store[1], op: opOf(u.name.split('.').pop()!), line: u.at ?? u.start });
}
// InMemoryGigRepository, MockPayoutsDB, UserStore -> Gig, Payouts, User
const STORE = /^(?:InMemory|Mock|Fake|Memory)?([A-Z]\w*?)(?:Repository|Repo|Dao|Store|DB|Db|Database)$/;

function rawOf(ex: Node): RawCall | undefined {
  if (Node.isIdentifier(ex)) return { ident: ex.getText() };
  if (!Node.isPropertyAccessExpression(ex)) return;
  const t = ex.getExpression(), m = ex.getName();
  if (Node.isThisExpression(t)) return { self: m };
  if (Node.isPropertyAccessExpression(t) && Node.isThisExpression(t.getExpression())) return { prop: t.getName(), method: m };
  if (Node.isIdentifier(t)) return { ident: t.getText(), method: m };
}

const NEST_ROUTE: Record<string, string> = { Get: 'GET', Post: 'POST', Put: 'PUT', Patch: 'PATCH', Delete: 'DELETE', All: 'ALL', Head: 'HEAD', Options: 'OPTIONS' };
const joinPath = (...p: (string | undefined)[]) => '/' + p.filter(Boolean).map(s => s!.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');
const optStr = (a: Node | undefined, key: string) => a ? new RegExp(`${key}\\s*:\\s*['"\`]([^'"\`]+)`).exec(a.getText())?.[1] : undefined;

function decoFact(d: import('ts-morph').Decorator, ctx: ClassCtx | undefined, unitName: string): Fact | undefined {
  const n = d.getName(), a = d.getArguments()[0], s = lit(a), line = d.getStartLineNumber();
  const method = unitName.split('.').pop();
  const T = (target: string): Fact => ({ kind: 'trigger', target, line });
  if (NEST_ROUTE[n]) return { kind: 'route', target: `${NEST_ROUTE[n]} ${joinPath(ctx?.prefix, s)}`, line };
  if (/^(Query|Mutation|Subscription)$/.test(n) && (ctx?.resolver || a)) return { kind: 'route', target: `GraphQL ${n.toLowerCase()} ${optStr(a, 'name') ?? method}`, line };
  if (n === 'Cron') return T(`cron ${s ?? a?.getText() ?? ''}`);
  if (n === 'Interval' || n === 'Timeout') return T(`timer ${method}`);
  if (n === 'Process') return T(`queue ${ctx?.queue || s || '?'}`);
  if (n === 'OnEvent') return T(`event ${s ?? a?.getText()}`);
  if (n === 'EventPattern' || n === 'MessagePattern') return T(`message ${s ?? a?.getText()}`);
  if (n === 'SubscribeMessage') return T(`ws ${s}`);
  if (n === 'SqsMessageHandler' || n === 'SqsConsumerEventHandler') return T(`queue ${s}`);
  if (n === 'RabbitSubscribe' || n === 'RabbitRPC') return T(`queue ${optStr(a, 'queue') ?? '?'}`);
}

function newFact(n: import('ts-morph').NewExpression): Fact | undefined {
  const c = n.getExpression().getText(), s = lit(n.getArguments()[0]), line = n.getStartLineNumber();
  if (c === 'Worker' && s) return { kind: 'trigger', target: `queue ${s}`, line };
  if (c === 'CronJob' && s) return { kind: 'trigger', target: `cron ${s}`, line };
}

const HTTP_VERB = /^(get|post|put|patch|delete|head|options|all)$/;
const PRISMA_OPS = /^(findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany|count|aggregate|groupBy)$/;
const DB_OPS = /^(get|list|all|find\w*|create|insert\w*|save|update\w*|upsert|delete\w*|remove|softDelete|softRemove|restore|count\w*|aggregate|exist\w*|increment|decrement|bulkCreate|bulkWrite|destroy|insertMany|createQueryBuilder|query|preload)$/;
const JS_GLOBALS = new Set(['Object', 'Array', 'Promise', 'JSON', 'Math', 'Date', 'Reflect', 'Number', 'String', 'Map', 'Set', 'Symbol', 'Buffer', 'Error', 'Intl', 'URL', 'RegExp', 'BigInt', 'Boolean', 'Proxy', 'WeakMap', 'WeakSet', 'Test']);
const opOf = (m: string) => /^(find|get|list|all|count|aggregate|group|select|exist|first|pluck|query|createQueryBuilder|search|has|load|read|fetch|filter|where|lookup|peek)/i.test(m) || /^by[A-Z]/.test(m) ? 'read' : 'write';
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ponytail: name-based heuristics (no type checker). Ceiling: a user class with e.g. static `create()` reads as a DB model; upgrade = ts type checker.
export function callFact(call: import('ts-morph').CallExpression, ctx?: ClassCtx): Fact | undefined {
  const ex = call.getExpression();
  const callee = ex.getText().replace(/\s+/g, '').replace(/\?\./g, '.').replace(/!/g, '');
  const parts = callee.split('.');
  const method = parts[parts.length - 1];
  const obj = parts.length > 1 ? parts[parts.length - 2] : '';
  const parent = parts.length > 2 ? parts[parts.length - 3] : '';
  const args = call.getArguments();
  const s0 = lit(args[0]);
  const a0 = args[0]?.getText() ?? '';
  const line = call.getStartLineNumber();
  const F = (kind: FactKind, target: string, op?: string): Fact => ({ kind, target, op, line });

  // routes registered in code (Express / Fastify / Koa router)
  if (HTTP_VERB.test(method) && /^(app|router|server|fastify|api|routes?|\w*router|\w*app)$/i.test(obj) && s0?.startsWith('/') && args.length >= 2)
    return F('route', `${method.toUpperCase()} ${s0}`);
  // queues / topics / events
  const queue = ctx?.queues.get(obj) ?? (/queue/i.test(obj) ? obj.replace(/_?queue$/i, '') || obj : undefined);
  if ((method === 'add' || method === 'addBulk') && queue) return F('publish', `queue ${queue}`);
  if (method === 'process' && queue) return F('trigger', `queue ${queue}`);
  if (method === 'sendToQueue' && s0) return F('publish', `queue ${s0}`);
  if (method === 'consume' && /channel|^ch$/i.test(obj) && s0) return F('trigger', `queue ${s0}`);
  if (method === 'send' && /producer/i.test(obj)) return F('publish', `topic ${optStr(args[0], 'topic') ?? '?'}`);
  if (method === 'subscribe' && /consumer/i.test(obj)) return F('trigger', `topic ${optStr(args[0], 'topic') ?? '?'}`);
  if (method === 'send' && /new\s+(Send\w*Message\w*Command)/.test(a0)) return F('publish', 'queue sqs');
  if (method === 'send' && /new\s+PublishCommand/.test(a0)) return F('publish', 'topic sns');
  if ((method === 'send' || method === 'emit') && /client|proxy/i.test(obj) && s0) return method === 'emit' ? F('publish', `event ${s0}`) : F('http', `rpc ${s0}`);
  if (/^(emit|emitAsync|publish|dispatch)$/.test(method) && s0 && /emit|event|bus|pubsub|publisher|redis|nats|socket|io|server|channel/i.test(obj)) return F('publish', `event ${s0}`);
  if (/^(on|once|subscribe|addListener)$/.test(method) && s0 && /emit|event|bus|pubsub|subscriber|redis|nats/i.test(obj)) return F('trigger', `event ${s0}`);
  if (/^(cron|nodeCron)\.schedule$|^schedule\.scheduleJob$/.test(callee)) return F('trigger', `cron ${s0 ?? a0}`);
  if (callee === 'setInterval') return F('trigger', 'timer setInterval');
  // schema changes (knex / sequelize queryInterface / typeorm queryRunner)
  if (/^(createTable|createTableIfNotExists|alterTable|dropTable|dropTableIfExists|renameTable|addColumn|addColumns|removeColumn|dropColumn|changeColumn|renameColumn|addIndex|createIndex|dropIndex|removeIndex|addConstraint|createForeignKey)$/.test(method)
    && /schema|queryInterface|queryRunner|knex|^qi$/i.test(obj + parent))
    return F('migration', s0 ?? optStr(args[0], 'name') ?? '?', method.replace(/IfNotExists|IfExists/, ''));
  // ORMs
  if (parts.length >= 3 && PRISMA_OPS.test(method) && /prisma|^db$|^tx$|^trx$|client/i.test(parent) && /^[a-z]/.test(obj)) return F('db', obj, opOf(method));
  if (DB_OPS.test(method)) {
    const repo = ctx?.repos.get(obj) ?? ctx?.models.get(obj);
    if (repo) return F('db', repo, opOf(method));
    let m = /^(\w+?)(Repository|Repo|Model)$/.exec(obj);
    if (m?.[1]) return F('db', cap(m[1]), opOf(method));
    m = /getRepository\((\w+)\)$/.exec(parts.slice(0, -1).join('.'));
    if (m) return F('db', m[1], opOf(method));
    if (/^(manager|entityManager|em)$/i.test(obj) && args[0] && /^[A-Z]\w*$/.test(a0)) return F('db', a0, opOf(method));
    if (parts.length === 2 && /^[A-Z]/.test(obj) && !JS_GLOBALS.has(obj) && obj !== ctx?.name) return F('db', STORE.exec(obj)?.[1] ?? obj, opOf(method));
  }
  // any call on a store object: MockPayoutsDB.append(...), UserStore.byId(...)
  const st = parts.length === 2 && obj !== ctx?.name ? STORE.exec(obj) : null;
  if (st && !/Repository|Repo$/.test(obj)) return F('db', st[1], opOf(method));
  if (/^(knex|db|trx|this\.knex|this\.db)$/.test(callee) && s0 && /^[\w.]+$/.test(s0)) {
    const chain = call.getParentWhile(p => Node.isPropertyAccessExpression(p) || Node.isCallExpression(p))?.getText() ?? '';
    return F('db', s0, /\.(insert|update|del|delete|upsert|merge|increment|decrement|truncate)\(/.test(chain) ? 'write' : 'read');
  }
  if (/^(from|into|table)$/.test(method) && s0 && /knex|db|trx|query/i.test(callee)) return F('db', s0, method === 'into' ? 'write' : 'read');
  // outbound HTTP
  const httpLib = callee === 'fetch' || /^(axios|got|ky|superagent|needle|undici\.request|request)$/.test(callee);
  const httpObj = (HTTP_VERB.test(method) || method === 'request') && /(axios|got|ky|http|api|client|fetcher|request)/i.test(obj)
    && !/redis|cache|config|map|store|params|headers|query|router|app|server|repo|model|storage|session|cookie|env|setting|prisma|knex|db/i.test(obj);
  if (httpLib || httpObj) {
    const verb = (HTTP_VERB.test(method) ? method : optStr(args[1], 'method') ?? optStr(args[0], 'method') ?? 'get').toUpperCase();
    const url = s0 ?? optStr(args[0], 'url') ?? a0;
    const host = /^https?:\/\/([^/?]+)/.exec(url)?.[1];
    const shown = host ?? (s0 !== undefined || /url\s*:/.test(a0) ? url.replace(/\?.*$/, '').slice(0, 60) : `(url from ${a0.slice(0, 30)})`);
    return F('http', `${verb} ${shown}`);
  }
}

const SQL_GATE = /\b(select\s[\s\S]*?\sfrom\s|insert\s+into\s|update\s+[\w."`]+\s+set\s|delete\s+from\s|create\s+(unique\s+)?(table|index)\s|alter\s+table\s|drop\s+(table|index)\s)/i;
export function sqlFacts(text: string, line: number): Fact[] {
  if (text.length < 12 || !SQL_GATE.test(text)) return [];
  const out: Fact[] = [];
  const re = /\b(create\s+table(?:\s+if\s+not\s+exists)?|alter\s+table(?:\s+if\s+exists)?|drop\s+table(?:\s+if\s+exists)?|create\s+(?:unique\s+)?index\s+(?:if\s+not\s+exists\s+)?[\w"`]+\s+on|from|join|insert\s+into|update|delete\s+from)\s+(?:only\s+)?[`"']?([\w.]+)[`"']?/gi;
  for (const m of text.matchAll(re)) {
    const kw = m[1].toLowerCase(), table = m[2].replace(/^public\./, '');
    if (/^(select|set|where|\d)/i.test(table)) continue;
    const ddl = /^(create|alter|drop)/.test(kw);
    out.push({
      kind: ddl ? 'migration' : 'db', target: table,
      op: ddl ? kw.split(/\s+/)[0] : /^(from|join)$/.test(kw) ? 'read' : 'write',
      line: line + (text.slice(0, m.index).match(/\n/g)?.length ?? 0),
    });
  }
  return dedupe(out);
}

// ---------- change marking + skim ----------

export function markChanges(info: FileInfo, rows: Row[]) {
  const plus = new Set<number>(), delAt: number[] = [];
  let lastN = 0;
  for (const r of rows) {
    if (r.t === '+') plus.add(r.n!);
    if (r.n) lastN = r.n;
    if (r.t === '-') delAt.push(lastN + 0.5);
  }
  for (const u of info.units) {
    let p = 0;
    for (let n = u.start; n <= u.end; n++) if (plus.has(n)) p++;
    const d = delAt.some(x => x > u.start && x < u.end);
    u.change = p === u.end - u.start + 1 && !d ? 'added' : p || d ? 'changed' : undefined;
    u.core = isCore(u);
  }
}

/** core = changed logic worth reading as real code; everything else gets folded into a one-liner */
export function isCore(u: Unit): boolean {
  if (!u.change || u.kind === 'type' || u.kind === 'imports' || u.boiler) return false;
  if (u.kind === 'class' || u.kind === 'other') return true;
  if (u.facts.length) return true;
  const n = u.end - u.start + 1;
  return n > 15 || (u.branching && n > 6);
}

const BIG = 1500, HEAD = 500, CHUNK = 2000;
export function skim(info: FileInfo | undefined, rows: Row[]): { blocks: Block[]; unitRows: Record<string, [number, number]> } {
  const units = [...(info?.units ?? [])].sort((a, b) => a.start - b.start);
  const regions: { start: number; end: number; unit: Unit; code: boolean }[] = [];
  let skipUntil = 0;
  for (const u of units) {
    if (u.start <= skipUntil) continue;
    if (u.kind === 'class' && u.classEnd) {
      const touched = units.some(m => m.change && m.start >= u.start && m.end <= u.classEnd!);
      if (!touched) { regions.push({ start: u.start, end: u.classEnd, unit: u, code: false }); skipUntil = u.classEnd; continue; }
    }
    regions.push({ start: u.start, end: u.end, unit: u, code: !!u.core });
  }
  const at = new Map<number, number>();
  regions.forEach((r, i) => { for (let n = r.start; n <= r.end; n++) at.set(n, i); });
  const nextN: (number | undefined)[] = new Array(rows.length);
  for (let i = rows.length - 1, nx: number | undefined; i >= 0; i--) { if (rows[i].n) nx = rows[i].n; nextN[i] = nx; }
  const keys: (number | string)[] = [];
  let prevN = 0;
  rows.forEach((r, i) => {
    if (r.n) { keys.push(at.get(r.n) ?? 'gap'); prevN = r.n; return; }
    const a = at.get(prevN), b = nextN[i] !== undefined ? at.get(nextN[i]!) : undefined;
    keys.push(a !== undefined && a === b ? a : 'del');
  });
  const blocks: Block[] = [];
  for (let i = 0; i < rows.length;) {
    let j = i;
    while (j + 1 < rows.length && keys[j + 1] === keys[i]) j++;
    const seg = rows.slice(i, j + 1), changed = seg.some(r => r.t !== ' '), k = keys[i];
    if (typeof k === 'number') {
      const reg = regions[k];
      blocks.push({ code: reg.code, from: i, to: j, unit: reg.unit.id, label: reg.unit.sig || reg.unit.name, changed });
    } else if (k === 'del') {
      blocks.push({ code: seg.length <= 3, from: i, to: j, label: `removed: ${seg.find(r => r.s.trim())?.s.trim().slice(0, 80) ?? ''}`, changed: true });
    } else {
      // blank lines / closing braces between folded units: hide, they only add noise
      const trivial = seg.every(r => /^\s*[})\];,]*\s*$/.test(r.s));
      blocks.push({ code: !trivial && (changed || seg.length <= 2), from: i, to: j, label: `${seg.length} unchanged lines`, changed, hidden: trivial || undefined });
    }
    i = j + 1;
  }
  // a huge open block (a big file too large to parse: no units) drew 24k lines at once, ~11s: open the start, fold the rest in chunks
  for (let b = 0; b < blocks.length; b++) {
    const x = blocks[b];
    if (!x.code || x.to - x.from < BIG) continue;
    const parts: Block[] = [{ ...x, to: x.from + HEAD - 1 }];
    for (let f = x.from + HEAD; f <= x.to; f += CHUNK) {
      const t = Math.min(x.to, f + CHUNK - 1), a = rows[f].n ?? rows[f].o, z = rows[t].n ?? rows[t].o;
      parts.push({ code: false, from: f, to: t, label: `lines ${a}–${z}`, changed: rows.slice(f, t + 1).some(r => r.t !== ' ') });
    }
    blocks.splice(b, 1, ...parts);
    b += parts.length - 1;
  }
  const rowOfN = new Map<number, number>();
  rows.forEach((r, i) => { if (r.n) rowOfN.set(r.n, i); });
  const unitRows: Record<string, [number, number]> = {};
  for (const u of units) {
    const a = rowOfN.get(u.start), b = rowOfN.get(u.end);
    if (a !== undefined && b !== undefined) unitRows[u.id] = [a, b];
  }
  return { blocks, unitRows };
}

// ---------- call graph + flows ----------

export function resolver(known: Set<string>) {
  return (from: string, spec: string): string | undefined => {
    const bases = spec.startsWith('.') ? [posix.join(posix.dirname(from), spec)]
      : /^[@~]\//.test(spec) ? ['src/' + spec.slice(2), spec.slice(2)]
      : [spec, 'src/' + spec]; // ponytail: tsconfig paths guessed (@/ ~/ baseUrl=src); read tsconfig if aliases miss
    for (const b of bases) {
      const nb = b.replace(/\.(m|c)?js$/, '');
      for (const ext of ['', '.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '/index.ts', '/index.tsx', '/index.js']) if (known.has(nb + ext)) return nb + ext;
    }
  };
}

export function buildFlows(files: Map<string, FileInfo>, changed: Set<string>): { flows: Flow[]; byId: Map<string, Unit> } {
  const byId = new Map<string, Unit>();
  const classes = new Map<string, Map<string, string>>();
  const fns = new Map<string, Map<string, string>>();
  for (const f of files.values()) {
    const fm = new Map<string, string>();
    fns.set(f.path, fm);
    for (const u of f.units) {
      byId.set(u.id, u);
      if (u.kind === 'function') for (const n of u.name.split(', ')) fm.set(n, u.id);
      if (u.kind === 'method' && u.className) {
        let m = classes.get(u.className);
        if (!m) classes.set(u.className, (m = new Map()));
        const mn = u.name.slice(u.className.length + 1);
        if (!m.has(mn)) m.set(mn, u.id);
      }
    }
  }
  // interface -> implementing class, so `this.repo.list()` typed as IGigRepository reaches InMemoryGigRepository.list
  const impl = new Map<string, string>();
  for (const f of files.values()) for (const c of f.classes.values()) for (const i of c.implements) if (!impl.has(i)) impl.set(i, c.name);
  const cls = (t: string) => classes.get(t) ?? classes.get(impl.get(t) ?? '');
  const resolve = resolver(new Set(files.keys()));
  for (const f of files.values()) for (const u of f.units) {
    u.calls = [];
    for (const r of u.raw) {
      let id: string | undefined;
      if (r.self && u.className) id = classes.get(u.className)?.get(r.self);
      else if (r.prop && r.method) id = cls(f.classes.get(u.className ?? '')?.props.get(r.prop) ?? cap(r.prop))?.get(r.method);
      else if (r.ident) {
        const spec = f.imports.get(r.ident), p = spec ? resolve(f.path, spec) : undefined;
        id = r.method
          ? cls(r.ident)?.get(r.method) ?? cls(cap(r.ident))?.get(r.method) ?? (p ? fns.get(p)?.get(r.method) : undefined)
          : fns.get(f.path)?.get(r.ident) ?? (p ? fns.get(p)?.get(r.ident) : undefined);
      }
      if (id && id !== u.id && !u.calls.includes(id)) u.calls.push(id);
    }
  }
  const ENTRY = (f: Fact) => f.kind === 'route' || f.kind === 'trigger';
  const flows: Flow[] = [];
  const covered = new Set<string>();
  for (const u of byId.values()) {
    if (!u.facts.some(ENTRY) || isTest(u.file)) continue;
    const order: string[] = [], edges: [string, string][] = [], seen = new Set<string>();
    const go = (id: string, depth: number) => {
      if (seen.has(id) || order.length >= 40) return;
      seen.add(id); order.push(id);
      if (depth >= 8) return;
      for (const c of byId.get(id)!.calls) { if (!seen.has(c)) edges.push([id, c]); go(c, depth + 1); }
    };
    go(u.id, 0);
    if (!order.some(id => byId.get(id)!.change)) continue;
    order.forEach(id => covered.add(id));
    flows.push({
      id: u.id, kind: u.facts.some(f => f.kind === 'route') ? 'route' : 'async',
      title: u.facts.filter(ENTRY).map(f => f.target).join(', '), entry: u.id,
      status: u.change === 'added' ? 'new' : u.change ? 'changed' : 'affected',
      units: order, edges,
      facts: order.flatMap(id => byId.get(id)!.facts.filter(f => !ENTRY(f) || id === u.id).map(f => ({ ...f, unit: id }))),
    });
  }
  for (const p of changed) {
    const f = files.get(p);
    if (!f || isTest(p)) continue;
    const schemaUnits = f.units.filter(u => u.change && u.facts.some(x => x.kind === 'migration' || x.kind === 'schema'));
    const us = f.isMigration ? f.units.filter(u => u.change && u.kind !== 'imports') : schemaUnits;
    if (us.length) {
      us.forEach(u => covered.add(u.id));
      flows.push({
        id: 'db:' + p, kind: f.isMigration ? 'migration' : 'schema',
        title: f.isMigration ? posix.basename(p) : us.map(u => u.name).join(', '), entry: us[0].id,
        status: us.every(u => u.change === 'added') ? 'new' : 'changed', units: us.map(u => u.id), edges: [],
        facts: us.flatMap(u => u.facts.map(x => ({ ...x, unit: u.id }))),
      });
    }
    const orphans = f.units.filter(u => u.change && !covered.has(u.id) && (u.kind === 'function' || u.kind === 'method' || u.kind === 'other') && !u.boiler);
    if (orphans.length) flows.push({
      id: 'logic:' + p, kind: 'logic', title: p, entry: orphans[0].id,
      status: orphans.every(u => u.change === 'added') ? 'new' : 'changed', units: orphans.map(u => u.id),
      edges: orphans.flatMap(u => u.calls.filter(c => orphans.some(o => o.id === c)).map(c => [u.id, c] as [string, string])),
      facts: orphans.flatMap(u => u.facts.map(x => ({ ...x, unit: u.id }))),
    });
  }
  const K = { route: 0, async: 1, migration: 2, schema: 3, logic: 4 }, S = { new: 0, changed: 1, affected: 2 };
  // reading order: new/changed entry points first (routes, jobs, DB), affected ones last
  flows.sort((a, b) => +(a.status === 'affected') - +(b.status === 'affected') || K[a.kind] - K[b.kind] || S[a.status] - S[b.status] || a.title.localeCompare(b.title));
  return { flows, byId };
}

// ---------- plain-text fallback summaries ----------

const humanize = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
export function factText(f: Fact): string {
  switch (f.kind) {
    case 'route': return f.target;
    case 'trigger': return 'runs on ' + f.target;
    case 'publish': return 'sends to ' + f.target;
    case 'db': return `${f.op === 'write' ? 'writes' : 'reads'} ${f.target}`;
    case 'http': return 'calls ' + f.target;
    case 'migration': return `${f.op ?? 'changes'} table ${f.target}`;
    case 'schema': return 'defines ' + f.target;
  }
}
export function describe(u: Unit): string {
  const fx = [...new Set(u.facts.map(factText))].slice(0, 3).join(', ');
  const words = u.kind === 'other' || u.kind === 'imports' ? '' : humanize(u.name.split('.').pop()!);
  return [u.doc || words, fx].filter(Boolean).join(' — ') || u.sig;
}

export function fileKind(p: string, info?: FileInfo): string {
  if (NOISE.test(p)) return 'noise';
  if (isTest(p)) return 'tests';
  if (info?.isMigration || /(^|\/)migrations?\//i.test(p)) return 'migrations';
  if (/\.(prisma|graphql|gql|proto)$/.test(p) || /\.(entity|schema|model)\.[jt]s$/.test(p) || info?.units.some(u => u.facts.some(f => f.kind === 'schema'))) return 'schema';
  if (/\.(md|mdx|txt|rst)$/i.test(p)) return 'docs';
  if (/\.module\.[jt]s$|(^|\/)(main|index)\.[jt]s$/.test(p) && info?.units.every(u => u.kind !== 'function' && !u.core)) return 'wiring';
  if (/\.(json|ya?ml|toml|ini)$|(^|\/)(Dockerfile|\.env[^/]*|\.github\/.*)$|\.config\.[cm]?[jt]s$|(^|\/)\.[\w.-]+rc(\.\w+)?$/.test(p)) return 'config';
  if (isCode(p)) return info?.units.every(u => u.kind === 'type' || u.kind === 'imports') ? 'types' : 'logic';
  return 'other';
}

// ---- shortenings: noise a reader can skip, replaced inline by "⋯" (hover shows the original) ----
export interface Short { line: number; col: number; endLine: number; endCol: number; text: string }
export function shortenings(path: string, text: string): Short[] {
  if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(path)) return [];
  const sf = project.createSourceFile('/s/' + path, text, { overwrite: true });
  const out: Short[] = [];
  const at = (pos: number) => sf.getLineAndColumnAtPos(pos);
  const add = (start: number, end: number, rep: string) => {
    const a = at(start), b = at(end);
    out.push({ line: a.line, col: a.column - 1, endLine: b.line, endCol: b.column - 1, text: rep });
  };
  try {
    sf.forEachDescendant((n, walk) => {
      // @Args('x') private readonly name: Type = 1  ->  name⋯
      if (Node.isParameterDeclaration(n) && (n.getDecorators().length || n.getTypeNode() || n.getScope() || n.isReadonly())) {
        const name = n.getNameNode();
        if (Node.isIdentifier(name) && n.getStartLineNumber() === n.getEndLineNumber()) add(n.getStart(), n.getEnd(), (n.isRestParameter() ? '...' : '') + name.getText() + (n.hasQuestionToken() ? '?' : '') + '⋯');
      }
      // ): Promise<Foo[]> {  ->  )⋯ {
      else if ((Node.isMethodDeclaration(n) || Node.isFunctionDeclaration(n) || Node.isArrowFunction(n) || Node.isFunctionExpression(n)) && n.getReturnTypeNode()) {
        const t = n.getReturnTypeNode()!, colon = t.getPreviousSiblingIfKind(SyntaxKind.ColonToken);
        if (colon) add(colon.getStart(), t.getEnd(), '⋯');
      }
      // x as Foo  ->  x⋯
      else if (Node.isAsExpression(n) && n.getTypeNode()?.getText() !== 'const') add(n.getExpression().getEnd(), n.getEnd(), '⋯');
      // long multi-line object / array literals  ->  { ⋯ 6 fields }
      else if ((Node.isObjectLiteralExpression(n) || Node.isArrayLiteralExpression(n)) && n.getEndLineNumber() - n.getStartLineNumber() >= 5) {
        const k = Node.isObjectLiteralExpression(n) ? n.getProperties().length : n.getElements().length;
        add(n.getStart(), n.getEnd(), Node.isObjectLiteralExpression(n) ? `{ ⋯ ${k} field${k === 1 ? '' : 's'} }` : `[ ⋯ ${k} item${k === 1 ? '' : 's'} ]`);
        walk.skip(); // nothing inside a folded literal
      }
    });
  } finally { sf.forget(); }
  // drop spans that overlap an earlier (outer) one
  out.sort((a, b) => a.line - b.line || a.col - b.col);
  return out.filter((s, i) => !out.slice(0, i).some(p => (s.line < p.endLine || (s.line === p.endLine && s.col < p.endCol)) && (s.line > p.line || (s.line === p.line && s.col >= p.col))));
}

// ---- layer: what part of the stack a file is (schema, DTOs, routes, services, DB…), in reading order (data first) ----
export const LAYERS = ['schema', 'migrations', 'dto', 'routes', 'services', 'db', 'jobs', 'logic', 'wiring', 'config', 'tests', 'docs', 'other', 'generated'] as const;
export type Layer = (typeof LAYERS)[number];
export function layerOf(p: string, info?: FileInfo): Layer {
  const k = fileKind(p, info), facts = info?.units.flatMap(u => u.facts) ?? [];
  const has = (kind: FactKind) => facts.some(f => f.kind === kind);
  const name = (re: RegExp) => new RegExp(`\.(${re.source})\.[cm]?[jt]sx?$`, 'i').test(p);
  if (k === 'noise') return 'generated';
  if (k === 'tests' || k === 'migrations' || k === 'docs') return k;
  if (/(^|\/)dtos?\//i.test(p) || name(/dto|input|args|request|response|payload/)) return 'dto';
  if (k === 'schema') return 'schema';
  if (name(/controller|resolver|router|routes?|handler|gateway/) || /(^|\/)(routes|controllers|pages\/api|app\/api)\//.test(p) || has('route')) return 'routes';
  if (name(/consumer|processor|worker|job|listener|subscriber|cron/) || has('trigger')) return 'jobs';
  if (name(/repository|repo|dao|mock-db|db|store/) || /(^|\/)(db|database|repositories|dal)\//i.test(p)) return 'db';
  if (name(/service|use-?case|manager/) || /(^|\/)services?\//.test(p)) return 'services';
  if (k === 'types') return 'dto';
  if (k === 'wiring' || k === 'config') return k;
  if (k === 'logic') return has('db') ? 'db' : 'logic';
  return 'other';
}
