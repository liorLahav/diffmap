---
name: diffmap-notes
description: Write .diffmap/notes.json describing the change you just made in this worktree (goal, tasks, one line per changed function, decisions, open questions), so the diffmap app can show it grouped by task. Use when asked to write diffmap notes, when finishing a coding task in a worktree, or when the user says /diffmap-notes.
---

# diffmap notes

You wrote (or just finished) a change in this git worktree. You know why each part exists; the reader does not. Write that down for the diffmap app, which groups the diff by your tasks and shows your words in place of code.

## Collect

- Base: `git merge-base HEAD main` (or `master`). Changed files: `git diff --name-only <base>` plus `git ls-files --others --exclude-standard`. Skip lock files and generated code.
- Use what you already know from this conversation: what the user asked, what you decided, what you left out. Do not re-read the whole codebase.

## Write `.diffmap/notes.json`

```json
{
  "version": 1,
  "goal": "1-2 plain sentences: what this change does for the product.",
  "tasks": [
    {
      "id": "take-gig",
      "title": "Workers can take an open gig",
      "why": "Why this part exists: which user request it serves, or what breaks without it.",
      "summary": "What it does, under 15 words.",
      "asked": true,
      "files": ["src/gigs/gigs.resolver.ts"],
      "units": ["src/gigs/gigs.service.ts#GigsService.takeGig"]
    }
  ],
  "units": {
    "src/gigs/gigs.service.ts#GigsService.takeGig": "Only open gigs can be taken; sets the worker and moves it to in progress."
  },
  "decisions": [
    { "chose": "in-memory store", "instead": "Prisma", "why": "user said no DB yet", "file": "src/gigs/db/gig.mock-db.ts" }
  ],
  "questions": ["Who is allowed to change a gig status? Nothing checks it."]
}
```

Rules:
- **tasks**: 1 to 7, cut by what the user would recognize ("Phone login", "Move repositories into db/"), never by file type (not "types", "logic", "schemas"). Shared groundwork (a migration, shared types) is its own task when several tasks need it.
  - `files`: whole files that belong to the task. `units`: single functions when a file serves several tasks. Every changed file must be covered by some task's `files` or `units`.
  - `asked: false` for work the user did not ask for; say why in `why`.
- **units**: one line for EVERY changed function, method, class or exported const, keyed `path#Name` (`path#Class.method` for methods, `path#Class` for a class header, `path#fnName` for functions/consts). Paths are repo-relative with `/`. Say what it does; if it changed, what changed. Max ~15 words, plain words.
- **decisions**: choices the user did not ask for (defaults, limits, libraries, error handling, shortcuts). Three short parts.
- **questions**: things the reader must check or decide. Questions, not fixes.
- Plain short sentences. No filler.

## Finish

- Make sure `.diffmap/` is in `.gitignore` (add it if missing).
- Validate: the JSON parses, every path exists (or was deleted), every changed file is covered by a task.
- Reply with one line: the goal, and "open diffmap to read it".
