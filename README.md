# diffmap

Read big AI-written changes without reading every file. Local web UI for any git worktree on this machine.

```bash
npm install
npm start          # opens http://localhost:4317
```

- **Left:** every repo/worktree under the scanned folders (default: your home folder, 2 levels deep, plus `git worktree list` of each repo). Badges: uncommitted files, commits not on main. Add folders at the bottom.
- **Overview:** what the change does, then **"Read in this order"**: one card per entry point (route, job/event handler, migration/schema, other changed logic), with what it touches (tables, queues, outside calls). Unchanged routes that now run changed code are listed after them. Then a map of the whole change.
- **Flow reader:** click a card: a diagram plus the code in call order (route → service → repository). Changed core logic is shown as code. Helpers, unchanged code, imports and types are folded to one line; click to expand.
- **Files:** the classic per-file view: a skim view and a full Monaco diff.
- **Compare to:** empty = merge-base with `main`/`master` plus uncommitted work. A branch name = merge-base with that branch. `a..b` = a commit range.
- **Live:** refreshes within ~3s while Claude Code is still editing.

## Plain-English summaries

The folded one-liners and the headline come from **Claude Code in headless mode** (`claude -p`, on your existing Claude Code login; no API key). It runs automatically once the diff has stopped changing for 15s (turn off with the `auto` checkbox), or with the **Summarize with Claude** button. Summaries are cached in `.cache/`. Until they arrive, names, JSDoc and detected effects are used instead.

Env: `DIFFMAP_CLAUDE=0` (off), `DIFFMAP_MODEL=sonnet|haiku|opus`, `PORT`, `NO_OPEN=1`.

## What it detects (static analysis, ts-morph, no type checker)

Routes: Nest (`@Get`…, `@Controller` prefix), GraphQL (`@Query`/`@Mutation`), Express/Fastify `router.get('/x', …)`.
Async: `@Cron`, `@Interval`, `@Process`/`@Processor`, `@OnEvent`, `@EventPattern`/`@MessagePattern`, BullMQ `new Worker`, `queue.add`, Kafka, RabbitMQ, SQS/SNS, EventEmitter `emit`/`on`.
DB: Prisma, TypeORM repositories/`@InjectRepository`, Mongoose `@InjectModel`, Sequelize/static models, Knex, raw SQL strings. Migrations: migration folders, `MigrationInterface`, knex/sequelize/queryRunner schema calls, `CREATE/ALTER TABLE`. Schema: `schema.prisma`, `@Entity`, `.graphql`.
Outside calls: `fetch`, axios, got, Nest `HttpService`, `ClientProxy.send/emit`.
Calls are followed through `this.service.x()` (constructor types, including interface → implementing class), imports and same-file functions.

Test: `npm test`.
