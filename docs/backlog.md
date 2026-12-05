# diffmap backlog

Goal: read Claude's code fast. Every task below must make that faster or it's cut.
Size: S = under half a day, M = 1 to 2 days, L = 3+ days.

## Grouping design (decided)

Group the change by **task** ("Gig taking", "Phone login", "Move repos into db/"), not by file kind.
Each task pulls in its own routes, logic, schema, migrations, types and tests.

Three layers, cheap first:

1. **Clusters (no AI, always on).** Link changed units by call graph and imports (already built in `buildFlows`), plus shared domain words in paths and names (`gig`, `user`, `auth`). Schema, types, migrations and tests join the cluster that uses them. Gives stable groups in under a second, even with no Claude login.
2. **Intent (cheap text).** Commit messages on the branch, and the user's own prompts from the Claude Code session that worked in this worktree (`~/.claude/projects/<worktree path>/*.jsonl`, user messages only). These say what was *asked*.
3. **Claude names and fixes the groups.** One small `claude -p` call: clusters + intent + one line per unit in, `{tasks: [{title, why, files/units, order}]}` out. Claude may merge or split clusters. Validate: every changed file lands in exactly one task, else fall back to layer 1.

User can rename, merge, or move a file to another task. Saved per worktree.
Fixed kinds (route, job, migration) stay, but only as colored chips and diagram colors inside a task, never as top-level groups.

Cut: embeddings, ML clustering, a graph database. Call graph + names + one Claude call is enough.

---

## P0: do now

### 1. Commit what exists
- Why: one day of work, no history. Grouping redesign will rewrite core files.
- Done: repo on a branch, `.cache/` and `node_modules/` ignored, tests pass.
- Size: S. Deps: none.

### 2. Task clusters without AI (grouping step 1)
- Why: the user's #1 complaint. Must work even when Claude is down.
- Done: new `tasks` array in the review model. On `back-end bd79bc8..HEAD` the 17 GraphQL flows plus "logic" leftovers collapse into a handful of task groups (gig, user, ...), each listing its routes, logic, schema, types, tests. No file in two groups. Leftovers go to one "Other changes" group, last.
- How: union-find over changed units: call edges, import edges, test → tested file, entity/DTO → units using it. Then merge clusters sharing a domain word. Name = top domain word + main verb ("Gig: take, list, cancel").
- Size: M. Deps: 1.

### 3. Task overview UI (grouping step 2)
- Why: replaces the ROUTE / JOB / MIGRATION / "CHANGED LOGIC" cards and the logic/schema/types Files tab.
- Done: overview = headline, then one card per task: title, one-line why, chips (2 new routes, 1 migration, writes `gigs`, 3 tests), file count. Click a task: its own map (routes → services → DB/queues, color-coded) + its flows in reading order + its schema/migration changes + its tests. Files tab grouped by task, kind shown as a small tag.
- Size: M. Deps: 2.

### 4. Claude names and refines tasks (grouping step 3)
- Why: heuristic names like "Gig: take, list" are OK; "Let workers take a gig and see it on their schedule" is what the user wants.
- Done: one fast call (small manifest, not code) returns task titles, a why line, and file assignment. Shown within ~20s on a 100-file diff. Validation fails → heuristic groups stay, small "AI grouping failed" note.
- Size: M. Deps: 2, 6.

### 5. Intent sources
- Why: grouping by what was asked beats grouping by code shape. Also lets us show "asked vs done".
- Done: review reads branch commit messages and the user's prompts from the worktree's Claude Code transcripts; fed to step 4. Task card shows "Asked: …" when matched. Diff parts no prompt asked for are flagged "not asked".
- Size: S. Deps: none (used by 4).

### 6. Summaries actually work
- Why: "replace code with words" is the core promise. Untested on real Claude; login expired.
- Done:
  - On start and on failure, a clear banner: "Claude Code not logged in. Run `claude` then `/login`." / "claude not found" / "timed out". Never a silent fallback.
  - Real run on `back-end` passes: headline, task names, unit one-liners all show.
  - Big diffs: split into batches per task, run 2 to 3 in parallel, results stream in task by task (first task readable in ~30s). No 150k-char truncation.
  - Model per job: grouping + headline on sonnet, unit one-liners on haiku. Shown in UI.
  - Cost line after each run (from `claude -p --output-format json` usage): "12 calls, ~$0.40, 48s".
- Size: M. Deps: 1.

### 7. Start here
- Why: user opens a 100-file diff and needs to know where to look first.
- Done: top of overview, 3 lines max: what the change does, which task to read first and why ("only part that writes to the DB without a user"), what to skip ("8 files are wiring and DTOs"). Risky stuff ranks first: migrations, deletes/writes, auth, money, outside calls, new async jobs.
- Size: S. Deps: 3, 6.

## P1: next

### 8. Phone access
- Why: user checks in from phone; app listens on 127.0.0.1 only.
- Done: `DIFFMAP_HOST=0.0.0.0` (opt-in) plus a random token in the URL, printed with a QR code in the terminal. Works over Tailscale or home Wi-Fi. Overview and task page usable at 375px: no Monaco, diagrams scroll, cards stack.
- Size: M. Deps: 3.

### 9. Noise cut
- Why: fewer things to look at.
- Done: renames shown as one "moved" line (`git diff -M`, drop `--no-renames`); "Move repositories into db/" becomes one task with a moved-files list, not 40 add/deletes. Whitespace/format-only changes folded ("formatting only"). Module registration, re-exports, barrel files, DTO-only edits folded into the task as one line each.
- Size: M. Deps: 2.

### 10. Real tsconfig paths
- Why: guessed aliases break call graph, so grouping breaks.
- Done: read `tsconfig.json` `paths`/`baseUrl` (and `extends`) per repo; monorepo `packages/*` names resolve. Test case added.
- Size: S. Deps: none.

### 11. Decisions Claude made
- Why: from human-review; the thing a reviewer most needs to check. Defaults, limits, retries, timezones, own helper instead of repo's.
- Done: per task, up to 3 "Chose X instead of Y, because Z" lines with a link to the code. Part of the per-task summary call, no extra call.
- Size: S. Deps: 6.

### 12. Stable groups while Claude is still editing
- Why: live mode; groups must not reshuffle every 3s.
- Done: task ids kept by file overlap across refreshes; new files join an existing task or show as "New since you looked". Claude re-asked only when unassigned files appear and the diff has been quiet 15s.
- Size: S. Deps: 4.

### 13. User edits to groups
- Why: AI grouping will be wrong sometimes; fixing it must take one click.
- Done: rename task, merge two tasks, drag a file to another task. Saved in `.cache/` per worktree + branch. Claude regrouping keeps user edits.
- Size: M. Deps: 3.

### 14. Tests per task
- Why: "is this tested?" is a quick trust signal.
- Done: each task shows tested / not tested per changed unit, test files folded into the task, not a separate bucket.
- Size: S. Deps: 2.

## P2: later

### 15. "Seen" marks
- Done: mark a task read; it collapses. Changes after that reopen it with "changed since you read".
- Size: S.

### 16. Before vs after for changed routes
- Done: for a changed (not new) route, one line "before: X, now: Y", from base code. From human-review `before`.
- Size: M. Deps: 6.

### 17. Skill packaging
- Done: a `/diffmap` skill that runs the analyzer + Claude grouping inside the session and writes a static HTML snapshot (shareable, phone-friendly). Only after the app's grouping is proven.
- Size: M. Deps: 4, 6.

### 18. Grouping test fixtures
- Done: 3 small fixture repos (one feature, two mixed features, pure move/refactor), expected tasks asserted.
- Size: M. Deps: 2.

### 19. Open in its own Chromium window
- Done: on start, open diffmap as an app window (`--app=http://localhost:4317`, no tabs or address bar) in the first Chromium-family browser found: `DIFFMAP_BROWSER` path, else Chromium, Chrome, Edge, Brave (Windows / macOS / Linux paths). Own profile folder next to `config.json` so it opens a separate window even when the browser is already running. Falls back to the default browser; `NO_OPEN=1` still opens nothing. Today: `exec('start …')` in `src/server.ts` listen callback.
- Size: S.

### 20. System map: non-JS services (from QA)
- Done: a Python (or Go) service in a monorepo gets boxes too: its routes, functions and calls. Today the analyzer reads only JS/TS, so a Python service shows as an empty frame or not at all.
- Size: L.

### 23. System map: nested services (from QA)
- Done: a service inside another (`services/users/plugins/audit`) draws inside its parent's frame, not as a sibling. Check first whether siblings read better.
- Size: S.

### 24. Big files (from QA round 2)
- Done: a 24k-line file opens in Files in under 3s (today 42s, one open block, no folds). Fold long unchanged runs; render lazily.
- Size: M.

### 25. Renames and binary files (from QA round 2)
- Done: a renamed file shows as one "moved" line and its functions as unchanged, not delete + add (drop `--no-renames` in git.ts). A committed binary file shows A/D, not always M. Overlaps #9.
- Size: S.

### 26. Small UI (from QA round 2)
- Done: the Ask Claude button follows scroll; an unchanged file you open on purpose is not fully folded; a loading sign while the System map redraws; usable at 375px and 700px.
- Size: M.

## Cut
- Monaco full-file diff as a main view (keep as "open raw diff" link only).
- Frontend (Angular/React) analysis: user is backend-first.
- VS Code extension, any non-TS language.
- Grading or fix suggestions: explain, don't judge.

## Open questions (default in brackets)

1. **Read Claude Code session transcripts for intent?** Only the user's own prompts, local only. [Yes.]
2. **Worktree with one task only: split into steps (build order, like stacked PRs) or sub-features?** [Steps: groundwork first, then each thing you could check by hand.]
3. **Phone: LAN/Tailscale with token, or a static snapshot page you open anywhere?** [LAN/Tailscale + token first; snapshot comes with the skill.]
4. **Auto-run Claude on every quiet diff, or only on click?** Costs usage. [Auto, haiku for one-liners, sonnet only for grouping and headline.]
5. **Max tasks shown before "Other"?** [7. Beyond that, smallest go into "Other changes".]
