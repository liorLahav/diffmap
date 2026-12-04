# diffmap

Read big AI-written changes without reading every file. Local web UI for any git worktree on this machine.

```bash
npm install
npm start          # opens http://localhost:4317
```

- **Left:** every repo/worktree under the scanned folders (default: your home folder, 2 levels deep, plus `git worktree list` of each repo). Badges: uncommitted files, commits not on main. Add folders at the bottom.
- **Layers:** each file gets a layer: schema & data models, migrations, DTOs & types, routes / API, services, DB access, jobs & events, wiring, config, tests, docs (by file name, folder, and what the code does). The Files tab groups by layer.
- **Notes:** run **`/diffmap-notes`** in the Claude Code session that made the change (skill in `skill/diffmap-notes`, copy it to `~/.claude/skills/`). It writes `.diffmap/notes.json`: the goal (shown as the title), one line per changed function, decisions you did not ask for and questions to check (both in To do).
- **No notes?** The Flow page says so. If the folder has the Claude Code chat that made the change, one click (*Ask the agent's chat*) runs /diffmap-notes in a copy of that chat (`--resume --fork-session`: the original is not touched), so the why is the agent's own. diffmap's own Claude runs save no chat, so they never hide it. Otherwise: install the skill (one click), copy `/diffmap-notes` for the agent's session (it knows why), or let Claude write the notes now from the code (read-only; the why is a guess, so unsure parts become questions). The page reloads when the notes land.
- **How I review:** To do → Claude checks → *How I review*: tell Claude what you look for, in your words ("point me at every status change", "I don't care about naming"). Saved in `config.json`, used on every check; lines it flags get a ◉ tag in the code and are never folded as minor.
- **Three tabs.** **Flow:** what the change is about, then **a diagram of how the code works**. Claude draws it in plain words (one call per change, cached); for a bug fix it shows the old path (red, dashed) and the new path (green) in one picture. Without Claude the diagram is drawn from the call graph. Click a box to read its code. Then the code in the order it runs. Left: one path per entry point (route, job/event), or per function nothing else in the change calls; one step per function, indented by call depth, with what it touches (tables, queues) and a red count of its problems. Right: the code of the step you pick, who calls it, what it calls and what can break it. ← → walk every step. **To do:** static checks and Claude's rule check, each problem in its code with Fix / Ignore. **Files:** every changed file.
- **Code colours:** each line gets a bar and a tag for what it does: DB (yellow), queue/event (pink), outside service (teal), route (blue), call into other app code (light blue), fails/stops/catches errors (orange), access check (green), reads a setting (grey).
- **Steps follow the agent's tasks** (from the notes, the core task first), each function once: a function already read on an earlier path is one grey "see above" line. Functions nothing calls and that call nothing (data, constants, leftovers) are not steps; they are under "other changed files". With no step picked, Flow opens on the code of the diagram's first box. A diagram whose boxes are all new code is never shown as a fix (no "old way").
- **To do starts with deleted tests** (and says when the new code has no test). File names in the agent's questions are links.
- **Ask Claude:** pick code (click line numbers, Shift+click for a range, or drag-select), then **Ask Claude about N lines**: a small chat opens right there, with one-click questions (what does this do / why was it changed / what can break it / where is it used). **Move to side** docks it in a right panel that pushes the code over; it stays docked until you float it. Esc closes. Also **Ask Claude about this** on a code block, or **Ask Claude** in the top bar. Claude Code runs in the worktree with read-only tools (Read, Grep, Glob) and keeps the conversation.
- **GitHub pull requests (read-only):** each repo with a GitHub `origin` lists its open PRs on the left. **Mine / All** filters by author; your login comes from `gh`, else your git `user.name` (edit it under the buttons). Click one: diffmap fetches it into `refs/diffmap/pr/N` and shows it like any change (base: `pr:N` = what GitHub shows). The Flow tab starts with the PR title, author, description and the issues it fixes. Private repos need `gh auth login`; public repos work without it.
- **Checks** (background, only what the change made: added lines / changed files): **Biome** lint (repo's `biome.json` if any), **Semgrep** security rules (`p/default`, needs `pip install semgrep` and network; `DIFFMAP_SEMGREP=off` or a local rules file), **jscpd** copy-paste, and for local worktrees only (they load repo code): **tsc** type errors and **Knip** unused files/exports/deps. Red wavy line + tag on the line, and the To do tab. **Claude checks** (no click; on summary or after 60s of no change): every change against `CLAUDE.md` / `AGENTS.md` + `~/.claude/CLAUDE.md` (project wins) and common risks (`⚠`: ownership, ids from args, first-user fallback, bound vs message, missing state checks, weakened tests, guard on one entry point only, failure that looks like success, refactor that changes behaviour). On a local worktree Claude can read and search the repo (siblings, callers; no edits) and sees the commit messages, so a "refactor" that changes behaviour is caught. Read twice, merged, one finding per line, ranked serious / wrong behaviour / minor. Minor = style, or a problem the code already had: folded, not counted in To do.
- **The project's tools win:** if the repo has an ESLint config (and no `biome.json`), its own ESLint lints (local worktrees). Biome keeps only its rules with no twin in the project's ESLint config (on or off): the project wins on a clash, the rest still run. On PRs (project rules unknown) Biome only checks complexity. A repo `biome.json`, `.jscpd.json`, `.semgrep.yml`, Knip config and `tsconfig.json` are used instead of diffmap's defaults. To do → *Which tools ran* names the configs it used.
- **Fix:** every finding has a **Fix** button (local worktree only): Claude Code edits the worktree to fix just that problem (Read/Edit tools only, no shell), one fix at a time; the checks re-run after.
- **Hover a line** in any code block (Claude, haiku, `DIFFMAP_LINE_MODEL`): it turns into pseudo-code that says what it means here ("if the gig is not open then stop"). Claude writes it for the whole block the first time you rest on it (cached).
- **Ctrl+click a name** (Cmd on Mac) in any code block to go to where it is defined: its step in the Flow when it has one, else its file at that line. Matched by name over the repo (`usersService.update` prefers `UsersService.update`), not a full type checker.
- **Wording:** all summaries (Claude and `/diffmap-notes`) follow ASD-STE100 Simplified Technical English: max 20 words per sentence, active voice, simple words. **Shorten code** (Settings) hides types, decorators, `private readonly`, `as X` casts and long object/array literals behind `⋯`; hover to see them.
- **Settings** (top right): compare to another base, summarize with Claude now or by itself, shorten code.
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
