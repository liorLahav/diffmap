# diffmap

Read big AI-written changes without reading every file. Local web UI for any git worktree on this machine.

```bash
npm install
npm start          # opens http://localhost:4317
```

- **Left:** every repo/worktree under the scanned folders (default: your home folder, 2 levels deep, plus `git worktree list` of each repo). Badges: uncommitted files, commits not on main. Add folders at the bottom.
- **Layers:** each file also gets a layer: schema & data models, migrations, DTOs & types, routes / API, services, DB access, jobs & events, wiring, config, tests, docs (by file name, folder, and what the code does). Files: **Group by task / layer**. A task page lists its files by layer and shows its code by layer (or in the order it runs).
- **Tasks:** the change is split by what you were working on, not by file type. Best: run **`/diffmap-notes`** in the Claude Code session that made the change (skill in `skill/diffmap-notes`, copy it to `~/.claude/skills/`). It writes `.diffmap/notes.json`: goal, tasks, one line per changed function, decisions you did not ask for, questions to check. Without notes, files are grouped by feature folder (`src/gigs`, `src/users`…), shared code joining the one feature that calls it. Files the notes miss are listed apart; notes older than the code get a warning.
- **Guided tour:** one screen per entry point, followed from the start to the data. Each part says how it was done and what can break it.
- **Code colours:** each line gets a bar and a tag for what it does: DB (yellow), queue/event (pink), outside service (teal), route (blue), call into other app code (light blue), fails/stops/catches errors (orange), access check (green), reads a setting (grey).
- **English for each line:** click a changed line, or **Explain each line in English** on a code block. Claude (haiku, `DIFFMAP_LINE_MODEL`) writes one sentence under each added line, and what each removed line did. Cached.
- **Ask Claude:** pick code (click line numbers, Shift+click for a range, or drag-select), then **Ask Claude about N lines**: a small chat opens right there, with one-click questions (what does this do / why was it changed / what can break it / where is it used). **Move to side** docks it in a right panel that pushes the code over; it stays docked until you float it. Esc closes. Also **Ask Claude about this** on a code block, or **Ask Claude** in the top bar. Claude Code runs in the worktree with read-only tools (Read, Grep, Glob) and keeps the conversation.
- **GitHub pull requests (read-only):** each repo with a GitHub `origin` lists its open PRs on the left. **Mine / All** filters by author; your login comes from `gh`, else your git `user.name` (edit it under the buttons). Click one: diffmap fetches it into `refs/diffmap/pr/N` and shows it like any change (base: `pr:N` = what GitHub shows). The overview and tour start with the PR title, author, description and the issues it fixes. Private repos need `gh auth login`; public repos work without it.
- **Checks** (background, only what the change made: added lines / changed files): **Biome** lint (repo's `biome.json` if any), **Semgrep** security rules (`p/default`, needs `pip install semgrep` and network; `DIFFMAP_SEMGREP=off` or a local rules file), **jscpd** copy-paste, and for local worktrees only (they load repo code): **tsc** type errors and **Knip** unused files/exports/deps. Red wavy line + tag on the line, and a Checks list in the overview and tour. **Your written rules:** if the repo has `CLAUDE.md` / `AGENTS.md`, click *Check the change against CLAUDE.md* (`✎` tag). Your own `~/.claude/CLAUDE.md` rules are checked too; where they disagree with the project's, the project's rule wins.
- **The project's tools win:** if the repo has an ESLint config (and no `biome.json`), its own ESLint lints (local worktrees). Biome keeps only its rules with no twin in the project's ESLint config (on or off): the project wins on a clash, the rest still run. On PRs (project rules unknown) Biome only checks complexity. A repo `biome.json`, `.jscpd.json`, `.semgrep.yml`, Knip config and `tsconfig.json` are used instead of diffmap's defaults. The Checks list names the configs it used.
- **Fix:** every finding has a **Fix** button (local worktree only): Claude Code edits the worktree to fix just that problem (Read/Edit tools only, no shell), one fix at a time; the checks re-run after.
- **Wording:** all summaries (Claude and `/diffmap-notes`) follow ASD-STE100 Simplified Technical English: max 20 words per sentence, active voice, simple words. **Shorten code** (top bar) hides types, decorators, `private readonly`, `as X` casts and long object/array literals behind `⋯`; hover to see them.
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

Test: `npm test`. Lint: `npm run lint` (Biome, `biome.json`). All checks: `npm run check` (typecheck + lint + tests).
